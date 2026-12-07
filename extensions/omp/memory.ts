import { registerOmpTools, type OmpRenderers } from "@agntn/tools/omp";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
  createMemoryTools,
  hostSessionId,
  type MemoryToolName,
  scopedCallArguments,
} from "../shared/memory-tool-definitions.ts";
import { hostMemoryFields } from "../shared/memory-fields.ts";
import { hostRepository } from "../shared/memory-project-scope.ts";
import { configuredMemoryScope } from "../shared/memory-scope.ts";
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

export default function memoryExtension(omp: ExtensionAPI) {
  omp.setLabel("Memory");
  const scope = configuredMemoryScope();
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
