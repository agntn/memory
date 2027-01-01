import type { ToolDefinition } from "@agntn/tools";
import { hostMemoryFields } from "../extensions/shared/memory-fields.ts";
import { projectDirectory, projectRepository } from "../extensions/shared/memory-project-scope.ts";
import {
  createMemoryTools as createDefinitions,
  prepareMemoryGet,
} from "../extensions/shared/memory-tool-definitions.ts";
import {
  claudeCodeMemorySessionId,
  configuredMemoryScope,
  detectedMemoryHarness,
  grokMemorySessionId,
  mcpClientSession,
  memorySessionId,
  validateMemoryScope,
} from "../extensions/shared/memory-scope.ts";
import { type AnyMemoryToolScopeOptions, memoryToolOptions } from "./tool-options.ts";

export type {
  BindingMemoryToolName,
  MemoryToolName,
  ProfileMemoryToolName,
} from "../extensions/shared/memory-tool-definitions.ts";

/** The same scope, lock, fields and Workers binding as the AI SDK and HTTP tools. */
export type MemoryToolOptions = AnyMemoryToolScopeOptions;

/**
 * Build native definitions with the app's defaults, ignoring scope variables in the environment.
 *
 * @param options - Scope, session, fields, lock and binding from the app.
 * @returns {readonly ToolDefinition[]} Tools the app can serve, in listing order.
 * @throws {Error} When an option can't bind the tools.
 */
export function createMemoryTools(options: MemoryToolOptions = {}): readonly ToolDefinition[] {
  return createDefinitions(memoryToolOptions(options, "native"));
}

/** Defaults for one MCP client. */
export interface McpServerOptions {
  /** Directory whose git remote names `repository`. Leave it out on a shared host. */
  readonly cwd?: string;
  /** Set both names to override the process defaults. */
  readonly namespace?: string;
  /** Calls can still name another profile and namespace. */
  readonly profile?: string;
}

/**
 * Session key from the call's `_meta`, keyed on the git root, or `/` on a shared host.
 *
 * @param host - The call's `McpHost`.
 * @param cwd - Directory the server runs in, if it has one.
 * @returns {string | undefined} Nothing for a client that sends no session.
 */
function clientSessionId(host: unknown, cwd: string | undefined): string | undefined {
  const session = mcpClientSession(host);
  if (session === undefined) return undefined;
  const project = cwd === undefined ? "/" : projectDirectory(cwd);
  return memorySessionId(session.harness, project, session.conversationId);
}

/** Pass to the MCP server as `prepareArguments` so `memory_get` accepts a lone `id`. */
export const memoryMcpPrepareArguments = Object.freeze({ memory_get: prepareMemoryGet });

/**
 * Build tools for one MCP client. Claude Code and Codex would show `structuredContent`
 * instead of the text if the tools advertised output schemas.
 *
 * @param options - The client's directory and default scope.
 * @returns {readonly ToolDefinition[]} Tools that read session metadata from the MCP host.
 * @throws {Error} For an incomplete or invalid scope or malformed fields.
 */
export function createMemoryMcpTools(options: McpServerOptions = {}): readonly ToolDefinition[] {
  const { cwd, namespace, profile } = options;
  const scope =
    namespace === undefined && profile === undefined
      ? configuredMemoryScope()
      : validateMemoryScope(namespace, profile, "Memory MCP server options");
  return createDefinitions({
    scope,
    fields: hostMemoryFields(detectedMemoryHarness()),
    ...(cwd === undefined ? {} : { repository: () => projectRepository(cwd) }),
    harness: (host) => mcpClientSession(host)?.harness,
    writeSession: (host) =>
      claudeCodeMemorySessionId() ?? grokMemorySessionId() ?? clientSessionId(host, cwd),
  }).map(({ output: _output, ...tool }) => tool);
}
