import { createMcpServer as createToolServer } from "@agntn/tools/mcp";
import type { Server } from "@modelcontextprotocol/server";
import { createMemoryMcpTools, type McpServerOptions, memoryMcpPrepareArguments } from "./tools.ts";
import { version } from "./version.ts";

export type { McpServerOptions } from "./tools.ts";

/**
 * Create a separate server for each client's tool schemas.
 *
 * @param options - The client's directory and default scope.
 * @returns {Server} An unconnected MCP server; the caller owns its transport and lifecycle.
 * @throws {Error} For an incomplete or invalid scope or malformed fields.
 */
export function createMcpServer(options: McpServerOptions = {}): Server {
  return createToolServer({ name: "memory", version }, createMemoryMcpTools(options), {
    prepareArguments: memoryMcpPrepareArguments,
  });
}
