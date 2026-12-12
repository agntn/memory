import { registerPiTools, type PiRenderers } from "@agntn/tools/pi";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  createMemoryTools,
  hostSessionId,
  type MemoryToolName,
  scopedCallArguments,
} from "../shared/memory-tool-definitions.ts";
import { hostMemoryFields } from "../shared/memory-fields.ts";
import { hostRepository } from "../shared/memory-project-scope.ts";
import type { RouteHost } from "../shared/memory-ingest-routes.ts";
import { createIngestHooks, type IngestHooks } from "../shared/memory-ingest-hooks.ts";
import { messageText, type TurnContext } from "../shared/memory-ingest-turns.ts";
import { withMemoryJobs } from "../shared/memory-jobs.ts";
import { openBotDatabasePath } from "../shared/memory-openbot.ts";
import {
  configuredExtensionScope,
  configuredIngestTurns,
  configuredPiAgentNamespaceTemplate,
  configuredPiOpenBotChannels,
  configuredProjects,
  memoryConfigPath,
} from "../shared/memory-scope.ts";
import type { ProfileParams } from "../shared/memory-tools.types.ts";
import type { RenderedToolResult, RenderOptions, StatusTheme } from "../shared/tui.ts";
import {
  describeToolCall,
  MEMORY_TOOL_SYMBOLS,
  renderStatusLine,
  renderToolResult,
} from "../shared/tui.ts";
import { memoryToolMeta } from "../shared/memory-tool-contract.ts";
import { createTypedCommands, type TypedCommands } from "./typed-commands.ts";

/** The four arguments Pi hands a result renderer. */
type PiResultArguments = readonly [
  result: RenderedToolResult,
  options: RenderOptions,
  theme: StatusTheme,
  context?: Readonly<{ isError?: boolean }>,
];

/*
 * Render a finished call.
 *
 * Pi orders the renderer arguments `(result, options, theme, context)` and
 * reports a failure in the context. Its result object never carries the flag.
 */
function resultLine(...[result, options, theme, context]: PiResultArguments) {
  return new Text(
    renderToolResult({ result, isError: context?.isError ?? false, options }, theme),
    0,
    0,
  );
}

/**
 * Pi calls the call renderer with `(args, theme, context)`. Unscoped calls show the default.
 *
 * @param name - Tool the renderers draw.
 * @param scope - Namespace and profile the host defaults to, if any.
 * @returns {PiRenderers} Call and result renderers for the tool.
 */
function renderers(
  name: MemoryToolName | "memory_job_status",
  scope: ProfileParams | undefined,
): PiRenderers {
  const job = name === "memory_job_status";
  return {
    renderCall: (args: unknown, theme: StatusTheme, context?: RenderOptions) =>
      new Text(
        renderStatusLine(
          describeToolCall(
            job ? "Memory job" : memoryToolMeta[name].label,
            job ? args : scopedCallArguments(name, args as object, scope),
            { state: context, symbol: job ? undefined : MEMORY_TOOL_SYMBOLS[name] },
          ),
          theme,
        ),
        0,
        0,
      ),
    renderResult: resultLine,
  };
}

/**
 * Moves a lone string `id` into the `memoryIds` list `memory_get` takes.
 *
 * @param args - Raw model arguments.
 * @returns {unknown} The repaired call, or `args` untouched.
 */
function singleIdAsList(args: unknown): unknown {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
  const { id, ...rest } = args as Record<string, unknown>;
  if (typeof id !== "string" || Object.hasOwn(rest, "memoryIds")) return args;
  return { ...rest, memoryIds: [id] };
}

/**
 * Session and warning channel of the conversation behind a Pi event.
 *
 * @param ctx - Pi's context for the event.
 * @returns {TurnContext} What the turn ingest needs from it.
 */
function turnContext(ctx: ExtensionContext): TurnContext {
  return {
    sessionId: hostSessionId("pi", ctx),
    warn: (message) => {
      ctx.ui.notify(message, "warning");
    },
  };
}

/**
 * What the router reads from a Pi event's context.
 *
 * @param ctx - Pi's context for the event.
 * @returns {RouteHost} The working directory, session file, prompt and warning channel.
 */
function routeHost(ctx: ExtensionContext): RouteHost {
  return {
    cwd: ctx.cwd,
    sessionFile: () => ctx.sessionManager.getSessionFile(),
    systemPrompt: () => ctx.getSystemPrompt(),
    warn: turnContext(ctx).warn,
  };
}

/**
 * A user message Pi expanded from a template or skill, put back as the command typed.
 *
 * @param message - The message Pi finished.
 * @param commands - Commands typed and not yet seen expanded.
 * @returns {unknown} The message, its text swapped when a command fits.
 */
function asTyped(message: unknown, commands: TypedCommands): unknown {
  if (typeof message !== "object" || message === null) return message;
  const { role, content } = message as { role?: unknown; content?: unknown };
  if (role !== "user") return message;
  const text = messageText(content);
  const typed = commands.original(text);
  return typed === text ? message : { ...message, content: typed };
}

/**
 * Feed the conversation to `memory_ingest` every few turns and once more on shutdown.
 *
 * @param pi - Pi's extension API.
 * @param hooks - The background ingest of this session.
 */
function ingestEveryTurns(pi: ExtensionAPI, hooks: IngestHooks): void {
  pi.on("session_start", (_event, ctx) => {
    hooks.sessionStart(ctx.cwd);
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    const content = await hooks.runNotice(routeHost(ctx));
    if (content === undefined) return undefined;
    return { message: { customType: "agntn-memory", content, display: true } };
  });
  pi.on("tool_result", (event) => {
    hooks.toolResult(event);
  });
  const commands = createTypedCommands();
  pi.on("input", (event) => {
    commands.typed(event.text, pi.getCommands());
  });
  pi.on("message_end", (event, ctx) =>
    hooks.message(asTyped(event.message, commands), routeHost(ctx)),
  );
  pi.on("turn_end", (_event, ctx) => {
    hooks.turn(turnContext(ctx));
  });
  pi.on("session_shutdown", (_event, ctx) => hooks.shutdown(turnContext(ctx)));
}

export default function memoryExtension(pi: ExtensionAPI) {
  const scope = configuredExtensionScope();
  const openBotDatabase = openBotDatabasePath();
  const fields = hostMemoryFields(
    openBotDatabase === undefined ? "pi" : { harness: "pi", app: "openbot" },
  );
  const every = configuredIngestTurns();
  if (every !== undefined) {
    const routes = {
      ...(scope === undefined ? {} : { fallback: scope }),
      ...(openBotDatabase === undefined ? {} : { openBotDatabase }),
      openBotChannels: configuredPiOpenBotChannels(),
      projects: configuredProjects(),
      agentNamespace: configuredPiAgentNamespaceTemplate(),
    };
    ingestEveryTurns(pi, createIngestHooks({ routes, every, configPath: memoryConfigPath() }));
  }
  const shared = createMemoryTools({
    scope,
    fields,
    repository: hostRepository,
    writeSession: (host) => hostSessionId("pi", host),
  });
  const tools = withMemoryJobs(shared, "pi");
  registerPiTools(pi, tools, {
    prepareArguments: { memory_get: singleIdAsList },
    renderers: Object.fromEntries(
      tools.map(({ name }) => [
        name,
        renderers(name as MemoryToolName | "memory_job_status", scope),
      ]),
    ),
  });
}
