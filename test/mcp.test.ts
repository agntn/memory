import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { settle, useRetryTimers } from "./fake-timers.ts";
import { createMcpServer, type McpServerOptions } from "../src/mcp.ts";
import { memorySessionId } from "../extensions/shared/memory-scope.ts";

const openConnections: Array<{ close(): Promise<void> }> = [];

function storedMemory(id: string): Record<string, unknown> {
  return {
    id,
    type: "fact",
    summary: `summary ${id}`,
    content: `content ${id}`,
    sessionId: null,
    createdAt: "2026-08-17T00:00:00.000Z",
    updatedAt: "2026-08-17T00:00:00.000Z",
  };
}

const expectedNames = [
  "memory_namespace_list",
  "memory_namespace_get",
  "memory_namespace_create",
  "memory_namespace_delete",
  "memory_profile_list",
  "memory_remember",
  "memory_supersede",
  "memory_supersession_resume",
  "memory_recall_wait",
  "memory_ingest",
  "memory_recall",
  "memory_list",
  "memory_get",
  "memory_delete",
  "memory_summary",
  "memory_session_delete",
  "memory_migrate",
  "memory_profile_delete",
];

async function connectTestClient(options?: McpServerOptions): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(options);
  const client = new Client({ name: "memory-test", version: "1.0.0" });
  openConnections.push(client, server);
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

afterEach(async () => {
  await Promise.all(openConnections.splice(0).map((connection) => connection.close()));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("memory MCP server", () => {
  it("discovers the complete memory tool surface", async () => {
    const client = await connectTestClient();

    const response = await client.listTools();

    expect(response.tools.map((tool) => tool.name)).toEqual(expectedNames);
    expect(
      response.tools.find((tool) => tool.name === "memory_remember")?.inputSchema,
    ).toMatchObject({
      type: "object",
      required: expect.arrayContaining(["namespace", "profile", "content"]),
    });
    expect(response.tools.find((tool) => tool.name === "memory_supersede")).toMatchObject({
      inputSchema: {
        required: expect.arrayContaining([
          "namespace",
          "profile",
          "oldMemoryId",
          "content",
          "query",
        ]),
      },
      annotations: { destructiveHint: true, idempotentHint: false },
    });
    expect(response.tools.find((tool) => tool.name === "memory_supersession_resume")).toMatchObject(
      {
        inputSchema: {
          required: expect.arrayContaining([
            "namespace",
            "profile",
            "oldMemoryId",
            "replacementMemoryId",
            "content",
            "query",
          ]),
        },
        annotations: { destructiveHint: true, idempotentHint: false },
      },
    );
    expect(
      response.tools.find((tool) => tool.name === "memory_recall_wait")?.annotations?.readOnlyHint,
    ).toBe(true);
    expect(
      response.tools.find((tool) => tool.name === "memory_recall")?.annotations?.readOnlyHint,
    ).toBe(true);
    expect(
      response.tools.find((tool) => tool.name === "memory_profile_delete")?.annotations
        ?.destructiveHint,
    ).toBe(true);
  });

  it.for(["memory_supersede", "memory_supersession_resume", "memory_recall_wait"])(
    "lets %s leave out the recall timeout",
    async (name) => {
      const client = await connectTestClient();

      const response = await client.listTools();

      const schema = response.tools.find((tool) => tool.name === name)?.inputSchema;
      expect(schema?.required).not.toContain("timeoutSeconds");
      expect(schema?.properties).toHaveProperty("timeoutSeconds");
    },
  );

  it("executes the recall visibility check through the shared MCP path", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/memories/mem-1")) {
          return Response.json({ success: true, result: storedMemory("mem-1") });
        }
        bodies.push(JSON.parse(String(init?.body)) as unknown);
        return Response.json({
          success: true,
          result: {
            count: 1,
            answer: "ready",
            candidates: [{ id: "mem-1", summary: "ready", sessionId: null, score: 1 }],
          },
        });
      }),
    );
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_recall_wait",
      arguments: {
        namespace: "default",
        profile: "agent",
        memoryId: "mem-1",
        query: "durable marker",
        timeoutSeconds: 30,
      },
    });

    expect(response.isError).not.toBe(true);
    expect(response.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining('Memory "mem-1" reached recall in default/agent'),
      }),
    ]);
    expect(bodies).toEqual([
      { query: "durable marker", thinkingLevel: "low", responseLength: "short" },
    ]);
  });

  it("stores and verifies a replacement before deleting the old memory", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        requests.push({
          url,
          method: init?.method ?? "GET",
          ...(init?.body === undefined ? {} : { body: JSON.parse(String(init.body)) as unknown }),
        });
        if (url.endsWith("/recall")) {
          return Response.json({
            success: true,
            result: {
              count: 1,
              answer: "ready",
              candidates: [{ id: "mem-new", summary: "replacement", sessionId: null, score: 1 }],
            },
          });
        }
        const old = url.endsWith("/memories/mem-old");
        return Response.json({
          success: true,
          result: {
            id: old ? "mem-old" : "mem-new",
            type: "fact",
            summary: old ? "old" : "replacement",
            content: old ? "old checkpoint" : "new checkpoint",
            sessionId: null,
            createdAt: "2026-08-28T00:00:00.000Z",
            updatedAt: "2026-08-28T00:00:00.000Z",
          },
        });
      }),
    );
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_supersede",
      arguments: {
        namespace: "default",
        profile: "agent",
        oldMemoryId: "mem-old",
        content: "new checkpoint",
        query: "new checkpoint",
        timeoutSeconds: 30,
      },
    });

    expect(response.isError).not.toBe(true);
    expect(response.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringMatching(/mem-old[\s\S]*mem-new|mem-new[\s\S]*mem-old/),
      }),
    ]);
    expect(requests.map(({ url, method }) => ({ path: new URL(url).pathname, method }))).toEqual([
      {
        path: "/client/v4/accounts/account/agent-memory/namespaces/default/profiles/agent/remember",
        method: "POST",
      },
      {
        path: "/client/v4/accounts/account/agent-memory/namespaces/default/profiles/agent/memories/mem-new",
        method: "GET",
      },
      {
        path: "/client/v4/accounts/account/agent-memory/namespaces/default/profiles/agent/memories/mem-old",
        method: "GET",
      },
      {
        path: "/client/v4/accounts/account/agent-memory/namespaces/default/profiles/agent/recall",
        method: "POST",
      },
      {
        path: "/client/v4/accounts/account/agent-memory/namespaces/default/profiles/agent/memories/mem-old",
        method: "GET",
      },
      {
        path: "/client/v4/accounts/account/agent-memory/namespaces/default/profiles/agent/memories/mem-old",
        method: "DELETE",
      },
    ]);
  });

  it("resumes a supersession through MCP without another write", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    const requests: Array<{ url: string; method: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        requests.push({ url, method: init?.method ?? "GET" });
        if (url.endsWith("/recall")) {
          return Response.json({
            success: true,
            result: {
              count: 1,
              answer: "ready",
              candidates: [{ id: "mem-new", summary: "replacement", sessionId: null, score: 1 }],
            },
          });
        }
        return Response.json({
          success: true,
          result: {
            id: "mem-new",
            type: "fact",
            summary: "replacement",
            content: "new checkpoint",
            sessionId: null,
            createdAt: "2026-09-02T00:00:00.000Z",
            updatedAt: "2026-09-02T00:00:00.000Z",
          },
        });
      }),
    );
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_supersession_resume",
      arguments: {
        namespace: "default",
        profile: "agent",
        oldMemoryId: "mem-old",
        replacementMemoryId: "mem-new",
        content: "new checkpoint",
        query: "new checkpoint",
        timeoutSeconds: 30,
      },
    });

    expect(response.isError).not.toBe(true);
    expect(response.content).toEqual([
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining(
          'Resumed supersession of memory "mem-old" with replacement "mem-new"',
        ),
      }),
    ]);
    expect(requests.map(({ url, method }) => ({ path: new URL(url).pathname, method }))).toEqual([
      {
        path: "/client/v4/accounts/account/agent-memory/namespaces/default/profiles/agent/memories/mem-new",
        method: "GET",
      },
      {
        path: "/client/v4/accounts/account/agent-memory/namespaces/default/profiles/agent/memories/mem-old",
        method: "GET",
      },
      {
        path: "/client/v4/accounts/account/agent-memory/namespaces/default/profiles/agent/recall",
        method: "POST",
      },
      {
        path: "/client/v4/accounts/account/agent-memory/namespaces/default/profiles/agent/memories/mem-old",
        method: "GET",
      },
      {
        path: "/client/v4/accounts/account/agent-memory/namespaces/default/profiles/agent/memories/mem-old",
        method: "DELETE",
      },
    ]);
  });

  it.for([
    { timeoutSeconds: 90, total: 90_000 },
    { timeoutSeconds: undefined, total: 300_000 },
  ])(
    "keeps a long recall wait alive with MCP progress, timeout $timeoutSeconds",
    async ({ timeoutSeconds, total }) => {
      vi.useFakeTimers();
      vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
      vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
      const startedAt = performance.now();
      let recalls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          if (String(input).endsWith("/memories/mem-progress")) {
            return Response.json({ success: true, result: storedMemory("mem-progress") });
          }
          recalls += 1;
          const ready = performance.now() - startedAt >= 65_000;
          return Response.json({
            success: true,
            result: {
              count: ready ? 1 : 0,
              answer: ready ? "ready" : "waiting",
              candidates: ready
                ? [{ id: "mem-progress", summary: "ready", sessionId: null, score: 1 }]
                : [],
            },
          });
        }),
      );
      const client = await connectTestClient();
      const updates: Array<{ progress: number; total?: number; message?: string }> = [];

      const pending = client.callTool(
        {
          name: "memory_recall_wait",
          arguments: {
            namespace: "default",
            profile: "agent",
            memoryId: "mem-progress",
            query: "durable marker",
            ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
          },
        },
        {
          onprogress: (update) => updates.push(update),
          resetTimeoutOnProgress: true,
        },
      );
      const settled = pending.then(
        (response) => ({ response }),
        (error: unknown) => ({ error }),
      );
      await vi.waitFor(() => expect(recalls).toBe(1));
      await vi.advanceTimersByTimeAsync(70_000);

      const outcome = await settled;
      expect(outcome).toEqual({
        response: expect.objectContaining({
          content: [
            expect.objectContaining({
              text: expect.stringContaining(
                'Memory "mem-progress" reached recall in default/agent',
              ),
            }),
          ],
        }),
      });
      expect(updates).toEqual([
        { progress: 0, total, message: "Waiting for memory to reach recall" },
        { progress: 30_000, total, message: "Waiting for memory to reach recall" },
        { progress: 60_000, total, message: "Waiting for memory to reach recall" },
      ]);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(updates).toHaveLength(3);
    },
  );

  it("gives the outbound request the caller's cancellation signal", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    const signals: Array<AbortSignal | null | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        signals.push(init?.signal);
        return Response.json({ success: true, result: { summary: "nothing yet" } });
      }),
    );
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_summary",
      arguments: { namespace: "default", profile: "oritwoen" },
    });

    expect(response.isError).not.toBe(true);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it("ends each write with the fields from AGNTN_MEMORY_FIELDS and refuses an overflow unsent", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubEnv("AGNTN_MEMORY_FIELDS", '{"author":"Aei Two En","platform":"web"}');
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ success: true, result: storedMemory("memory-stamped") });
      }),
    );
    const client = await connectTestClient();
    const scope = { namespace: "default", profile: "agent" };

    const stored = await client.callTool({
      name: "memory_remember",
      arguments: { ...scope, content: "Reset lives under Settings." },
    });
    const refused = await client.callTool({
      name: "memory_remember",
      arguments: { ...scope, content: "x".repeat(32_760) },
    });

    expect(stored.isError).toBeFalsy();
    expect(bodies).toEqual([
      { content: "Reset lives under Settings.\n\nauthor: Aei Two En\nplatform: web" },
    ]);
    expect(refused).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("Memory fields add 34 bytes") }],
    });
  });

  it("stamps the repository of the directory it serves, and none without one", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ success: true, result: storedMemory("memory-repository") });
      }),
    );
    const repo = mkdtempSync(join(tmpdir(), "agntn-memory-mcp-repository-"));
    try {
      execFileSync("git", ["init", "-q", repo]);
      execFileSync("git", [
        "-C",
        repo,
        "remote",
        "add",
        "origin",
        "https://github.com/acme/widgets",
      ]);
      const write = { namespace: "default", profile: "agent", content: "Widgets ship on Fridays." };

      for (const server of [createMcpServer({ cwd: repo }), createMcpServer()]) {
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "memory-test", version: "1.0.0" });
        openConnections.push(client, server);
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
        await client.callTool({ name: "memory_remember", arguments: write });
      }

      expect(bodies).toEqual([
        { content: "Widgets ship on Fridays.\n\nrepository: acme/widgets" },
        { content: "Widgets ship on Fridays." },
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("refuses to start with AGNTN_MEMORY_FIELDS that would forge a line", () => {
    vi.stubEnv("AGNTN_MEMORY_FIELDS", '{"author":"Aei\\nplatform: forged"}');

    expect(() => createMcpServer()).toThrow('Memory field "author" must be one line');
  });

  it("reads from the profile advertised to each MCP client", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "shared");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "main");
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      urls.push(String(input));
      return Response.json({ success: true, result: storedMemory("mem-1") });
    });

    const first = await connectTestClient({ namespace: "alpha", profile: "notes" });
    const second = await connectTestClient({ namespace: "beta", profile: "drafts" });
    for (const [client, scope] of [
      [first, "alpha/notes"],
      [second, "beta/drafts"],
    ] as const) {
      const { tools } = await client.listTools();
      const get = tools.find((tool) => tool.name === "memory_get");
      expect(get?.inputSchema.properties).toMatchObject({
        namespace: { description: expect.stringContaining(scope) },
        profile: { description: expect.stringContaining(scope) },
      });
      const read = await client.callTool({ name: "memory_get", arguments: { memoryId: "mem-1" } });
      expect(read.isError).not.toBe(true);
    }
    await first.callTool({
      name: "memory_get",
      arguments: { namespace: "other", profile: "work", memoryId: "mem-1" },
    });
    expect(urls).toEqual([
      expect.stringContaining("/namespaces/alpha/profiles/notes/memories/mem-1"),
      expect.stringContaining("/namespaces/beta/profiles/drafts/memories/mem-1"),
      expect.stringContaining("/namespaces/other/profiles/work/memories/mem-1"),
    ]);
  });

  it("never fills half a client scope from the environment", () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "shared");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "main");
    for (const options of [{ namespace: "alpha" }, { profile: "notes" }]) {
      expect(() => createMcpServer(options)).toThrow("must define both namespace and profile");
    }
  });

  it("defaults operational tools to the configured scope and harness session", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("CLAUDE_PROJECT_DIR", "/workspace/movie-enigma");
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "conversation-123");
    vi.stubEnv("GROK_SESSION_ID", "grok-conversation-999");
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return Response.json({
          success: true,
          result: {
            id: "memory-scoped",
            type: "fact",
            summary: "remembered",
            content: "remembered",
            sessionId: null,
            createdAt: "2026-08-18T00:00:00.000Z",
            updatedAt: "2026-08-18T00:00:00.000Z",
          },
        });
      }),
    );
    const client = await connectTestClient();

    const tools = await client.listTools();
    const rememberSchema = tools.tools.find((tool) => tool.name === "memory_remember")?.inputSchema;
    expect(rememberSchema).toMatchObject({ type: "object", required: ["content"] });
    expect(rememberSchema?.properties).toMatchObject({
      namespace: { description: expect.stringContaining("default/oritwoen") },
      profile: { description: expect.stringContaining("default/oritwoen") },
    });
    expect(rememberSchema?.properties).not.toHaveProperty("sessionId");
    const supersedeSchema = tools.tools.find(
      (tool) => tool.name === "memory_supersede",
    )?.inputSchema;
    expect(supersedeSchema).toMatchObject({
      type: "object",
      required: ["oldMemoryId", "content", "query"],
    });
    expect(supersedeSchema?.properties).toHaveProperty("namespace");
    expect(supersedeSchema?.properties).toHaveProperty("profile");
    expect(supersedeSchema?.properties).not.toHaveProperty("sessionId");

    const refused = await client.callTool({
      name: "memory_remember",
      arguments: { content: "one canonical memory", sessionId: "model-selected-session" },
    });
    expect(refused.isError).toBe(true);
    expect(refused.content).toEqual([
      {
        type: "text",
        text: 'Invalid arguments: unknown property "sessionId"; takes namespace, profile, content, copies, copySource, reportSuperseded, relates, fields',
      },
    ]);
    expect(requests).toEqual([]);

    const response = await client.callTool({
      name: "memory_remember",
      arguments: { content: "one canonical memory" },
    });

    expect(response.isError).not.toBe(true);
    expect(requests).toEqual([
      {
        url: expect.stringContaining("/namespaces/default/profiles/oritwoen/remember"),
        body: {
          content: "one canonical memory\n\nharness: claude",
          sessionId: memorySessionId("claude", "/workspace/movie-enigma", "conversation-123"),
        },
      },
    ]);
  });

  it("stamps the harness session on every copy of a bound write", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "research");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "project");
    vi.stubEnv("CLAUDE_PROJECT_DIR", "/workspace/project");
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "conversation-123");
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return Response.json({
          success: true,
          result: {
            id: `memory-${requests.length}`,
            type: "fact",
            summary: "remembered",
            content: "shared fact",
            sessionId: null,
            createdAt: "2026-08-18T00:00:00.000Z",
            updatedAt: "2026-08-18T00:00:00.000Z",
          },
        });
      }),
    );
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_remember",
      arguments: {
        content: "shared fact",
        copies: [{ namespace: "research", profile: "shared" }],
      },
    });

    expect(response.isError).not.toBe(true);
    const session = memorySessionId("claude", "/workspace/project", "conversation-123");
    expect(requests).toEqual([
      {
        url: expect.stringContaining("/namespaces/research/profiles/project/remember"),
        body: { content: "shared fact\n\nharness: claude", sessionId: session },
      },
      {
        url: expect.stringContaining("/namespaces/research/profiles/shared/remember"),
        body: { content: "shared fact\n\nharness: claude", sessionId: session },
      },
    ]);
  });

  it("lets a bound call pick its own namespace and profile", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("CLAUDE_PROJECT_DIR", "/workspace/movie-enigma");
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "conversation-123");
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return Response.json({
          success: true,
          result: {
            id: "memory-elsewhere",
            type: "fact",
            summary: "remembered",
            content: "remembered",
            sessionId: null,
            createdAt: "2026-10-31T00:00:00.000Z",
            updatedAt: "2026-10-31T00:00:00.000Z",
          },
        });
      }),
    );
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_remember",
      arguments: { namespace: "research", profile: "project", content: "a project fact" },
    });

    expect(response.isError).not.toBe(true);
    expect(requests).toEqual([
      {
        url: expect.stringContaining("/namespaces/research/profiles/project/remember"),
        body: {
          content: "a project fact\n\nharness: claude",
          sessionId: memorySessionId("claude", "/workspace/movie-enigma", "conversation-123"),
        },
      },
    ]);

    requests.length = 0;
    const read = await client.callTool({
      name: "memory_get",
      arguments: { namespace: "agntn", profile: "memory", memoryIds: ["memory-elsewhere"] },
    });
    expect(read.isError).not.toBe(true);
    expect(requests).toEqual([
      {
        url: expect.stringContaining("/namespaces/agntn/profiles/memory/memories/memory-elsewhere"),
        body: {},
      },
    ]);

    requests.length = 0;
    for (const half of [{ namespace: "research" }, { profile: "project" }]) {
      const refused = await client.callTool({
        name: "memory_remember",
        arguments: { ...half, content: "half a scope" },
      });
      expect(refused.isError).toBe(true);
      expect(refused.content).toEqual([
        {
          type: "text",
          text: "Invalid arguments: pass namespace and profile together, or neither for default/oritwoen",
        },
      ]);
    }
    expect(requests).toEqual([]);
  });

  it("falls back to the Grok session when no Claude session is in the environment", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    vi.stubEnv("CLAUDE_PROJECT_DIR", "");
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "");
    vi.stubEnv("GROK_SESSION_ID", "grok-conversation-123");
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return Response.json({
          success: true,
          result: {
            id: "memory-grok",
            type: "fact",
            summary: "remembered",
            content: "remembered",
            sessionId: null,
            createdAt: "2026-08-25T00:00:00.000Z",
            updatedAt: "2026-08-25T00:00:00.000Z",
          },
        });
      }),
    );
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_remember",
      arguments: { content: "one canonical memory" },
    });

    expect(response.isError).not.toBe(true);
    expect(requests).toEqual([
      {
        url: expect.stringContaining("/namespaces/default/profiles/oritwoen/remember"),
        body: {
          content: "one canonical memory\n\nharness: grok",
          sessionId: memorySessionId("grok", process.cwd(), "grok-conversation-123"),
        },
      },
    ]);
  });

  it("keys a Grok session on the git root when the server starts below it", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agntn-memory-grok-")));
    const nested = join(root, "src");
    mkdirSync(nested);
    execFileSync("git", ["init", "-q", root]);
    vi.spyOn(process, "cwd").mockReturnValue(nested);
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "notes");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "main");
    vi.stubEnv("GROK_SESSION_ID", "grok-conversation-7");
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({
          success: true,
          result: {
            id: "memory-grok-root",
            type: "fact",
            summary: "remembered",
            content: "remembered",
            sessionId: null,
            createdAt: "2026-12-07T00:00:00.000Z",
            updatedAt: "2026-12-07T00:00:00.000Z",
          },
        });
      }),
    );
    try {
      const client = await connectTestClient();

      const response = await client.callTool({
        name: "memory_remember",
        arguments: { content: "from src" },
      });

      expect(response.isError).not.toBe(true);
      expect(bodies[0]?.sessionId).toBe(memorySessionId("grok", root, "grok-conversation-7"));
    } finally {
      vi.mocked(process.cwd).mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("a client's session in _meta", () => {
    const codexMeta = {
      "x-codex-turn-metadata": { session_id: "turn-session", thread_id: "thread-1" },
      threadId: "top-thread",
      sessionId: "top-session",
    };

    async function connectWriter(options?: McpServerOptions) {
      vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
      vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
      const bodies: Array<Record<string, unknown>> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
          bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return Response.json({ success: true, result: storedMemory("memory-meta") });
        }),
      );
      const client = await connectTestClient(options);
      async function remember(meta?: Record<string, unknown>, sessionId?: string) {
        const response = await client.callTool({
          name: "memory_remember",
          arguments: {
            namespace: "notes",
            profile: "main",
            content: "fact",
            ...(sessionId === undefined ? {} : { sessionId }),
          },
          ...(meta === undefined ? {} : { _meta: meta }),
        });
        expect(response.isError).not.toBe(true);
        return (response.content as Array<{ text: string }>)[0]?.text ?? "";
      }
      return { bodies, remember };
    }

    it.each([
      ["codex", codexMeta, "thread-1"],
      ["opencode", { "ai.opencode/sessionID": "ses_1", progressToken: 1 }, "ses_1"],
    ])(
      "stamps %s writes on a shared host with their session and harness",
      async (harness, meta, id) => {
        const { bodies, remember } = await connectWriter();
        const text = await remember(meta);

        expect(bodies).toEqual([
          { content: `fact\n\nharness: ${harness}`, sessionId: memorySessionId(harness, "/", id) },
        ]);
        expect(text).not.toContain("no session");
      },
    );

    it("groups ChatGPT writes by conversation, not by user or MCP connection", async () => {
      const { bodies, remember } = await connectWriter({ namespace: "notes", profile: "main" });
      const first = { "openai/session": "chat-a", "openai/subject": "same-user" };
      await remember(first);
      await remember(first);
      await remember({ ...first, "openai/session": " chat-b " });

      const content = "fact\n\nharness: chatgpt";
      const sessionId = memorySessionId("chatgpt", "/", "chat-a");
      expect(bodies).toEqual([
        { content, sessionId },
        { content, sessionId },
        { content, sessionId: memorySessionId("chatgpt", "/", "chat-b") },
      ]);
      expect(bodies[2]?.sessionId).not.toBe(sessionId);
      expect(JSON.stringify(bodies)).not.toMatch(/chat-a|chat-b|same-user/u);
    });

    it("keeps an explicit session on a raw ChatGPT write", async () => {
      const { bodies, remember } = await connectWriter();
      await remember({ "openai/session": "chat-a" }, "chosen");
      expect(bodies).toEqual([{ content: "fact\n\nharness: chatgpt", sessionId: "chosen" }]);
    });

    it("keys a stdio client's session on the git root", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "agntn-memory-meta-")));
      mkdirSync(join(root, "src"));
      execFileSync("git", ["init", "-q", root]);
      try {
        const { bodies, remember } = await connectWriter({ cwd: join(root, "src") });
        await remember(codexMeta);

        expect(bodies[0]?.sessionId).toBe(memorySessionId("codex", root, "thread-1"));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it.each([
      undefined,
      { sessionId: "unknown-client", threadId: "unknown-client", "ai.opencode/sessionID": " " },
      { "openai/subject": "same-user" },
      { "openai/session": " \t " },
      { "openai/session": { id: "chat-a" } },
    ])("reports a sessionless write for metadata %j", async (meta) => {
      const { bodies, remember } = await connectWriter();
      const text = await remember(meta);

      expect(bodies).toEqual([{ content: "fact" }]);
      expect(text.split("\n").at(-1)).toBe(
        "Stored with no session, so memory_session_delete can't remove it with the rest of its conversation.",
      );
    });

    it("keeps the harness the environment names over the one in _meta", async () => {
      vi.stubEnv("AGNTN_MEMORY_FIELDS", '{"harness":"hub"}');
      const { bodies, remember } = await connectWriter();
      await remember(codexMeta);

      expect(bodies[0]?.content).toBe("fact\n\nharness: hub");
    });
  });

  it("executes a tool against the configured Cloudflare namespace", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return Response.json({
          success: true,
          result: {
            id: "memory-1",
            type: "fact",
            summary: "remembered",
            content: "remembered",
            sessionId: null,
            createdAt: "2026-08-17T00:00:00.000Z",
            updatedAt: "2026-08-17T00:00:00.000Z",
          },
        });
      }),
    );
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_remember",
      arguments: {
        namespace: "mcp-remember-test",
        profile: "agent",
        content: "one",
        sessionId: "caller-owned-session",
      },
    });

    expect(response.isError).not.toBe(true);
    expect(response).not.toHaveProperty("structuredContent");
    expect(requests).toEqual([
      {
        url: expect.stringContaining("/namespaces/mcp-remember-test/profiles/agent/remember"),
        body: { content: "one", sessionId: "caller-owned-session" },
      },
    ]);
  });

  it("keeps memory_list on text, with no output schema to hide it behind", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ success: true, result: [], result_info: { cursor: "c" } })),
    );
    const client = await connectTestClient();

    const tools = (await client.listTools()).tools;
    const response = await client.callTool({
      name: "memory_list",
      arguments: { namespace: "mcp-list-test", profile: "agent" },
    });

    expect(tools.filter((each) => each.outputSchema !== undefined)).toEqual([]);
    expect(response.isError).not.toBe(true);
    expect(response).not.toHaveProperty("structuredContent");
  });

  it("rejects arguments that do not match the published schema", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_list",
      arguments: { namespace: "mcp-schema-test", profile: "agent", type: "not-a-memory-type" },
    });

    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      { type: "text", text: expect.stringContaining("Invalid arguments") },
    ]);
  });

  it("rejects a namespace that Cloudflare would not accept", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_namespace_create",
      arguments: { namespace: "Invalid Namespace" },
    });

    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      { type: "text", text: expect.stringContaining("Invalid arguments at /namespace") },
    ]);
  });

  it("rejects an identifier that would escape its path segment", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_delete",
      arguments: { namespace: "path-escape", profile: "agent", memoryId: ".." },
    });

    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      { type: "text", text: expect.stringContaining("Invalid arguments at /memoryId") },
    ]);
  });

  it("rejects a get identifier that would escape its path segment", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_get",
      arguments: { namespace: "path-escape", profile: "agent", memoryIds: [".."] },
    });

    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      { type: "text", text: expect.stringContaining("Invalid arguments at /memoryIds/0") },
    ]);
  });

  it("reads one memory by memoryId or a record's id and refuses competing ids", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        urls.push(String(input));
        return Response.json({ success: true, result: storedMemory("mem-1") });
      }),
    );
    const client = await connectTestClient();
    const scope = { namespace: "single-id", profile: "agent" };

    const listed = await client.listTools();
    const read = await client.callTool({
      name: "memory_get",
      arguments: { ...scope, memoryId: "mem-1" },
    });
    const copied = await client.callTool({
      name: "memory_get",
      arguments: { ...scope, id: "mem-1" },
    });
    for (const ids of [{ memoryId: "mem-2" }, { memoryIds: ["mem-2"] }]) {
      const conflict = await client.callTool({
        name: "memory_get",
        arguments: { ...scope, id: "mem-1", ...ids },
      });
      expect(conflict.isError).toBe(true);
    }
    const refusals = await Promise.all(
      [{ memoryId: "mem-1", memoryIds: ["mem-2"] }, {}].map((ids) =>
        client.callTool({ name: "memory_get", arguments: { ...scope, ...ids } }),
      ),
    );

    const schema = listed.tools.find((tool) => tool.name === "memory_get")?.inputSchema;
    expect(schema?.properties).toHaveProperty("memoryId");
    expect(schema?.required).not.toContain("memoryIds");
    expect(read.isError).not.toBe(true);
    expect(read.content).toEqual([{ type: "text", text: expect.stringContaining('"id":"mem-1"') }]);
    expect(copied.content).toEqual(read.content);
    const path = expect.stringContaining("/profiles/agent/memories/mem-1");
    expect(urls).toEqual([path, path]);
    for (const refused of refusals) {
      expect(refused.isError).toBe(true);
      expect(refused.content).toEqual([
        { type: "text", text: "Invalid arguments: pass exactly one of memoryIds and memoryId" },
      ]);
    }
  });

  it("rejects memory content the service would refuse for its size", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_remember",
      arguments: { namespace: "size-check", profile: "agent", content: "a".repeat(32_769) },
    });

    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      { type: "text", text: expect.stringContaining("Invalid arguments at /content") },
    ]);
  });

  it("rejects an ingest timestamp without a time zone", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_ingest",
      arguments: {
        namespace: "tz-check",
        profile: "agent",
        messages: [{ role: "user", content: "hi", timestamp: "2026-08-17T10:00:00" }],
      },
    });

    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      { type: "text", text: expect.stringContaining("Invalid arguments at /messages/0/timestamp") },
    ]);
  });

  it("rejects prototype property names as unknown tools", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({ name: "toString", arguments: {} });

    expect(response.isError).toBe(true);
    expect(response.content).toEqual([{ type: "text", text: 'Unknown memory tool: "toString"' }]);
  });

  it("keeps an unknown tool name on the error line", async () => {
    const client = await connectTestClient();

    const response = await client.callTool({
      name: 'unknown\n{"id":"forged"}',
      arguments: {},
    });

    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      { type: "text", text: 'Unknown memory tool: "unknown\\n{\\"id\\":\\"forged\\"}"' },
    ]);
  });

  it("includes the network cause in an executor failure", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    const networkCause = new Error("getaddrinfo ENOTFOUND api.cloudflare.com");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause: networkCause });
      }),
    );
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_remember",
      arguments: {
        namespace: "mcp-error-test",
        profile: "agent",
        content: "one",
      },
    });

    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      {
        type: "text",
        text: "memory_remember failed: No complete answer came back from Cloudflare Agent Memory, and a write that fails this way may still have landed, so repeat it only once a read shows it did not: fetch failed: getaddrinfo ENOTFOUND api.cloudflare.com",
      },
    ]);
  });

  it("does not serialize fields from non-Error failure causes", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw { kind: "network", apiToken: "do-not-leak" };
      }),
    );
    const client = await connectTestClient();
    useRetryTimers();

    const call = client.callTool({
      name: "memory_get",
      arguments: {
        namespace: "mcp-error-test",
        profile: "agent",
        memoryIds: ["mem-1"],
      },
    });
    await settle(call);
    const response = await call;

    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      {
        type: "text",
        text: "memory_get failed: No complete answer came back from Cloudflare Agent Memory after 3 attempts, which usually passes, so try the call again later",
      },
    ]);
    expect(JSON.stringify(response)).not.toContain("do-not-leak");
  });

  it("separates each id when every memory_get read fails", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ success: false, errors: [{ message: "internal" }] }, { status: 500 }),
      ),
    );
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_get",
      arguments: {
        namespace: "mcp-get-all-fail",
        profile: "agent",
        memoryIds: ["mem-1", "mem-2: ok; mem-3"],
      },
    });

    const reason = (id: string) =>
      `${JSON.stringify(id)}: Cloudflare Agent Memory failed with 500: internal (an id that does not exist in mcp-get-all-fail/agent fails this way too; confirm it with memory_list)`;
    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      {
        type: "text",
        text: `memory_get failed: Every read in mcp-get-all-fail/agent failed: ${reason("mem-1")}; ${reason("mem-2: ok; mem-3")}`,
      },
    ]);
  });

  it("reports an executor failure as a tool error", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
    const client = await connectTestClient();

    const response = await client.callTool({
      name: "memory_namespace_list",
      arguments: {},
    });

    expect(response.isError).toBe(true);
    expect(response.content).toEqual([
      { type: "text", text: expect.stringContaining("memory_namespace_list failed:") },
    ]);
  });
});
