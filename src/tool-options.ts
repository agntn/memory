/** The options an app binds memory tools with, shared by the AI SDK and HTTP surfaces. */

import type { MemoryToolOptions } from "../extensions/shared/memory-tool-definitions.ts";
import type { ProfileParams } from "../extensions/shared/memory-tools.types.ts";
import { parseMemoryFields } from "../extensions/shared/memory-fields.ts";
import { validateMemoryScope } from "../extensions/shared/memory-scope.ts";
import { MAX_TOOL_SESSION_ID_CHARACTERS } from "../extensions/shared/memory-tool-contract.ts";
import type { AgentMemoryNamespaceBinding } from "./providers/cloudflare.ts";
import type { CloudflareProfileRegistry } from "./providers/cloudflare-registry.ts";

/** The surface an error names. */
export type MemoryToolSurface = "AI" | "HTTP";

/** Where the tools land. The app names it, and no scope variable in the env gets a vote. */
export interface MemoryToolScopeOptions {
  /** Namespace for a call that names neither namespace nor profile. Set it with `profile`. */
  readonly namespace?: string;
  /** Profile for a call that names neither namespace nor profile. Set it with `namespace`. */
  readonly profile?: string;
  /** Session for a write that names none. Bound to a profile, the model can't name one. */
  readonly sessionId?: string;
  /** `key: value` lines every written memory ends with. Keys are lowercase, values one line. */
  readonly fields?: Readonly<Record<string, string>>;
  /** Leave it out, or use {@link LockedMemoryToolScopeOptions} to lock the tools to the profile. */
  readonly locked?: false;
  /** Leave it out, or use {@link BoundMemoryToolScopeOptions} for a Workers binding. */
  readonly binding?: undefined;
}

/** Tools inside a Worker, over its Memory binding. No API token to babysit. */
export interface BoundMemoryToolScopeOptions extends Omit<
  MemoryToolScopeOptions,
  "namespace" | "profile" | "binding"
> {
  /** The namespace the binding serves. Calls can't leave it. */
  readonly namespace: string;
  readonly profile: string;
  /** The Memory binding from `env`. */
  readonly binding: AgentMemoryNamespaceBinding;
  readonly registry?: CloudflareProfileRegistry;
}

/** One profile and nothing else, for an app that serves many users from one account. */
export interface LockedMemoryToolScopeOptions extends Omit<
  MemoryToolScopeOptions,
  "locked" | "binding"
> {
  readonly namespace: string;
  readonly profile: string;
  /** No call can name another scope, and the namespace and profile tools are gone. */
  readonly locked: true;
  /** The Memory binding from `env`, instead of HTTP and a token. */
  readonly binding?: AgentMemoryNamespaceBinding;
  /** Writes still register the profile. Locked tools can't list it. */
  readonly registry?: CloudflareProfileRegistry;
}

/** Any of the three forms. */
export type AnyMemoryToolScopeOptions =
  | MemoryToolScopeOptions
  | LockedMemoryToolScopeOptions
  | BoundMemoryToolScopeOptions;

/**
 * Refuse a session id the service would drop or the write schema would never accept.
 *
 * @param sessionId - Session id the app passed.
 * @returns {string} The id, unchanged.
 * @throws {Error} When the id is blank or longer than a write accepts.
 */
function validateSessionId(sessionId: string): string {
  if (sessionId.trim() === "" || sessionId.length > MAX_TOOL_SESSION_ID_CHARACTERS) {
    throw new Error(
      `Memory session ID must be non-blank and at most ${MAX_TOOL_SESSION_ID_CHARACTERS} characters`,
    );
  }
  return sessionId;
}

/**
 * Read `locked` strictly: a plain JS caller passing `"true"` must not get unlocked tools.
 *
 * @param locked - The option as the app passed it.
 * @param surface - Surface named in the error.
 * @returns {boolean} Whether the tools are locked.
 * @throws {TypeError} When the option is neither boolean nor left out.
 */
function lockedOption(locked: unknown, surface: MemoryToolSurface): boolean {
  if (locked === undefined) return false;
  if (typeof locked !== "boolean") {
    throw new TypeError(`Memory ${surface} tool option locked must be a boolean`);
  }
  return locked;
}

/**
 * Check the binding now, not on the model's first call.
 *
 * @param binding - The option as the app passed it.
 * @param surface - Surface named in the error.
 * @returns {AgentMemoryNamespaceBinding | undefined} The binding, or nothing for HTTP.
 * @throws {TypeError} When it has no `getProfile` or `deleteProfile` to call.
 */
function bindingOption(
  binding: unknown,
  surface: MemoryToolSurface,
): AgentMemoryNamespaceBinding | undefined {
  if (binding === undefined) return undefined;
  const { getProfile, deleteProfile } = (binding ?? {}) as Record<string, unknown>;
  if (typeof getProfile !== "function" || typeof deleteProfile !== "function") {
    throw new TypeError(`Memory ${surface} tool option binding must be a Workers Memory binding`);
  }
  return binding as AgentMemoryNamespaceBinding;
}

/** How the scope gets checked: the lock, the binding and the surface named in errors. */
interface ScopeCheck {
  readonly locked: boolean;
  readonly bound: boolean;
  readonly surface: MemoryToolSurface;
}

/**
 * The scope to bind. Locked and bound sets can't leave it to the model.
 *
 * @param options - Namespace and profile from the app.
 * @param check - Lock, binding and surface.
 * @returns {ProfileParams | undefined} The checked pair, or nothing for unbound tools.
 * @throws {Error} When the pair is half set, missing when required, or a name is invalid.
 */
function memoryToolScope(
  options: Readonly<Pick<MemoryToolScopeOptions, "namespace" | "profile">>,
  check: ScopeCheck,
): ProfileParams | undefined {
  const { namespace, profile } = options;
  const { locked, bound, surface } = check;
  if (!locked && !bound && namespace === undefined && profile === undefined) return undefined;
  return validateMemoryScope(
    namespace,
    profile,
    locked ? `Locked memory ${surface} tool options` : `Memory ${surface} tool options`,
  );
}

/**
 * Turn the app's options into the binding the shared definitions take, checked up front.
 *
 * @param options - Namespace, profile, write session, fields, lock and binding from the app.
 * @param surface - Surface named in the errors.
 * @returns {MemoryToolOptions} The scope, write session, fields, lock and binding for every tool.
 * @throws {Error} When an option can't bind the tools.
 */
export function memoryToolOptions(
  options: AnyMemoryToolScopeOptions,
  surface: MemoryToolSurface,
): MemoryToolOptions {
  const locked = lockedOption(options.locked, surface);
  const binding = bindingOption(options.binding, surface);
  const scope = memoryToolScope(options, { locked, bound: binding !== undefined, surface });
  const { sessionId } = options;
  const session = sessionId === undefined ? undefined : validateSessionId(sessionId);
  const fields = parseMemoryFields(options.fields, `Memory ${surface} tool option fields`);
  return {
    ...(scope === undefined ? {} : { scope }),
    ...(session === undefined ? {} : { writeSession: () => session }),
    ...(fields === undefined ? {} : { fields }),
    ...(locked ? { locked } : {}),
    ...(binding === undefined ? {} : { binding }),
    ...("registry" in options ? { registry: options.registry } : {}),
  };
}
