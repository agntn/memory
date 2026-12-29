import { registerOmpTools, terminalRows, type OmpRenderers } from "@agntn/tools/omp";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  createMemoryTools,
  hostSessionId,
  type MemoryToolName,
  scopedCallArguments,
} from "../shared/memory-tool-definitions.ts";
import { hostMemoryFields } from "../shared/memory-fields.ts";
import { createIngestHooks, type IngestHooks } from "../shared/memory-ingest-hooks.ts";
import type { RouteHost } from "../shared/memory-ingest-routes.ts";
import type { TurnContext } from "../shared/memory-ingest-turns.ts";
import { withMemoryJobs } from "../shared/memory-jobs.ts";
import { hostRepository } from "../shared/memory-project-scope.ts";
import {
  configuredExtensionScope,
  configuredIngestTurns,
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

/**
 * Wraps one line, keeping its leading indent on every row.
 *
 * @param line - One drawn line.
 * @param width - Cells the host gives it.
 * @returns {readonly string[]} The rows.
 */
function indentedRows(line: string, width: number): readonly string[] {
  const room = Math.max(1, Math.floor(width));
  const indent = /^ */u.exec(line)?.[0] ?? "";
  if (!indent) return terminalRows(line).render(room);
  if (indent.length >= room) return terminalRows(line.trimStart()).render(room);
  return terminalRows(line.slice(indent.length))
    .render(room - indent.length)
    .map((row) => indent + row);
}

/**
 * Plain rows, since OMP 19.2 took `Text` away.
 *
 * @param text - What to draw, line breaks included.
 * @returns {{ render: (width: number) => string[] }} Rows wrapped once per width.
 */
function rows(text: string): { render: (width: number) => string[] } {
  let drawn = { width: Number.NaN, lines: [] as string[] };
  return {
    render(width: number) {
      if (drawn.width !== width) {
        drawn = { width, lines: text.split("\n").flatMap((line) => indentedRows(line, width)) };
      }
      return drawn.lines;
    },
  };
}

/* OMP keeps the failure flag in the result object it hands the renderer. */
function resultLine(result: RenderedToolResult, options: RenderOptions, theme: StatusTheme) {
  return rows(renderToolResult({ result, isError: result.isError ?? false, options }, theme));
}

/**
 * OMP calls the call renderer with `(args, options, theme)`. Unscoped calls show the default.
 *
 * @param name - Tool the renderers draw.
 * @param scope - Namespace and profile the host defaults to, if any.
 * @returns {OmpRenderers} Call and result renderers for the tool.
 */
function renderers(
  name: MemoryToolName | "memory_job_status",
  scope: ProfileParams | undefined,
): OmpRenderers {
  const job = name === "memory_job_status";
  return {
    renderCall: (args: unknown, options: RenderOptions, theme: StatusTheme) =>
      rows(
        renderStatusLine(
          describeToolCall(
            job ? "Memory job" : memoryToolMeta[name].label,
            job ? args : scopedCallArguments(name, args as object, scope),
            { state: options, symbol: job ? undefined : MEMORY_TOOL_SYMBOLS[name] },
          ),
          theme,
        ),
      ),
    renderResult: resultLine,
  };
}

/**
 * Session and warning channel of the conversation behind an OMP event.
 *
 * @param ctx - OMP's context for the event.
 * @returns {TurnContext} What the turn ingest needs from it.
 */
function turnContext(ctx: ExtensionContext): TurnContext {
  return {
    sessionId: hostSessionId("omp", ctx),
    warn: (message) => {
      ctx.ui.notify(message, "warning");
    },
  };
}

/**
 * What the router reads from an OMP event's context; OMP keeps the system prompt in parts.
 *
 * @param ctx - OMP's context for the event.
 * @returns {RouteHost} The working directory, session file, prompt and warning channel.
 */
function routeHost(ctx: ExtensionContext): RouteHost {
  return {
    cwd: ctx.cwd,
    sessionFile: () => ctx.sessionManager.getSessionFile(),
    systemPrompt: () => ctx.getSystemPrompt().join("\n\n"),
    warn: turnContext(ctx).warn,
  };
}

/**
 * Whether the event comes from a subagent; OMP without `ctx.agent` counts as the main session.
 *
 * @param ctx - OMP's context for the event.
 * @returns {boolean} True inside a task, eval or `/tan` subagent.
 */
function isSubagent(ctx: ExtensionContext): boolean {
  return ctx.agent?.kind === "sub";
}

/** One OMP session's ingest: its buffer and router, its typed commands and its own session ID. */
interface SessionIngest {
  readonly hooks: IngestHooks;
  readonly commands: TypedCommands;
  readonly context: TurnContext;
}

/** Each session's ingest by ID, since `/new` and resume keep the runner and change the ID. */
interface SessionIngests {
  /** The ingest of the session an event belongs to. */
  readonly of: (ctx: ExtensionContext) => SessionIngest;
  /** Send what other sessions still hold, each under its own ID, and drop them. */
  readonly flushOthers: (ctx: ExtensionContext) => Promise<void>;
  /** Send what every session still holds. */
  readonly flushAll: () => Promise<void>;
}

/**
 * Keep each session's buffer apart, so a switch never sends old messages under the new ID.
 *
 * @param create - Builds the background ingest of one session.
 * @returns {SessionIngests} The sessions by ID.
 */
function createSessionIngests(create: () => IngestHooks): SessionIngests {
  const sessions = new Map<string | undefined, SessionIngest>();
  const flush = async (keys: readonly (string | undefined)[]) => {
    for (const key of keys) {
      const session = sessions.get(key)!;
      sessions.delete(key);
      await session.hooks.shutdown(session.context);
    }
  };
  return {
    of(ctx) {
      const context = turnContext(ctx);
      const known = sessions.get(context.sessionId);
      if (known !== undefined) return known;
      const session = { hooks: create(), commands: createTypedCommands(), context };
      sessions.set(context.sessionId, session);
      return session;
    },
    flushOthers: (ctx) => {
      const current = hostSessionId("omp", ctx);
      return flush([...sessions.keys()].filter((key) => key !== current));
    },
    flushAll: () => flush([...sessions.keys()]),
  };
}

/**
 * Feed the main session's conversation to `memory_ingest` every few turns and on shutdown.
 *
 * @param omp - OMP's extension API.
 * @param sessions - The background ingest of each session.
 */
function ingestEveryTurns(omp: ExtensionAPI, sessions: SessionIngests): void {
  omp.on("session_start", (_event, ctx) => {
    if (!isSubagent(ctx)) sessions.of(ctx).hooks.sessionStart(ctx.cwd);
  });
  omp.on("session_switch", async (_event, ctx) => {
    if (isSubagent(ctx)) return;
    await sessions.flushOthers(ctx);
    sessions.of(ctx).hooks.sessionStart(ctx.cwd);
  });
  omp.on("before_agent_start", async (_event, ctx) => {
    if (isSubagent(ctx)) return undefined;
    const content = await sessions.of(ctx).hooks.runNotice(routeHost(ctx));
    if (content === undefined) return undefined;
    return { message: { customType: "agntn-memory", content, display: true } };
  });
  omp.on("tool_result", (event, ctx) => {
    if (!isSubagent(ctx)) sessions.of(ctx).hooks.toolResult(event);
  });
  omp.on("input", (event, ctx) => {
    if (!isSubagent(ctx)) sessions.of(ctx).commands.typed(event.text, ctx.isIdle());
  });
  omp.on("message_end", async (event, ctx) => {
    if (isSubagent(ctx)) return;
    const { commands, hooks } = sessions.of(ctx);
    const message = commands.written(event.message);
    if (message !== undefined) await hooks.message(message, routeHost(ctx));
  });
  omp.on("turn_end", (_event, ctx) => {
    if (isSubagent(ctx)) return;
    const { hooks, context } = sessions.of(ctx);
    hooks.turn(context);
  });
  omp.on("session_shutdown", async (_event, ctx) => {
    if (!isSubagent(ctx)) await sessions.flushAll();
  });
}

export default function memoryExtension(omp: ExtensionAPI) {
  omp.setLabel("Memory");
  const scope = configuredExtensionScope();
  const every = configuredIngestTurns();
  if (every !== undefined) {
    const routes = {
      ...(scope === undefined ? {} : { fallback: scope }),
      projects: configuredProjects(),
    };
    const create = () => createIngestHooks({ routes, every, configPath: memoryConfigPath() });
    ingestEveryTurns(omp, createSessionIngests(create));
  }
  const shared = createMemoryTools({
    scope,
    fields: hostMemoryFields("omp"),
    repository: hostRepository,
    writeSession: (host) => hostSessionId("omp", host),
  });
  const tools = withMemoryJobs(shared, "omp");
  registerOmpTools(omp, tools, {
    renderers: Object.fromEntries(
      tools.map(({ name }) => [
        name,
        renderers(name as MemoryToolName | "memory_job_status", scope),
      ]),
    ),
  });
}
