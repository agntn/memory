/** Memory tools over plain HTTP: `GET /` lists them, `POST /<tool name>` calls one. */

import {
  createHttpHandler as createToolHandler,
  type HttpHandler,
  type HttpHandlerOptions,
} from "@agntn/tools/http";
import { createMemoryTools } from "../extensions/shared/memory-tool-definitions.ts";
import { type AnyMemoryToolScopeOptions, memoryToolOptions } from "./tool-options.ts";
import { version } from "./version.ts";

export type { HttpHandler } from "@agntn/tools/http";

/** The scope, lock and binding of the AI SDK tools, plus what the handler serves and where. */
export type MemoryHttpHandlerOptions = AnyMemoryToolScopeOptions & HttpHandlerOptions;

/**
 * A Fetch handler over the memory tools. Reads only, unless `effects` says otherwise.
 *
 * @param options - Scope, lock, binding, served effects and mount path.
 * @returns {HttpHandler} The handler; the host owns auth and the server.
 * @throws {Error} When an option can't bind the tools or configure the handler.
 */
export function createHttpHandler(options: MemoryHttpHandlerOptions = {}): HttpHandler {
  const { effects, base, maxRequestBodySize, ...scope } = options;
  return createToolHandler(
    { name: "memory", version },
    createMemoryTools(memoryToolOptions(scope, "HTTP")),
    { effects, base, maxRequestBodySize },
  );
}
