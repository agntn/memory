import { MemoryInputError } from "../errors.ts";
import type { MemoryProfile } from "../memory.ts";
import type { AbortOptions, ListOptions, Memory, MemoryListEntry } from "../types.ts";
import { registrySchema, type RegistryDatabase } from "./cloudflare-registry-schema.ts";
import {
  assertListOptions,
  assertNamespaceName,
  assertProfileName,
  MAX_BINDING_LIST_LIMIT,
  withCloudflareError,
} from "./cloudflare.ts";

type Entry = Omit<MemoryListEntry, "summary">;

export type MemoryIndexListOptions = Omit<ListOptions, "sessionId"> & {
  /** Omit to include every session. Pass null for memories with no session. */
  sessionId?: string | null;
};

export interface MemoryIndexPage {
  memories: Entry[];
  cursor?: string;
  /** A scan finished since the last known change. External writes can still be missing. */
  caughtUp: boolean;
}

export type MemoryIndexSyncOptions = AbortOptions & {
  readonly limit?: number;
  /** Discard the checkpoint, not the rows. Use once after a failed index update. */
  readonly restart?: boolean;
};

export interface IndexedMemories {
  newest(options?: Readonly<MemoryIndexListOptions>): Promise<MemoryIndexPage>;
  sync(options?: MemoryIndexSyncOptions): Promise<{ caughtUp: boolean }>;
  stored(memory: Memory): Promise<void>;
  invalidate(): Promise<void>;
  remove(id: string): Promise<void>;
  removeSession(sessionId: string): Promise<void>;
}

export interface CloudflareMemoryIndex {
  readonly namespace: string;
  readonly open: (name: string, source: Required<Pick<MemoryProfile, "list">>) => IndexedMemories;
  readonly removeProfile: (name: string, options?: AbortOptions) => Promise<void>;
}

interface Scan {
  revision: string;
  generation: string | null;
  cursor: string | null;
}

interface Row {
  id: string;
  type: Memory["type"];
  session_id: string | null;
  created_at: number;
  updated_at: number;
}

const scope = "namespace = ? AND profile = ?";
const current = `EXISTS (SELECT 1 FROM agntn_memory_scans WHERE ${scope} AND revision = ?)`;
const dirty = `INSERT INTO agntn_memory_scans (namespace, profile, revision) VALUES (?, ?, ?)
  ON CONFLICT (namespace, profile) DO UPDATE SET revision = excluded.revision, generation = NULL, cursor = NULL`;

function metadata(entry: Readonly<Entry>) {
  return [
    entry.id,
    entry.type,
    entry.sessionId,
    entry.createdAt.getTime(),
    entry.updatedAt.getTime(),
  ];
}

function pageQuery(options: Readonly<MemoryIndexListOptions>) {
  const conditions = [scope];
  const params: (number | string | null)[] = [];
  if (options.sessionId !== undefined) {
    conditions.push("session_id IS ?");
    params.push(options.sessionId);
  }
  if (options.type !== undefined) {
    conditions.push("type = ?");
    params.push(options.type);
  }
  if (options.cursor !== undefined) {
    const cursor = /^(-?\d+):(.+)$/u.exec(options.cursor);
    if (!cursor || !Number.isSafeInteger(Number(cursor[1]))) {
      throw new MemoryInputError("Invalid memory index cursor", { provider: "cloudflare" });
    }
    conditions.push("(created_at, id) < (?, ?)");
    params.push(Number(cursor[1]), cursor[2]!);
  }
  return { where: conditions.join(" AND "), params };
}

function asEntry(row: Readonly<Row>): Entry {
  return {
    id: row.id,
    type: row.type,
    sessionId: row.session_id,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

/**
 * Keep a metadata snapshot for one Workers namespace. The binding still owns every record.
 * @param namespace - The namespace served by the binding.
 * @param db - A transactional client from `createD1(env.DB)`.
 * @returns {CloudflareMemoryIndex} The first operation applies pending migrations.
 */
export function createCloudflareMemoryIndex<Statement>(
  namespace: string,
  db: Readonly<RegistryDatabase<Statement>>,
): CloudflareMemoryIndex {
  assertNamespaceName(namespace);
  if (
    typeof db?.all !== "function" ||
    typeof db.run !== "function" ||
    typeof db.prepare !== "function" ||
    typeof db.batch !== "function"
  ) {
    throw new MemoryInputError("A memory index needs a D1 client with batch support", {
      provider: "cloudflare",
    });
  }
  const ready = registrySchema(db);
  function open(name: string, source: Required<Pick<MemoryProfile, "list">>): IndexedMemories {
    assertProfileName(name);
    const key = [namespace, name];
    const scan = async () =>
      (
        await db.all<Scan>(
          `SELECT revision, generation, cursor FROM agntn_memory_scans WHERE ${scope}`,
          key,
        )
      )[0];
    const change = (statement?: Statement) =>
      withCloudflareError(async () => {
        await ready();
        const reset = db.prepare(dirty, [...key, crypto.randomUUID()]);
        await db.batch(statement === undefined ? [reset] : [reset, statement]);
      });

    function upsert(
      entries: readonly Entry[],
      { generation, revision }: Pick<Scan, "generation" | "revision">,
    ) {
      /** One JSON parameter keeps a whole page below D1's parameter limit. */
      return db.prepare(
        `INSERT OR REPLACE INTO agntn_memory_entries
        (namespace, profile, id, type, session_id, created_at, updated_at, generation)
        SELECT ?, ?, value ->> 0, value ->> 1, value ->> 2, value ->> 3, value ->> 4, ?
        FROM json_each(?) WHERE ${current}`,
        [...key, generation, JSON.stringify(entries.map(metadata)), ...key, revision],
      );
    }

    async function checkpoint({ restart, signal }: MemoryIndexSyncOptions) {
      if (restart) {
        const revision = crypto.randomUUID();
        await db.run(dirty, [...key, revision]);
        return { cursor: undefined, generation: crypto.randomUUID(), revision };
      }
      const existing = await scan();
      signal?.throwIfAborted();
      const before =
        existing ??
        (
          await db.all<Scan>(
            `INSERT INTO agntn_memory_scans (namespace, profile, revision) VALUES (?, ?, ?)
             ON CONFLICT (namespace, profile) DO NOTHING RETURNING revision, generation, cursor`,
            [...key, crypto.randomUUID()],
          )
        )[0];
      if (!before) return undefined;
      const cursor = before.cursor ?? undefined;
      const generation = cursor && before.generation ? before.generation : crypto.randomUUID();
      return { cursor, generation, revision: before.revision };
    }

    async function sync(options: MemoryIndexSyncOptions) {
      const { limit = 100, signal } = options;
      assertListOptions({ limit }, MAX_BINDING_LIST_LIMIT);
      await ready(signal);
      const before = await checkpoint(options);
      signal?.throwIfAborted();
      if (!before) return { caughtUp: false };
      const { generation, cursor } = before;
      const page = await source.list({ limit, cursor, signal });
      signal?.throwIfAborted();
      /** A local change or another scan can revoke this checkpoint while the binding reads. */
      const revision = crypto.randomUUID();
      const statements = [
        db.prepare(
          `UPDATE agntn_memory_scans SET revision = ?, generation = ?, cursor = ?
        WHERE ${scope} AND revision = ?`,
          [revision, generation, page.cursor ?? null, ...key, before.revision],
        ),
        upsert(page.memories, { generation, revision }),
      ];
      if (!page.cursor) {
        statements.push(
          db.prepare(
            `DELETE FROM agntn_memory_entries WHERE ${scope} AND generation <> ? AND ${current}`,
            [...key, generation, ...key, revision],
          ),
        );
      }
      await db.batch(statements);
      return { caughtUp: !page.cursor && (await scan())?.revision === revision };
    }

    async function newest(options: Readonly<MemoryIndexListOptions>): Promise<MemoryIndexPage> {
      assertListOptions(options, MAX_BINDING_LIST_LIMIT);
      const { where, params } = pageQuery(options);
      const limit = options.limit ?? 25;
      await ready(options.signal);
      /** The scan status and even an empty page must come from the same snapshot. */
      const rows = await db.all<(Row | { id: null }) & { complete: number }>(
        `SELECT generation IS NOT NULL AND cursor IS NULL AS complete, page.*
         FROM agntn_memory_scans LEFT JOIN (
           SELECT id, type, session_id, created_at, updated_at FROM agntn_memory_entries
           WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?
         ) AS page ON TRUE WHERE ${scope}
         ORDER BY created_at DESC, id DESC`,
        [...key, ...params, limit + 1, ...key],
      );
      const caughtUp = rows[0]?.complete === 1;
      const entries = rows.filter((row) => row.id !== null);
      const more = entries.length > limit;
      if (more) entries.pop();
      const last = entries.at(-1);
      return {
        memories: entries.map(asEntry),
        caughtUp,
        ...(more && last ? { cursor: `${last.created_at}:${last.id}` } : {}),
      };
    }

    return {
      newest: (options = {}) => withCloudflareError(() => newest(options)),
      sync: (options = {}) => withCloudflareError(() => sync(options)),
      invalidate: () => change(),
      stored: (memory) =>
        change(
          db.prepare(
            `INSERT OR REPLACE INTO agntn_memory_entries
        (namespace, profile, id, type, session_id, created_at, updated_at, generation) VALUES (?, ?, ?, ?, ?, ?, ?, '')`,
            [...key, ...metadata(memory)],
          ),
        ),
      remove: (id) =>
        change(
          db.prepare(`DELETE FROM agntn_memory_entries WHERE ${scope} AND id = ?`, [...key, id]),
        ),
      removeSession: (id) =>
        change(
          db.prepare(`DELETE FROM agntn_memory_entries WHERE ${scope} AND session_id = ?`, [
            ...key,
            id,
          ]),
        ),
    };
  }
  return {
    namespace,
    open,
    removeProfile: (name, options) =>
      withCloudflareError(async () => {
        assertProfileName(name);
        await ready(options?.signal);
        await db.batch([
          db.prepare(`DELETE FROM agntn_memory_scans WHERE ${scope}`, [namespace, name]),
          db.prepare(`DELETE FROM agntn_memory_entries WHERE ${scope}`, [namespace, name]),
        ]);
      }),
  };
}
