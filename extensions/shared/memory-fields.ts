import { ToolInputError } from "@agntn/tools";
import { ULID_PATTERN } from "./memory-ids.ts";
import {
  MAX_TOOL_MEMORY_CONTENT_CHARACTERS,
  MEMORY_FIELD_KEY_PATTERN,
  MEMORY_NAME_PATTERN,
} from "./memory-tool-contract.ts";

export const MEMORY_FIELDS_ENV = "AGNTN_MEMORY_FIELDS";

/** Key and value lines a host appends to every memory it writes. */
export type MemoryFields = Readonly<Record<string, string>>;

const fieldKeyPattern = new RegExp(MEMORY_FIELD_KEY_PATTERN, "u");
/* Control characters and line breaks, so a value can't forge a second field. */
const unprintablePattern = /[\p{Cc}\u2028\u2029]/u;
/* A block of field lines after the blank line, as any host's fields stamp it. */
const stampedBlockPattern = new RegExp(
  `^(?:\\n${MEMORY_FIELD_KEY_PATTERN.slice(1, -1)}: [^\\n]+)+$`,
  "u",
);
/* The line copySource ends a copy with, which a retried copy carries after the fields. */
const copySourceSuffix = /\n\nCopied from memory "([^"\n]*)" in ([a-z0-9-]+)\/([a-z0-9-]+)\.$/u;
const memoryName = new RegExp(MEMORY_NAME_PATTERN, "u");

/**
 * Check one field, so a stamped line always reads back as the same key and value.
 *
 * @param key - Field name.
 * @param value - Field value as configured.
 * @returns {string} The value without surrounding whitespace.
 * @throws {Error} When the key or the value can't be written as one line.
 */
function parseMemoryField(key: string, value: unknown): string {
  if (!fieldKeyPattern.test(key)) {
    throw new Error(`Memory field key ${JSON.stringify(key)} must match ${fieldKeyPattern.source}`);
  }
  const label = `Memory field ${JSON.stringify(key)}`;
  if (typeof value !== "string") throw new TypeError(`${label} must be a string`);
  if (unprintablePattern.test(value)) {
    throw new Error(`${label} must be one line without control characters`);
  }
  const trimmed = value.trim();
  if (trimmed === "") throw new Error(`${label} must not be blank`);
  return trimmed;
}

/**
 * Parse the fields a host stamps on its writes.
 *
 * @param value - Fields from code or the environment.
 * @param source - Where they came from, named in the error.
 * @returns {MemoryFields | undefined} The checked fields, or nothing when there are none.
 * @throws {Error} When the value isn't an object of one-line strings under plain keys.
 */
export function parseMemoryFields(value: unknown, source: string): MemoryFields | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${source} must be an object of strings`);
  }
  const entries = Object.entries(value).map(([key, field]): [string, string] => [
    key,
    parseMemoryField(key, field),
  ]);
  return entries.length === 0 ? undefined : Object.freeze(Object.fromEntries(entries));
}

/**
 * Read the host's fields from `AGNTN_MEMORY_FIELDS`, a JSON object.
 *
 * @param env - Environment that may carry the variable.
 * @returns {MemoryFields | undefined} The fields, or nothing when the variable is unset or empty.
 * @throws {Error} When the variable holds something other than a JSON object of one-line strings.
 */
export function configuredMemoryFields(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): MemoryFields | undefined {
  const source = env[MEMORY_FIELDS_ENV]?.trim();
  if (!source) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error(`${MEMORY_FIELDS_ENV} must be a JSON object`);
  }
  return parseMemoryFields(value, MEMORY_FIELDS_ENV);
}

function matchesBody(stored: string, content: string): boolean {
  if (stored === content) return true;
  if (!stored.startsWith(`${content}\n`)) return false;
  return stampedBlockPattern.test(stored.slice(content.length + 1));
}

/**
 * Resume can leave out the copy source. A source it names has to match.
 *
 * @param stored - Content the service holds.
 * @param content - Content the caller expects.
 * @returns {boolean} Whether the text matches apart from stamped fields and an omitted source.
 */
export function isStampedContent(stored: string, content: string): boolean {
  if (matchesBody(stored, content)) return true;
  const source = copySourceSuffix.exec(stored);
  if (!source) return false;
  const expected = copySourceSuffix.exec(content);
  if (expected) {
    if (expected[0] !== source[0]) return false;
  } else if (
    !ULID_PATTERN.test(source[1]!) ||
    !memoryName.test(source[2]!) ||
    !memoryName.test(source[3]!)
  ) {
    return false;
  }
  return matchesBody(stored.slice(0, source.index), content.slice(0, expected?.index));
}

/** The harness that writes, and the app running it when there is one, like OpenBot over Pi. */
export type MemoryHost = string | Readonly<{ harness: string; app?: string }>;

/**
 * The host's fields from `AGNTN_MEMORY_FIELDS`, after the harness and app the host knows it runs in.
 *
 * @param host - Harness, or harness and app, or nothing when the host can't tell.
 * @param env - Environment that may carry the variable.
 * @returns {MemoryFields | undefined} The fields, keys in the variable winning.
 * @throws {Error} When the variable is malformed.
 */
export function hostMemoryFields(
  host: MemoryHost | undefined,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): MemoryFields | undefined {
  const configured = configuredMemoryFields(env);
  if (host === undefined) return configured;
  const { harness, app } = typeof host === "string" ? { harness: host, app: undefined } : host;
  return Object.freeze({ harness, ...(app === undefined ? {} : { app }), ...configured });
}

/**
 * The host's fields plus the repository it found, unless the host already names one.
 *
 * @param fields - Fields the host stamps, if any.
 * @param repository - `owner/repo` the session's git remote names, if any.
 * @returns {MemoryFields | undefined} The host's block.
 */
export function withRepositoryField(
  fields: MemoryFields | undefined,
  repository: string | undefined,
): MemoryFields | undefined {
  if (repository === undefined || (fields !== undefined && Object.hasOwn(fields, "repository"))) {
    return fields;
  }
  return Object.freeze({ ...fields, repository });
}

/**
 * The call's harness first, so a harness in the host's fields wins.
 *
 * @param fields - Fields the host stamps, if any.
 * @param harness - Harness the call came from, if the host can tell.
 * @returns {MemoryFields | undefined} The host's block.
 */
export function withHarnessField(
  fields: MemoryFields | undefined,
  harness: string | undefined,
): MemoryFields | undefined {
  return harness === undefined ? fields : Object.freeze({ harness, ...fields });
}

/** Keys only the host fills in, so a caller can't claim a harness or repository it isn't in. */
const hostOwnedKeys: ReadonlySet<string> = new Set(["harness", "app", "repository"]);

/**
 * The host's fields, then the caller's, refusing a caller key that would change a host value.
 *
 * @param host - Fields the host stamps, if any.
 * @param caller - The `fields` argument of the call.
 * @returns {MemoryFields | undefined} One block, host fields first.
 * @throws {ToolInputError} When a caller field is malformed or contradicts the host.
 */
export function callMemoryFields(
  host: MemoryFields | undefined,
  caller: unknown,
): MemoryFields | undefined {
  let own: MemoryFields | undefined;
  try {
    own = parseMemoryFields(caller, "fields");
  } catch (error) {
    throw new ToolInputError([`Invalid arguments: ${(error as Error).message}`]);
  }
  if (own === undefined) return host;
  const clashes = Object.keys(own).filter((key) =>
    host !== undefined && Object.hasOwn(host, key)
      ? host[key] !== own[key]
      : hostOwnedKeys.has(key),
  );
  if (clashes.length > 0) {
    throw new ToolInputError(
      clashes.map((key) =>
        host !== undefined && Object.hasOwn(host, key)
          ? `Invalid arguments: the host writes ${key}: ${host[key]} itself, so leave ${key} out of fields`
          : `Invalid arguments: only the host writes ${key}, so leave it out of fields`,
      ),
    );
  }
  return Object.freeze({ ...host, ...own });
}

/**
 * The lines fields add to content: a blank line, then one `key: value` line each.
 *
 * @param fields - Fields in the order they're written.
 * @returns {string} The block, starting with the blank line.
 */
export function memoryFieldBlock(fields: MemoryFields): string {
  return `\n\n${Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")}`;
}

/**
 * Whether content ends with the block, maybe followed by caller lines that repeat none of its keys.
 *
 * @param content - Content without its copy line.
 * @param fields - The fields that would be stamped.
 * @returns {boolean} True when the content already carries the block.
 */
function endsStamped(content: string, fields: MemoryFields): boolean {
  const block = memoryFieldBlock(fields);
  const start = content.lastIndexOf(block);
  if (start === -1) return false;
  const rest = content.slice(start + block.length);
  if (rest === "") return true;
  const keys = rest
    .slice(1)
    .split("\n")
    .map((line) => line.slice(0, line.indexOf(": ")));
  return stampedBlockPattern.test(rest) && !keys.some((key) => Object.hasOwn(fields, key));
}

/**
 * Stamp the fields after a blank line and before any copy line, unless they're already there.
 *
 * @param content - Memory content the caller sent.
 * @param fields - The host's fields, then the caller's.
 * @returns {string} The content the service gets, still ending with its copy line.
 * @throws {ToolInputError} When the fields would push the content past the service's byte cap.
 */
export function stampMemoryContent(content: string, fields: MemoryFields): string {
  const block = memoryFieldBlock(fields);
  const line = copySourceSuffix.exec(content)?.[0] ?? "";
  const body = content.slice(0, content.length - line.length);
  if (endsStamped(body, fields)) return content;
  const encoder = new TextEncoder();
  const bytes = encoder.encode(content + block).length;
  if (bytes > MAX_TOOL_MEMORY_CONTENT_CHARACTERS) {
    throw new ToolInputError([
      `Memory fields add ${encoder.encode(block).length} bytes, taking the content to ${bytes} of ${MAX_TOOL_MEMORY_CONTENT_CHARACTERS} UTF-8 bytes; shorten the content`,
    ]);
  }
  return body + block + line;
}

/**
 * Whether stored content ends with a copy line, or with that line and a field block after it.
 *
 * @param stored - Content the service holds.
 * @param line - The Copied from memory line, with its blank line.
 * @returns {boolean} True when the line closes the content, field lines aside.
 */
export function endsWithCopyLine(stored: string, line: string): boolean {
  if (stored.endsWith(line)) return true;
  const start = stored.lastIndexOf(`${line}\n`);
  return start !== -1 && stampedBlockPattern.test(stored.slice(start + line.length + 1));
}
