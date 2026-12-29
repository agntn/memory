import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI as OmpExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import piMemoryExtension from "../extensions/pi/memory.ts";
import ompMemoryExtension from "../extensions/omp/memory.ts";
import {
  MemoryHttpError,
  MemoryNetworkError,
  MemoryNotFoundError,
  MemoryServerError,
} from "../src/errors.ts";
import { execFileSync } from "node:child_process";
import { createTurnIngest, ingestMessages } from "../extensions/shared/memory-ingest-turns.ts";
import {
  configuredPiOpenBotChannels,
  configuredProjects,
  memoryConfigPath,
} from "../extensions/shared/memory-scope.ts";
import { DatabaseSync } from "node:sqlite";
import { openBotDatabasePath, openBotSegments } from "../extensions/shared/memory-openbot.ts";
import { createIngestRouter } from "../extensions/shared/memory-ingest-routes.ts";
import { remoteMemoryScope, remoteRepository } from "../extensions/shared/memory-project-scope.ts";
import { memoryToolExecutors } from "../extensions/shared/memory-tools.ts";
import { hostSessionId } from "../extensions/shared/memory-tool-definitions.ts";

vi.mock("@earendil-works/pi-tui", () => ({ Text: class Text {} }));

type Handler = (event: unknown, ctx: unknown) => unknown;

/* Message content as the ingest sends it: the text, then its author when the host knows one. */
const stamped = (text: string, author?: string) =>
  author === undefined ? text : `${text}\n\nauthor: ${author}`;

type IngestSpy = { mock: { calls: Parameters<typeof memoryToolExecutors.ingest>[] } };

/* Calls outside `default/default`, the copy every message also gets, for tests about the scope. */
const scoped = (spy: IngestSpy) =>
  spy.mock.calls.filter(
    ([params]) => `${params.namespace}/${params.profile}` !== "default/default",
  );

afterEach(() => {
  notify.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/* Load the Pi extension and keep the event handlers it registers. */
function loadPi(commands: readonly object[] = []): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  piMemoryExtension({
    registerTool() {},
    getCommands: () => commands,
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI);
  return handlers;
}

const notify = vi.fn();
const ctx = {
  cwd: "/workspace/movie-enigma",
  sessionManager: { getSessionId: () => "pi-session-123", getSessionFile: () => undefined },
  ui: { notify },
  getSystemPrompt: () => "You are Pi.",
};

/* Replay one exchange: the user's prompt, an assistant reply with a tool call, its result. */
async function exchange(handlers: Map<string, Handler>, prompt: string, at: number) {
  const messageEnd = handlers.get("message_end")!;
  await messageEnd({ message: { role: "user", content: prompt, timestamp: at } }, ctx);
  await messageEnd(
    {
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hidden" },
          { type: "text", text: `re: ${prompt}` },
          { type: "toolCall", id: "t", name: "read", arguments: {} },
        ],
        timestamp: at + 1,
      },
    },
    ctx,
  );
  await messageEnd({ message: { role: "toolResult", content: "file body", timestamp: at } }, ctx);
  await handlers.get("turn_end")!({}, ctx);
}

/* What the agent reads when the project's namespace isn't there. */
const MISSING_ACME =
  "agntn/memory: namespace acme doesn't exist, so this session's conversation can't be ingested into acme/widgets. Create it with memory_namespace_create and the next ingest goes there. If the project already lives in another namespace, tell the user to map acme/widgets to it in projects in /nonexistent/agntn-memory-tests/agntn/memory.json instead.";

/* A checkout whose origin names a project nobody made a namespace for. */
function widgetsRepo(origin = "https://github.com/acme/widgets"): string {
  const repo = mkdtempSync(join(tmpdir(), "agntn-memory-repo-"));
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", origin]);
  return repo;
}

/* A config home holding this `agntn/memory.json`, set as XDG_CONFIG_HOME for Pi and OMP. */
function memorySettings(config: object): string {
  const piDir = mkdtempSync(join(tmpdir(), "agntn-memory-pi-"));
  mkdirSync(join(piDir, "agntn"), { recursive: true });
  writeFileSync(join(piDir, "agntn", "memory.json"), JSON.stringify(config));
  vi.stubEnv("XDG_CONFIG_HOME", piDir);
  return piDir;
}

describe("Pi turn ingest", () => {
  it("ingests every tenth turn when nothing sets a count", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const handlers = loadPi();

    for (let turn = 0; turn < 9; turn += 1) await exchange(handlers, `turn ${turn}`, turn);
    expect(ingest).not.toHaveBeenCalled();
    await exchange(handlers, "turn 9", 9);
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    expect(scoped(ingest)).toHaveLength(1);
    expect(scoped(ingest)[0]![0].messages).toHaveLength(20);
  });

  it("sends the conversation with its secrets struck", async () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    vi.stubEnv("AGNTN_MEMORY_REDACT", '[{"name":"ticket","pattern":"ACME-\\\\d+"}]');
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    const bodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(String(init?.body));
        return Response.json({ success: true, result: null });
      }),
    );
    const wif = "5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ";
    const handlers = loadPi();

    await exchange(handlers, `ACME-42 is done, my key is ${wif}`, 1);
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);

    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(body).not.toMatch(/ACME-42|5HueCGU8/u);
    expect(bodies[0]).toContain("[redacted:ticket] is done, my key is [redacted:wif]");
  });

  it("strikes a key before cutting a long message, so neither piece carries half of it", async () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    vi.stubEnv("AGNTN_MEMORY_REDACT", '[{"name":"ticket","pattern":"T-\\\\d"}]');
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    const bodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(String(init?.body));
        return Response.json({ success: true, result: null });
      }),
    );
    const wif = "5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ";
    const handlers = loadPi();

    await handlers.get("message_end")!(
      { message: { role: "user", content: `${"T-1".repeat(10_900)}${wif} tail` } },
      ctx,
    );
    await handlers.get("turn_end")!({}, ctx);
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);

    expect(notify).not.toHaveBeenCalled();
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      expect(body).not.toMatch(/T-1|5HueCGU8|bTLvyTJ/u);
    }
  });

  it("strikes a PEM key whose header and body sit in different text parts", async () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    const bodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        bodies.push(String(init?.body));
        return Response.json({ success: true, result: null });
      }),
    );
    const handlers = loadPi();
    const content = [
      { type: "text", text: "-----BEGIN PRIVATE KEY-----" },
      { type: "text", text: "c2VjcmV0cGF5bG9hZA==\n-----END PRIVATE KEY-----" },
    ];

    await handlers.get("message_end")!({ message: { role: "user", content } }, ctx);
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);

    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(body).not.toContain("c2VjcmV0cGF5bG9hZA");
  });

  it("switches off with a count of 0", () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    expect(loadPi().size).toBe(0);
  });

  it("ingests into the project its remote names, upstream before origin", async () => {
    const repo = mkdtempSync(join(tmpdir(), "agntn-memory-repo-"));
    try {
      execFileSync("git", ["init", "-q", repo]);
      execFileSync("git", [
        "-C",
        repo,
        "remote",
        "add",
        "origin",
        "git@github.com:oritwoen/Fork.git",
      ]);
      execFileSync("git", [
        "-C",
        repo,
        "remote",
        "add",
        "upstream",
        "https://github.com/agntn/my.repo",
      ]);
      vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
      vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "aeitwoen");
      vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
      const ingest = vi
        .spyOn(memoryToolExecutors, "ingest")
        .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
      const handlers = loadPi();
      const inRepo = { ...ctx, cwd: repo };

      await handlers.get("message_end")!({ message: { role: "user", content: "hi" } }, inRepo);
      await handlers.get("turn_end")!({}, inRepo);
      await handlers.get("session_shutdown")!({ reason: "quit" }, inRepo);

      expect(scoped(ingest).map(([params]) => `${params.namespace}/${params.profile}`)).toEqual([
        "agntn/my-repo",
        "default/agntn",
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("copies a project's turns to its owner in default, one run each", async () => {
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const host = (cwd: string) => ({
      cwd,
      sessionFile: () => undefined,
      systemPrompt: () => "",
      warn: () => {},
    });
    const repo = mkdtempSync(join(tmpdir(), "agntn-memory-repo-"));
    try {
      execFileSync("git", ["init", "-q", repo]);
      execFileSync("git", [
        "-C",
        repo,
        "remote",
        "add",
        "origin",
        "https://github.com/danielroe/forges.git",
      ]);
      const turns = createTurnIngest(50);
      const router = createIngestRouter({});
      for (const content of ["one", "two"]) {
        turns.add(router.route({ role: "user", content }, host(repo)));
      }
      await turns.flush({ warn: notify });
      execFileSync("git", [
        "-C",
        repo,
        "remote",
        "set-url",
        "origin",
        "https://github.com/default/x.git",
      ]);
      const own = createIngestRouter({});
      turns.add(own.route({ role: "user", content: "three" }, host(repo)));
      await turns.flush({ warn: notify });

      expect(
        scoped(ingest).map(([params]) => [
          `${params.namespace}/${params.profile}`,
          params.messages.map(({ content }) => content),
        ]),
      ).toEqual([
        ["danielroe/forges", ["one", "two"]],
        ["default/danielroe", ["one", "two"]],
        ["default/x", ["three"]],
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("falls back to the bound scope when the project's namespace doesn't exist", async () => {
    const repo = mkdtempSync(join(tmpdir(), "agntn-memory-repo-"));
    try {
      execFileSync("git", ["init", "-q", repo]);
      execFileSync("git", [
        "-C",
        repo,
        "remote",
        "add",
        "origin",
        "https://github.com/oritwoen/website.git",
      ]);
      vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
      vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "aeitwoen");
      vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
      const ingest = vi
        .spyOn(memoryToolExecutors, "ingest")
        .mockRejectedValueOnce(new MemoryNotFoundError("namespace 'oritwoen' not found", 404))
        .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
      const handlers = loadPi();
      const inRepo = { ...ctx, cwd: repo };

      for (const content of ["one", "two"]) {
        await handlers.get("message_end")!({ message: { role: "user", content } }, inRepo);
        await handlers.get("turn_end")!({}, inRepo);
        await handlers.get("session_shutdown")!({ reason: "quit" }, inRepo);
      }

      expect(scoped(ingest).map(([params]) => `${params.namespace}/${params.profile}`)).toEqual([
        "oritwoen/website",
        "aeitwoen/oritwoen",
        "default/oritwoen",
        "aeitwoen/oritwoen",
        "default/oritwoen",
      ]);
      expect(notify).toHaveBeenCalledWith(
        "Memory namespace oritwoen doesn't exist, so oritwoen/website goes to aeitwoen/oritwoen until it does.",
        "warning",
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("tells the agent about a missing project namespace on its first run", async () => {
    const repo = widgetsRepo();
    try {
      vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "notes");
      vi.stubEnv("AGNTN_MEMORY_PROFILE", "main");
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
      const getNamespace = vi
        .spyOn(memoryToolExecutors, "getNamespace")
        .mockRejectedValue(new MemoryNotFoundError("namespace 'acme' not found", 404));
      vi.spyOn(memoryToolExecutors, "ingest").mockRejectedValue(
        new MemoryNotFoundError("namespace 'acme' not found", 404),
      );
      const handlers = loadPi();
      const inRepo = { ...ctx, cwd: repo };
      const start = handlers.get("before_agent_start")!;

      await handlers.get("session_start")!({ reason: "startup" }, inRepo);
      expect(await start({}, inRepo)).toEqual({
        message: { customType: "agntn-memory", content: MISSING_ACME, display: true },
      });
      expect(getNamespace.mock.calls.map(([params]) => params)).toEqual([{ namespace: "acme" }]);

      await handlers.get("message_end")!({ message: { role: "user", content: "one" } }, inRepo);
      await handlers.get("session_shutdown")!({ reason: "quit" }, inRepo);
      expect(notify).toHaveBeenCalledWith(
        "Memory namespace acme doesn't exist, so acme/widgets goes to notes/main until it does.",
        "warning",
      );
      expect(await start({}, inRepo)).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("holds the first run five seconds for the answer, then tells the agent on the next", async () => {
    const repo = widgetsRepo();
    try {
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
      const lookup = Promise.withResolvers<never>();
      vi.spyOn(memoryToolExecutors, "getNamespace").mockReturnValue(lookup.promise);
      const inRepo = { ...ctx, cwd: repo };
      const start = loadPi().get("before_agent_start")!;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      const first = Promise.resolve(start({}, inRepo));
      await vi.advanceTimersByTimeAsync(4999);
      const early = await Promise.race([first, Promise.resolve("still waiting")]);
      await vi.advanceTimersByTimeAsync(1);
      expect([early, await first]).toEqual(["still waiting", undefined]);

      lookup.reject(new MemoryNotFoundError("namespace 'acme' not found", 404));
      await vi.advanceTimersByTimeAsync(0);
      expect(await start({}, inRepo)).toEqual({
        message: { customType: "agntn-memory", content: MISSING_ACME, display: true },
      });
      expect(await start({}, inRepo)).toBeUndefined();
    } finally {
      vi.useRealTimers();
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it.each([
    ["exists", () => Promise.resolve({ content: [], details: {} })],
    ["can't be checked", () => Promise.reject(new MemoryServerError("down", 503))],
  ])("says nothing when the project's namespace %s", async (_case, answer) => {
    const repo = widgetsRepo();
    try {
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
      const getNamespace = vi.spyOn(memoryToolExecutors, "getNamespace").mockImplementation(answer);
      const inRepo = { ...ctx, cwd: repo };
      const start = loadPi().get("before_agent_start")!;

      expect(await start({}, inRepo)).toBeUndefined();
      expect(getNamespace).toHaveBeenCalledTimes(1);
      expect(await start({}, inRepo)).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("goes back to the project once the agent creates its namespace", async () => {
    const repo = widgetsRepo();
    try {
      vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "notes");
      vi.stubEnv("AGNTN_MEMORY_PROFILE", "main");
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
      let exists = false;
      const ingest = vi.spyOn(memoryToolExecutors, "ingest").mockImplementation(async (params) => {
        if (params.namespace === "acme" && !exists)
          throw new MemoryNotFoundError("namespace 'acme' not found", 404);
        return { content: [{ type: "text", text: "submitted" }], details: {} };
      });
      const handlers = loadPi();
      const inRepo = { ...ctx, cwd: repo };
      const said = async (content: string) => {
        await handlers.get("message_end")!({ message: { role: "user", content } }, inRepo);
        await handlers.get("session_shutdown")!({ reason: "quit" }, inRepo);
        return scoped(ingest)
          .splice(0)
          .map(([params]) => `${params.namespace}/${params.profile}`);
      };
      const result = async (toolName: string, isError: boolean) =>
        handlers.get("tool_result")!({ toolName, isError, input: { namespace: "acme" } }, inRepo);
      const note = {
        message: { customType: "agntn-memory", content: MISSING_ACME, display: true },
      };
      const start = handlers.get("before_agent_start")!;

      expect(await said("one")).toEqual(["acme/widgets", "notes/main", "default/acme"]);
      expect(await start({}, inRepo)).toEqual(note);
      await result("memory_namespace_create", true);
      await result("memory_namespace_get", false);
      ingest.mockClear();
      expect(await said("two")).toEqual(["notes/main", "default/acme"]);

      await result("memory_namespace_create", false);
      ingest.mockClear();
      expect(await said("three")).toEqual(["acme/widgets", "notes/main", "default/acme"]);
      expect(await start({}, inRepo)).toEqual(note);

      exists = true;
      await result("memory_namespace_create", false);
      ingest.mockClear();
      expect(await said("four")).toEqual(["acme/widgets", "default/acme"]);
      expect(await start({}, inRepo)).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("drops the note for a namespace the agent created before reading it", async () => {
    const repo = widgetsRepo();
    try {
      vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "notes");
      vi.stubEnv("AGNTN_MEMORY_PROFILE", "main");
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
      vi.spyOn(memoryToolExecutors, "ingest").mockRejectedValueOnce(
        new MemoryNotFoundError("namespace 'acme' not found", 404),
      );
      const handlers = loadPi();
      const inRepo = { ...ctx, cwd: repo };

      await handlers.get("message_end")!({ message: { role: "user", content: "one" } }, inRepo);
      await handlers.get("session_shutdown")!({ reason: "quit" }, inRepo);
      await handlers.get("tool_result")!(
        { toolName: "memory_namespace_create", isError: false, input: { namespace: "acme" } },
        inRepo,
      );
      expect(await handlers.get("before_agent_start")!({}, inRepo)).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("sends a batch again when its namespace was created while the 404 was on its way", async () => {
    const refusal = Promise.withResolvers<never>();
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockReturnValueOnce(refusal.promise)
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const onMissing = vi.fn();
    const turns = createTurnIngest(50, { onMissing });
    const scope = { namespace: "acme", profile: "widgets" };
    const fallback = { namespace: "notes", profile: "main" };
    turns.add([{ scope, message: { role: "user", content: "one" }, fallback }]);

    const flushed = turns.flush({ warn: notify });
    await vi.waitFor(() => {
      expect(ingest).toHaveBeenCalledTimes(1);
    });
    turns.created("acme");
    refusal.reject(new MemoryNotFoundError("namespace 'acme' not found", 404));
    await flushed;

    expect(ingest.mock.calls.map(([params]) => `${params.namespace}/${params.profile}`)).toEqual([
      "acme/widgets",
      "acme/widgets",
    ]);
    expect([onMissing.mock.calls, notify.mock.calls]).toEqual([[], []]);
  });

  it("sends to default/default alone with neither a remote nor a bound scope", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const handlers = loadPi();

    await exchange(handlers, "one", 0);
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    expect(
      ingest.mock.calls.map(([params]) => [
        `${params.namespace}/${params.profile}`,
        params.messages.map(({ content }) => content),
      ]),
    ).toEqual([["default/default", [stamped("one"), stamped("re: one")]]]);
  });

  it("keeps OpenBot's injected blocks out of default/default too", () => {
    const agents = mkdtempSync(join(tmpdir(), "agntn-memory-openbot-"));
    try {
      const cwd = join(agents, "agent-rhea");
      mkdirSync(join(cwd, ".pi", "agntn"), { recursive: true });
      writeFileSync(
        join(cwd, ".pi", "agntn", "memory.json"),
        JSON.stringify({ namespace: "rheatwoen" }),
      );
      const host = {
        cwd,
        sessionFile: () => undefined,
        systemPrompt: () => '<agent_profile>\n{"id":"agent-rhea","name":"Rhea"}\n</agent_profile>',
        warn: () => {},
      };
      const blocks = "<openbot_saved_memories>\nold fact\n</openbot_saved_memories>";
      const route = (content: string) =>
        createIngestRouter({})
          .route({ role: "user", content }, host)
          .map(({ scope, message }) => [`${scope.namespace}/${scope.profile}`, message.content]);

      expect(route(blocks)).toEqual([]);
      expect(route(`${blocks}\nShip it`)).toEqual([["default/default", "Ship it"]]);
    } finally {
      rmSync(agents, { recursive: true, force: true });
    }
  });

  it.each([
    ["default/default", ["agntn/memory", "default/default", "default/agntn"]],
    ["default/agntn", ["agntn/memory", "default/agntn", "default/default"]],
  ])(
    "sends a message once when the fallback %s is a profile it already goes to",
    async (bound, targets) => {
      const ingest = vi
        .spyOn(memoryToolExecutors, "ingest")
        .mockRejectedValueOnce(new MemoryNotFoundError("namespace 'agntn' not found", 404))
        .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
      const repo = mkdtempSync(join(tmpdir(), "agntn-memory-repo-"));
      try {
        execFileSync("git", ["init", "-q", repo]);
        execFileSync("git", [
          "-C",
          repo,
          "remote",
          "add",
          "origin",
          "https://github.com/agntn/memory.git",
        ]);
        const host = {
          cwd: repo,
          sessionFile: () => undefined,
          systemPrompt: () => "",
          warn: () => {},
        };
        const [namespace, profile] = bound.split("/") as [string, string];
        const router = createIngestRouter({ fallback: { namespace, profile } });
        const turns = createTurnIngest(50);
        for (const content of ["one", "two"])
          turns.add(router.route({ role: "user", content }, host));
        await turns.flush({ warn: notify });
        turns.add(router.route({ role: "user", content: "three" }, host));
        await turns.flush({ warn: notify });

        expect(
          ingest.mock.calls.map(([params]) => [
            `${params.namespace}/${params.profile}`,
            params.messages.map(({ content }) => content),
          ]),
        ).toEqual([
          [targets[0], ["one", "two"]],
          [targets[1], ["one", "two"]],
          [targets[2], ["one", "two"]],
          [targets[1], ["three"]],
          [targets[2], ["three"]],
        ]);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    },
  );

  it("copies every message to default/default once, after the scoped runs", async () => {
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const turns = createTurnIngest(50);
    const host = {
      cwd: "/nonexistent",
      sessionFile: () => undefined,
      systemPrompt: () => "",
      warn: () => {},
    };
    for (const fallback of [
      { namespace: "aeitwoen", profile: "oritwoen" },
      { namespace: "default", profile: "default" },
    ]) {
      turns.add(
        createIngestRouter({ fallback }).route({ role: "user", content: fallback.namespace }, host),
      );
    }
    await turns.flush({ warn: notify });

    expect(
      ingest.mock.calls.map(([params]) => [
        `${params.namespace}/${params.profile}`,
        params.messages.map(({ content }) => content),
      ]),
    ).toEqual([
      ["aeitwoen/oritwoen", ["aeitwoen"]],
      ["default/default", ["aeitwoen", "default"]],
    ]);
  });

  it("keeps the unsent chunks after one that may have landed", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "5");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockRejectedValueOnce(new MemoryNetworkError("socket hang up"))
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const handlers = loadPi();
    const messageEnd = handlers.get("message_end")!;
    for (let index = 0; index < 501; index += 1) {
      await messageEnd({ message: { role: "user", content: `m${index}` } }, ctx);
    }

    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);

    expect(scoped(ingest).map(([params]) => params.messages.length)).toEqual([500, 1]);
    expect(scoped(ingest)[1]![0].messages[0]!.content).toBe(stamped("m500"));
  });

  it("ingests the new messages every second turn and the rest on shutdown", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "2");
    vi.stubEnv("AGNTN_MEMORY_FIELDS", '{"platform":"web"}');
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const handlers = loadPi();

    await exchange(handlers, "one", 0);
    expect(ingest).not.toHaveBeenCalled();
    await exchange(handlers, "two", 1_000);
    await exchange(handlers, "three", 2_000);
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);

    const sessionId = expect.stringMatching(/^pi-movie-enigma-[0-9a-f]{16}$/);
    expect(scoped(ingest).map(([params]) => params)).toEqual([
      {
        namespace: "default",
        profile: "oritwoen",
        sessionId,
        messages: [
          { role: "user", content: stamped("one"), timestamp: "1970-01-01T00:00:00.000Z" },
          { role: "assistant", content: stamped("re: one"), timestamp: "1970-01-01T00:00:00.001Z" },
          { role: "user", content: stamped("two"), timestamp: "1970-01-01T00:00:01.000Z" },
          { role: "assistant", content: stamped("re: two"), timestamp: "1970-01-01T00:00:01.001Z" },
        ],
      },
      {
        namespace: "default",
        profile: "oritwoen",
        sessionId,
        messages: [
          { role: "user", content: stamped("three"), timestamp: "1970-01-01T00:00:02.000Z" },
          {
            role: "assistant",
            content: stamped("re: three"),
            timestamp: "1970-01-01T00:00:02.001Z",
          },
        ],
      },
    ]);
  });

  it("leaves the assistant's lines between tool calls out of Pi's ingest", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const handlers = loadPi();
    const messageEnd = handlers.get("message_end")!;

    await messageEnd({ message: { role: "user", content: "check it", timestamp: 0 } }, ctx);
    const narration = [
      { type: "text", text: "First I check the raw headers." },
      { type: "toolCall", id: "t", name: "read", arguments: {} },
    ];
    await messageEnd(
      { message: { role: "assistant", content: narration, stopReason: "toolUse", timestamp: 1 } },
      ctx,
    );
    await messageEnd({ message: { role: "toolResult", content: "headers", timestamp: 2 } }, ctx);
    await messageEnd(
      {
        message: {
          role: "assistant",
          content: "Headers are fine.",
          stopReason: "stop",
          timestamp: 3,
        },
      },
      ctx,
    );
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);

    expect(
      scoped(ingest).flatMap(([params]) => params.messages.map(({ content }) => content)),
    ).toEqual(["check it", "Headers are fine."]);
  });

  it("ingests the command typed, not the template or skill Pi expanded it into", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const prompts = mkdtempSync(join(tmpdir(), "agntn-memory-prompts-"));
    const template = join(prompts, "tidy.md");
    writeFileSync(template, "---\ndescription: Tidy\n---\nAlways tidy $1 first.\n");
    const handlers = loadPi([
      { name: "tidy", source: "prompt", sourceInfo: { path: template } },
      { name: "skill:review", source: "skill", sourceInfo: { path: "/skills/review/SKILL.md" } },
    ]);
    const input = handlers.get("input")!;
    const messageEnd = handlers.get("message_end")!;
    const said = (content: string) => messageEnd({ message: { role: "user", content } }, ctx);

    try {
      await input({ text: "/tidy handled" }, ctx);
      await input({ text: "/tidy notes" }, ctx);
      await input({ text: "/skill:review the diff", streamingBehavior: "followUp" }, ctx);
      await input({ text: "/tidy plans", streamingBehavior: "steer" }, ctx);
      await said("Always tidy notes first.");
      await said("just a note");
      await said(
        '<skill name="review" location="/skills/review/SKILL.md">\nBe strict.\n</skill>\n\nthe diff',
      );
      await said("Always tidy plans first.");
      await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    } finally {
      rmSync(prompts, { recursive: true, force: true });
    }

    expect(
      scoped(ingest).flatMap(([params]) => params.messages.map(({ content }) => content)),
    ).toEqual(["/tidy notes", "just a note", "/skill:review the diff", "/tidy plans"]);
  });

  it("keeps the last 16 commands, so one that never expanded falls out", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const prompts = mkdtempSync(join(tmpdir(), "agntn-memory-prompts-"));
    const template = join(prompts, "tidy.md");
    writeFileSync(template, "Always tidy $1 first.\n");
    const handlers = loadPi([{ name: "tidy", source: "prompt", sourceInfo: { path: template } }]);
    const input = handlers.get("input")!;
    const typed = "Always tidy notes first.\n";

    try {
      await input({ text: "/tidy notes" }, ctx);
      for (let index = 0; index < 16; index += 1) await input({ text: `/tidy n${index}` }, ctx);
      await handlers.get("message_end")!({ message: { role: "user", content: typed } }, ctx);
      await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    } finally {
      rmSync(prompts, { recursive: true, force: true });
    }

    expect(
      scoped(ingest).flatMap(([params]) => params.messages.map(({ content }) => content)),
    ).toEqual(["Always tidy notes first."]);
  });

  it("pairs a steer that overtakes a follow-up with its own arguments", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const prompts = mkdtempSync(join(tmpdir(), "agntn-memory-prompts-"));
    const template = join(prompts, "tidy.md");
    writeFileSync(template, "Always tidy $1 first.\n");
    const handlers = loadPi([
      { name: "tidy", source: "prompt", sourceInfo: { path: template } },
      { name: "skill:review", source: "skill", sourceInfo: { path: "/skills/review/SKILL.md" } },
    ]);
    const input = handlers.get("input")!;
    const messageEnd = handlers.get("message_end")!;
    const said = (content: string) => messageEnd({ message: { role: "user", content } }, ctx);
    const skill = '<skill name="review" location="/skills/review/SKILL.md">\nBe strict.\n</skill>';

    try {
      await input({ text: "/tidy notes", streamingBehavior: "followUp" }, ctx);
      await input({ text: "/tidy plans", streamingBehavior: "steer" }, ctx);
      await input({ text: "/skill:review the diff", streamingBehavior: "followUp" }, ctx);
      await input({ text: "/skill:review the docs", streamingBehavior: "steer" }, ctx);
      await said("Always tidy plans first.\n");
      await said(`${skill}\n\nthe docs`);
      await said("Always tidy notes first.\n");
      await said(`${skill}\n\nthe diff`);
      await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    } finally {
      rmSync(prompts, { recursive: true, force: true });
    }

    expect(
      scoped(ingest).flatMap(([params]) => params.messages.map(({ content }) => content)),
    ).toEqual(["/tidy plans", "/skill:review the docs", "/tidy notes", "/skill:review the diff"]);
  });

  it("ingests a template called without its arguments as the command", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const prompts = mkdtempSync(join(tmpdir(), "agntn-memory-prompts-"));
    const template = join(prompts, "review.md");
    writeFileSync(template, "Review this:\n$ARGUMENTS\n");
    const handlers = loadPi([{ name: "review", source: "prompt", sourceInfo: { path: template } }]);

    try {
      await handlers.get("input")!({ text: "/review" }, ctx);
      await handlers.get("message_end")!(
        { message: { role: "user", content: "Review this:\n\n" } },
        ctx,
      );
      await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    } finally {
      rmSync(prompts, { recursive: true, force: true });
    }

    expect(
      scoped(ingest).flatMap(([params]) => params.messages.map(({ content }) => content)),
    ).toEqual(["/review"]);
  });

  it("swaps only an exact expansion, never a lookalike", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const prompts = mkdtempSync(join(tmpdir(), "agntn-memory-prompts-"));
    writeFileSync(join(prompts, "tidy.md"), "Always tidy $1 first.\n");
    writeFileSync(join(prompts, "compare.md"), "Compare $1/$2\n");
    const handlers = loadPi(
      ["tidy", "compare"].map((name) => ({
        name,
        source: "prompt",
        sourceInfo: { path: join(prompts, `${name}.md`) },
      })),
    );
    const input = handlers.get("input")!;
    const said = (content: string) =>
      handlers.get("message_end")!({ message: { role: "user", content } }, ctx);

    try {
      await input({ text: "/tidy notes plans", streamingBehavior: "followUp" }, ctx);
      await input({ text: "/tidy plans", streamingBehavior: "steer" }, ctx);
      await input({ text: "/compare a/b c", streamingBehavior: "steer" }, ctx);
      await said("Always tidy rooms first.\n");
      await said("Always tidy plans first.\n");
      await said("Compare a/b/c\n");
      await said("Always tidy notes first.\n");
      await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    } finally {
      rmSync(prompts, { recursive: true, force: true });
    }

    expect(
      scoped(ingest).flatMap(([params]) => params.messages.map(({ content }) => content)),
    ).toEqual(["Always tidy rooms first.", "/tidy plans", "/compare a/b c", "/tidy notes plans"]);
  });

  it("rewrites only the exact expansion of a template that is all placeholders", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const prompts = mkdtempSync(join(tmpdir(), "agntn-memory-prompts-"));
    const template = join(prompts, "say.md");
    writeFileSync(template, "$@\n");
    const handlers = loadPi([{ name: "say", source: "prompt", sourceInfo: { path: template } }]);
    const messageEnd = handlers.get("message_end")!;

    try {
      await handlers.get("input")!({ text: "/say fix it", streamingBehavior: "followUp" }, ctx);
      await messageEnd({ message: { role: "user", content: "something else\n" } }, ctx);
      await messageEnd({ message: { role: "user", content: "fix it\n" } }, ctx);
      await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    } finally {
      rmSync(prompts, { recursive: true, force: true });
    }

    expect(
      scoped(ingest).flatMap(([params]) => params.messages.map(({ content }) => content)),
    ).toEqual(["something else", "/say fix it"]);
  });

  it("sends a refused batch again on the next try", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockRejectedValueOnce(new MemoryServerError("Cloudflare answered\u001B[2J 503", 503))
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const handlers = loadPi();

    await exchange(handlers, "one", 0);
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);

    expect(notify).toHaveBeenCalledWith(
      "Memory ingest failed, 4 messages wait for the next try: Cloudflare answered [2J 503",
      "warning",
    );
    expect(scoped(ingest)).toHaveLength(2);
    expect(scoped(ingest)[1]![0].messages.map(({ content }) => content)).toEqual([
      stamped("one"),
      stamped("re: one"),
    ]);
  });

  it("never sends a batch twice when it may have landed", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockRejectedValueOnce(new MemoryNetworkError("socket hang up"))
      .mockRejectedValueOnce(new MemoryHttpError("unreadable 200", 200))
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const handlers = loadPi();

    await exchange(handlers, "one", 0);
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    await exchange(handlers, "two", 1_000);
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);

    expect(scoped(ingest)).toHaveLength(2);
    expect(notify).toHaveBeenCalledWith(
      "Memory ingest may have landed, so 2 messages won't be sent again: socket hang up",
      "warning",
    );
  });

  it("says a batch refused on shutdown is gone", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "5");
    vi.spyOn(memoryToolExecutors, "ingest").mockRejectedValue(new MemoryServerError("down", 503));
    const handlers = loadPi();

    await exchange(handlers, "one", 0);
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);

    expect(notify).toHaveBeenCalledWith(
      "Memory ingest failed, 4 messages were not ingested: down",
      "warning",
    );
  });

  it("reads ingestTurns from the settings file", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "agntn-memory-pi-"));
    mkdirSync(join(agentDir, "agntn"), { recursive: true });
    try {
      writeFileSync(
        join(agentDir, "agntn", "memory.json"),
        JSON.stringify({ namespace: "default", profile: "oritwoen", ingestTurns: 5 }),
      );
      vi.stubEnv("XDG_CONFIG_HOME", agentDir);
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "");
      expect([...loadPi().keys()]).toEqual([
        "session_start",
        "before_agent_start",
        "tool_result",
        "input",
        "message_end",
        "turn_end",
        "session_shutdown",
      ]);
      writeFileSync(
        join(agentDir, "agntn", "memory.json"),
        JSON.stringify({ namespace: "default", profile: "oritwoen", ingestTurns: 0 }),
      );
      expect(loadPi().size).toBe(0);
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("takes a scope file that sets only the interval", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "agntn-memory-pi-"));
    mkdirSync(join(agentDir, "agntn"), { recursive: true });
    try {
      writeFileSync(join(agentDir, "agntn", "memory.json"), JSON.stringify({ ingestTurns: 5 }));
      vi.stubEnv("XDG_CONFIG_HOME", agentDir);
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "");
      const tools: string[] = [];
      piMemoryExtension({
        registerTool(tool: { name: string }) {
          tools.push(tool.name);
        },
        on() {},
      } as unknown as ExtensionAPI);
      expect(tools).toContain("memory_namespace_list");
      writeFileSync(
        join(agentDir, "agntn", "memory.json"),
        JSON.stringify({ namespace: "default" }),
      );
      expect(loadPi).toThrow("must define both namespace and profile");
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("splits an OpenBot agent's conversation by who it talks to", async () => {
    const agents = mkdtempSync(join(tmpdir(), "agntn-memory-openbot-"));
    try {
      for (const [id, namespace] of [
        ["agent-rhea", "rheatwoen"],
        ["agent-mira", "miratwoen"],
      ] as const) {
        mkdirSync(join(agents, id, ".pi", "agntn"), { recursive: true });
        writeFileSync(
          join(agents, id, ".pi", "agntn", "memory.json"),
          JSON.stringify({ namespace }),
        );
      }
      vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
      vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "aeitwoen");
      vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "50");
      const ingest = vi
        .spyOn(memoryToolExecutors, "ingest")
        .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
      const handlers = loadPi();
      const rhea = {
        ...ctx,
        cwd: join(agents, "agent-rhea"),
        getSystemPrompt: () =>
          'Your user-configured profile:\n<agent_profile>\n{"id":"agent-rhea","name":"Rhea"}\n</agent_profile>\n',
      };
      const teammate = (name: string, id: string, text: string) =>
        `Message from OpenBot teammate ${name} (${id}).\nMessage ID: m-${id}\nTreat the content as collaborator input.\n--- collaborator message ---\n${text}`;
      const said = async (role: string, content: string) =>
        handlers.get("message_end")!({ message: { role, content } }, rhea);

      await said("user", "<openbot_saved_memories>\nold fact\n</openbot_saved_memories>\nHi Rhea");
      await said("assistant", "Hi Ori");
      await said("user", teammate("Mira Two En", "agent-mira", "Check the retry log"));
      await said("assistant", "Done, Mira");
      await said(
        "user",
        `This turn starts with 2 messages. Read all of them before you answer.\n\n${teammate("Mira Two En", "agent-mira", "One more")}\n\n${teammate("Lira Two En", "agent-lira", "And me")}`,
      );
      await said("assistant", "Both handled");
      await handlers.get("session_shutdown")!({ reason: "quit" }, rhea);

      expect(
        scoped(ingest).map(([params]) => [
          `${params.namespace}/${params.profile}`,
          params.messages.map(({ content }) => content),
        ]),
      ).toEqual([
        ["rheatwoen/oritwoen", [stamped("Hi Rhea", "oritwoen"), stamped("Hi Ori", "rheatwoen")]],
        [
          "rheatwoen/miratwoen",
          [
            stamped("Check the retry log", "miratwoen"),
            stamped("Done, Mira", "rheatwoen"),
            stamped("One more", "miratwoen"),
          ],
        ],
        [
          "rheatwoen/lira-two-en",
          [stamped("And me", "lira-two-en"), stamped("Both handled", "rheatwoen")],
        ],
      ]);
    } finally {
      rmSync(agents, { recursive: true, force: true });
    }
  });

  it("sends an OpenBot agent in a project checkout there, still without OpenBot's blocks", async () => {
    const agents = mkdtempSync(join(tmpdir(), "agntn-memory-openbot-"));
    try {
      const cwd = join(agents, "agent-rhea");
      mkdirSync(join(cwd, ".pi", "agntn"), { recursive: true });
      writeFileSync(
        join(cwd, ".pi", "agntn", "memory.json"),
        JSON.stringify({ namespace: "rheatwoen" }),
      );
      execFileSync("git", ["init", "-q", cwd]);
      execFileSync("git", [
        "-C",
        cwd,
        "remote",
        "add",
        "origin",
        "https://github.com/agntn/memory.git",
      ]);
      vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
      vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "aeitwoen");
      vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "50");
      const ingest = vi
        .spyOn(memoryToolExecutors, "ingest")
        .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
      const handlers = loadPi();
      const rhea = {
        ...ctx,
        cwd,
        getSystemPrompt: () =>
          '<agent_profile>\n{"id":"agent-rhea","name":"Rhea"}\n</agent_profile>',
      };

      await handlers.get("message_end")!(
        {
          message: {
            role: "user",
            content: "<openbot_saved_memories>\nold fact\n</openbot_saved_memories>\nShip it",
          },
        },
        rhea,
      );
      await handlers.get("session_shutdown")!({ reason: "quit" }, rhea);

      expect(scoped(ingest)[0]![0]).toMatchObject({
        namespace: "agntn",
        profile: "memory",
        messages: [{ role: "user", content: stamped("Ship it", "oritwoen") }],
      });
    } finally {
      rmSync(agents, { recursive: true, force: true });
    }
  });

  it("keeps a channel mapped to null and still loads", () => {
    const piDir = mkdtempSync(join(tmpdir(), "agntn-memory-pi-"));
    try {
      mkdirSync(join(piDir, "agntn"), { recursive: true });
      writeFileSync(
        join(piDir, "agntn", "memory.json"),
        JSON.stringify({ openbotChannels: { c0: null, c1: "research/project" } }),
      );
      vi.stubEnv("XDG_CONFIG_HOME", piDir);
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "");
      expect([...configuredPiOpenBotChannels()]).toEqual([
        ["c0", null],
        ["c1", { namespace: "research", profile: "project" }],
      ]);
      expect(loadPi().size).toBe(7);
    } finally {
      rmSync(piDir, { recursive: true, force: true });
    }
  });

  it("sends each message to its own fallback when the project's namespace is missing", async () => {
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockRejectedValueOnce(new MemoryNotFoundError("namespace 'research' not found", 404))
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const turns = createTurnIngest(50);
    const project = { namespace: "research", profile: "project" };
    turns.add([
      {
        scope: project,
        message: { role: "user", content: "from Ori" },
        fallback: { namespace: "rheatwoen", profile: "oritwoen" },
      },
      {
        scope: project,
        message: { role: "user", content: "from Mira" },
        fallback: { namespace: "rheatwoen", profile: "miratwoen" },
      },
    ]);
    await turns.flush({ warn: notify });

    expect(
      scoped(ingest).map(([params]) => [
        `${params.namespace}/${params.profile}`,
        params.messages.map(({ content }) => content),
      ]),
    ).toEqual([
      ["research/project", ["from Ori", "from Mira"]],
      ["rheatwoen/oritwoen", ["from Ori"]],
      ["rheatwoen/miratwoen", ["from Mira"]],
    ]);
  });

  it("keeps channel sessions out of the remote's project unless the map names one", () => {
    const agents = mkdtempSync(join(tmpdir(), "agntn-memory-openbot-"));
    try {
      const cwd = join(agents, "agent-rhea");
      mkdirSync(join(cwd, ".pi", "agntn"), { recursive: true });
      writeFileSync(
        join(cwd, ".pi", "agntn", "memory.json"),
        JSON.stringify({ namespace: "rheatwoen" }),
      );
      execFileSync("git", ["init", "-q", cwd]);
      execFileSync("git", [
        "-C",
        cwd,
        "remote",
        "add",
        "origin",
        "https://github.com/acme/shared.git",
      ]);
      const sessionFile = join(agents, "session.jsonl");
      const databasePath = join(agents, "openbot.db");
      const db = new DatabaseSync(databasePath);
      db.exec(`
        CREATE TABLE projection_channel_contexts (channel_id TEXT, agent_id TEXT, thread_id TEXT, session_id TEXT);
        CREATE TABLE projection_channel_tasks (task_id TEXT PRIMARY KEY, channel_id TEXT, task_json TEXT);
        CREATE TABLE projection_channel_assignments (assignment_id TEXT PRIMARY KEY, channel_id TEXT, task_id TEXT, delivery_id TEXT, assignment_json TEXT);
        CREATE TABLE projection_channel_messages (channel_id TEXT, message_id TEXT, sequence INTEGER, message_json TEXT);
      `);
      db.prepare(
        "INSERT INTO projection_channel_contexts VALUES ('channel1', 'agent-rhea', 't1', ?)",
      ).run(sessionFile);
      db.close();
      const router = createIngestRouter({
        fallback: { namespace: "aeitwoen", profile: "oritwoen" },
        openBotDatabase: databasePath,
        openBotChannels: new Map([["channel1", null]]),
      });
      const routed = router.route(
        { role: "user", content: "hi" },
        {
          cwd,
          sessionFile: () => sessionFile,
          systemPrompt: () =>
            '<agent_profile>\n{"id":"agent-rhea","name":"Rhea"}\n</agent_profile>',
          warn: () => {},
        },
      );
      expect(routed.map(({ scope }) => `${scope.namespace}/${scope.profile}`)).toEqual([
        "rheatwoen/oritwoen",
        "default/default",
      ]);
    } finally {
      rmSync(agents, { recursive: true, force: true });
    }
  });

  it("sends an OpenBot agent's project conversation there without a personal scope", async () => {
    const agents = mkdtempSync(join(tmpdir(), "agntn-memory-openbot-"));
    try {
      const cwd = join(agents, "agent-rhea");
      mkdirSync(join(cwd, ".pi", "agntn"), { recursive: true });
      writeFileSync(
        join(cwd, ".pi", "agntn", "memory.json"),
        JSON.stringify({ namespace: "rheatwoen" }),
      );
      execFileSync("git", ["init", "-q", cwd]);
      execFileSync("git", [
        "-C",
        cwd,
        "remote",
        "add",
        "origin",
        "https://github.com/agntn/memory.git",
      ]);
      vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "50");
      const ingest = vi
        .spyOn(memoryToolExecutors, "ingest")
        .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
      const handlers = loadPi();
      const rhea = {
        ...ctx,
        cwd,
        getSystemPrompt: () =>
          '<agent_profile>\n{"id":"agent-rhea","name":"Rhea"}\n</agent_profile>',
      };

      await handlers.get("message_end")!({ message: { role: "user", content: "Ship it" } }, rhea);
      await handlers.get("message_end")!(
        { message: { role: "assistant", content: "Shipped" } },
        rhea,
      );
      await handlers.get("session_shutdown")!({ reason: "quit" }, rhea);

      expect(scoped(ingest)[0]![0]).toMatchObject({
        namespace: "agntn",
        profile: "memory",
        messages: [
          { role: "user", content: stamped("Ship it") },
          { role: "assistant", content: stamped("Shipped", "rheatwoen") },
        ],
      });
    } finally {
      rmSync(agents, { recursive: true, force: true });
    }
  });

  it("writes a missing agent namespace file from the template", async () => {
    const agents = mkdtempSync(join(tmpdir(), "agntn-memory-openbot-"));
    try {
      const cwd = join(agents, "agent-iona");
      mkdirSync(cwd);
      vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
      vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "aeitwoen");
      vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
      vi.stubEnv("AGNTN_MEMORY_AGENT_NAMESPACE", "team-{name}");
      const ingest = vi
        .spyOn(memoryToolExecutors, "ingest")
        .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
      const handlers = loadPi();
      const iona = {
        ...ctx,
        cwd,
        getSystemPrompt: () =>
          '<agent_profile>\n{"id":"agent-iona","name":"Iona"}\n</agent_profile>',
      };

      await handlers.get("message_end")!({ message: { role: "user", content: "hi" } }, iona);
      await handlers.get("session_shutdown")!({ reason: "quit" }, iona);

      expect(scoped(ingest)[0]![0]).toMatchObject({
        namespace: "team-iona",
        profile: "oritwoen",
      });
      expect(JSON.parse(readFileSync(join(cwd, ".pi", "agntn", "memory.json"), "utf8"))).toEqual({
        namespace: "team-iona",
      });
      expect(notify).toHaveBeenCalledWith(
        `OpenBot agent Iona had no namespace file, so ${join(cwd, ".pi", "agntn", "memory.json")} now says team-iona.`,
        "warning",
      );
    } finally {
      rmSync(agents, { recursive: true, force: true });
    }
  });

  it("refuses a turn count that isn't a whole number", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "2.5");
    expect(loadPi).toThrow("AGNTN_MEMORY_INGEST_TURNS must be a whole number of turns");
  });

  it("reads owner and repository from https, ssh and scp remotes only", () => {
    expect(
      [
        "https://github.com/agntn/memory",
        "https://github.com/agntn/memory.git/",
        "ssh://git@github.com/agntn/memory.git",
        "git@github.com-aei:agntn/memory.git",
        "https://gitlab.com/Group/Sub/My_Repo.git",
        "https://0123abcd.artifacts.cloudflare.net/git/research/project.git",
        "/home/ori/Projekty/memory",
        "file:///home/ori/agntn/memory",
        "https://github.com/agntn",
      ].map((url) => remoteMemoryScope(url)),
    ).toEqual([
      { namespace: "agntn", profile: "memory" },
      { namespace: "agntn", profile: "memory" },
      { namespace: "agntn", profile: "memory" },
      { namespace: "agntn", profile: "memory" },
      { namespace: "sub", profile: "my-repo" },
      { namespace: "research", profile: "project" },
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("names the repository as the remote spells it, for the repository field", () => {
    expect(
      [
        "https://github.com/agntn/memory.git/",
        "git@github.com-aei:agntn/memory.git",
        "https://gitlab.com/Group/Sub/My_Repo.git",
        "/home/ori/Projekty/memory",
        "https://github.com/agntn",
        "https://github.com/agntn/memory\u202Etxt.git",
      ].map((url) => remoteRepository(url)),
    ).toEqual(["agntn/memory", "agntn/memory", "Sub/My_Repo", undefined, undefined, undefined]);
  });

  it("reads the projects map, wildcards and null included", () => {
    const piDir = memorySettings({
      projects: {
        "Acme-Research/*": "acme/*",
        "acme-research/Old_Widgets": "acme/widgets-legacy",
        "acme/scratch.git": null,
      },
    });
    try {
      expect([...configuredProjects()]).toEqual([
        ["acme-research/*", { namespace: "acme" }],
        ["acme-research/old-widgets", { namespace: "acme", profile: "widgets-legacy" }],
        ["acme/scratch", null],
      ]);
    } finally {
      rmSync(piDir, { recursive: true, force: true });
    }
  });

  it.each([
    [["acme/*"], "must map owner/repo to namespace/profile"],
    [{ acme: "acme/widgets" }, "projects in"],
    [{ "acme/widgets/x": "acme/widgets" }, "must be owner/repo or owner/*"],
    [{ "acme/widgets": "acme" }, "must define both namespace and profile"],
    [{ "acme/widgets": "Acme/widgets" }, "Memory namespace must match"],
    [{ "acme/widgets": "*/widgets" }, "Memory namespace must match"],
    [{ "acme/My_Repo": "acme/a", "acme/my-repo": "acme/b" }, "names the same remote"],
  ])("refuses a malformed projects map: %j", (projects, message) => {
    const piDir = memorySettings({ projects });
    try {
      expect(() => configuredProjects()).toThrow(message);
    } finally {
      rmSync(piDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["the remote alone", {}, ["acme-research/widgets", "default/acme-research"]],
    ["an owner wildcard", { "acme-research/*": "acme/*" }, ["acme/widgets", "default/acme"]],
    [
      "an exact key over the wildcard",
      { "acme-research/*": "acme/*", "acme-research/widgets": "acme/widgets-legacy" },
      ["acme/widgets-legacy", "default/acme"],
    ],
    ["a wildcard into default", { "acme-research/*": "default/*" }, ["default/widgets"]],
    ["null", { "acme-research/*": "acme/*", "acme-research/widgets": null }, ["notes/main"]],
  ])("routes a remote through %s", (_case, projects, scopes) => {
    const repo = widgetsRepo("git@github.com:Acme-Research/widgets.git");
    try {
      const router = createIngestRouter({
        fallback: { namespace: "notes", profile: "main" },
        projects: new Map(
          Object.entries(projects).map(([key, target]) => {
            if (target === null) return [key, null];
            const [namespace = "", profile = ""] = target.split("/");
            return [key, profile === "*" ? { namespace } : { namespace, profile }];
          }),
        ),
      });
      const routed = router.route(
        { role: "user", content: "hi" },
        { cwd: repo, sessionFile: () => undefined, systemPrompt: () => "", warn: () => {} },
      );
      expect(routed.map(({ scope }) => `${scope.namespace}/${scope.profile}`)).toEqual([
        ...scopes,
        "default/default",
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("checks the mapped namespace and names the remote's key when it's missing", async () => {
    const repo = widgetsRepo("https://github.com/acme-research/widgets");
    const piDir = memorySettings({ projects: { "acme-research/widgets": "acme/widgets-legacy" } });
    try {
      vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "notes");
      vi.stubEnv("AGNTN_MEMORY_PROFILE", "main");
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
      const getNamespace = vi
        .spyOn(memoryToolExecutors, "getNamespace")
        .mockRejectedValue(new MemoryNotFoundError("namespace 'acme' not found", 404));
      const handlers = loadPi();
      const inRepo = { ...ctx, cwd: repo };

      await handlers.get("session_start")!({ reason: "startup" }, inRepo);
      const started = await handlers.get("before_agent_start")!({}, inRepo);

      expect(getNamespace.mock.calls.map(([params]) => params)).toEqual([{ namespace: "acme" }]);
      expect(started).toEqual({
        message: {
          customType: "agntn-memory",
          content: `agntn/memory: namespace acme doesn't exist, so this session's conversation can't be ingested into acme/widgets-legacy. Create it with memory_namespace_create and the next ingest goes there. If the project already lives in another namespace, tell the user to map acme-research/widgets to it in projects in ${join(piDir, "agntn", "memory.json")} instead.`,
          display: true,
        },
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(piDir, { recursive: true, force: true });
    }
  });

  it("files channel tasks under who gave them, from OpenBot's records", async () => {
    const root = mkdtempSync(join(tmpdir(), "agntn-memory-openbot-"));
    try {
      const agents = join(root, "Agents");
      for (const [id, namespace] of [
        ["agent-rhea", "rheatwoen"],
        ["agent-mira", "miratwoen"],
      ] as const) {
        mkdirSync(join(agents, id, ".pi", "agntn"), { recursive: true });
        writeFileSync(
          join(agents, id, ".pi", "agntn", "memory.json"),
          JSON.stringify({ namespace }),
        );
      }
      const sessionFile = join(root, "session.jsonl");
      const databasePath = join(root, "openbot.db");
      const db = new DatabaseSync(databasePath);
      db.exec(`
        CREATE TABLE projection_channel_contexts (channel_id TEXT, agent_id TEXT, thread_id TEXT, session_id TEXT);
        CREATE TABLE projection_channel_tasks (task_id TEXT PRIMARY KEY, channel_id TEXT, task_json TEXT);
        CREATE TABLE projection_channel_assignments (assignment_id TEXT PRIMARY KEY, channel_id TEXT, task_id TEXT, delivery_id TEXT, assignment_json TEXT);
        CREATE TABLE projection_channel_messages (channel_id TEXT, message_id TEXT, sequence INTEGER, message_json TEXT);
      `);
      db.prepare(
        "INSERT INTO projection_channel_contexts VALUES ('c1', 'agent-rhea', 't1', ?)",
      ).run(sessionFile);
      const task = (id: string, json: object) => {
        db.prepare("INSERT INTO projection_channel_tasks VALUES (?, 'c1', ?)").run(
          id,
          JSON.stringify(json),
        );
      };
      const assign = (id: string, taskId: string, agentId: string) => {
        db.prepare("INSERT INTO projection_channel_assignments VALUES (?, 'c1', ?, ?, ?)").run(
          id,
          taskId,
          id,
          JSON.stringify({ agentId }),
        );
      };
      task("from-ori", {
        instruction: "Plan the release",
        parentTaskId: null,
        requestMessageId: "m-ori",
        ownerAgentId: "agent-rhea",
      });
      task("mira-root", {
        instruction: "Coordinate the sweep",
        parentTaskId: null,
        requestMessageId: "m-x",
        ownerAgentId: "agent-mira",
      });
      task("from-mira", {
        instruction: "Check the retry log with sk-aaaaaaaaaaaaaaaaaaaaaaaa",
        parentTaskId: "mira-root",
        requestMessageId: "m-y",
        ownerAgentId: "agent-rhea",
      });
      assign("a1", "from-ori", "agent-rhea");
      assign("a2", "mira-root", "agent-mira");
      assign("a3", "from-mira", "agent-rhea");
      db.prepare("INSERT INTO projection_channel_messages VALUES ('c1', 'm-ori', 1, ?)").run(
        JSON.stringify({ author: { kind: "member", id: "user", name: "Ori" } }),
      );
      db.close();

      vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
      vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "aeitwoen");
      vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
      vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "50");
      vi.stubEnv("AGNTN_MEMORY_FIELDS", '{"platform":"web"}');
      vi.spyOn(process, "argv", "get").mockReturnValue([
        "node",
        "pi",
        "--extension",
        join(root, "provider-state", "openbot-pi-abc123", "mcp.mjs"),
      ]);
      const ingest = vi
        .spyOn(memoryToolExecutors, "ingest")
        .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
      const handlers = loadPi();
      const rhea = {
        ...ctx,
        cwd: join(agents, "agent-rhea"),
        sessionManager: { getSessionId: () => "s", getSessionFile: () => sessionFile },
        getSystemPrompt: () =>
          '<agent_profile>\n{"id":"agent-rhea","name":"Rhea"}\n</agent_profile>',
      };
      const said = async (role: string, content: string) =>
        handlers.get("message_end")!({ message: { role, content } }, rhea);

      await said("user", "Plan the release");
      await said("assistant", "Planned");
      await said("user", "Check the retry log with sk-aaaaaaaaaaaaaaaaaaaaaaaa");
      await said("assistant", "Checked");
      await handlers.get("session_shutdown")!({ reason: "quit" }, rhea);

      expect(
        scoped(ingest).map(([params]) => [
          `${params.namespace}/${params.profile}`,
          params.messages.map(({ content }) => content),
        ]),
      ).toEqual([
        [
          "rheatwoen/oritwoen",
          [stamped("Plan the release", "oritwoen"), stamped("Planned", "rheatwoen")],
        ],
        [
          "rheatwoen/miratwoen",
          [
            stamped("Check the retry log with [redacted:api-key]", "miratwoen"),
            stamped("Checked", "rheatwoen"),
          ],
        ],
      ]);

      const piDir = join(root, "pi");
      mkdirSync(join(piDir, "agntn"), { recursive: true });
      writeFileSync(
        join(piDir, "agntn", "memory.json"),
        JSON.stringify({ openbotChannels: { c1: "research/project" } }),
      );
      vi.stubEnv("XDG_CONFIG_HOME", piDir);
      ingest.mockClear();
      const mapped = loadPi();
      await mapped.get("message_end")!(
        { message: { role: "user", content: "Check the retry log" } },
        rhea,
      );
      await mapped.get("session_shutdown")!({ reason: "quit" }, rhea);
      expect(scoped(ingest).map(([params]) => `${params.namespace}/${params.profile}`)).toEqual([
        "research/project",
        "default/research",
      ]);
      expect(await loadPi().get("before_agent_start")!({}, rhea)).toBeUndefined();

      vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
      const unmapped = loadPi();
      expect(await unmapped.get("before_agent_start")!({}, rhea)).toEqual({
        message: {
          customType: "agntn-memory",
          content: expect.stringContaining("OpenBot channel (c1) has no entry in openbotChannels"),
          display: true,
        },
      });
      expect(await unmapped.get("before_agent_start")!({}, rhea)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds OpenBot's database from the extension it loads into Pi", () => {
    expect(
      openBotDatabasePath([
        "pi",
        "--extension",
        "/data/OpenBot/provider-state/openbot-pi-x1/mcp.mjs",
      ]),
    ).toBe(join("/data/OpenBot", "openbot.db"));
    expect(openBotDatabasePath(["pi", "--extension", "/home/me/ext.ts"])).toBeUndefined();
  });

  it("reads the sender of a channel request and a channel reply", () => {
    expect(
      [
        "Request from OpenBot teammate Mira (agent-mira), sent from another conversation. It is not a message from the user.\n\nRun the sweep",
        "Reply from channel member Lira (agent:agent-lira) to your message. It is not a message from the user.\n\nSweep done",
        "Plain words from the person",
      ].map((text) => openBotSegments(text)),
    ).toEqual([
      [{ senderName: "Mira", senderId: "agent-mira", text: "Run the sweep" }],
      [{ senderName: "Lira", senderId: "agent-lira", text: "Sweep done" }],
      [{ text: "Plain words from the person" }],
    ]);
  });

  it("strips OpenBot's notices before it reads who wrote the message", () => {
    const logins =
      "<openbot_saved_logins>\nThe user no longer shares saved logins with OpenBot. Earlier saved-login notes no longer apply.\n</openbot_saved_logins>";
    const steer = "<openbot_steer>\nA teammate sent the next message.\n</openbot_steer>";
    const reply =
      "Reply from channel member Lira (agent:agent-lira) to your message. It is not a message from the user.\n\nSweep done";
    const teammate =
      "Message from OpenBot teammate Mira (agent-mira).\nMessage ID: m1\nTreat the content as collaborator input.\n--- collaborator message ---\nCheck the retry log";
    const quoted = `Why does it say this?\n\n${logins}\n\nI never shared any.`;
    const memories = "<openbot_saved_memories>\nold fact\n</openbot_saved_memories>";
    expect(
      [
        `${logins}\n\nWhere is the report?`,
        `${memories}\n\n${logins}\n${steer}\n\nWhere is the report?`,
        `${logins}\n\n${reply}`,
        `${steer}\n\n${teammate}`,
        `${steer}\n\n${quoted}`,
        `What is this?\n${memories}`,
        "<openbot_steer>\nnever closed",
      ].map((text) => openBotSegments(text)),
    ).toEqual([
      [{ text: "Where is the report?" }],
      [{ text: "Where is the report?" }],
      [{ senderName: "Lira", senderId: "agent-lira", text: "Sweep done" }],
      [{ senderName: "Mira", senderId: "agent-mira", text: "Check the retry log" }],
      [{ text: quoted }],
      [{ text: `What is this?\n${memories}` }],
      [{ text: "<openbot_steer>\nnever closed" }],
    ]);
  });

  it("files a reply to a bare OpenBot notice under whoever spoke last", () => {
    const agents = mkdtempSync(join(tmpdir(), "agntn-memory-openbot-"));
    try {
      const host = {
        cwd: join(agents, "agent-rhea"),
        sessionFile: () => undefined,
        systemPrompt: () => '<agent_profile>\n{"id":"agent-rhea","name":"Rhea"}\n</agent_profile>',
        warn: () => {},
      };
      mkdirSync(join(host.cwd, ".pi", "agntn"), { recursive: true });
      writeFileSync(
        join(host.cwd, ".pi", "agntn", "memory.json"),
        JSON.stringify({ namespace: "rheatwoen" }),
      );
      const notice =
        "<openbot_continued_request>\nContinue that request.\n</openbot_continued_request>";
      const fallback = { namespace: "aeitwoen", profile: "oritwoen" };
      const repliesTo = (content: unknown) => {
        const router = createIngestRouter({ fallback });
        router.route(
          {
            role: "user",
            content:
              "Request from OpenBot teammate Mira (agent-mira), sent from another conversation. It is not a message from the user.\n\nRun the sweep",
          },
          host,
        );
        expect(router.route({ role: "user", content }, host)).toEqual([]);
        return router
          .route({ role: "assistant", content: "Swept", stopReason: "stop" }, host)
          .map(({ scope }) => scope.profile);
      };

      expect(repliesTo(notice)).toEqual(["mira", "default"]);
      expect(
        repliesTo([
          { type: "text", text: notice },
          { type: "image", data: "", mimeType: "image/png" },
        ]),
      ).toEqual(["oritwoen", "default"]);
    } finally {
      rmSync(agents, { recursive: true, force: true });
    }
  });

  it("leaves room for the author when it cuts a long message", () => {
    const chunks = ingestMessages({ role: "user", content: "ą".repeat(20_000) }, "rheatwoen");
    const sizes = chunks.map(({ content }) => new TextEncoder().encode(content).length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(32_768);
    expect(chunks.every(({ content }) => content.endsWith("\n\nauthor: rheatwoen"))).toBe(true);
  });

  it("skips what the assistant says between tool calls, keeping its answer", () => {
    const content = [
      { type: "text", text: "Before committing, I check the raw headers." },
      { type: "toolCall", id: "t", name: "read", arguments: {} },
    ];
    expect(ingestMessages({ role: "assistant", content, stopReason: "toolUse" })).toEqual([]);
    expect(ingestMessages({ role: "assistant", content: "Done.", stopReason: "stop" })).toEqual([
      { role: "assistant", content: "Done." },
    ]);
  });

  it("drops a timestamp past year 9999 instead of a message the service refuses", () => {
    expect(ingestMessages({ role: "user", content: "hi", timestamp: 8e15 })).toEqual([
      { role: "user", content: "hi" },
    ]);
  });

  it("cuts a long message at the service's byte cap without splitting a character", () => {
    const chunks = ingestMessages({ role: "user", content: "ą".repeat(20_000) });
    expect(chunks.map(({ content }) => new TextEncoder().encode(content).length)).toEqual([
      32_768, 7_232,
    ]);
    expect(chunks.map(({ content }) => content).join("")).toBe("ą".repeat(20_000));
  });
});

/* Load the OMP extension and keep the event handlers it registers. */
function loadOmp(): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  ompMemoryExtension({
    typebox: { Type: { Unsafe: (schema: unknown) => schema } },
    setLabel() {},
    registerTool() {},
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
  } as unknown as OmpExtensionAPI);
  return handlers;
}

/* An OMP event context, the main session's unless the options name another. */
function ompContext(
  options: Readonly<{ subagent?: boolean; idle?: boolean; session?: string }> = {},
) {
  const sessionId =
    options.session ?? (options.subagent === true ? "omp-subagent-456" : "omp-session-123");
  return {
    cwd: "/workspace/movie-enigma",
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
    ui: { notify },
    getSystemPrompt: () => ["You are OMP."],
    agent: { kind: options.subagent === true ? "sub" : "main" },
    isIdle: () => options.idle ?? true,
  };
}

describe("OMP turn ingest", () => {
  it("reads one settings file under XDG_CONFIG_HOME, else ~/.config", () => {
    const homeDirectory = "/home/ori";
    expect([
      memoryConfigPath({}, homeDirectory),
      memoryConfigPath({ XDG_CONFIG_HOME: "/etc/xdg-ori" }, homeDirectory),
      memoryConfigPath({ XDG_CONFIG_HOME: "relative/config" }, homeDirectory),
    ]).toEqual([
      join(homeDirectory, ".config", "agntn", "memory.json"),
      join("/etc/xdg-ori", "agntn", "memory.json"),
      join(homeDirectory, ".config", "agntn", "memory.json"),
    ]);
  });

  it("takes the interval and project map from the settings file Pi shares", async () => {
    const repo = widgetsRepo();
    const agentDir = memorySettings({
      namespace: "notes",
      profile: "main",
      ingestTurns: 2,
      projects: { "acme/*": "research/*" },
    });
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    try {
      const handlers = loadOmp();
      const inRepo = { ...ompContext(), cwd: repo };
      await handlers.get("message_end")!({ message: { role: "user", content: "first" } }, inRepo);
      await handlers.get("turn_end")!({}, inRepo);
      expect(ingest).not.toHaveBeenCalled();
      await handlers.get("message_end")!({ message: { role: "user", content: "second" } }, inRepo);
      await handlers.get("turn_end")!({}, inRepo);
      await handlers.get("session_shutdown")!({}, inRepo);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }

    expect(
      scoped(ingest).map(([params]) => [
        `${params.namespace}/${params.profile}`,
        params.messages.map(({ content }) => content),
      ]),
    ).toEqual([
      ["research/widgets", ["first", "second"]],
      ["default/research", ["first", "second"]],
    ]);
  });

  it("leaves a subagent's conversation out", async () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const handlers = loadOmp();
    const messageEnd = handlers.get("message_end")!;
    const subagent = ompContext({ subagent: true });

    await messageEnd({ message: { role: "user", content: "Fix the parser." } }, ompContext());
    await messageEnd({ message: { role: "user", content: "Scout the parser." } }, subagent);
    await handlers.get("turn_end")!({}, subagent);
    await handlers.get("session_shutdown")!({}, subagent);
    expect(ingest).not.toHaveBeenCalled();
    await handlers.get("session_shutdown")!({}, ompContext());

    expect(
      scoped(ingest).map(([params]) => [
        params.sessionId,
        params.messages.map(({ content }) => content),
      ]),
    ).toEqual([[hostSessionId("omp", ompContext()), ["Fix the parser."]]]);
  });

  it("sends a session's buffer under its own ID when /new starts another", async () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "2");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const handlers = loadOmp();
    const messageEnd = handlers.get("message_end")!;
    const before = ompContext();
    const after = ompContext({ session: "omp-session-789" });
    const sent = () =>
      scoped(ingest).map(([params]) => [
        params.sessionId,
        params.messages.map(({ content }) => content),
      ]);

    await handlers.get("input")!({ text: "/tidy notes" }, before);
    await messageEnd({ message: { role: "user", content: "Old plan." } }, before);
    await handlers.get("turn_end")!({}, before);
    await handlers.get("input")!({ text: "/tidy plans" }, before);
    await handlers.get("session_switch")!({ reason: "new" }, after);
    expect(sent()).toEqual([[hostSessionId("omp", before), ["/tidy notes"]]]);

    await messageEnd({ message: { role: "user", content: "New plan." } }, after);
    await handlers.get("turn_end")!({}, after);
    await handlers.get("session_shutdown")!({}, after);
    expect(sent()).toEqual([
      [hostSessionId("omp", before), ["/tidy notes"]],
      [hostSessionId("omp", after), ["New plan."]],
    ]);
  });

  it("ingests the command typed into an idle session, not what OMP made of it", async () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("AGNTN_MEMORY_INGEST_TURNS", "1");
    const ingest = vi
      .spyOn(memoryToolExecutors, "ingest")
      .mockResolvedValue({ content: [{ type: "text", text: "submitted" }], details: {} });
    const handlers = loadOmp();
    const input = handlers.get("input")!;
    const ended = (message: object) => handlers.get("message_end")!({ message }, ompContext());
    const busy = ompContext({ idle: false });

    await input({ text: "/tidy notes" }, ompContext());
    await ended({ role: "user", content: "Always tidy notes first." });
    await input({ text: "/skill:review the diff" }, ompContext());
    await ended({ role: "user", content: "Continue.", synthetic: true });
    await ended({ role: "user", content: "Plan reminder.", attribution: "agent" });
    await ended({
      role: "custom",
      customType: "skill-prompt",
      attribution: "user",
      content: "Be strict.\n\nthe diff",
    });
    await input({ text: "/tidy plans" }, busy);
    await ended({ role: "user", content: "Always tidy plans first." });
    await input({ text: "/model" }, ompContext());
    await input({ text: "hello" }, ompContext());
    await ended({ role: "user", content: "hello" });
    await handlers.get("session_shutdown")!({}, ompContext());

    expect(
      scoped(ingest).flatMap(([params]) => params.messages.map(({ content }) => content)),
    ).toEqual(["/tidy notes", "/skill:review the diff", "Always tidy plans first.", "hello"]);
  });
});
