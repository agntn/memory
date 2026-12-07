import { execFileSync } from "node:child_process";
import {
  MAX_TOOL_NAMESPACE_CHARACTERS,
  MAX_TOOL_PROFILE_CHARACTERS,
  MEMORY_NAME_PATTERN,
} from "./memory-tool-contract.ts";
import type { ProfileParams } from "./memory-tools.types.ts";

const memoryNamePattern = new RegExp(MEMORY_NAME_PATTERN, "u");
/* `https://host/owner/repo` and `ssh://git@host/owner/repo`, never `file://`. */
const urlRemotePattern = /^(?!file:)[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/iu;
/* `git@host:owner/repo`, the scp form; a local path has no host before the colon. */
const scpRemotePattern = /^(?:[^@/:]+@)?[^/:]+:(?!\/)(.+)$/u;

/* What a `repository` field may hold: one line, no spaces or bidi tricks, exactly one slash. */
const repositoryPattern = /^[^\s/\p{Cc}\p{Cf}]+\/[^\s/\p{Cc}\p{Cf}]+$/u;

/** Remotes that name the project, the fork's upstream first. */
const projectRemotes = ["upstream", "origin"] as const;

/**
 * A git name as a memory name.
 *
 * @param name - Owner or repository name.
 * @param maxLength - Longest name the service takes.
 * @returns {string | undefined} Lowercase with hyphens, or nothing when it can't be one.
 */
export function memoryName(name: string, maxLength: number): string | undefined {
  const converted = name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");
  return converted.length <= maxLength && memoryNamePattern.test(converted) ? converted : undefined;
}

/**
 * The last two path segments of a remote URL: owner and repository as spelled.
 *
 * @param url - Remote URL, https, ssh or scp form.
 * @returns {readonly [string, string] | undefined} Both segments, or nothing for a local path.
 */
function remoteSegments(url: string): readonly [string, string] | undefined {
  const trimmed = url.trim();
  const path = (urlRemotePattern.exec(trimmed) ?? scpRemotePattern.exec(trimmed))?.[1];
  const segments =
    path
      ?.replace(/(?:\.git)?\/*$/u, "")
      .split("/")
      .filter(Boolean) ?? [];
  return segments.length < 2 ? undefined : [segments.at(-2)!, segments.at(-1)!];
}

/**
 * The memory scope a remote URL names: its last two path segments, owner and repository.
 *
 * @param url - Remote URL, https, ssh or scp form.
 * @returns {ProfileParams | undefined} The scope, or nothing for a local path or odd URL.
 */
export function remoteMemoryScope(url: string): ProfileParams | undefined {
  const segments = remoteSegments(url);
  if (segments === undefined) return undefined;
  const namespace = memoryName(segments[0], MAX_TOOL_NAMESPACE_CHARACTERS);
  const profile = memoryName(segments[1], MAX_TOOL_PROFILE_CHARACTERS);
  return namespace === undefined || profile === undefined ? undefined : { namespace, profile };
}

/**
 * The `owner/repo` a remote URL names, as spelled, for a `repository` field.
 *
 * @param url - Remote URL, https, ssh or scp form.
 * @returns {string | undefined} The repository, or nothing when it isn't one clean line.
 */
export function remoteRepository(url: string): string | undefined {
  const repository = remoteSegments(url)?.join("/");
  return repository !== undefined && repositoryPattern.test(repository) ? repository : undefined;
}

/**
 * URL of one remote, or nothing outside a repository or without that remote.
 *
 * @param cwd - Directory inside the repository.
 * @param remote - Remote name.
 * @returns {string | undefined} The URL git resolves.
 */
function remoteUrl(cwd: string, remote: string): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, "remote", "get-url", remote], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
  } catch {
    return undefined;
  }
}

/**
 * Git root of a directory, or the directory itself outside git.
 *
 * @param cwd - Directory inside the project.
 * @returns {string} The root, else `cwd`.
 */
export function projectDirectory(cwd: string): string {
  try {
    const root = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).replace(/\r?\n$/u, "");
    return root || cwd;
  } catch {
    return cwd;
  }
}

/** Where a remote's project goes instead. No profile means `*`: keep the repo's. */
export interface ProjectTarget {
  readonly namespace: string;
  readonly profile?: string;
}

/** A session's project: the key its remote gives, and the scope that key ends in, if any. */
export interface ProjectRoute {
  readonly key: string;
  readonly scope?: ProfileParams;
}

/**
 * The scope the `upstream` or `origin` remote names on its own.
 *
 * @param cwd - Working directory of the session.
 * @returns {ProfileParams | undefined} The scope, or nothing without a usable remote.
 */
function remoteProjectScope(cwd: string): ProfileParams | undefined {
  for (const remote of projectRemotes) {
    const url = remoteUrl(cwd, remote);
    const scope = url === undefined ? undefined : remoteMemoryScope(url);
    if (scope !== undefined) return scope;
  }
  return undefined;
}

/**
 * Send a remote's scope through the `projects` map, the exact key before `owner/*`.
 *
 * @param remote - The scope the remote names.
 * @param projects - The map, if any.
 * @returns {ProjectRoute} The remote's key and the scope it ends in.
 */
export function mappedProject(
  remote: ProfileParams,
  projects?: ReadonlyMap<string, ProjectTarget | null>,
): ProjectRoute {
  const key = `${remote.namespace}/${remote.profile}`;
  const target = projects?.has(key) ? projects.get(key) : projects?.get(`${remote.namespace}/*`);
  if (target === undefined) return { key, scope: remote };
  if (target === null) return { key };
  return { key, scope: { namespace: target.namespace, profile: target.profile ?? remote.profile } };
}

/**
 * The project of a working directory: its remote's scope, after the `projects` map.
 *
 * @param cwd - Working directory of the session.
 * @param projects - The map, if any.
 * @returns {ProjectRoute | undefined} The route, or nothing without a usable remote.
 */
export function projectRoute(
  cwd: string,
  projects?: ReadonlyMap<string, ProjectTarget | null>,
): ProjectRoute | undefined {
  const remote = remoteProjectScope(cwd);
  return remote === undefined ? undefined : mappedProject(remote, projects);
}

/**
 * The project scope of a working directory, from its `upstream` or `origin` remote.
 *
 * @param cwd - Working directory of the session.
 * @param projects - The `projects` map, if any.
 * @returns {ProfileParams | undefined} The scope, or nothing without one.
 */
export function projectMemoryScope(
  cwd: string,
  projects?: ReadonlyMap<string, ProjectTarget | null>,
): ProfileParams | undefined {
  return projectRoute(cwd, projects)?.scope;
}

const repositories = new Map<string, string | undefined>();

/**
 * The `owner/repo` of a directory's `upstream` or `origin` remote, read once per directory.
 *
 * @param cwd - Working directory of the session.
 * @returns {string | undefined} The repository, or nothing without a usable remote.
 */
export function projectRepository(cwd: string): string | undefined {
  if (repositories.has(cwd)) return repositories.get(cwd);
  let repository: string | undefined;
  for (const remote of projectRemotes) {
    const url = remoteUrl(cwd, remote);
    repository = url === undefined ? undefined : remoteRepository(url);
    if (repository !== undefined) break;
  }
  repositories.set(cwd, repository);
  return repository;
}

/**
 * The repository of the `cwd` in Pi's or OMP's `ctx`, handed over as `host`.
 *
 * @param host - The host context of the call.
 * @returns {string | undefined} The repository, or nothing for a host without a working directory.
 */
export function hostRepository(host: unknown): string | undefined {
  if (typeof host !== "object" || host === null) return undefined;
  const { cwd } = host as { cwd?: unknown };
  return typeof cwd === "string" ? projectRepository(cwd) : undefined;
}
