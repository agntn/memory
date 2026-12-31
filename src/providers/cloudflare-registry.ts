import type { D1Client } from "@agntn/databases/d1";
import { MemoryInputError } from "../errors.ts";
import type { AbortOptions } from "../types.ts";
import {
  assertNamespaceName,
  assertProfileListOptions,
  assertProfileName,
  cloudflareMemoryLimits,
  type CloudflareProfileListOptions,
  type CloudflareProfileListResult,
  withCloudflareError,
} from "./cloudflare.ts";

/** A directory of known names, not an access list. */
export interface CloudflareProfileRegistry {
  readonly namespace: string;
  /** Run once when setting up the database. */
  readonly initialize: (options?: AbortOptions) => Promise<void>;
  /** Add a known name without opening the profile. */
  readonly register: (name: string, options?: AbortOptions) => Promise<void>;
  /** Drop the name only. The profile stays put. */
  readonly unregister: (name: string, options?: AbortOptions) => Promise<void>;
  /** `createdAt` is the first registration, not the age of the profile. */
  readonly listProfiles: (
    options?: CloudflareProfileListOptions,
  ) => Promise<CloudflareProfileListResult>;
}

/**
 * Keep one namespace's profile picker in D1.
 * @param namespace - The namespace the binding serves.
 * @param db - `createD1(env.DB)` from `@agntn/databases/d1/binding`.
 * @returns {CloudflareProfileRegistry} The directory, without a database call.
 * @throws {MemoryInputError} For an invalid namespace or D1 client.
 */
export function createCloudflareProfileRegistry(
  namespace: string,
  db: Readonly<Pick<D1Client, "all" | "run">>,
): CloudflareProfileRegistry {
  assertNamespaceName(namespace);
  if (typeof db?.all !== "function" || typeof db.run !== "function") {
    throw new MemoryInputError("A profile registry needs a D1 client", { provider: "cloudflare" });
  }
  return Object.freeze<CloudflareProfileRegistry>({
    namespace,
    initialize: (options) =>
      withCloudflareError(async () => {
        options?.signal?.throwIfAborted();
        await db.run(`CREATE TABLE IF NOT EXISTS agntn_memory_profiles (
          namespace TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL,
          PRIMARY KEY (namespace, name)
        )`);
      }),
    register: (name, options) =>
      withCloudflareError(async () => {
        assertProfileName(name);
        options?.signal?.throwIfAborted();
        await db.run(
          `INSERT INTO agntn_memory_profiles (namespace, name, created_at) VALUES (?, ?, ?)
           ON CONFLICT (namespace, name) DO NOTHING`,
          [namespace, name, Date.now()],
        );
      }),
    unregister: (name, options) =>
      withCloudflareError(async () => {
        assertProfileName(name);
        options?.signal?.throwIfAborted();
        await db.run("DELETE FROM agntn_memory_profiles WHERE namespace = ? AND name = ?", [
          namespace,
          name,
        ]);
      }),
    listProfiles: (options = {}) =>
      withCloudflareError(async () => {
        assertProfileListOptions(options);
        if (options.cursor !== undefined) assertProfileName(options.cursor);
        const limit = options.limit ?? cloudflareMemoryLimits.profileListLimit;
        options.signal?.throwIfAborted();
        const rows = await db.all<{ name: string; created_at: number }>(
          `SELECT name, created_at FROM agntn_memory_profiles
           WHERE namespace = ? AND name > ? ORDER BY name LIMIT ?`,
          [namespace, options.cursor ?? "", limit + 1],
        );
        const more = rows.length > limit;
        if (more) rows.pop();
        const profiles = rows.map(({ name, created_at }) => ({
          name,
          createdAt: new Date(created_at),
        }));
        return more ? { profiles, cursor: profiles.at(-1)?.name } : { profiles };
      }),
  });
}
