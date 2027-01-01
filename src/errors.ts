import type { CredentialSource } from "@agntn/credentials";
import type { MigratedMemory } from "./types.ts";

export class MemoryError extends Error {
  readonly provider?: string;
  override readonly cause?: unknown;

  constructor(message: string, options: Readonly<{ provider?: string; cause?: unknown }> = {}) {
    super(message);
    this.name = new.target.name;
    this.provider = options.provider;
    this.cause = options.cause;
  }
}

export class MemoryHttpError extends MemoryError {
  readonly statusCode: number;

  constructor(
    message: string,
    statusCode: number,
    options: Readonly<{ provider?: string; cause?: unknown }> = {},
  ) {
    super(message, options);
    this.statusCode = statusCode;
  }
}

/** A 401 or 403. `credentialSource` says where the refused token came from, when a provider knows. */
export class MemoryAuthError extends MemoryHttpError {
  readonly credentialSource?: CredentialSource;

  constructor(
    message: string,
    statusCode: number,
    options: Readonly<{
      provider?: string;
      cause?: unknown;
      credentialSource?: CredentialSource;
    }> = {},
  ) {
    super(message, statusCode, options);
    this.credentialSource = options.credentialSource;
  }
}
export class MemoryNotFoundError extends MemoryHttpError {}
/** A 429. `retryAfterSeconds` is set only when the service said how long to wait. */
export class MemoryRateLimitError extends MemoryHttpError {
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    statusCode: number,
    options: Readonly<{ provider?: string; cause?: unknown; retryAfterSeconds?: number }> = {},
  ) {
    super(message, statusCode, options);
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/** Any 5xx. Cloudflare answers an unknown memory id with 500 too, so it isn't proof of a blip. */
export class MemoryServerError extends MemoryHttpError {}

/** No complete answer. The cause says whether DNS, the connection, TLS or the body gave out. */
export class MemoryNetworkError extends MemoryError {}

export class MemoryInputError extends MemoryError {}

/** The binding succeeded. Only the directory needs repair. */
export class MemoryProfileRegistryError extends MemoryError {
  readonly namespace: string;
  readonly profile: string;
  readonly operation: "register" | "unregister";
  readonly memoryId?: string;

  constructor(
    options: Readonly<{
      namespace: string;
      profile: string;
      operation: "register" | "unregister";
      memoryId?: string;
      cause: unknown;
    }>,
  ) {
    const { namespace, profile, operation, memoryId, cause } = options;
    const target = `${namespace}/${profile}`;
    const done =
      operation === "unregister"
        ? `Deleted profile ${target}`
        : memoryId === undefined
          ? `Submitted messages to ${target}`
          : `Stored memory ${JSON.stringify(memoryId)} in ${target}`;
    super(
      `${done}, but the profile registry update failed. Retry only registry.${operation}(${JSON.stringify(profile)}).`,
      { provider: "cloudflare", cause },
    );
    this.namespace = namespace;
    this.profile = profile;
    this.operation = operation;
    this.memoryId = memoryId;
  }
}

/** A successful binding operation whose index still needs repair. */
export class MemoryIndexError extends MemoryError {
  readonly namespace: string;
  readonly profile: string;
  readonly operation: "remember" | "ingest" | "delete" | "deleteSession" | "deleteProfile";
  readonly memoryId?: string;
  readonly sessionId?: string;
  readonly registryError?: MemoryProfileRegistryError;

  constructor(
    options: Readonly<{
      namespace: string;
      profile: string;
      operation: MemoryIndexError["operation"];
      memoryId?: string;
      sessionId?: string;
      cause: unknown;
      registryError?: Readonly<MemoryProfileRegistryError>;
    }>,
  ) {
    const { namespace, profile, operation, memoryId, sessionId, cause, registryError } = options;
    const id = memoryId ?? sessionId;
    const target = `${namespace}/${profile}${id === undefined ? "" : ` (${JSON.stringify(id)})`}`;
    const repair =
      operation === "deleteProfile"
        ? `Run index.removeProfile(${JSON.stringify(profile)}).`
        : `${operation === "ingest" ? "After ingestion finishes, run" : "Run"} profile.index.sync({ restart: true }), then profile.index.sync() until caughtUp is true.`;
    const registry = registryError
      ? ` The profile registry also failed. Run registry.${registryError.operation}(${JSON.stringify(profile)}).`
      : "";
    super(
      `${operation} succeeded for ${target}, but the memory index update failed. Do not repeat the write. ${repair}${registry}`,
      { provider: "cloudflare", cause },
    );
    this.namespace = namespace;
    this.profile = profile;
    this.operation = operation;
    this.memoryId = memoryId;
    this.sessionId = sessionId;
    this.registryError = registryError;
  }
}

/** What a stopped migration got done, and why it stopped. */
export interface MemoryMigrationErrorOptions {
  readonly memoryId?: string;
  readonly memories: readonly MigratedMemory[];
  readonly deleted: number;
  readonly cause?: unknown;
}

/** A migration that stopped partway. The map says what landed, so the same call can finish it. */
export class MemoryMigrationError extends MemoryError {
  /** The record it stopped at, when one step failed on one record. */
  readonly memoryId?: string;
  /** Old id to new id for every record written or found before the stop. */
  readonly memories: readonly MigratedMemory[];
  /** Source records already deleted. */
  readonly deleted: number;

  constructor(message: string, options: MemoryMigrationErrorOptions) {
    super(message, { cause: options.cause });
    this.memoryId = options.memoryId;
    this.memories = options.memories;
    this.deleted = options.deleted;
  }
}
export class UnknownProviderError extends MemoryError {}

export function normalizeMemoryError(error: unknown, provider: string): MemoryError {
  if (error instanceof MemoryError) return error;
  if (error instanceof Error) return new MemoryError(error.message, { provider, cause: error });
  return new MemoryError("Unknown memory provider error", { provider, cause: error });
}
