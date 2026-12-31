/** Vercel AI SDK tool surface over the shared memory tool definitions. */

import { toAiTools } from "@agntn/tools/ai";
import type { Tool } from "ai";
import {
  type BindingMemoryToolName,
  createMemoryTools,
  type MemoryToolName,
  type ProfileMemoryToolName,
} from "../extensions/shared/memory-tool-definitions.ts";
import {
  type BoundMemoryToolScopeOptions,
  type LockedMemoryToolScopeOptions,
  memoryToolOptions,
  type MemoryToolScopeOptions,
} from "./tool-options.ts";

export type {
  BindingMemoryToolName,
  MemoryToolName,
  ProfileMemoryToolName,
} from "../extensions/shared/memory-tool-definitions.ts";

/** Where the tools land. The app names it, and no scope variable in the env gets a vote. */
export type MemoryAiToolOptions = MemoryToolScopeOptions;

/** Tools inside a Worker, over its Memory binding. No API token to babysit. */
export type BoundMemoryAiToolOptions = BoundMemoryToolScopeOptions;

/** One profile and nothing else, for an app that serves many users from one account. */
export type LockedMemoryAiToolOptions = LockedMemoryToolScopeOptions;

/**
 * The profile tools for the AI SDK, locked to the app's namespace and profile.
 *
 * @param options - Namespace, profile and write session the tools never leave.
 * @returns {Record<ProfileMemoryToolName, Tool>} The AI SDK tools, in listing order.
 * @throws {Error} When the pair is incomplete, a name is invalid, or the session id is unusable.
 */
export function createMemoryAiTools(
  options: LockedMemoryAiToolOptions,
): Record<ProfileMemoryToolName, Tool>;
/**
 * The binding's tools plus the profiles its registry knows.
 * @param options - An unlocked binding with a registry.
 * @returns {Record<BindingMemoryToolName | "memory_profile_list", Tool>} The AI SDK tools.
 */
export function createMemoryAiTools(
  options: BoundMemoryAiToolOptions & Required<Pick<BoundMemoryAiToolOptions, "registry">>,
): Record<BindingMemoryToolName | "memory_profile_list", Tool>;
/**
 * The memory tools a Workers binding can serve, kept in its namespace.
 *
 * @param options - Binding, namespace, profile and write session from the app.
 * @returns {Record<BindingMemoryToolName, Tool>} The AI SDK tools, in listing order.
 * @throws {Error} When the binding, the pair or the session id is unusable.
 */
export function createMemoryAiTools(
  options: BoundMemoryAiToolOptions,
): Record<BindingMemoryToolName, Tool>;
/**
 * Every memory tool for the AI SDK, keyed by the name MCP, Pi and OMP use for it.
 *
 * @param options - Namespace, profile and write session the app binds the tools to.
 * @returns {Record<MemoryToolName, Tool>} The AI SDK tools, in listing order.
 * @throws {Error} When the pair is half set, a name is invalid, or the session id is unusable.
 */
export function createMemoryAiTools(options?: MemoryAiToolOptions): Record<MemoryToolName, Tool>;
/**
 * Build the AI SDK tools for either form.
 *
 * @param options - The app's binding, locked or not.
 * @returns {Partial<Record<MemoryToolName, Tool>>} The AI SDK tools, in listing order.
 * @throws {Error} When the options can't bind the tools as written.
 */
export function createMemoryAiTools(
  options: MemoryAiToolOptions | LockedMemoryAiToolOptions | BoundMemoryAiToolOptions = {},
): Partial<Record<MemoryToolName, Tool>> {
  return toAiTools(createMemoryTools(memoryToolOptions(options, "AI"))) as Partial<
    Record<MemoryToolName, Tool>
  >;
}
