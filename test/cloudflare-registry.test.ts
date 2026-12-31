import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { readMigrations } from "@agntn/databases";
import { createD1 } from "@agntn/databases/d1/binding";
import { expect, expectTypeOf, it, vi } from "vite-plus/test";
import { ulidAt } from "../extensions/shared/memory-ids.ts";
import { createMemoryAiTools } from "../src/ai.ts";
import { createHttpHandler } from "../src/http.ts";
import {
  type AgentMemoryNamespaceBinding,
  type AgentMemoryProfileBinding,
  CloudflareMemoryProvider,
  createCloudflareProfileRegistry,
  type Memory,
  MemoryInputError,
  MemoryNetworkError,
  MemoryProfileRegistryError,
  migrateMemories,
} from "../src/index.ts";

/* The binding side of createD1. SQLite runs the registry's actual statements. */
class Statement {
  readonly db: DatabaseSync;
  readonly sql: string;
  values: SQLInputValue[] = [];

  constructor(db: DatabaseSync, sql: string) {
    this.db = db;
    this.sql = sql;
  }

  bind(...values: SQLInputValue[]) {
    this.values = values;
    return this;
  }

  execute() {
    const { changes } = this.db.prepare(this.sql).run(...this.values);
    return { meta: { changes: Number(changes) } };
  }

  async run() {
    return this.execute();
  }

  async all<T>() {
    return { results: this.db.prepare(this.sql).all(...this.values) as T[] };
  }

  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.values) as T | undefined) ?? null;
  }
}

function directory(db: DatabaseSync, namespace = "support") {
  const client = createD1({
    prepare: (sql) => new Statement(db, sql),
    async batch(statements: readonly Statement[]) {
      db.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.execute());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  });
  return createCloudflareProfileRegistry(namespace, client);
}

const record: Memory = {
  id: "old",
  type: "fact",
  content: "Keep the window open.",
  summary: "Open window",
  sessionId: "chat",
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

function worker() {
  const profile = {
    remember: vi.fn(async () => ({ ...record, id: "new" })),
    ingest: vi.fn(async () => undefined),
    recall: async () => ({ count: 0, candidates: [] }),
    list: async () => ({ memories: [] }),
    get: async () => ({ ...record, id: "new" }),
    delete: vi.fn(async () => record),
    deleteSession: async () => undefined,
    getSummary: async () => ({ summary: "" }),
  } satisfies AgentMemoryProfileBinding;
  const binding = {
    getProfile: vi.fn(async (name: string) =>
      name === "source"
        ? { ...profile, list: async () => ({ memories: [record] }), get: async () => record }
        : profile,
    ),
    deleteProfile: vi.fn(async () => undefined),
  } satisfies AgentMemoryNamespaceBinding;
  return { binding, profile };
}

it("migrates once when two Workers start together, without touching the app's history", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE d1_migrations (name TEXT PRIMARY KEY);
    INSERT INTO d1_migrations VALUES ('0001_profiles.sql');
    CREATE TABLE databases_migrations (name TEXT PRIMARY KEY);`);
  const registry = directory(db);
  const second = directory(db);
  await Promise.all([
    registry.register("alice"),
    registry.register("bob"),
    second.register("carol"),
  ]);
  const history = db.prepare("SELECT name, checksum FROM agntn_memory_migrations ORDER BY name");
  expect(history.all()).toEqual(
    (await readMigrations()).map(({ name, checksum }) => ({ name, checksum })),
  );
  expect(db.prepare("SELECT * FROM d1_migrations").all()).toEqual([{ name: "0001_profiles.sql" }]);
  expect(db.prepare("SELECT * FROM databases_migrations").all()).toEqual([]);
  db.exec("PRAGMA query_only = ON");
  const { profiles } = await directory(db).listProfiles();
  expect(profiles.map(({ name }) => name)).toEqual(["alice", "bob", "carol"]);
});

it("keeps existing names and refuses to overwrite a different migration", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE agntn_memory_profiles (
    namespace TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (namespace, name)
  );
  INSERT INTO agntn_memory_profiles VALUES ('support', 'alice', 1000)`);
  expect(await directory(db).listProfiles()).toEqual({
    profiles: [{ name: "alice", createdAt: new Date(1000) }],
  });
  db.exec("UPDATE agntn_memory_migrations SET checksum = 'changed'");
  await expect(directory(db).unregister("alice")).rejects.toThrow("changed after it was applied");
  expect(db.prepare("SELECT name FROM agntn_memory_profiles").all()).toEqual([{ name: "alice" }]);
});

it("rolls a failed migration back and retries on the next registry call", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE app (id INTEGER); CREATE INDEX agntn_memory_profiles ON app (id)");
  const registry = directory(db);
  await expect(registry.unregister("alice")).rejects.toThrow("index");
  expect(
    db.prepare("SELECT name FROM sqlite_schema WHERE name = 'agntn_memory_migrations'").get(),
  ).toBeUndefined();
  db.exec("DROP INDEX agntn_memory_profiles");
  await registry.unregister("alice");
  expect(await registry.listProfiles()).toEqual({ profiles: [] });
});

it("lists only registered names, even when two namespaces share a D1 database", async () => {
  using db = new DatabaseSync(":memory:");
  const registry = directory(db);
  const other = directory(db, "billing");
  const { binding } = worker();
  const provider = new CloudflareMemoryProvider({ binding, registry });
  expect(provider.capabilities.listProfiles).toBe(true);
  expect(await provider.listProfiles?.()).toEqual([]);
  await registry.register("bob");
  await other.register("alice");
  await other.register("carol");
  await registry.register("alice");
  db.prepare("UPDATE agntn_memory_profiles SET created_at = 1000 WHERE name = ?").run("alice");
  await registry.register("alice");
  const first = await registry.listProfiles({ limit: 1 });
  expect(first).toEqual({
    profiles: [{ name: "alice", createdAt: new Date(1000) }],
    cursor: "alice",
  });
  expect(await provider.listProfiles?.()).toEqual(["alice", "bob"]);
  await registry.unregister("alice");
  expect(await registry.listProfiles({ limit: 1, cursor: first.cursor })).toEqual({
    profiles: [{ name: "bob", createdAt: expect.any(Date) }],
  });
  expect(await provider.listProfiles?.()).toEqual(["bob"]);
  expect((await other.listProfiles()).profiles.map(({ name }) => name)).toEqual(["alice", "carol"]);
  expect(binding.getProfile).not.toHaveBeenCalled();
  expect(binding.deleteProfile).not.toHaveBeenCalled();
});

it("drains a second page without reopening profiles", async () => {
  using db = new DatabaseSync(":memory:");
  const registry = directory(db);
  const { binding } = worker();
  const provider = new CloudflareMemoryProvider({ binding, registry });
  const names = Array.from({ length: 501 }, (_, i) => `user-${1000 + i}`);
  for (const name of names) await registry.register(name);
  expect(await provider.listProfiles?.()).toEqual(names);
  expect(binding.getProfile).not.toHaveBeenCalled();
});

it("registers successful writes, not opens, reads or failed binding calls", async () => {
  using db = new DatabaseSync(":memory:");
  const registry = directory(db);
  const { binding, profile } = worker();
  const provider = new CloudflareMemoryProvider({ binding, registry });
  const alice = await provider.getProfile("alice");
  const bob = await provider.getProfile("bob");
  await alice.list();
  await bob.recall("window");
  profile.remember.mockRejectedValueOnce(new Error("refused"));
  profile.ingest.mockRejectedValueOnce(new Error("not submitted"));
  await expect(alice.remember(record)).rejects.toThrow("refused");
  await expect(bob.ingest([{ role: "user", content: record.content }])).rejects.toThrow(
    "not submitted",
  );
  expect(await provider.listProfiles?.()).toEqual([]);
  expect(await alice.remember(record)).toMatchObject({ id: "new" });
  await bob.ingest([{ role: "user", content: record.content }]);
  await alice.delete("old");
  await bob.deleteSession("chat");
  binding.deleteProfile.mockRejectedValueOnce(new Error("not deleted"));
  await expect(provider.deleteProfile("alice")).rejects.toThrow("not deleted");
  expect(db.prepare("SELECT * FROM agntn_memory_profiles ORDER BY name").all()).toEqual([
    { namespace: "support", name: "alice", created_at: expect.any(Number) },
    { namespace: "support", name: "bob", created_at: expect.any(Number) },
  ]);
  await provider.deleteProfile("alice");
  expect(await provider.listProfiles?.()).toEqual(["bob"]);
});

it("rejects invalid scope and page input before D1 and honors cancellation", async () => {
  using db = new DatabaseSync(":memory:");
  expect(() => directory(db, "Other")).toThrow(MemoryInputError);
  expect(() => {
    Reflect.apply(createCloudflareProfileRegistry, undefined, ["support", db]);
  }).toThrow("needs a D1 client");
  const registry = directory(db);
  const bindingForBilling = worker().binding;
  expect(
    () =>
      new CloudflareMemoryProvider({ binding: bindingForBilling, namespace: "billing", registry }),
  ).toThrow("must match");
  expect(bindingForBilling.getProfile).not.toHaveBeenCalled();
  expect(() => {
    Reflect.construct(CloudflareMemoryProvider, [{ namespace: "support", registry }]);
  }).toThrow("needs a Workers binding");
  await expect(registry.register("..")).rejects.toThrow(MemoryInputError);
  await expect(registry.unregister("Alice")).rejects.toThrow(MemoryInputError);
  await expect(registry.listProfiles({ limit: 501 })).rejects.toThrow(MemoryInputError);
  await expect(registry.listProfiles({ cursor: "bad/name" })).rejects.toThrow(MemoryInputError);
  const signal = AbortSignal.abort(new Error("cancelled"));
  await expect(registry.listProfiles({ signal })).rejects.toThrow("cancelled");
  expect(db.prepare("SELECT name FROM sqlite_schema").all()).toEqual([]);
  const { binding, profile } = worker();
  const provider = new CloudflareMemoryProvider({ binding, registry });
  await expect(provider.listProfiles?.({ signal })).rejects.toThrow("cancelled");
  await expect(registry.register("alice", { signal })).rejects.toThrow("cancelled");
  const alice = await provider.getProfile("alice");
  await expect(alice.remember(record, { signal })).rejects.toThrow("cancelled");
  expect(profile.remember).not.toHaveBeenCalled();
  const controller = new AbortController();
  profile.remember.mockImplementationOnce(async () => {
    controller.abort();
    return record;
  });
  await alice.remember(record, { signal: controller.signal });
  await expect(provider.deleteProfile("alice", { signal })).rejects.toThrow("cancelled");
  expect(await provider.listProfiles?.()).toEqual(["alice"]);
});

it("reports the committed operation when D1 fails, without replaying it", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec("PRAGMA query_only = ON");
  const registry = directory(db);
  const { binding, profile } = worker();
  const provider = new CloudflareMemoryProvider({ binding, registry });
  const selected = await provider.getProfile("alice");
  const write = selected.remember(record);
  await expect(write).rejects.toBeInstanceOf(MemoryProfileRegistryError);
  await expect(write).rejects.toMatchObject({
    memoryId: "new",
    namespace: "support",
    profile: "alice",
    operation: "register",
    message: expect.stringContaining('Retry only registry.register("alice")'),
  });
  await expect(selected.ingest([{ role: "user", content: record.content }])).rejects.toThrow(
    "Submitted messages to support/alice",
  );
  await expect(provider.deleteProfile("alice")).rejects.toMatchObject({
    operation: "unregister",
    message: expect.stringContaining("Deleted profile support/alice"),
  });
  expect(profile.remember).toHaveBeenCalledTimes(1);
  expect(profile.ingest).toHaveBeenCalledTimes(1);
  expect(binding.deleteProfile).toHaveBeenCalledTimes(1);
});

it("registers a write confirmed by a session lookup after the binding lost its answer", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec("PRAGMA query_only = ON");
  const registry = directory(db);
  const { profile, binding: original } = worker();
  let stored = record;
  const remember = vi.fn(async () => {
    stored = { ...record, id: ulidAt(Date.now()) };
    throw new MemoryNetworkError("lost answer");
  });
  const binding = {
    ...original,
    getProfile: async () => ({
      ...profile,
      remember,
      list: async () => ({ memories: [stored] }),
      get: async () => stored,
    }),
  };
  const options = { binding, registry, namespace: "support", profile: "alice", sessionId: "chat" };
  const tools = createMemoryAiTools(options);
  const input = { content: record.content };
  const call = { toolCallId: "recovery", messages: [], context: {} };
  const failed = tools.memory_remember.execute!(input, call);
  await expect(failed).rejects.toThrow('Retry only registry.register("alice")');
  await expect(failed).rejects.toMatchObject({
    cause: { operation: "register", memoryId: stored.id },
  });
  expect(remember).toHaveBeenCalledTimes(1);
  db.exec("PRAGMA query_only = OFF");
  const bob = createMemoryAiTools({ ...options, profile: "bob" });
  const result = (await bob.memory_remember.execute!(input, call)) as { text: string };
  expect(result.text).toContain("landed:");
  expect((await registry.listProfiles()).profiles.map(({ name }) => name)).toEqual(["bob"]);
  expect(remember).toHaveBeenCalledTimes(2);
});

it("explains how to finish copies and supersession when only registration failed", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec("PRAGMA query_only = ON");
  const registry = directory(db);
  const { binding, profile } = worker();
  const tools = createMemoryAiTools({ namespace: "support", profile: "alice", binding, registry });
  const call = { toolCallId: "partial", messages: [], context: {} };
  const team = { namespace: "support", profile: "team" };
  const failed = tools.memory_remember.execute!(
    { content: "Remember this", copies: [team], copySource: true },
    call,
  );
  await expect(failed).rejects.toThrow('Stored memory "new" in support/alice');
  await expect(failed).rejects.toThrow(
    "No copy was written. Run memory_remember without copies once per missing profile: support/team",
  );
  await expect(failed).rejects.toThrow(
    JSON.stringify('\n\nCopied from memory "new" in support/alice.'),
  );
  const replacement = tools.memory_supersede.execute!(
    {
      oldMemoryId: "old",
      content: "Revised",
      query: "window",
      copies: [{ ...team, oldMemoryId: "other" }],
    },
    call,
  );
  await expect(replacement).rejects.toThrow(
    'memory_supersession_resume with oldMemoryId "old" and replacementMemoryId "new". No copy was touched.',
  );
  expect(profile.remember).toHaveBeenCalledTimes(2);
  expect(profile.delete).not.toHaveBeenCalled();
});

it("repairs a reused migration target before deleting the source, without a second write", async () => {
  using db = new DatabaseSync(":memory:");
  const registry = directory(db);
  const { profile, binding } = worker();
  const stored = { ...record, id: "new" };
  const records: Memory[] = [];
  const remember = vi.fn(async () => {
    records.push(stored);
    throw new MemoryNetworkError("lost answer");
  });
  const target = {
    ...profile,
    remember,
    list: async () => ({ memories: records }),
    get: async () => stored,
  };
  const provider = new CloudflareMemoryProvider({
    binding: {
      ...binding,
      getProfile: async (name) => (name === "target" ? target : binding.getProfile(name)),
    },
    registry,
  });
  const route = {
    from: await provider.getProfile("source"),
    to: await provider.getProfile("target"),
  };
  await expect(migrateMemories(route)).rejects.toThrow("lost answer");
  db.exec("PRAGMA query_only = ON");
  const memories = [{ from: "old", to: "new", skipped: true, superseded: false }];
  await expect(migrateMemories(route)).rejects.toMatchObject({
    memories,
    deleted: 0,
    cause: { operation: "register" },
  });
  expect(profile.delete).not.toHaveBeenCalled();
  db.exec("PRAGMA query_only = OFF");
  expect(await migrateMemories(route)).toEqual({ listed: 1, memories, deleted: 1 });
  expect(await provider.listProfiles?.()).toEqual(["target"]);
  expect(remember).toHaveBeenCalledTimes(1);
  expect(profile.delete).toHaveBeenCalledTimes(1);
});

it("keeps the migration id map and source when only registration fails", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec("PRAGMA query_only = ON");
  const registry = directory(db);
  const { binding, profile } = worker();
  const provider = new CloudflareMemoryProvider({ binding, registry });
  const route = {
    from: await provider.getProfile("source"),
    to: await provider.getProfile("target"),
  };
  const memories = [{ from: "old", to: "new", skipped: false, superseded: false }];
  await expect(migrateMemories(route)).rejects.toMatchObject({
    memories,
    deleted: 0,
    cause: { operation: "register" },
  });
  expect(profile.delete).not.toHaveBeenCalled();
  db.exec("PRAGMA query_only = OFF");
  const other = await provider.getProfile("other");
  expect(await migrateMemories({ from: route.from, to: other })).toEqual({
    listed: 1,
    memories,
    deleted: 1,
  });
  expect(await provider.listProfiles?.()).toEqual(["other"]);
});

it("lists binding writes and copies over AI and HTTP without crossing the lock or namespace", async () => {
  using db = new DatabaseSync(":memory:");
  const registry = directory(db);
  const { binding } = worker();
  const options = { binding, registry, namespace: "support", profile: "alice" };
  const tools = createMemoryAiTools(options);
  const locked = createMemoryAiTools({ ...options, locked: true, profile: "bob" });
  expectTypeOf(tools).toHaveProperty("memory_profile_list");
  expectTypeOf(tools).not.toHaveProperty("memory_namespace_list");
  expectTypeOf(locked).not.toHaveProperty("memory_profile_list");
  expect(locked).not.toHaveProperty("memory_profile_list");
  expect(tools).not.toHaveProperty("memory_namespace_list");
  expect(tools.memory_profile_list.description).toContain("registered");
  const call = { toolCallId: "registry", messages: [], context: {} };
  await locked.memory_remember.execute!({ content: "Hello" }, call);
  expect((await registry.listProfiles()).profiles.map(({ name }) => name)).toEqual(["bob"]);
  await registry.unregister("bob");
  await tools.memory_remember.execute!(
    {
      content: "Shared",
      copies: [{ namespace: "support", profile: "team" }],
    },
    call,
  );
  binding.getProfile.mockClear();
  await expect(tools.memory_profile_list.execute!({ namespace: "billing" }, call)).rejects.toThrow(
    "serves only namespace support",
  );
  const first = (await tools.memory_profile_list.execute!(
    { namespace: "support", limit: 1 },
    call,
  )) as { text: string };
  expect(JSON.parse(first.text)).toEqual({
    namespace: "support",
    profiles: [{ name: "alice", createdAt: expect.any(String) }],
    cursor: "alice",
    hasMore: true,
  });
  const request = () =>
    new Request("https://example.com/memory_profile_list", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ namespace: "support", cursor: "alice" }),
    });
  const response = await createHttpHandler(options).fetch(request());
  expect(response.status).toBe(200);
  const result = (await response.json()) as { text: string };
  expect(JSON.parse(result.text)).toEqual({
    namespace: "support",
    profiles: [{ name: "team", createdAt: expect.any(String) }],
    cursor: null,
    hasMore: false,
  });
  const denied = await createHttpHandler({ ...options, locked: true }).fetch(request());
  expect(denied.status).toBe(404);
  expect(binding.getProfile).not.toHaveBeenCalled();
  await tools.memory_profile_delete.execute!({ namespace: "support", profile: "team" }, call);
  expect((await registry.listProfiles()).profiles.map(({ name }) => name)).toEqual(["alice"]);
  expect(() => createMemoryAiTools({ ...options, namespace: "billing" })).toThrow("must match");
  expect(() => createHttpHandler({ ...options, binding: undefined, locked: true })).toThrow(
    "must match",
  );
});
