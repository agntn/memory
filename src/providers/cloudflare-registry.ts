import { MemoryInputError } from "../errors.ts";
import type { AbortOptions } from "../types.ts";
import { registrySchema, type RegistryDatabase } from "./cloudflare-registry-schema.ts";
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
 * Keep one namespace's profile picker in D1. The first call applies pending migrations.
 * @param namespace - The namespace the binding serves.
 * @param db - `createD1(env.DB)` from `@agntn/databases/d1/binding`.
 * @returns {CloudflareProfileRegistry} The directory, without a database call.
 * @throws {MemoryInputError} For an invalid namespace or D1 client.
 */
export function createCloudflareProfileRegistry<Statement>(
  namespace: string,
  db: Readonly<RegistryDatabase<Statement>>,
): CloudflareProfileRegistry {
  assertNamespaceName(namespace);
  if (
    typeof db?.all !== "function" ||
    typeof db.run !== "function" ||
    typeof db.prepare !== "function" ||
    typeof db.batch !== "function"
  ) {
    throw new MemoryInputError("A profile registry needs a D1 client with batch support", {
      provider: "cloudflare",
    });
  }
  const ready = registrySchema(db);
  return Object.freeze<CloudflareProfileRegistry>({
    namespace,
    register: (name, options) =>
      withCloudflareError(async () => {
        assertProfileName(name);
        await ready(options?.signal);
        await db.run(
          `INSERT INTO agntn_memory_profiles (namespace, name, created_at) VALUES (?, ?, ?)
           ON CONFLICT (namespace, name) DO NOTHING`,
          [namespace, name, Date.now()],
        );
      }),
    unregister: (name, options) =>
      withCloudflareError(async () => {
        assertProfileName(name);
        await ready(options?.signal);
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
        await ready(options.signal);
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
