import {
  defineTool,
  type TObject,
  type ToolCallContext,
  type ToolDefinition,
  type ToolEffect,
  ToolInputError,
} from "@agntn/tools";
import type {
  AbortOptions,
  AgentMemoryNamespaceBinding,
  CloudflareProfileRegistry,
} from "@agntn/memory";
import {
  createLockedMemoryToolSchemas,
  createOperationalMemoryToolSchemas,
  listOutput,
  namespaceListParameters,
  namespaceParameters,
  migrateParameters,
  profileListParameters,
  profileOnlyParameters,
} from "./memory-tool-schemas.ts";
import {
  applyMemoryScope,
  applyMemoryWriteScope,
  callerMemoryScope,
  memorySessionId,
} from "./memory-scope.ts";
import {
  callMemoryFields,
  type MemoryFields,
  stampMemoryContent,
  withHarnessField,
  withRepositoryField,
} from "./memory-fields.ts";
import {
  DEFAULT_TOOL_RECALL_VISIBILITY_TIMEOUT_SECONDS,
  memoryToolMeta,
  memoryToolProgress,
  REGISTERED_PROFILE_LIST_DESCRIPTION,
  SESSIONLESS_WRITE_NOTE,
} from "./memory-tool-contract.ts";
import type * as MemoryTools from "./memory-tools.ts";
import type { MemoryToolResult, ProfileParams } from "./memory-tools.types.ts";
import { toolErrorMessage } from "./tool-errors.ts";

export type MemoryToolName = keyof typeof memoryToolMeta;

const administrationToolNames = [
  "memory_namespace_list",
  "memory_namespace_get",
  "memory_namespace_create",
  "memory_namespace_delete",
  "memory_profile_list",
  "memory_migrate",
  "memory_profile_delete",
] as const satisfies readonly MemoryToolName[];

/** Tools a bare Workers binding can't serve. */
const accountToolNames = [
  "memory_namespace_list",
  "memory_namespace_get",
  "memory_namespace_create",
  "memory_namespace_delete",
  "memory_profile_list",
] as const satisfies readonly MemoryToolName[];

/** The tools that work inside one profile, all a locked surface keeps. */
export type ProfileMemoryToolName = Exclude<
  MemoryToolName,
  (typeof administrationToolNames)[number]
>;

/** The tools a Workers binding can serve. */
export type BindingMemoryToolName = Exclude<MemoryToolName, (typeof accountToolNames)[number]>;

/** How each surface binds the calls it serves. */
export interface MemoryToolOptions {
  /** Namespace and profile a call gets when it names neither of them. */
  readonly scope?: ProfileParams;
  /** The host's conversation session for a write, read from the call's `host`. */
  readonly writeSession?: (host: unknown) => string | undefined;
  /** Keep every call in `scope`: no scope fields for the model, and no administration tools. */
  readonly locked?: boolean;
  /** Workers binding for `scope`'s namespace, used instead of HTTP. */
  readonly binding?: AgentMemoryNamespaceBinding;
  readonly registry?: CloudflareProfileRegistry;
  /** Lines every written memory ends with, so provenance doesn't depend on the model remembering it. */
  readonly fields?: MemoryFields;
  /** The `owner/repo` a write's `repository` field names, read from the call's `host`. */
  readonly repository?: (host: unknown) => string | undefined;
  /** The call's harness, read from its `host`; one in `fields` wins. */
  readonly harness?: (host: unknown) => string | undefined;
}

/** How far the configured scope reaches into a call: administration, a profile read, or a write. */
type ScopeReach = "none" | "profile" | "write";

interface MemoryToolSpec {
  readonly name: MemoryToolName;
  readonly input: TObject;
  /** Schema of `details`, which Pi hands codemode scripts as data. */
  readonly output?: TObject;
  readonly effect: ToolEffect;
  readonly idempotent?: boolean;
  readonly reach: ScopeReach;
  /** The tool writes `content` verbatim, so the host's and the caller's fields go at its end. */
  readonly stamped?: true;
  /** Reshapes validated arguments into the ones the executor takes. */
  readonly normalize?: (input: object) => object;
  readonly snippet: string;
  readonly guidelines: readonly string[];
  readonly operation: keyof typeof MemoryTools.memoryToolExecutors;
}

let executors: Promise<typeof MemoryTools> | undefined;

/**
 * Load the executors on the first call, so registering the tools stays cheap.
 *
 * @returns {Promise<typeof MemoryTools>} The executor module.
 */
function loadExecutors(): Promise<typeof MemoryTools> {
  executors ??= import("./memory-tools.ts");
  return executors;
}

/** MCP sends a still-waiting note this often while a call can run up to its timeout. */
const PROGRESS_INTERVAL_MS = 30_000;

const administrationTools: ReadonlySet<MemoryToolName> = new Set(administrationToolNames);
const accountTools: ReadonlySet<MemoryToolName> = new Set(accountToolNames);

/**
 * Arguments as a call line shows them, with the default scope filled in where the call left it out.
 *
 * @param name - Tool the arguments belong to.
 * @param args - Arguments the model sent.
 * @param scope - Namespace and profile the host defaults to, if any.
 * @returns {object} The arguments with the scope filled in where the tool takes it.
 */
export function scopedCallArguments(
  name: MemoryToolName,
  args: object,
  scope: ProfileParams | undefined,
): object {
  return administrationTools.has(name) ? args : applyMemoryScope(args, scope);
}

/**
 * Session id for a write from Pi's or OMP's own `ctx`, which the adapters hand over as `host`.
 *
 * @param harness - Harness name the id starts with.
 * @param host - The host context of the call.
 * @returns {string | undefined} The derived session id, or nothing for a host without a session.
 */
export function hostSessionId(harness: string, host: unknown): string | undefined {
  if (typeof host !== "object" || host === null) return undefined;
  const { cwd, sessionManager } = host as { cwd?: unknown; sessionManager?: unknown };
  if (typeof cwd !== "string" || typeof sessionManager !== "object" || sessionManager === null) {
    return undefined;
  }
  const { getSessionId } = sessionManager as { getSessionId?: unknown };
  if (typeof getSessionId !== "function") return undefined;
  const sessionId: unknown = getSessionId.call(sessionManager);
  return typeof sessionId === "string" ? memorySessionId(harness, cwd, sessionId) : undefined;
}

/**
 * Report a long call: one line at the start, then the elapsed share of its timeout every 30 s.
 *
 * @param spec - Tool being called, read for whether it takes `timeoutSeconds`.
 * @param params - Validated arguments, read for `timeoutSeconds`.
 * @param context - Call context whose `progress` the host draws.
 * @returns {() => void} Stops the timer once the call settles.
 */
function startProgress(spec: MemoryToolSpec, params: object, context: ToolCallContext): () => void {
  const { progress } = context;
  const message: string | undefined = (memoryToolProgress as Partial<Record<string, string>>)[
    spec.name
  ];
  if (progress === undefined || message === undefined) return () => undefined;
  const timeoutSeconds: unknown = Object.hasOwn(spec.input.properties, "timeoutSeconds")
    ? ((params as { timeoutSeconds?: unknown }).timeoutSeconds ??
      DEFAULT_TOOL_RECALL_VISIBILITY_TIMEOUT_SECONDS)
    : undefined;
  if (typeof timeoutSeconds !== "number") {
    progress(message);
    return () => undefined;
  }
  const total = timeoutSeconds * 1_000;
  const startedAt = performance.now();
  progress(message, { progress: 0, total });
  const timer = setInterval(() => {
    progress(message, {
      progress: Math.min(Math.round(performance.now() - startedAt), total),
      total,
    });
  }, PROGRESS_INTERVAL_MS);
  return () => clearInterval(timer);
}

/**
 * Refuse half a pair: completing it from the default would land the call in a third profile.
 *
 * @param input - Arguments the core validated.
 * @param scope - The host's default scope.
 * @throws {ToolInputError} When exactly one of the two is present.
 */
function assertWholeScope(input: object, scope: ProfileParams | undefined): void {
  if (scope === undefined || callerMemoryScope(input) !== "half") return;
  throw new ToolInputError([
    `Invalid arguments: pass namespace and profile together, or neither for ${scope.namespace}/${scope.profile}`,
  ]);
}

/**
 * A record calls it `id`. Don't pick a winner when the caller supplied two fields.
 *
 * @param args - Raw `memory_get` arguments from Pi or MCP.
 * @returns {unknown} A lone string `id` renamed to `memoryId`, or the original arguments.
 */
export function prepareMemoryGet(args: unknown): unknown {
  if (
    typeof args !== "object" ||
    args === null ||
    Array.isArray(args) ||
    !("id" in args) ||
    typeof args.id !== "string" ||
    "memoryId" in args ||
    "memoryIds" in args
  ) {
    return args;
  }
  const { id, ...rest } = args;
  return { ...rest, memoryId: id };
}

/**
 * One id list for the executor, whichever of the two fields the call used.
 *
 * @param input - Arguments the core validated.
 * @returns {object} The arguments with `memoryIds` only.
 * @throws {ToolInputError} Unless exactly one of the two is present.
 */
function memoryIdList(input: object): object {
  const { memoryId, ...rest } = input as { memoryId?: string; memoryIds?: readonly string[] };
  if ((memoryId === undefined) === (rest.memoryIds === undefined)) {
    throw new ToolInputError(["Invalid arguments: pass exactly one of memoryIds and memoryId"]);
  }
  return memoryId === undefined ? rest : { ...rest, memoryIds: [memoryId] };
}

/**
 * Keep a binding's calls, copies included, in its own namespace.
 *
 * @param params - Arguments with the default scope filled in.
 * @param namespace - The namespace the binding serves.
 * @throws {ToolInputError} When the call or one of its copies names another namespace.
 */
function assertBindingNamespace(params: object, namespace: string): void {
  const {
    namespace: called,
    copies,
    targetNamespace,
  } = params as {
    namespace?: unknown;
    copies?: unknown;
    targetNamespace?: unknown;
  };
  const copied = Array.isArray(copies)
    ? copies.map((copy: unknown) => (copy as { namespace?: unknown }).namespace)
    : [];
  const target = targetNamespace === undefined ? [] : [targetNamespace];
  if ([called, ...copied, ...target].every((name) => name === namespace)) return;
  throw new ToolInputError([
    `Invalid arguments: the Workers binding serves only namespace ${namespace}, so leave namespace out or pass ${namespace}, in copies and targetNamespace too`,
  ]);
}

/**
 * The executor's arguments, with the scope filled in and checked.
 *
 * @param spec - The tool being called.
 * @param call - Validated arguments and the host context.
 * @param surface - Scope, session and Workers binding of the surface.
 * @returns {object} The arguments as the executor takes them.
 * @throws {ToolInputError} When the call names a scope it can't have.
 */
function scopedParams(
  spec: MemoryToolSpec,
  call: Readonly<{ input: object; host: unknown }>,
  surface: MemoryToolOptions,
): object {
  const { input, host } = call;
  if (spec.reach !== "none") assertWholeScope(input, surface.scope);
  const params =
    spec.reach === "none"
      ? input
      : spec.reach === "profile"
        ? applyMemoryScope(input, surface.scope)
        : applyMemoryWriteScope(input, surface.scope, surface.writeSession?.(host));
  if (surface.binding !== undefined && surface.scope !== undefined) {
    assertBindingNamespace(params, surface.scope.namespace);
  }
  return spec.stamped === true ? withFields(params, host, surface) : params;
}

/**
 * Note a write that got no session.
 *
 * @param result - The executor's result.
 * @param params - The arguments it ran with.
 * @returns {MemoryToolResult} The result, with a closing line when the write had no session.
 */
function withSessionNote(result: MemoryToolResult, params: object): MemoryToolResult {
  const { sessionId } = params as { sessionId?: unknown };
  if (typeof sessionId === "string" && sessionId !== "") return result;
  const [first, ...rest] = result.content;
  if (first === undefined) return result;
  return {
    ...result,
    content: [{ ...first, text: `${first.text}\n${SESSIONLESS_WRITE_NOTE}` }, ...rest],
  };
}

/**
 * Stamp the host's fields, then the caller's, before any copy line or exact read.
 *
 * @param params - Scoped arguments of a tool that writes `content`.
 * @param host - Host context, read for the repository.
 * @param surface - The host's fields and repository lookup.
 * @returns {object} The arguments without `fields`, with the stamped content.
 * @throws {ToolInputError} On a bad caller field or content past the byte cap.
 */
function withFields(params: object, host: unknown, surface: MemoryToolOptions): object {
  const { fields: caller, ...rest } = params as { content: string; fields?: unknown };
  const hostFields = withRepositoryField(
    withHarnessField(surface.fields, surface.harness?.(host)),
    surface.repository?.(host),
  );
  const fields = callMemoryFields(hostFields, caller);
  return fields === undefined
    ? rest
    : { ...rest, content: stampMemoryContent(rest.content, fields) };
}

/**
 * Bind the scope and stream progress. The causes go into the message, the only part hosts show.
 *
 * @param spec - The tool being called.
 * @param call - Validated arguments and the adapter context.
 * @param surface - Scope, session and Workers binding of the surface.
 * @returns {Promise<MemoryToolResult>} The executor's result.
 * @throws {ToolInputError} When the call names a scope it can't have.
 * @throws {Error} The executor's failure with its causes in the message.
 */
async function runMemoryTool(
  spec: MemoryToolSpec,
  call: Readonly<{ input: object; context: ToolCallContext }>,
  surface: MemoryToolOptions,
): Promise<MemoryToolResult> {
  const { input, context } = call;
  const params = scopedParams(
    spec,
    { input: spec.normalize?.(input) ?? input, host: context.host },
    surface,
  );
  const stopProgress = startProgress(spec, params, context);
  let tools: typeof MemoryTools | undefined;
  try {
    tools = await loadExecutors();
    const options: AbortOptions = { signal: context.signal };
    const bound =
      surface.binding === undefined
        ? []
        : [{ binding: surface.binding, registry: surface.registry }];
    const result = await tools.memoryToolExecutors[spec.operation](
      params as never,
      options,
      ...bound,
    );
    return spec.stamped === true ? withSessionNote(result, params) : result;
  } catch (error) {
    const message = toolErrorMessage(error);
    throw new Error(tools ? tools.withCredentialStep(message, error) : message, { cause: error });
  } finally {
    stopProgress();
  }
}

/**
 * The tool table, in the order every surface lists it.
 *
 * @param options - Scope binding of the surface, which decides the schemas the model sees.
 * @returns {readonly MemoryToolSpec[]} One entry per tool.
 */
function memoryToolSpecs(options: MemoryToolOptions): readonly MemoryToolSpec[] {
  const schemas =
    options.locked === true
      ? createLockedMemoryToolSchemas()
      : createOperationalMemoryToolSchemas(options.scope);
  return [
    {
      name: "memory_namespace_list",
      input: namespaceListParameters,
      effect: "read",
      reach: "none",
      snippet: "List available Agent Memory namespaces.",
      guidelines: ["Use cursor to page through results."],
      operation: "listNamespaces",
    },
    {
      name: "memory_namespace_get",
      input: namespaceParameters,
      effect: "read",
      reach: "none",
      snippet: "Get one exact Agent Memory namespace.",
      guidelines: ["Use the exact name; memory_namespace_list shows the existing ones."],
      operation: "getNamespace",
    },
    {
      name: "memory_namespace_create",
      input: namespaceParameters,
      effect: "write",
      reach: "none",
      snippet: "Create an Agent Memory namespace.",
      guidelines: ["Namespace names are lowercase letters, numbers, and internal hyphens."],
      operation: "createNamespace",
    },
    {
      name: "memory_namespace_delete",
      input: namespaceParameters,
      effect: "destructive",
      idempotent: true,
      reach: "none",
      snippet: "Delete one exact Agent Memory namespace.",
      guidelines: ["This is destructive and removes every profile and memory in the namespace."],
      operation: "deleteNamespace",
    },
    {
      name: "memory_profile_list",
      input: profileListParameters,
      effect: "read",
      reach: "none",
      snippet:
        options.registry === undefined
          ? "List the profiles one Agent Memory namespace holds."
          : "List registered profiles in the bound namespace.",
      guidelines: ["Use cursor to page through results."],
      operation: "listProfiles",
    },
    {
      name: "memory_remember",
      input: schemas.rememberParameters,
      effect: "write",
      reach: "write",
      stamped: true,
      snippet: "Store a durable fact or instruction in agent memory.",
      guidelines: ["Use only for information worth retaining across sessions."],
      operation: "remember",
    },
    {
      name: "memory_supersede",
      input: schemas.supersedeParameters,
      effect: "destructive",
      idempotent: false,
      reach: "write",
      stamped: true,
      snippet: "Replace a durable memory without deleting the old record first.",
      guidelines: [
        "Use the old id and the exact recall query that must find the replacement before deletion.",
      ],
      operation: "supersede",
    },
    {
      name: "memory_supersession_resume",
      input: schemas.resumeSupersessionParameters,
      effect: "destructive",
      idempotent: false,
      reach: "profile",
      snippet: "Finish a supersession from the replacement memory already stored.",
      guidelines: [
        "Use both ids from the failed memory_supersede call and the same expected content and query.",
      ],
      operation: "resumeSupersession",
    },
    {
      name: "memory_recall_wait",
      input: schemas.recallVisibilityParameters,
      effect: "read",
      reach: "profile",
      snippet: "Wait until one stored memory can be found through recall.",
      guidelines: ["Pass the exact id returned by memory_remember and the query you will reuse."],
      operation: "waitForRecall",
    },
    {
      name: "memory_ingest",
      input: schemas.ingestParameters,
      effect: "write",
      reach: "write",
      snippet: "Ingest conversation messages into agent memory.",
      guidelines: [
        "Use for conversation history; use memory_remember for one explicit memory.",
        "Ingesting the same messages again runs extraction again and supersedes what it extracted before, so read the ids from memory_list afresh afterwards.",
      ],
      operation: "ingest",
    },
    {
      name: "memory_recall",
      input: schemas.recallParameters,
      effect: "read",
      reach: "profile",
      snippet: "Recall durable context before answering or acting.",
      guidelines: [
        "Use a focused natural-language query.",
        "A candidate marked kind: message is a raw ingested message with its text under the line; no memory record answers its id.",
      ],
      operation: "recall",
    },
    {
      name: "memory_list",
      input: schemas.listParameters,
      output: listOutput,
      effect: "read",
      reach: "profile",
      snippet: "List memories by session or type, oldest first.",
      guidelines: [
        "Pages run from the oldest memory up and cannot be reversed. Use cursor to page forward, sessionId to see one session, memory_recall for recent facts.",
      ],
      operation: "list",
    },
    {
      name: "memory_get",
      input: schemas.getParameters,
      effect: "read",
      reach: "profile",
      normalize: memoryIdList,
      snippet: "Read whole memories by exact id, superseded ones included.",
      guidelines: ["Use exact memory ids returned by another memory tool."],
      operation: "get",
    },
    {
      name: "memory_delete",
      input: schemas.memoryParameters,
      effect: "destructive",
      idempotent: true,
      reach: "profile",
      snippet: "Delete one memory by exact id.",
      guidelines: ["Use an exact memory id returned by another memory tool."],
      operation: "deleteMemory",
    },
    {
      name: "memory_summary",
      input: schemas.summaryParameters,
      effect: "read",
      reach: "profile",
      snippet: "Summarize everything a profile holds when there is no specific question to ask.",
      guidelines: [
        "The summary always covers the whole profile; sessionId only picks the session named on its Current session line. Use memory_list with sessionId to see one session.",
      ],
      operation: "summary",
    },
    {
      name: "memory_session_delete",
      input: schemas.sessionParameters,
      effect: "destructive",
      idempotent: true,
      reach: "profile",
      snippet: "Delete one exact memory session.",
      guidelines: ["This is destructive; use only with an exact session id."],
      operation: "deleteSession",
    },
    {
      name: "memory_migrate",
      input: migrateParameters,
      effect: "destructive",
      idempotent: false,
      reach: "none",
      snippet: "Move or copy every memory of one profile into another profile or namespace.",
      guidelines: [
        "Start with dryRun for the count. After a failure, repeat the same call: records already moved are found and not written twice.",
      ],
      operation: "migrate",
    },
    {
      name: "memory_profile_delete",
      input: profileOnlyParameters,
      effect: "destructive",
      idempotent: true,
      reach: "none",
      snippet: "Delete one exact memory profile.",
      guidelines: ["This is destructive and removes the complete profile."],
      operation: "deleteProfile",
    },
  ];
}

function hasProfileRegistry(options: MemoryToolOptions): boolean {
  const { registry, binding, scope } = options;
  if (registry === undefined) return false;
  if (binding === undefined || registry.namespace !== scope?.namespace) {
    throw new Error("The profile registry must match the Workers binding's namespace");
  }
  return true;
}

/**
 * Every memory tool as one `@agntn/tools` definition, for every surface from MCP to the AI SDK.
 *
 * @param options - Scope and session binding of the surface serving them.
 * @returns {readonly ToolDefinition[]} The definitions the surface can serve, in listing order.
 * @throws {Error} For a missing scope or mismatched registry.
 */
export function createMemoryTools(options: MemoryToolOptions = {}): readonly ToolDefinition[] {
  const locked = options.locked === true;
  if (locked && options.scope === undefined) {
    throw new Error("Locked memory tools need a namespace and profile to lock to");
  }
  const bound = options.binding !== undefined;
  if (bound && options.scope === undefined) {
    throw new Error("Memory tools over a Workers binding need the namespace it serves");
  }
  const registered = hasProfileRegistry(options);
  const specs = memoryToolSpecs(options).filter((spec) => {
    if (locked && spec.reach === "none") return false;
    if (registered && spec.name === "memory_profile_list") return true;
    return !bound || !accountTools.has(spec.name);
  });
  return specs.map((spec) =>
    defineTool({
      name: spec.name,
      title: memoryToolMeta[spec.name].label,
      description:
        registered && spec.name === "memory_profile_list"
          ? REGISTERED_PROFILE_LIST_DESCRIPTION
          : memoryToolMeta[spec.name].description,
      snippet: spec.snippet,
      guidelines: spec.guidelines,
      effect: spec.effect,
      ...(spec.idempotent === undefined ? {} : { idempotent: spec.idempotent }),
      openWorld: true,
      input: spec.input,
      ...(spec.output === undefined ? {} : { output: spec.output }),
      execute: (input: object, context) => runMemoryTool(spec, { input, context }, options),
    }),
  );
}
