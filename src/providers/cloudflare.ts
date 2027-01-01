import {
  MemoryAuthError,
  MemoryError,
  MemoryHttpError,
  MemoryIndexError,
  MemoryInputError,
  MemoryProfileRegistryError,
  MemoryNotFoundError,
  MemoryRateLimitError,
  MemoryServerError,
  MemoryNetworkError,
  normalizeMemoryError,
} from "../errors.ts";
import type { CredentialSource } from "@agntn/credentials";
import { confirmStoredProfile, MemoryProfile, MemoryProvider } from "../memory.ts";
import { isUnknownRecord } from "../type-guards.ts";
import type {
  CloudflareMemoryIndex,
  IndexedMemories,
  MemoryIndexListOptions,
} from "./cloudflare-index.ts";
import type { CloudflareProfileRegistry } from "./cloudflare-registry.ts";
import type {
  AbortOptions,
  IngestOptions,
  ListOptions,
  ListResult,
  Memory,
  MemoryCapabilities,
  MemoryListEntry,
  MemoryMessage,
  MemoryType,
  RecallCandidate,
  RecallOptions,
  RecallResult,
  RememberInput,
  SummaryOptions,
  SummaryResult,
} from "../types.ts";

/** Options as a binding sees them, with the adapter's cancellation removed. */
type BindingOptions<T extends AbortOptions> = Omit<T, "signal">;

/**
 * The Workers binding as Cloudflare exposes it.
 *
 * None of these calls take a signal, so the adapter strips cancellation before
 * delegating and decides on its own whether the call starts.
 */
export interface AgentMemoryProfileBinding {
  ingest(
    messages: Iterable<Readonly<MemoryMessage>>,
    options?: BindingOptions<IngestOptions>,
  ): Promise<void>;
  remember(memory: RememberInput): Promise<Memory>;
  recall(query: string, options?: BindingOptions<Readonly<RecallOptions>>): Promise<RecallResult>;
  list(options?: BindingOptions<ListOptions>): Promise<ListResult>;
  get(memoryId: string): Promise<Memory>;
  delete(memoryId: string): Promise<Memory>;
  deleteSession(sessionId: string): Promise<void>;
  getSummary(options?: BindingOptions<SummaryOptions>): Promise<SummaryResult>;
}

export interface AgentMemoryNamespaceBinding {
  getProfile(profileName: string): Promise<AgentMemoryProfileBinding>;
  deleteProfile(profileName: string): Promise<void>;
}

export interface CloudflareMemoryProfile extends MemoryProfile {
  /** Only available after the Worker binding opens this profile. */
  readonly index?: Pick<IndexedMemories, "newest" | "sync">;
  ingest(messages: Iterable<Readonly<MemoryMessage>>, options?: IngestOptions): Promise<void>;
  remember(memory: RememberInput, options?: AbortOptions): Promise<Memory>;
  recall(query: string, options?: RecallOptions): Promise<RecallResult>;
  list(options?: ListOptions): Promise<ListResult>;
  get(memoryId: string, options?: AbortOptions): Promise<Memory>;
  delete(memoryId: string, options?: AbortOptions): Promise<Memory>;
  deleteSession(sessionId: string, options?: AbortOptions): Promise<void>;
  getSummary(options?: SummaryOptions): Promise<SummaryResult>;
}

export interface CloudflareBindingOptions {
  binding: AgentMemoryNamespaceBinding;
  /** A registry for the namespace this binding serves. */
  registry?: CloudflareProfileRegistry;
}

/** A field left out comes from the environment or the cf login on each request, as in the tools. */
export interface CloudflareAccountOptions {
  accountId?: string;
  apiToken?: string;
  fetch?: typeof globalThis.fetch;
}

export interface CloudflareHttpOptions extends CloudflareAccountOptions {
  namespace: string;
  registry?: never;
  index?: never;
}

export interface CloudflareNamespace {
  id: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CloudflareNamespaceListOptions extends AbortOptions {
  limit?: number;
  cursor?: string;
  order?: "id" | "name";
  direction?: "asc" | "desc";
}

export interface CloudflareNamespaceListResult {
  namespaces: CloudflareNamespace[];
  cursor?: string;
}

/** One profile of a namespace, as the profile listing reports it. */
export interface CloudflareProfile {
  name: string;
  /** When the profile was first recorded in the namespace index. */
  createdAt: Date;
}

export interface CloudflareProfileListOptions extends AbortOptions {
  limit?: number;
  cursor?: string;
}

export interface CloudflareProfileListResult {
  profiles: CloudflareProfile[];
  cursor?: string;
}

type CloudflareBindingTransport = CloudflareBindingOptions &
  ({ namespace?: string; index?: never } | { namespace: string; index: CloudflareMemoryIndex });

export type CloudflareMemoryOptions = CloudflareBindingTransport | CloudflareHttpOptions;

const CLOUDFLARE_API_URL = "https://api.cloudflare.com/client/v4";
const MAX_INGEST_MESSAGES = 500;
const MAX_MESSAGE_BYTES = 32_768;
/** Measured live on 2026-09-18: `remember` answers 32,769 bytes with 400 "content must not exceed 32768 bytes". The limits page names only the message cap. */
const MAX_MEMORY_CONTENT_BYTES = 32_768;
const MAX_QUERY_BYTES = 1_024;
const MAX_SESSION_ID_CHARACTERS = 64;
const MAX_PROFILE_NAME_CHARACTERS = 100;
const MAX_NAMESPACE_NAME_CHARACTERS = 32;
const NAMESPACE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
export const MAX_BINDING_LIST_LIMIT = 500;
/** The memories endpoint answers `per_page=501` with 400 "per_page must be at most 500". */
const MAX_HTTP_LIST_LIMIT = 500;
/** The namespaces endpoint takes twice that, and answers 1001 with 400. The two caps are separate. */
const MAX_NAMESPACE_LIST_LIMIT = 1000;
/** The profiles endpoint shares the memories cap and answers 501 with the same 400. */
const MAX_PROFILE_LIST_LIMIT = 500;
/** A read gets three tries, 250 ms and then 500 ms apart, before its failure reaches the caller. */
const READ_ATTEMPTS = 3;
const READ_RETRY_DELAY_MS = 250;
/** The 5xx answers a read does not try again on. */
const READ_RETRY_EXCEPT: readonly number[] = [];
/** An unknown memory id answers 500, so a read by id leaves that one alone. */
const READ_BY_ID_RETRY_EXCEPT: readonly number[] = [500];

/** Input limits this provider enforces, so tool schemas can publish the same bounds. */
export const cloudflareMemoryLimits = Object.freeze({
  ingestMessages: MAX_INGEST_MESSAGES,
  messageBytes: MAX_MESSAGE_BYTES,
  /** Size of one remembered memory, which the service caps like one ingested message. */
  memoryContentBytes: MAX_MEMORY_CONTENT_BYTES,
  queryBytes: MAX_QUERY_BYTES,
  sessionIdCharacters: MAX_SESSION_ID_CHARACTERS,
  profileNameCharacters: MAX_PROFILE_NAME_CHARACTERS,
  namespaceNameCharacters: MAX_NAMESPACE_NAME_CHARACTERS,
  /** Namespaces and profiles share one charset rule. */
  namePattern: NAMESPACE_NAME_PATTERN.source,
  /** Page size for a listing of memories. */
  httpListLimit: MAX_HTTP_LIST_LIMIT,
  /** Page size for a listing of namespaces, which the service caps higher. */
  namespaceListLimit: MAX_NAMESPACE_LIST_LIMIT,
  /** Page size for a listing of profiles. */
  profileListLimit: MAX_PROFILE_LIST_LIMIT,
});

const bindingCapabilities: Readonly<MemoryCapabilities> = Object.freeze({
  ingest: true,
  remember: true,
  recall: true,
  list: true,
  get: true,
  delete: true,
  deleteSession: true,
  summary: true,
  deleteProfile: true,
  listProfiles: false,
});

/** HTTP lists service profiles. A Worker can list registered names. */
const listingCapabilities: Readonly<MemoryCapabilities> = Object.freeze({
  ...bindingCapabilities,
  listProfiles: true,
});

/*
 * Drop cancellation from the options a call forwards.
 *
 * A binding gets the rest as its own options, and an HTTP body gets them as
 * JSON. Neither may carry an `AbortSignal`: the binding has no use for one and
 * `JSON.stringify` would post it upstream as an empty object.
 */
function withoutSignal<T extends AbortOptions>(options: T): BindingOptions<T> {
  const { signal: _signal, ...rest } = options;
  return rest;
}

function bindingTransport(
  options: Readonly<CloudflareBindingTransport>,
): CloudflareBindingTransport {
  const { binding, registry, index, namespace } = options;
  if (
    !isUnknownRecord(binding) ||
    typeof binding.getProfile !== "function" ||
    typeof binding.deleteProfile !== "function"
  ) {
    throw new MemoryInputError("Cloudflare binding is invalid", { provider: "cloudflare" });
  }
  if (index === undefined) return { binding, registry };
  assertIndex(index, namespace);
  return { binding, registry, index, namespace };
}

/*
 * Encode one path segment, refusing values that would leave their position.
 *
 * `encodeURIComponent` does not escape dots, so an id of `..` survives into the
 * URL and the WHATWG parser then drops the segment above it: a delete aimed at
 * one memory would arrive at the profile endpoint instead.
 */
function encodePath(value: string): string {
  if (value === "" || value === "." || value === "..") {
    throw new MemoryInputError(`Path segment must not be "${value}"`, { provider: "cloudflare" });
  }
  return encodeURIComponent(value);
}

function characterCount(value: string): number {
  let count = 0;
  for (const _character of value) count += 1;
  return count;
}

function assertString(value: string, label: string, maximumCharacters?: number): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new MemoryInputError(`${label} must be a non-empty string`, { provider: "cloudflare" });
  }
  if (maximumCharacters !== undefined && characterCount(value) > maximumCharacters) {
    throw new MemoryInputError(`${label} must not exceed ${maximumCharacters} characters`, {
      provider: "cloudflare",
    });
  }
}

/* The service measures text in UTF-8 bytes, so a character count is not enough here. */
function assertByteLength(value: string, label: string, maximumBytes: number): void {
  if (new TextEncoder().encode(value).byteLength > maximumBytes) {
    throw new MemoryInputError(`${label} must not exceed ${maximumBytes} UTF-8 bytes`, {
      provider: "cloudflare",
    });
  }
}

function assertMemoryContent(content: string): void {
  assertString(content, "Memory content");
  assertByteLength(content, "Memory content", MAX_MEMORY_CONTENT_BYTES);
}

export function assertNamespaceName(namespace: string): void {
  assertString(namespace, "Namespace", MAX_NAMESPACE_NAME_CHARACTERS);
  if (!NAMESPACE_NAME_PATTERN.test(namespace)) {
    throw new MemoryInputError(
      "Namespace must contain lowercase letters, numbers, or internal hyphens",
      { provider: "cloudflare" },
    );
  }
}

/* Profile names carry the same charset rule as namespaces; the service rejects the rest with 400. */
export function assertProfileName(profileName: string): void {
  assertString(profileName, "Profile name", MAX_PROFILE_NAME_CHARACTERS);
  if (!NAMESPACE_NAME_PATTERN.test(profileName)) {
    throw new MemoryInputError(
      "Profile name must contain lowercase letters, numbers, or internal hyphens",
      { provider: "cloudflare" },
    );
  }
}

function assertAccountOptions(options: CloudflareAccountOptions): void {
  if (options.accountId !== undefined) {
    assertString(options.accountId, "Account ID");
    encodePath(options.accountId);
  }
  if (options.apiToken !== undefined) assertString(options.apiToken, "API token");
  if (options.fetch !== undefined && typeof options.fetch !== "function") {
    throw new MemoryInputError("Fetch must be a function", { provider: "cloudflare" });
  }
}

function assertNamespaceListOptions(options: CloudflareNamespaceListOptions): void {
  assertListLimit(options.limit, MAX_NAMESPACE_LIST_LIMIT);
  if (options.cursor !== undefined) assertString(options.cursor, "Namespace cursor");
  if (options.order !== undefined && options.order !== "id" && options.order !== "name") {
    throw new MemoryInputError("Namespace order must be id or name", { provider: "cloudflare" });
  }
  if (
    options.direction !== undefined &&
    options.direction !== "asc" &&
    options.direction !== "desc"
  ) {
    throw new MemoryInputError("Namespace direction must be asc or desc", {
      provider: "cloudflare",
    });
  }
}

export function assertProfileListOptions(options: CloudflareProfileListOptions): void {
  assertListLimit(options.limit, MAX_PROFILE_LIST_LIMIT);
  if (options.cursor !== undefined) assertString(options.cursor, "Profile cursor");
}

function assertSessionId(sessionId: string | null | undefined): void {
  if (sessionId === undefined || sessionId === null) return;
  assertString(sessionId, "Session ID", MAX_SESSION_ID_CHARACTERS);
}

function assertListLimit(limit: number | undefined, maximum: number): void {
  if (limit === undefined) return;
  if (!Number.isInteger(limit) || limit < 1 || limit > maximum) {
    throw new MemoryInputError(`List limit must be an integer between 1 and ${maximum}`, {
      provider: "cloudflare",
    });
  }
}

export function assertListOptions(
  options: Readonly<MemoryIndexListOptions>,
  maximum: number,
): void {
  assertListLimit(options.limit, maximum);
  assertSessionId(options.sessionId);
  if (
    options.type !== undefined &&
    options.type !== "fact" &&
    options.type !== "event" &&
    options.type !== "instruction" &&
    options.type !== "task"
  ) {
    throw new MemoryInputError("Memory type must be fact, event, instruction, or task", {
      provider: "cloudflare",
    });
  }
}

function assertRecall(query: string, options: RecallOptions): void {
  assertString(query, "Recall query");
  assertByteLength(query, "Recall query", MAX_QUERY_BYTES);
  if (
    options.thinkingLevel !== undefined &&
    !["low", "medium", "high"].includes(options.thinkingLevel)
  ) {
    throw new MemoryInputError("Recall thinking level must be low, medium, or high", {
      provider: "cloudflare",
    });
  }
  if (
    options.responseLength !== undefined &&
    !["short", "medium", "long"].includes(options.responseLength)
  ) {
    throw new MemoryInputError("Recall response length must be short, medium, or long", {
      provider: "cloudflare",
    });
  }
  if (options.referenceDate !== undefined) {
    const referenceDate =
      options.referenceDate instanceof Date
        ? options.referenceDate
        : new Date(options.referenceDate);
    if (Number.isNaN(referenceDate.getTime())) {
      throw new MemoryInputError("Reference date must be valid", { provider: "cloudflare" });
    }
  }
}

function assertMessage(message: Readonly<MemoryMessage>): void {
  if (!isUnknownRecord(message)) {
    throw new MemoryInputError("Each message must be an object", { provider: "cloudflare" });
  }
  if (message.role !== "system" && message.role !== "user" && message.role !== "assistant") {
    throw new MemoryInputError("Message role must be system, user, or assistant", {
      provider: "cloudflare",
    });
  }
  assertString(message.content, "Message content");
  assertByteLength(message.content, "Message content", MAX_MESSAGE_BYTES);
  if (
    message.timestamp !== undefined &&
    (!(message.timestamp instanceof Date) || Number.isNaN(message.timestamp.getTime()))
  ) {
    throw new MemoryInputError("Message timestamp must be a valid Date", {
      provider: "cloudflare",
    });
  }
}

function collectMessages(messages: Iterable<Readonly<MemoryMessage>>): MemoryMessage[] {
  const collected: MemoryMessage[] = [];
  for (const message of messages) {
    if (collected.length === MAX_INGEST_MESSAGES) {
      throw new MemoryInputError(`Ingest accepts at most ${MAX_INGEST_MESSAGES} messages`, {
        provider: "cloudflare",
      });
    }
    assertMessage(message);
    collected.push({ ...message });
  }
  return collected;
}

export async function withCloudflareError<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw normalizeMemoryError(error, "cloudflare");
  }
}

function responseError(message: string, statusCode = 200, cause?: unknown): MemoryHttpError {
  return new MemoryHttpError(message, statusCode, { provider: "cloudflare", cause });
}

function parseString(value: unknown, field: string): string {
  if (typeof value !== "string") throw responseError(`Invalid Cloudflare response: ${field}`);
  return value;
}

function parseNullableString(value: unknown, field: string): string | null {
  if (value === null) return null;
  return parseString(value, field);
}

function parseDate(value: unknown, field: string): Date {
  const date = new Date(parseString(value, field));
  if (Number.isNaN(date.getTime())) throw responseError(`Invalid Cloudflare response: ${field}`);
  return date;
}

function parseMemoryType(value: unknown): MemoryType {
  if (value !== "fact" && value !== "event" && value !== "instruction" && value !== "task") {
    throw responseError("Invalid Cloudflare response: memory type");
  }
  return value;
}

function parseMemoryBase(value: unknown): MemoryListEntry {
  if (!isUnknownRecord(value)) throw responseError("Invalid Cloudflare response: memory");
  return {
    id: parseString(value.id, "memory id"),
    type: parseMemoryType(value.type),
    summary: parseString(value.summary, "memory summary"),
    sessionId: parseNullableString(value.sessionId, "memory sessionId"),
    createdAt: parseDate(value.createdAt, "memory createdAt"),
    updatedAt: parseDate(value.updatedAt, "memory updatedAt"),
  };
}

function parseMemory(value: unknown): Memory {
  if (!isUnknownRecord(value)) throw responseError("Invalid Cloudflare response: memory");
  return { ...parseMemoryBase(value), content: parseString(value.content, "memory content") };
}

function parseRecallCandidate(value: unknown): RecallCandidate {
  if (!isUnknownRecord(value) || typeof value.score !== "number" || !Number.isFinite(value.score)) {
    throw responseError("Invalid Cloudflare response: recall candidate");
  }
  return {
    id: parseString(value.id, "candidate id"),
    summary: parseString(value.summary, "candidate summary"),
    sessionId: parseNullableString(value.sessionId, "candidate sessionId"),
    score: value.score,
  };
}

/*
 * Read a recall response, whose answer the service may leave out.
 *
 * Only `count` and `candidates` are promised. The answer is documented as
 * omitted when synthesis is skipped, and requiring it would throw away the
 * candidates that came with it.
 */
function parseRecallResult(value: unknown): RecallResult {
  if (
    !isUnknownRecord(value) ||
    typeof value.count !== "number" ||
    !Number.isInteger(value.count) ||
    !Array.isArray(value.candidates)
  ) {
    throw responseError("Invalid Cloudflare response: recall result");
  }
  return {
    count: value.count,
    ...(value.answer === undefined ? {} : { answer: parseString(value.answer, "recall answer") }),
    candidates: value.candidates.map(parseRecallCandidate),
  };
}

function parseMemoryList(value: unknown): MemoryListEntry[] {
  if (!Array.isArray(value)) throw responseError("Invalid Cloudflare response: memory list");
  return value.map(parseMemoryBase);
}

function parseSummary(value: unknown): SummaryResult {
  if (!isUnknownRecord(value)) throw responseError("Invalid Cloudflare response: summary");
  return { summary: parseString(value.summary, "summary") };
}

/*
 * Read the result of a call that carries no data back.
 *
 * Ingest and the deletions answer with a nullable object holding no fields, so
 * `null` and an empty object say the same thing. Accepting only `null` would
 * report a deletion that already happened as a failed one, and the caller has
 * nothing left to undo.
 */
function parseEmpty(value: unknown): null {
  if (value !== null && !isUnknownRecord(value)) {
    throw responseError("Invalid Cloudflare response: expected an empty result");
  }
  return null;
}

function parseNamespace(value: unknown): CloudflareNamespace {
  if (!isUnknownRecord(value)) throw responseError("Invalid Cloudflare response: namespace");
  return {
    id: parseString(value.id, "namespace id"),
    name: parseString(value.name, "namespace name"),
    createdAt: parseDate(value.created_at, "namespace created_at"),
    updatedAt: parseDate(value.updated_at, "namespace updated_at"),
  };
}

function parseNamespaces(value: unknown): CloudflareNamespace[] {
  if (!Array.isArray(value)) throw responseError("Invalid Cloudflare response: namespace list");
  return value.map(parseNamespace);
}

function parseProfile(value: unknown): CloudflareProfile {
  if (!isUnknownRecord(value)) throw responseError("Invalid Cloudflare response: profile");
  return {
    name: parseString(value.name, "profile name"),
    createdAt: parseDate(value.createdAt, "profile createdAt"),
  };
}

function parseProfiles(value: unknown): CloudflareProfile[] {
  if (!Array.isArray(value)) throw responseError("Invalid Cloudflare response: profile list");
  return value.map(parseProfile);
}

function parseResponseBody(text: string, response: Response): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!response.ok) return null;
    throw responseError(
      `Cloudflare Agent Memory returned invalid JSON (${response.status})`,
      response.status,
      error,
    );
  }
}

function responseMessage(value: unknown): string | undefined {
  return isUnknownRecord(value) && typeof value.message === "string" ? value.message : undefined;
}

/** How many tries a request got, and whether it was a read the client may repeat. */
interface RequestAttempts {
  count: number;
  read: boolean;
}

const WRITE_FAILURE_NOTE =
  "a write that fails this way may still have landed, so repeat it only once a read shows it did not";

const PASSING_FAILURE_NOTE = "which usually passes, so try the call again later";

function serverFailureText(status: number, attempts: Readonly<RequestAttempts>): string {
  const failed = `Cloudflare Agent Memory failed with ${status}`;
  if (!attempts.read) return `${failed}, and ${WRITE_FAILURE_NOTE}`;
  if (attempts.count === 1) return failed;
  return `${failed} after ${attempts.count} attempts, ${PASSING_FAILURE_NOTE}`;
}

function networkFailureText(attempts: Readonly<RequestAttempts>): string {
  const failed = "No complete answer came back from Cloudflare Agent Memory";
  if (!attempts.read) return `${failed}, and ${WRITE_FAILURE_NOTE}`;
  if (attempts.count === 1) return failed;
  return `${failed} after ${attempts.count} attempts, ${PASSING_FAILURE_NOTE}`;
}

function responseMessages(body: unknown): string[] {
  const errors: unknown[] = isUnknownRecord(body) && Array.isArray(body.errors) ? body.errors : [];
  return errors.flatMap((error) => {
    const message = responseMessage(error);
    return message === undefined ? [] : [message];
  });
}

/**
 * Read a 429's `Retry-After`, which Cloudflare's REST API sends as whole seconds, rounded up.
 * @param response - The 429 answer.
 * @returns {number | undefined} The seconds to wait, or undefined for a missing or other form.
 */
function retryAfterSeconds(response: Response): number | undefined {
  const value = response.headers.get("Retry-After")?.trim() ?? "";
  return /^\d+$/.test(value) ? Number(value) : undefined;
}

/**
 * Say what a refusal means for the next call, since the service's own text is often just `Authentication error`.
 * @param status - 401, 403 or 429.
 * @param retryAfter - Seconds from `Retry-After`, if the 429 sent them.
 * @returns {string} The refusal with its status and what to do next.
 */
function refusalText(status: number, retryAfter: number | undefined): string {
  if (status === 401) {
    return "Cloudflare Agent Memory refused the credentials with 401, its answer both to a bad token and to an account the token cannot reach";
  }
  if (status === 403) {
    return "Cloudflare Agent Memory refused the request with 403, so resending it with the same token will not help";
  }
  const wait = retryAfter === undefined || retryAfter === 0 ? "wait" : `wait ${retryAfter} s`;
  return `Cloudflare Agent Memory is rate limiting this token with 429, so ${wait} before the next call`;
}

function withServiceMessages(text: string, messages: readonly string[]): string {
  return messages.length === 0 ? text : `${text}: ${messages.join("; ")}`;
}

function throwCloudflareResponseError(
  body: unknown,
  response: Response,
  sent: Readonly<{ attempts: Readonly<RequestAttempts>; source: CredentialSource }>,
): never {
  const messages = responseMessages(body);
  const { attempts } = sent;
  const { status } = response;
  const options = { provider: "cloudflare" };
  if (status >= 500) {
    const message = withServiceMessages(serverFailureText(status, attempts), messages);
    throw new MemoryServerError(message, status, options);
  }
  if (status === 429) {
    const retryAfter = retryAfterSeconds(response);
    const message = withServiceMessages(refusalText(status, retryAfter), messages);
    throw new MemoryRateLimitError(message, status, { ...options, retryAfterSeconds: retryAfter });
  }
  if (status === 401 || status === 403) {
    const message = withServiceMessages(refusalText(status, undefined), messages);
    throw new MemoryAuthError(message, status, { ...options, credentialSource: sent.source });
  }
  const message = messages.join("; ") || `Cloudflare Agent Memory request failed (${status})`;
  if (status === 404) throw new MemoryNotFoundError(message, status, options);
  throw new MemoryHttpError(message, status, options);
}

function requireEnvelopeShape(value: unknown, response: Response): Record<string, unknown> {
  if (!isUnknownRecord(value) || typeof value.success !== "boolean") {
    throw responseError(
      "Cloudflare Agent Memory returned an invalid response envelope",
      response.status,
    );
  }
  return value;
}

/**
 * Turn a 2xx body nobody can read into an error that says the write behind it may have landed.
 * @param error - What reading the body threw.
 * @param response - The 2xx answer to the write.
 * @returns {MemoryHttpError} The same failure with the write note and the original as its cause.
 */
function unreadableWriteAnswer(error: unknown, response: Response): MemoryHttpError {
  return new MemoryHttpError(
    `Cloudflare Agent Memory answered the write with ${response.status} and a body it could not read, and ${WRITE_FAILURE_NOTE}`,
    response.status,
    { provider: "cloudflare", cause: error },
  );
}

/**
 * Wait between two tries of a read, and stop waiting the moment the caller aborts.
 * @param milliseconds - How long to wait.
 * @param signal - The caller's signal, if it passed one.
 * @returns {Promise<void>} Resolves after the wait and rejects with the abort reason.
 */
function pause(milliseconds: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    function onAbort(): void {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Whether a read gets another try after this answer.
 * @param status - HTTP status of the answer.
 * @param except - 5xx statuses this read leaves alone.
 * @returns {boolean} True for a 5xx outside the exceptions.
 */
function retriesAfter(status: number, except: readonly number[]): boolean {
  return status >= 500 && !except.includes(status);
}

/** One try ends with a response and its whole body, or with the error that cut it short. */
type AttemptOutcome = { response: Response; text: string } | { cause: unknown };

/** The answer a request ended with, how many tries it took, and where its token came from. */
type SentRequest = {
  response: Response;
  text: string;
  attempts: RequestAttempts;
  source: CredentialSource;
};

/** The account and token one request goes out with. */
interface RequestCredentials {
  accountId: string;
  token: string;
  /** Only a token from the cf login (`cli`) can come back different after a 401. */
  source: CredentialSource;
}

/** Shared by a provider's clients. A cf token rotates, so missing fields resolve per request. */
class CloudflareAccount {
  readonly fetcher?: typeof globalThis.fetch;
  private readonly options: Readonly<CloudflareAccountOptions>;

  constructor(options: Readonly<CloudflareAccountOptions>) {
    this.options = options;
    this.fetcher = options.fetch;
  }

  /**
   * Credentials for the next request. Passing both fields never loads `@agntn/credentials`.
   * @param signal - Checked first, since the cf lookup cannot be interrupted once it runs.
   * @param refresh - Skip the cached cf token, which a 401 just refused.
   * @returns {Promise<RequestCredentials>} The given fields, with the missing ones resolved.
   * @throws {MemoryError} When neither the environment nor cf has what is missing.
   */
  async credentials(
    signal: AbortSignal | null | undefined,
    refresh: boolean,
  ): Promise<RequestCredentials> {
    signal?.throwIfAborted();
    const { accountId, apiToken } = this.options;
    if (accountId !== undefined && apiToken !== undefined) {
      return { accountId, token: apiToken, source: "explicit" };
    }
    const { resolve } = await import("@agntn/credentials/cloudflare");
    try {
      const found = await resolve({
        refresh,
        ...(accountId === undefined ? {} : { accountId }),
        ...(apiToken === undefined ? {} : { token: apiToken }),
      });
      return { accountId: found.accountId, token: found.token, source: found.source };
    } catch (error) {
      throw new MemoryError(`No Cloudflare credentials for Agent Memory: ${errorText(error)}`, {
        provider: "cloudflare",
        cause: error,
      });
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class CloudflareHttpClient {
  private readonly account: CloudflareAccount;
  private readonly path: string;

  constructor(account: CloudflareAccount, path: string) {
    this.account = account;
    this.path = path;
  }

  /**
   * Send a request and parse its envelope.
   * @param path - Path under the client's base URL.
   * @param parseResult - Parser for the envelope's `result`.
   * @param init - Fetch options; the client adds the token and the JSON content type.
   *   A read adds `retryExcept`, the 5xx statuses it gets no other try on.
   * @returns {Promise<{ result: T; cursor?: string }>} The parsed result and the next cursor.
   */
  async request<T>(
    path: string,
    parseResult: (value: unknown) => T,
    init: RequestInit & Readonly<{ retryExcept?: readonly number[] }> = {},
  ): Promise<{ result: T; cursor?: string }> {
    const { retryExcept, ...fetchInit } = init;
    return withCloudflareError(async () => {
      const sent = await this.authorizedSend(path, fetchInit, retryExcept);
      const { response, text, attempts } = sent;
      const parse = <R>(step: () => R): R => {
        try {
          return step();
        } catch (error) {
          throw attempts.read ? error : unreadableWriteAnswer(error, response);
        }
      };

      const value = parse(() => parseResponseBody(text, response));
      if (!response.ok) throwCloudflareResponseError(value, response, sent);
      const body = parse(() => requireEnvelopeShape(value, response));
      if (body.success !== true) throwCloudflareResponseError(body, response, sent);
      const result = parse(() => parseResult(body.result));
      const cursor =
        isUnknownRecord(body.result_info) && typeof body.result_info.cursor === "string"
          ? body.result_info.cursor
          : undefined;
      return { result, ...(cursor === undefined ? {} : { cursor }) };
    });
  }

  /**
   * Retry once with a fresh cf token after a 401, which RFC 9110 (15.5.2) says applied nothing.
   * @param path - Path under the client's base URL.
   * @param init - Fetch options without the token.
   * @param retryExcept - Passed on to `send`.
   * @returns {Promise<SentRequest>} The last answer.
   */
  private async authorizedSend(
    path: string,
    init: RequestInit,
    retryExcept: readonly number[] | undefined,
  ): Promise<SentRequest> {
    const sendAs = async ({ accountId, token, source }: Readonly<RequestCredentials>) => {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);
      if (init.body !== undefined && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      const answer = await this.send(
        `${CLOUDFLARE_API_URL}/accounts/${encodePath(accountId)}/agent-memory${this.path}${path}`,
        { ...init, headers },
        retryExcept,
      );
      return { ...answer, source };
    };
    const answer = await sendAs(await this.account.credentials(init.signal, false));
    if (answer.response.status !== 401 || answer.source !== "cli") return answer;
    return sendAs(await this.account.credentials(init.signal, true));
  }

  private async send(
    url: string,
    init: RequestInit,
    retryExcept: readonly number[] | undefined,
  ): Promise<Omit<SentRequest, "source">> {
    const read = retryExcept !== undefined;
    const limit = read ? READ_ATTEMPTS : 1;
    for (let count = 1; ; count += 1) {
      const outcome = await this.attempt(url, init);
      const attempts = { count, read };
      if ("response" in outcome) {
        if (count >= limit || !retriesAfter(outcome.response.status, retryExcept ?? [])) {
          return { ...outcome, attempts };
        }
      } else if (count >= limit) {
        throw new MemoryNetworkError(networkFailureText(attempts), {
          provider: "cloudflare",
          cause: outcome.cause,
        });
      }
      await pause(READ_RETRY_DELAY_MS * 2 ** (count - 1), init.signal);
    }
  }

  /**
   * Reads the global fetch per call, so one installed after the client still applies.
   * @param url - Full request URL.
   * @param init - Fetch options, signal included.
   * @returns {Promise<AttemptOutcome>} The response and its body, or what cut either short.
   */
  private async attempt(url: string, init: RequestInit): Promise<AttemptOutcome> {
    try {
      const response = await (this.account.fetcher ?? globalThis.fetch)(url, init);
      return { response, text: await response.text() };
    } catch (error) {
      if (init.signal?.aborted === true) throw error;
      return { cause: error };
    }
  }
}

function profilesPath(namespace: string): string {
  return `/namespaces/${encodePath(namespace)}/profiles`;
}

function profilePath(namespace: string, profileName: string): string {
  return `${profilesPath(namespace)}/${encodePath(profileName)}`;
}

/*
 * Read one page of the profiles a namespace holds.
 *
 * The service orders the page by name and lists a profile once something has
 * been written to it, so an empty page from an existing namespace means nothing
 * was stored under it yet. A namespace that does not exist answers 404.
 */
async function requestProfilePage(
  client: CloudflareHttpClient,
  path: string,
  options: CloudflareProfileListOptions,
): Promise<CloudflareProfileListResult> {
  assertProfileListOptions(options);
  const query = new URLSearchParams();
  if (options.limit !== undefined) query.set("per_page", String(options.limit));
  if (options.cursor !== undefined) query.set("cursor", options.cursor);
  const suffix = query.size === 0 ? "" : `?${query}`;
  const response = await client.request(`${path}${suffix}`, parseProfiles, {
    signal: options.signal,
    retryExcept: READ_RETRY_EXCEPT,
  });
  return {
    profiles: response.result,
    ...(response.cursor === undefined ? {} : { cursor: response.cursor }),
  };
}

async function listProfileNames(
  list: (options: CloudflareProfileListOptions) => Promise<CloudflareProfileListResult>,
  abort: AbortOptions,
): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({
      limit: MAX_PROFILE_LIST_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
      signal: abort.signal,
    });
    names.push(...page.profiles.map((profile) => profile.name));
    if (page.cursor !== undefined && page.cursor === cursor) {
      throw responseError("Invalid Cloudflare response: profile cursor repeated");
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return names;
}

function assertRegistry(registry: CloudflareProfileRegistry, namespace?: string): void {
  if (
    !isUnknownRecord(registry) ||
    typeof registry.register !== "function" ||
    typeof registry.unregister !== "function" ||
    typeof registry.listProfiles !== "function"
  ) {
    throw new MemoryInputError("Cloudflare profile registry is invalid", {
      provider: "cloudflare",
    });
  }
  assertNamespaceName(registry.namespace);
  if (namespace !== undefined && registry.namespace !== namespace) {
    throw new MemoryInputError("The profile registry must match the binding's namespace", {
      provider: "cloudflare",
    });
  }
}

function assertIndex(index: CloudflareMemoryIndex, namespace: string): void {
  if (
    !isUnknownRecord(index) ||
    typeof index.open !== "function" ||
    typeof index.removeProfile !== "function"
  ) {
    throw new MemoryInputError("Cloudflare memory index is invalid", { provider: "cloudflare" });
  }
  assertNamespaceName(namespace);
  if (index.namespace !== namespace) {
    throw new MemoryInputError("The memory index must match the binding's namespace", {
      provider: "cloudflare",
    });
  }
}

interface ProfileUpdates {
  readonly profile: string;
  readonly registry?: CloudflareProfileRegistry;
  readonly index?: CloudflareMemoryIndex;
}

interface ProfileChange {
  readonly operation: MemoryIndexError["operation"];
  readonly memoryId?: string;
  readonly sessionId?: string;
  readonly updateIndex?: () => Promise<void>;
}

function registryAction(operation: ProfileChange["operation"]) {
  if (operation === "deleteProfile") return "unregister";
  if (operation === "remember" || operation === "ingest") return "register";
  return undefined;
}

async function syncProfile(updates: ProfileUpdates, change: ProfileChange): Promise<void> {
  const { profile, registry, index } = updates;
  const { operation, memoryId, sessionId, updateIndex } = change;
  let registryError: MemoryProfileRegistryError | undefined;
  /** A registry failure must not prevent the index update. */
  const action = registryAction(operation);
  if (registry && action) {
    try {
      await registry[action](profile);
    } catch (cause) {
      registryError = new MemoryProfileRegistryError({
        namespace: registry.namespace,
        profile,
        operation: action,
        memoryId,
        cause,
      });
    }
  }
  if (index && updateIndex) {
    try {
      await updateIndex();
    } catch (cause) {
      throw new MemoryIndexError({
        namespace: index.namespace,
        profile,
        operation,
        memoryId,
        sessionId,
        cause,
        registryError,
      });
    }
  }
  if (registryError) throw registryError;
}

/**
 * Profile backed by a Workers binding.
 *
 * A binding call runs in process and cannot be interrupted, so cancellation
 * only decides whether it starts. The check sits inside the error wrapper so an
 * aborted call rejects like any other failure instead of throwing at the call
 * site, and the remaining options reach the binding untouched.
 */
class CloudflareBindingProfile extends MemoryProfile implements CloudflareMemoryProfile {
  private readonly profile: AgentMemoryProfileBinding;
  readonly #updates: ProfileUpdates;
  readonly #indexed?: IndexedMemories;
  declare readonly index?: CloudflareMemoryProfile["index"];

  constructor(profile: AgentMemoryProfileBinding, updates: ProfileUpdates) {
    super();
    this.profile = profile;
    this.#updates = updates;
    const { registry, index, profile: name } = updates;
    if (index) {
      const indexed = index.open(name, this);
      this.#indexed = indexed;
      this.index = {
        newest: (options) => indexed.newest(options),
        sync: (options) => indexed.sync(options),
      };
    }
    const indexed = this.#indexed;
    if (registry || indexed) {
      confirmStoredProfile.set(this, (memoryId) =>
        syncProfile(updates, {
          operation: "remember",
          memoryId,
          updateIndex: indexed && (() => indexed.invalidate()),
        }),
      );
    }
  }

  override ingest(
    messages: Iterable<Readonly<MemoryMessage>>,
    options: IngestOptions = {},
  ): Promise<void> {
    const collected = collectMessages(messages);
    assertSessionId(options.sessionId);
    return withCloudflareError(async () => {
      options.signal?.throwIfAborted();
      await this.profile.ingest(collected, withoutSignal(options));
      const indexed = this.#indexed;
      if (this.#updates.registry || indexed) {
        await syncProfile(this.#updates, {
          operation: "ingest",
          sessionId: options.sessionId ?? undefined,
          updateIndex: indexed && (() => indexed.invalidate()),
        });
      }
    });
  }

  override remember(memory: RememberInput, options: AbortOptions = {}): Promise<Memory> {
    assertMemoryContent(memory.content);
    assertSessionId(memory.sessionId);
    return withCloudflareError(async () => {
      options.signal?.throwIfAborted();
      const stored = await this.profile.remember(memory);
      const indexed = this.#indexed;
      if (this.#updates.registry || indexed) {
        await syncProfile(this.#updates, {
          operation: "remember",
          memoryId: stored.id,
          updateIndex: indexed && (() => indexed.stored(stored)),
        });
      }
      return stored;
    });
  }

  override recall(query: string, options: RecallOptions = {}): Promise<RecallResult> {
    assertRecall(query, options);
    return withCloudflareError(() => {
      options.signal?.throwIfAborted();
      return this.profile.recall(query, withoutSignal(options));
    });
  }

  override list(options: ListOptions = {}): Promise<ListResult> {
    assertListOptions(options, MAX_BINDING_LIST_LIMIT);
    return withCloudflareError(() => {
      options.signal?.throwIfAborted();
      return this.profile.list(withoutSignal(options));
    });
  }

  override get(memoryId: string, options: AbortOptions = {}): Promise<Memory> {
    assertString(memoryId, "Memory ID");
    return withCloudflareError(() => {
      options.signal?.throwIfAborted();
      return this.profile.get(memoryId);
    });
  }

  override delete(memoryId: string, options: AbortOptions = {}): Promise<Memory> {
    assertString(memoryId, "Memory ID");
    return withCloudflareError(async () => {
      options.signal?.throwIfAborted();
      const removed = await this.profile.delete(memoryId);
      const indexed = this.#indexed;
      if (indexed) {
        await syncProfile(this.#updates, {
          operation: "delete",
          memoryId,
          updateIndex: () => indexed.remove(memoryId),
        });
      }
      return removed;
    });
  }

  override deleteSession(sessionId: string, options: AbortOptions = {}): Promise<void> {
    assertString(sessionId, "Session ID", MAX_SESSION_ID_CHARACTERS);
    return withCloudflareError(async () => {
      options.signal?.throwIfAborted();
      await this.profile.deleteSession(sessionId);
      const indexed = this.#indexed;
      if (indexed) {
        await syncProfile(this.#updates, {
          operation: "deleteSession",
          sessionId,
          updateIndex: () => indexed.removeSession(sessionId),
        });
      }
    });
  }

  override getSummary(options: SummaryOptions = {}): Promise<SummaryResult> {
    assertSessionId(options.sessionId);
    return withCloudflareError(() => {
      options.signal?.throwIfAborted();
      return this.profile.getSummary(withoutSignal(options));
    });
  }
}

class CloudflareHttpProfile extends MemoryProfile implements CloudflareMemoryProfile {
  private readonly client: CloudflareHttpClient;

  constructor(client: CloudflareHttpClient) {
    super();
    this.client = client;
  }

  override async ingest(
    messages: Iterable<Readonly<MemoryMessage>>,
    options: IngestOptions = {},
  ): Promise<void> {
    const collected = collectMessages(messages);
    assertSessionId(options.sessionId);
    await this.client.request("/ingest", parseEmpty, {
      method: "POST",
      body: JSON.stringify({ messages: collected, ...withoutSignal(options) }),
      signal: options.signal,
    });
  }

  override async remember(memory: RememberInput, options: AbortOptions = {}): Promise<Memory> {
    assertMemoryContent(memory.content);
    assertSessionId(memory.sessionId);
    return (
      await this.client.request("/remember", parseMemory, {
        method: "POST",
        body: JSON.stringify(memory),
        signal: options.signal,
      })
    ).result;
  }

  override async recall(query: string, options: RecallOptions = {}): Promise<RecallResult> {
    assertRecall(query, options);
    return (
      await this.client.request("/recall", parseRecallResult, {
        method: "POST",
        body: JSON.stringify({ query, ...withoutSignal(options) }),
        signal: options.signal,
        retryExcept: READ_RETRY_EXCEPT,
      })
    ).result;
  }

  override async list(options: ListOptions = {}): Promise<ListResult> {
    assertListOptions(options, MAX_HTTP_LIST_LIMIT);
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("per_page", String(options.limit));
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    if (options.sessionId !== undefined) query.set("session_id", options.sessionId);
    if (options.type !== undefined) query.set("type", options.type);
    const suffix = query.size === 0 ? "" : `?${query}`;
    const response = await this.client.request(`/memories${suffix}`, parseMemoryList, {
      signal: options.signal,
      retryExcept: READ_RETRY_EXCEPT,
    });
    return {
      memories: response.result,
      ...(response.cursor === undefined ? {} : { cursor: response.cursor }),
    };
  }

  override async get(memoryId: string, options: AbortOptions = {}): Promise<Memory> {
    assertString(memoryId, "Memory ID");
    return (
      await this.client.request(`/memories/${encodePath(memoryId)}`, parseMemory, {
        signal: options.signal,
        retryExcept: READ_BY_ID_RETRY_EXCEPT,
      })
    ).result;
  }

  override async delete(memoryId: string, options: AbortOptions = {}): Promise<Memory> {
    assertString(memoryId, "Memory ID");
    return (
      await this.client.request(`/memories/${encodePath(memoryId)}`, parseMemory, {
        method: "DELETE",
        signal: options.signal,
      })
    ).result;
  }

  override async deleteSession(sessionId: string, options: AbortOptions = {}): Promise<void> {
    assertString(sessionId, "Session ID", MAX_SESSION_ID_CHARACTERS);
    await this.client.request(`/sessions/${encodePath(sessionId)}`, parseEmpty, {
      method: "DELETE",
      signal: options.signal,
    });
  }

  override async getSummary(options: SummaryOptions = {}): Promise<SummaryResult> {
    assertSessionId(options.sessionId);
    return (
      await this.client.request("/summary", parseSummary, {
        method: "POST",
        body: JSON.stringify(withoutSignal(options)),
        signal: options.signal,
        retryExcept: READ_RETRY_EXCEPT,
      })
    ).result;
  }
}

/** Account-level Cloudflare Agent Memory namespace operations. */
export class CloudflareNamespaceClient {
  private readonly client: CloudflareHttpClient;

  /**
   * @param options - Account and token, or nothing to take both from the environment or cf.
   */
  constructor(options: CloudflareAccountOptions = {}) {
    if (!isUnknownRecord(options)) {
      throw new MemoryInputError("Cloudflare account options must be an object", {
        provider: "cloudflare",
      });
    }
    assertAccountOptions(options);
    this.client = new CloudflareHttpClient(new CloudflareAccount(options), "/namespaces");
  }

  /**
   * List the account's Agent Memory namespaces.
   *
   * @param options - Pagination and ordering options plus cancellation.
   * @returns {Promise<CloudflareNamespaceListResult>} One normalized namespace page and optional cursor.
   */
  async list(options: CloudflareNamespaceListOptions = {}): Promise<CloudflareNamespaceListResult> {
    assertNamespaceListOptions(options);
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("per_page", String(options.limit));
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    if (options.order !== undefined) query.set("order", options.order);
    if (options.direction !== undefined) query.set("direction", options.direction);
    const suffix = query.size === 0 ? "" : `?${query}`;
    const response = await this.client.request(suffix, parseNamespaces, {
      signal: options.signal,
      retryExcept: READ_RETRY_EXCEPT,
    });
    return {
      namespaces: response.result,
      ...(response.cursor === undefined ? {} : { cursor: response.cursor }),
    };
  }

  /**
   * Read one Agent Memory namespace by name.
   *
   * @param name - Validated namespace name.
   * @param options - Request cancellation.
   * @returns {Promise<CloudflareNamespace>} The normalized namespace record.
   */
  async get(name: string, options: AbortOptions = {}): Promise<CloudflareNamespace> {
    assertNamespaceName(name);
    return (
      await this.client.request(`/${encodePath(name)}`, parseNamespace, {
        signal: options.signal,
        retryExcept: READ_RETRY_EXCEPT,
      })
    ).result;
  }

  /**
   * List the profiles one Agent Memory namespace holds, ordered by name.
   *
   * @param name - Validated namespace name.
   * @param options - Pagination options plus cancellation.
   * @returns {Promise<CloudflareProfileListResult>} One page of profiles and the cursor to the next.
   */
  async listProfiles(
    name: string,
    options: CloudflareProfileListOptions = {},
  ): Promise<CloudflareProfileListResult> {
    assertNamespaceName(name);
    return await requestProfilePage(this.client, `/${encodePath(name)}/profiles`, options);
  }

  /**
   * Create an Agent Memory namespace.
   *
   * @param name - Validated namespace name.
   * @param options - Request cancellation.
   * @returns {Promise<CloudflareNamespace>} The newly created namespace record.
   */
  async create(name: string, options: AbortOptions = {}): Promise<CloudflareNamespace> {
    assertNamespaceName(name);
    return (
      await this.client.request("", parseNamespace, {
        method: "POST",
        body: JSON.stringify({ name }),
        signal: options.signal,
      })
    ).result;
  }

  /**
   * Permanently delete an Agent Memory namespace and all of its contents.
   *
   * @param name - Validated namespace name.
   * @param options - Request cancellation.
   * @returns {Promise<void>} A promise that settles after the service accepts the deletion.
   */
  async delete(name: string, options: AbortOptions = {}): Promise<void> {
    assertNamespaceName(name);
    await this.client.request(`/${encodePath(name)}`, parseEmpty, {
      method: "DELETE",
      signal: options.signal,
    });
  }
}

/** An HTTP provider's account and the namespace it is bound to. */
interface CloudflareHttpTransport {
  account: CloudflareAccount;
  namespace: string;
}

export class CloudflareMemoryProvider extends MemoryProvider {
  override readonly name = "cloudflare";
  override readonly capabilities: Readonly<MemoryCapabilities>;
  private readonly transport: CloudflareBindingTransport | CloudflareHttpTransport;

  /**
   * A binding doesn't report its namespace. Supply it with an index. Both the index and registry must match it.
   * @param options - A Workers binding, or a namespace over HTTP with optional account and token.
   */
  constructor(options: Readonly<CloudflareMemoryOptions>) {
    super();
    if (!isUnknownRecord(options)) {
      throw new MemoryInputError("Cloudflare provider options must be an object", {
        provider: "cloudflare",
      });
    }
    if ("binding" in options) {
      this.transport = bindingTransport(options);
      const { registry } = options;
      this.capabilities = registry === undefined ? bindingCapabilities : listingCapabilities;
      if (registry !== undefined) {
        assertRegistry(registry, options.namespace);
        this.listProfiles = (abort = {}) =>
          listProfileNames((page) => registry.listProfiles(page), abort);
      }
      return;
    }
    if (options.index !== undefined) {
      throw new MemoryInputError("A memory index needs a Workers binding", {
        provider: "cloudflare",
      });
    }
    if (options.registry !== undefined) {
      throw new MemoryInputError("A profile registry needs a Workers binding", {
        provider: "cloudflare",
      });
    }
    assertAccountOptions(options);
    assertNamespaceName(options.namespace);
    const transport = { account: new CloudflareAccount(options), namespace: options.namespace };
    this.transport = transport;
    this.capabilities = listingCapabilities;
    this.listProfiles = (abort = {}) => {
      const client = new CloudflareHttpClient(transport.account, profilesPath(transport.namespace));
      return listProfileNames((page) => requestProfilePage(client, "", page), abort);
    };
  }

  override async getProfile(profileName: string): Promise<CloudflareMemoryProfile> {
    assertProfileName(profileName);
    const transport = this.transport;
    if ("binding" in transport) {
      const profile = await withCloudflareError(() => transport.binding.getProfile(profileName));
      return new CloudflareBindingProfile(profile, {
        profile: profileName,
        registry: transport.registry,
        index: transport.index,
      });
    }
    return new CloudflareHttpProfile(
      new CloudflareHttpClient(transport.account, profilePath(transport.namespace, profileName)),
    );
  }

  override async deleteProfile(profileName: string, abort: AbortOptions = {}): Promise<void> {
    assertProfileName(profileName);
    const transport = this.transport;
    if ("binding" in transport) {
      abort.signal?.throwIfAborted();
      await withCloudflareError(() => transport.binding.deleteProfile(profileName));
      const { registry, index } = transport;
      if (registry || index) {
        await syncProfile(
          { profile: profileName, registry, index },
          {
            operation: "deleteProfile",
            updateIndex: index && (() => index.removeProfile(profileName)),
          },
        );
      }
      return;
    }
    await new CloudflareHttpClient(
      transport.account,
      profilePath(transport.namespace, profileName),
    ).request("", parseEmpty, {
      method: "DELETE",
      signal: abort.signal,
    });
  }
}

export const cloudflareMemoryFactory = (options: CloudflareMemoryOptions): MemoryProvider =>
  new CloudflareMemoryProvider(options);
