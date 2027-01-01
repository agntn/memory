import { sha256 } from "@agntn/hashes/sha2";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { ProfileParams } from "./memory-tools.types.ts";
import { memoryName, projectDirectory, type ProjectTarget } from "./memory-project-scope.ts";
import {
  MAX_TOOL_NAMESPACE_CHARACTERS,
  MAX_TOOL_PROFILE_CHARACTERS,
  MAX_TOOL_SESSION_ID_CHARACTERS,
  MEMORY_NAME_PATTERN,
} from "./memory-tool-contract.ts";

export const MEMORY_NAMESPACE_ENV = "AGNTN_MEMORY_NAMESPACE";
export const MEMORY_PROFILE_ENV = "AGNTN_MEMORY_PROFILE";
/** A harness's memory settings, in its agent folder next to the other agntn packages' files. */
export const MEMORY_CONFIG_PATH = join("agntn", "memory.json");
export const MEMORY_INGEST_TURNS_ENV = "AGNTN_MEMORY_INGEST_TURNS";
export const MEMORY_AGENT_NAMESPACE_ENV = "AGNTN_MEMORY_AGENT_NAMESPACE";
/** An OpenBot agent's namespace is its name unless a template says otherwise. */
export const DEFAULT_AGENT_NAMESPACE_TEMPLATE = "{name}";
/** Turns between background ingests when nothing sets a count. */
export const DEFAULT_INGEST_TURNS = 10;

const memoryNamePattern = new RegExp(MEMORY_NAME_PATTERN);

function validateMemoryName(name: string, label: string, maxLength: number): string {
  if (typeof name !== "string" || name.length > maxLength || !memoryNamePattern.test(name)) {
    throw new Error(
      `${label} must match ${MEMORY_NAME_PATTERN} and be at most ${maxLength} characters`,
    );
  }
  return name;
}

/**
 * Check a namespace and profile pair before it becomes the default for every call.
 *
 * @param namespace - Namespace from the host's configuration.
 * @param profile - Profile from the host's configuration.
 * @param source - Where the pair came from, named in the error.
 * @returns {ProfileParams} The pair, unchanged.
 * @throws {Error} When either half is missing or not a valid memory name.
 */
export function validateMemoryScope(
  namespace: string | undefined,
  profile: string | undefined,
  source: string,
): ProfileParams {
  if (!namespace || !profile) {
    throw new Error(`${source} must define both namespace and profile`);
  }
  return {
    namespace: validateMemoryName(namespace, "Memory namespace", MAX_TOOL_NAMESPACE_CHARACTERS),
    profile: validateMemoryName(profile, "Memory profile", MAX_TOOL_PROFILE_CHARACTERS),
  };
}

/**
 * Return the default operational scope, or undefined for the raw multi-profile surface.
 *
 * @param env - Environment carrying the optional namespace and profile pair.
 * @returns {ProfileParams | undefined} The default scope, or `undefined` with neither variable set.
 */
export function configuredMemoryScope(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): ProfileParams | undefined {
  const namespace = env[MEMORY_NAMESPACE_ENV]?.trim();
  const profile = env[MEMORY_PROFILE_ENV]?.trim();
  if (!namespace && !profile) return undefined;
  if (!namespace || !profile) {
    throw new Error(`${MEMORY_NAMESPACE_ENV} and ${MEMORY_PROFILE_ENV} must be set together`);
  }
  return validateMemoryScope(namespace, profile, "Memory environment");
}

function caughtMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read the settings file.
 *
 * @param configPath - The file.
 * @returns {unknown} Its JSON, `undefined` when it's missing.
 * @throws {Error} When the file exists but can't be read or parsed.
 */
function readSettings(configPath: string): unknown {
  let source: string;
  try {
    source = readFileSync(configPath, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw new Error(`Cannot read memory settings from ${configPath}: ${caughtMessage(error)}`, {
      cause: error,
    });
  }

  try {
    return JSON.parse(source);
  } catch (error) {
    throw new Error(`Cannot parse memory settings from ${configPath}: ${caughtMessage(error)}`, {
      cause: error,
    });
  }
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() : undefined;
}

function parseSettingsScope(value: unknown, configPath: string): ProfileParams | undefined {
  const source = `Memory settings at ${configPath}`;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${source} must be a JSON object`);
  }
  const record = value as Record<string, unknown>;
  if (record.namespace === undefined && record.profile === undefined) return undefined;
  return validateMemoryScope(
    trimmedString(record.namespace),
    trimmedString(record.profile),
    source,
  );
}

/**
 * Resolve the Pi and OMP operational scope from the environment first, then the settings file.
 * Neither harness loads `.env` files, so the extension owns this narrow non-secret path.
 *
 * @param env - Harness process environment.
 * @param homeDirectory - Home directory the default config folder sits in.
 * @returns {ProfileParams | undefined} The default scope, or `undefined` when unbound.
 */
export function configuredExtensionScope(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  homeDirectory: string = homedir(),
): ProfileParams | undefined {
  const environmentScope = configuredMemoryScope(env);
  if (environmentScope) return environmentScope;

  const { configPath, value } = readMemoryConfig(env, homeDirectory);
  return value === undefined ? undefined : parseSettingsScope(value, configPath);
}

/**
 * Where the memory settings live: `agntn/memory.json` under `XDG_CONFIG_HOME`, else `~/.config`.
 *
 * @param env - Process environment.
 * @param homeDirectory - Home directory the default config folder sits in.
 * @returns {string} Path of `agntn/memory.json`.
 */
export function memoryConfigPath(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  homeDirectory: string = homedir(),
): string {
  const configured = env.XDG_CONFIG_HOME?.trim();
  const configHome =
    configured !== undefined && isAbsolute(configured)
      ? configured
      : join(homeDirectory, ".config");
  return join(configHome, MEMORY_CONFIG_PATH);
}

/**
 * Read the memory settings from `agntn/memory.json`.
 *
 * @param env - Process environment.
 * @param homeDirectory - Home directory the default config folder sits in.
 * @returns {{ configPath: string; value: unknown }} The file and its JSON, `undefined` when it's missing.
 * @throws {Error} When the file exists but can't be read or parsed.
 */
function readMemoryConfig(
  env: Readonly<NodeJS.ProcessEnv>,
  homeDirectory: string,
): { configPath: string; value: unknown } {
  const configPath = memoryConfigPath(env, homeDirectory);
  return { configPath, value: readSettings(configPath) };
}

/**
 * Parse how many turns go by between automatic ingests.
 *
 * @param value - A whole number, or its decimal string.
 * @param source - Where the value came from, named in the error.
 * @returns {number | undefined} The turn count, or nothing for 0.
 * @throws {Error} When the value isn't a whole number from 0 up.
 */
export function parseIngestTurns(value: unknown, source: string): number | undefined {
  const turns = typeof value === "string" && /^\s*\d+\s*$/u.test(value) ? Number(value) : value;
  if (typeof turns !== "number" || !Number.isSafeInteger(turns) || turns < 0) {
    throw new Error(`${source} must be a whole number of turns, or 0 to switch ingest off`);
  }
  return turns === 0 ? undefined : turns;
}

/**
 * The ingest interval: the environment, then `ingestTurns` in the settings file, then the default.
 *
 * @param env - Process environment.
 * @param homeDirectory - Home directory the default config folder sits in.
 * @returns {number | undefined} Turns between ingests, or nothing when it's off.
 * @throws {Error} When the configured value isn't a whole number.
 */
export function configuredIngestTurns(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  homeDirectory: string = homedir(),
): number | undefined {
  const configured = env[MEMORY_INGEST_TURNS_ENV]?.trim();
  if (configured) return parseIngestTurns(configured, MEMORY_INGEST_TURNS_ENV);

  const { configPath, value } = readMemoryConfig(env, homeDirectory);
  if (typeof value !== "object" || value === null || !("ingestTurns" in value)) {
    return DEFAULT_INGEST_TURNS;
  }
  return parseIngestTurns(value.ingestTurns, `ingestTurns in ${configPath}`);
}

/**
 * Fill in the host's scope when a call names neither namespace nor profile; a named pair stays.
 *
 * @param params - Already validated tool arguments.
 * @param scope - Host-bound namespace and profile, when configured.
 * @returns {T & ProfileParams} The arguments carrying the effective namespace and profile.
 */
export function applyMemoryScope<T extends object>(
  params: T,
  scope: ProfileParams | undefined,
): T & ProfileParams {
  if (scope === undefined || callerMemoryScope(params) !== "none") {
    return params as T & ProfileParams;
  }
  return { ...params, ...scope };
}

/**
 * How much of the namespace and profile pair a call names itself.
 *
 * @param params - Tool arguments.
 * @returns {"none" | "half" | "both"} Neither, only one of the two, or both.
 */
export function callerMemoryScope(params: object): "none" | "half" | "both" {
  const { namespace, profile } = params as Partial<ProfileParams>;
  if (namespace === undefined && profile === undefined) return "none";
  return namespace === undefined || profile === undefined ? "half" : "both";
}

/**
 * Bound writes carry the host session wherever they go; raw mode keeps the caller's session.
 *
 * @param params - Already validated write arguments.
 * @param scope - Host-bound namespace and profile, when configured.
 * @param harnessSessionId - Session identifier derived from the owning harness.
 * @returns {T & ProfileParams & { sessionId?: string }} Scoped write arguments with the effective session identifier.
 */
export function applyMemoryWriteScope<T extends object>(
  params: T,
  scope: ProfileParams | undefined,
  harnessSessionId: string | undefined,
): T & ProfileParams & { sessionId?: string } {
  const scoped = applyMemoryScope(params, scope) as T & ProfileParams & { sessionId?: string };
  if (!scope && scoped.sessionId) return scoped;
  return { ...scoped, sessionId: harnessSessionId };
}

/**
 * Build a stable, non-identifying session key from the harness, project, and harness conversation id.
 * The readable prefix aids audits; the digest avoids leaking full paths or conversation identifiers.
 *
 * @param harness - Stable harness label.
 * @param cwd - Project working directory.
 * @param conversationId - Harness-native conversation identifier.
 * @returns {string} A bounded, non-identifying session key.
 */
export function memorySessionId(harness: string, cwd: string, conversationId: string): string {
  const normalizedHarness = harness
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "");
  const project = basename(resolve(cwd))
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "")
    .slice(0, 24);
  const key = new TextEncoder().encode(`${normalizedHarness}\0${resolve(cwd)}\0${conversationId}`);
  const digest = Buffer.from(sha256(key)).toString("hex").slice(0, 16);
  return `${normalizedHarness}-${project || "root"}-${digest}`.slice(
    0,
    MAX_TOOL_SESSION_ID_CHARACTERS,
  );
}

/**
 * Derive Claude Code's stable session key from environment injected into MCP children.
 *
 * @param env - Child-process environment supplied by Claude Code.
 * @returns {string | undefined} The derived key, or `undefined` outside a Claude Code session.
 */
export function claudeCodeMemorySessionId(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string | undefined {
  const cwd = env.CLAUDE_PROJECT_DIR?.trim();
  const conversationId = env.CLAUDE_CODE_SESSION_ID?.trim();
  if (!cwd || !conversationId) return undefined;
  return memorySessionId("claude", cwd, conversationId);
}

/**
 * Name the harness behind an MCP server or CLI, by the same variables its session key comes from.
 *
 * @param env - Child-process environment from the harness.
 * @returns {string | undefined} `claude` or `grok`, or nothing for an unknown host.
 */
export function detectedMemoryHarness(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string | undefined {
  if (env.CLAUDE_PROJECT_DIR?.trim() && env.CLAUDE_CODE_SESSION_ID?.trim()) return "claude";
  return env.GROK_SESSION_ID?.trim() ? "grok" : undefined;
}

/**
 * Derive Grok CLI's stable session key from the environment injected into MCP children.
 * Grok injects only GROK_SESSION_ID, so the git root of the child's directory stands in for one.
 * Both harnesses leak their session variable into shell subprocesses, so a nested launch can
 * carry both markers at once and the caller decides which harness wins.
 *
 * @param env - Child-process environment supplied by Grok CLI.
 * @param cwd - Project directory, by default the git root of the child's.
 * @returns {string | undefined} The derived key, or `undefined` outside a Grok CLI session.
 */
export function grokMemorySessionId(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  cwd?: string,
): string | undefined {
  const conversationId = env.GROK_SESSION_ID?.trim();
  if (!conversationId) return undefined;
  return memorySessionId("grok", cwd ?? projectDirectory(process.cwd()), conversationId);
}

/**
 * One trimmed string from a nested `_meta` path, or nothing.
 *
 * @param meta - The call's `_meta`, as the client sent it.
 * @param path - Keys down to the string.
 * @returns {string | undefined} The value, or nothing when the path or string is missing.
 */
function metaString(meta: unknown, path: readonly string[]): string | undefined {
  let value: unknown = meta;
  for (const key of path) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Where each MCP client puts its conversation id in a call's `_meta`. */
const mcpClientSessionPaths = [
  ["opencode", ["ai.opencode/sessionID"]],
  ["codex", ["x-codex-turn-metadata", "thread_id"]],
  ["chatgpt", ["openai/session"]],
] as const;

/** The harness behind an MCP call and its conversation id. */
export interface McpClientSession {
  readonly harness: string;
  readonly conversationId: string;
}

/**
 * The harness and conversation id an MCP call's `_meta` names, env or not.
 *
 * @param host - The call's host, an `McpHost` over MCP.
 * @returns {McpClientSession | undefined} Nothing for a client that sends no session.
 */
export function mcpClientSession(host: unknown): McpClientSession | undefined {
  const meta: unknown =
    typeof host === "object" && host !== null ? Reflect.get(host, "meta") : undefined;
  for (const [harness, path] of mcpClientSessionPaths) {
    const conversationId = metaString(meta, path);
    if (conversationId !== undefined) return { harness, conversationId };
  }
  return undefined;
}

/**
 * Derive opencode's session key from the variable its shell tool sets; MCP children never get it.
 *
 * @param env - Environment of a command run by opencode's shell tool.
 * @param cwd - Working directory used as the project component.
 * @returns {string | undefined} The derived key, or `undefined` outside an opencode shell.
 */
export function opencodeMemorySessionId(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  const conversationId = env.OPENCODE_SESSION_ID?.trim();
  if (!conversationId) return undefined;
  return memorySessionId("opencode", cwd, conversationId);
}

/**
 * Derive Codex's session key from the thread id its shell exports.
 *
 * @param env - Environment of a command run by Codex's shell tool.
 * @param cwd - Working directory used as the project component.
 * @returns {string | undefined} The derived key, or `undefined` outside a Codex shell.
 */
export function codexMemorySessionId(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  const conversationId = env.CODEX_THREAD_ID?.trim();
  if (!conversationId) return undefined;
  return memorySessionId("codex", cwd, conversationId);
}

/**
 * Name the harness behind a command run from an agent's shell, opencode and Codex included.
 *
 * @param env - Environment of the command.
 * @returns {string | undefined} `claude`, `grok`, `opencode`, `codex`, or nothing outside an agent.
 */
export function shellMemoryHarness(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): string | undefined {
  const harness = detectedMemoryHarness(env);
  if (harness) return harness;
  if (env.OPENCODE_SESSION_ID?.trim()) return "opencode";
  return env.CODEX_THREAD_ID?.trim() ? "codex" : undefined;
}

/**
 * Session key for a command run from an agent's shell, Claude first, as {@link shellMemoryHarness} picks.
 * Shells without a project variable key on the git root, not the cwd.
 *
 * @param env - Environment of the command.
 * @param cwd - Working directory, resolved to its git root.
 * @returns {string | undefined} The derived key, or `undefined` outside an agent shell.
 */
export function shellMemorySessionId(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  const claude = claudeCodeMemorySessionId(env);
  if (claude !== undefined || shellMemoryHarness(env) === undefined) return claude;
  const project = projectDirectory(cwd);
  return (
    grokMemorySessionId(env, project) ??
    opencodeMemorySessionId(env, project) ??
    codexMemorySessionId(env, project)
  );
}

/**
 * Check a template that turns an agent's name into its namespace.
 *
 * @param value - Template with `{name}` in it.
 * @param source - Where it came from, named in the error.
 * @returns {string} The template.
 * @throws {Error} When it isn't a string holding `{name}`.
 */
function parseAgentNamespaceTemplate(value: unknown, source: string): string {
  if (typeof value !== "string" || !value.includes("{name}")) {
    throw new Error(`${source} must be a string with {name} in it`);
  }
  return value.trim();
}

/**
 * An OpenBot agent's namespace template: the environment, then `agentNamespace` in the settings.
 *
 * @param env - Pi process environment.
 * @param homeDirectory - Home directory the default config folder sits in.
 * @returns {string} The template, `{name}` when none is set.
 * @throws {Error} When the configured template has no `{name}`.
 */
export function configuredPiAgentNamespaceTemplate(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  homeDirectory: string = homedir(),
): string {
  const configured = env[MEMORY_AGENT_NAMESPACE_ENV]?.trim();
  if (configured) return parseAgentNamespaceTemplate(configured, MEMORY_AGENT_NAMESPACE_ENV);
  const { configPath, value } = readMemoryConfig(env, homeDirectory);
  if (typeof value !== "object" || value === null || !("agentNamespace" in value)) {
    return DEFAULT_AGENT_NAMESPACE_TEMPLATE;
  }
  return parseAgentNamespaceTemplate(value.agentNamespace, `agentNamespace in ${configPath}`);
}

/**
 * Check one channel's scope, written as `namespace/profile`.
 *
 * @param value - The configured scope.
 * @param source - Where it came from, named in the error.
 * @returns {ProfileParams} The scope.
 * @throws {Error} When it isn't two valid memory names.
 */
function parseChannelScope(value: unknown, source: string): ProfileParams {
  const [namespace, profile, extra] = typeof value === "string" ? value.split("/") : [];
  if (extra !== undefined) throw new Error(`${source} must be namespace/profile`);
  return validateMemoryScope(namespace?.trim(), profile?.trim(), source);
}

/**
 * Each OpenBot channel's project by channel id: `openbotChannels` in the settings.
 *
 * @param env - Pi process environment.
 * @param homeDirectory - Home directory the default config folder sits in.
 * @returns {ReadonlyMap<string, ProfileParams | null>} The scopes, `null` for a channel left unmapped on purpose.
 * @throws {Error} When the map or one of its scopes is malformed.
 */
export function configuredPiOpenBotChannels(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  homeDirectory: string = homedir(),
): ReadonlyMap<string, ProfileParams | null> {
  const { configPath, value } = readMemoryConfig(env, homeDirectory);
  if (typeof value !== "object" || value === null || !("openbotChannels" in value)) {
    return new Map();
  }
  const channels = value.openbotChannels;
  const source = `openbotChannels in ${configPath}`;
  if (typeof channels !== "object" || channels === null || Array.isArray(channels)) {
    throw new Error(`${source} must map channel ids to namespace/profile`);
  }
  return new Map(
    Object.entries(channels).map(([id, scope]) => [
      id,
      scope === null ? null : parseChannelScope(scope, `${source}.${id}`),
    ]),
  );
}

/**
 * Turn a `projects` key into the scope key a remote gives, `.git` dropped as the remote's is.
 *
 * @param key - `owner/repo` or `owner/*`.
 * @param source - Where it came from, named in the error.
 * @returns {string} The key in memory names.
 * @throws {Error} When it isn't an owner and a repo or `*`.
 */
function parseProjectKey(key: string, source: string): string {
  const [owner = "", repo = "", extra] = key.split("/");
  const namespace = memoryName(owner, MAX_TOOL_NAMESPACE_CHARACTERS);
  const profile =
    repo === "*" ? repo : memoryName(repo.replace(/\.git$/u, ""), MAX_TOOL_PROFILE_CHARACTERS);
  if (extra !== undefined || namespace === undefined || profile === undefined) {
    throw new Error(`${source} must be owner/repo or owner/*`);
  }
  return `${namespace}/${profile}`;
}

/**
 * Check where one remote's project goes, written as `namespace/profile` or `namespace/*`.
 *
 * @param value - The configured target.
 * @param source - Where it came from, named in the error.
 * @returns {ProjectTarget} The target, without a profile for `*`.
 * @throws {Error} When it isn't a valid namespace and profile or `*`.
 */
function parseProjectTarget(value: unknown, source: string): ProjectTarget {
  const [namespace, profile, extra] = typeof value === "string" ? value.split("/") : [];
  if (extra !== undefined || profile?.trim() !== "*") return parseChannelScope(value, source);
  return {
    namespace: validateMemoryName(
      namespace?.trim() ?? "",
      "Memory namespace",
      MAX_TOOL_NAMESPACE_CHARACTERS,
    ),
  };
}

/**
 * Where each remote's project goes instead: `projects` in the settings file.
 *
 * @param env - Process environment.
 * @param homeDirectory - Home directory the default config folder sits in.
 * @returns {ReadonlyMap<string, ProjectTarget | null>} The targets, `null` for no project.
 * @throws {Error} When the map, a key or a target is malformed, or two keys are the same remote.
 */
export function configuredProjects(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  homeDirectory: string = homedir(),
): ReadonlyMap<string, ProjectTarget | null> {
  const { configPath, value } = readMemoryConfig(env, homeDirectory);
  if (typeof value !== "object" || value === null || !("projects" in value)) return new Map();
  const { projects } = value;
  const source = `projects in ${configPath}`;
  if (typeof projects !== "object" || projects === null || Array.isArray(projects)) {
    throw new Error(`${source} must map owner/repo to namespace/profile`);
  }
  return parseProjects(Object.entries(projects), source);
}

/**
 * Parse each `projects` entry, refusing two keys that name one remote.
 *
 * @param entries - The map's keys and targets.
 * @param source - Where they came from, named in the error.
 * @returns {ReadonlyMap<string, ProjectTarget | null>} The targets by remote key.
 * @throws {Error} When a key or target is malformed, or two keys are the same remote.
 */
function parseProjects(
  entries: readonly (readonly [string, unknown])[],
  source: string,
): ReadonlyMap<string, ProjectTarget | null> {
  const map = new Map<string, ProjectTarget | null>();
  for (const [key, target] of entries) {
    const remote = parseProjectKey(key, `${source}.${key}`);
    if (map.has(remote)) throw new Error(`${source}.${key} names the same remote as another key`);
    map.set(remote, target === null ? null : parseProjectTarget(target, `${source}.${key}`));
  }
  return map;
}
