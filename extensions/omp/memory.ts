import { registerOmpTools, type OmpRenderers } from "@agntn/tools/omp";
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
  wrapCells,
} from "../shared/tui.ts";
import { memoryToolMeta } from "../shared/memory-tool-contract.ts";
import { createTypedCommands } from "./typed-commands.ts";

/**
 * Wraps one line, keeping its leading indent on every row.
 *
 * @param line - One drawn line.
 * @param width - Cells the host gives it.
 * @returns {string[]} The rows.
 */
function indentedRows(line: string, width: number): string[] {
  const room = Math.max(1, Math.floor(width));
  const indent = /^ */u.exec(line)?.[0] ?? "";
  if (indent.length >= room) return wrapCells(line.trimStart(), room);
  return wrapCells(line.slice(indent.length), room - indent.length).map((row) => indent + row);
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
function renderers(name: MemoryToolName, scope: ProfileParams | undefined): OmpRenderers {
  return {
    renderCall: (args: unknown, options: RenderOptions, theme: StatusTheme) =>
      rows(
        renderStatusLine(
          describeToolCall(
            memoryToolMeta[name].label,
            scopedCallArguments(name, args as object, scope),
            { state: options, symbol: MEMORY_TOOL_SYMBOLS[name] },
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

/**
 * Feed the main session's conversation to `memory_ingest` every few turns and on shutdown.
 *
 * @param omp - OMP's extension API.
 * @param hooks - The background ingest of this session.
 */
function ingestEveryTurns(omp: ExtensionAPI, hooks: IngestHooks): void {
  omp.on("session_start", (_event, ctx) => {
    if (!isSubagent(ctx)) hooks.sessionStart(ctx.cwd);
  });
  omp.on("before_agent_start", async (_event, ctx) => {
    if (isSubagent(ctx)) return undefined;
    const content = await hooks.runNotice(routeHost(ctx));
    if (content === undefined) return undefined;
    return { message: { customType: "agntn-memory", content, display: true } };
  });
  omp.on("tool_result", (event) => {
    hooks.toolResult(event);
  });
  const commands = createTypedCommands();
  omp.on("input", (event, ctx) => {
    commands.typed(event.text, ctx.isIdle());
  });
  omp.on("message_end", async (event, ctx) => {
    const message = isSubagent(ctx) ? undefined : commands.written(event.message);
    if (message !== undefined) await hooks.message(message, routeHost(ctx));
  });
  omp.on("turn_end", (_event, ctx) => {
    if (!isSubagent(ctx)) hooks.turn(turnContext(ctx));
  });
  omp.on("session_shutdown", async (_event, ctx) => {
    if (!isSubagent(ctx)) await hooks.shutdown(turnContext(ctx));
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
    ingestEveryTurns(omp, createIngestHooks({ routes, every, configPath: memoryConfigPath() }));
  }
  const tools = createMemoryTools({
    scope,
    fields: hostMemoryFields("omp"),
    repository: hostRepository,
    writeSession: (host) => hostSessionId("omp", host),
  });
  registerOmpTools(omp, tools, {
    renderers: Object.fromEntries(
      tools.map((tool) => [tool.name, renderers(tool.name as MemoryToolName, scope)]),
    ),
  });
}
