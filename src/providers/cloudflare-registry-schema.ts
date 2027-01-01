import type { D1Client } from "@agntn/databases/d1";
import type { registryMigrations } from "../../migrations/index.ts";

declare const MEMORY_REGISTRY_MIGRATIONS: typeof registryMigrations;

/** `createD1` exposes batch only when its binding can roll back all the statements together. */
export interface RegistryDatabase<Statement> extends Pick<D1Client, "all" | "run"> {
  prepare(sql: string, values?: readonly unknown[]): Statement;
  batch(statements: readonly Statement[]): Promise<unknown>;
}

const history = `CREATE TABLE IF NOT EXISTS agntn_memory_migrations (
  name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL
)`;

async function applied(db: Pick<D1Client, "all">): Promise<Map<string, string>> {
  const tables = await db.all(
    "SELECT 1 FROM sqlite_schema WHERE name = 'agntn_memory_migrations' AND type = 'table'",
  );
  if (!tables.length) return new Map();
  const rows = await db.all<{ name: string; checksum: string }>(
    "SELECT name, checksum FROM agntn_memory_migrations",
  );
  return new Map(rows.map(({ name, checksum }) => [name, checksum]));
}

async function migrate<Statement>(db: Readonly<RegistryDatabase<Statement>>): Promise<void> {
  // Only a checkout can load the Node filesystem reader. A Worker gets the same files inline.
  const files = import.meta.bundled
    ? MEMORY_REGISTRY_MIGRATIONS
    : (await import("../../migrations/index.ts")).registryMigrations;
  let done = await applied(db);
  for (const { name, sql, checksum } of files) {
    if (done.has(name)) {
      if (done.get(name) !== checksum) throw new Error(`${name} changed after it was applied`);
      continue;
    }
    try {
      // Claim the name first. A concurrent Worker must not run the same ALTER twice.
      await db.batch([
        db.prepare(history),
        db.prepare(
          "INSERT INTO agntn_memory_migrations (name, checksum, applied_at) VALUES (?, ?, ?)",
          [name, checksum, new Date().toISOString()],
        ),
        db.prepare(sql),
      ]);
    } catch (error) {
      done = await applied(db);
      if (done.get(name) !== checksum) throw error;
    }
  }
}

/** A registry opened later must still check the migration history for changed checksums. */
const pending = new WeakMap<object, Promise<void>>();

function setup<Statement>(db: Readonly<RegistryDatabase<Statement>>): Promise<void> {
  const active = pending.get(db);
  if (active) return active;
  const task = migrate(db).finally(() => {
    pending.delete(db);
  });
  pending.set(db, task);
  return task;
}

/**
 * Registries and indexes starting together on one client share setup. Failed calls can retry.
 * @param db - The Worker's D1 client.
 * @returns {(signal?: AbortSignal) => Promise<void>} A check to run before querying the registry.
 */
export function registrySchema<Statement>(
  db: Readonly<RegistryDatabase<Statement>>,
): (signal?: AbortSignal) => Promise<void> {
  let ready: Promise<void> | undefined;
  return async (signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    ready ??= setup(db).catch((error: unknown) => {
      ready = undefined;
      throw error;
    });
    await ready;
    signal?.throwIfAborted();
  };
}
