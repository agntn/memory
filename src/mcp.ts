import { createMcpServer as createToolServer } from "@agntn/tools/mcp";
import type { Server } from "@modelcontextprotocol/server";
import { hostMemoryFields } from "../extensions/shared/memory-fields.ts";
import { projectDirectory, projectRepository } from "../extensions/shared/memory-project-scope.ts";
import { createMemoryTools } from "../extensions/shared/memory-tool-definitions.ts";
import {
  claudeCodeMemorySessionId,
  configuredMemoryScope,
  detectedMemoryHarness,
  grokMemorySessionId,
  mcpClientSession,
  memorySessionId,
} from "../extensions/shared/memory-scope.ts";
import { version } from "./version.ts";

/** How one MCP server binds the place it runs in. */
export interface McpServerOptions {
  /** Directory whose git remote names `repository`. Leave it out on a shared host. */
  readonly cwd?: string;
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

/**
 * The MCP server over the memory tools, scoped by env, tagging writes with the client's session.
 * Minus `output`: Claude Code and Codex would show `structuredContent` instead of the text.
 *
 * @param options - The working directory of the harness that started the server, if it has one.
 * @returns {Server} An unconnected MCP server; the caller owns its transport and lifecycle.
 * @throws {Error} When the scope variables are half set or invalid, or the fields variable is malformed.
 */
export function createMcpServer(options: McpServerOptions = {}): Server {
  const { cwd } = options;
  return createToolServer(
    { name: "memory", version },
    createMemoryTools({
      scope: configuredMemoryScope(),
      fields: hostMemoryFields(detectedMemoryHarness()),
      ...(cwd === undefined ? {} : { repository: () => projectRepository(cwd) }),
      harness: (host) => mcpClientSession(host)?.harness,
      writeSession: (host) =>
        claudeCodeMemorySessionId() ?? grokMemorySessionId() ?? clientSessionId(host, cwd),
    }).map(({ output: _output, ...tool }) => tool),
  );
}
