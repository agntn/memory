import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createHttpHandler } from "../src/http.ts";

interface SentRequest {
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
}

/* Answers every Cloudflare request with one stored memory and keeps what was sent. */
function stubService(): SentRequest[] {
  vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
  const requests: SentRequest[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        path: new URL(String(input)).pathname.replace(
          "/client/v4/accounts/account/agent-memory",
          "",
        ),
        method: init?.method ?? "GET",
        body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
      });
      return Response.json({
        success: true,
        result: {
          id: "mem-1",
          type: "fact",
          summary: "stored",
          content: "stored",
          sessionId: null,
          createdAt: "2026-11-01T00:00:00.000Z",
          updatedAt: "2026-11-01T00:00:00.000Z",
        },
      });
    }),
  );
  return requests;
}

/* One JSON call to the handler, the way the app's fetch sends it. */
function post(path: string, input: object): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("@agntn/memory/http", () => {
  it("lists the read tools only, in the order every surface uses", async () => {
    const response = await createHttpHandler().fetch(new Request("http://localhost/"));
    const listing = (await response.json()) as { name: string; tools: { name: string }[] };

    expect(listing.name).toBe("memory");
    expect(listing.tools.map((tool) => tool.name)).toEqual([
      "memory_namespace_list",
      "memory_namespace_get",
      "memory_profile_list",
      "memory_recall_wait",
      "memory_recall",
      "memory_list",
      "memory_get",
      "memory_summary",
    ]);
  });

  it("reads a memory from the bound profile", async () => {
    const requests = stubService();
    const handler = createHttpHandler({ namespace: "support", profile: "user-42" });

    const response = await handler.fetch(post("/memory_get", { memoryIds: ["mem-1"] }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ text: expect.stringContaining("mem-1") });
    expect(requests).toEqual([
      {
        path: "/namespaces/support/profiles/user-42/memories/mem-1",
        method: "GET",
        body: undefined,
      },
    ]);
  });

  it("turns a write away until the app serves writes", async () => {
    const requests = stubService();

    const response = await createHttpHandler().fetch(
      post("/memory_remember", { namespace: "support", profile: "user-42", content: "hi" }),
    );

    expect(response.status).toBe(403);
    expect(requests).toEqual([]);
  });

  it("tags a served write with the app's session", async () => {
    const requests = stubService();
    const handler = createHttpHandler({
      namespace: "support",
      profile: "user-42",
      sessionId: "chat-7",
      effects: ["read", "write"],
    });

    const response = await handler.fetch(post("/memory_remember", { content: "Short answers." }));

    expect(response.status).toBe(200);
    expect(requests).toEqual([
      {
        path: "/namespaces/support/profiles/user-42/remember",
        method: "POST",
        body: { content: "Short answers.", sessionId: "chat-7" },
      },
    ]);
  });

  it("says so when a served write has no session", async () => {
    stubService();
    const handler = createHttpHandler({ effects: ["read", "write"] });

    const response = await handler.fetch(
      post("/memory_remember", { namespace: "support", profile: "user-42", content: "hi" }),
    );
    const { text } = (await response.json()) as { text: string };

    expect(text.split("\n").at(-1)).toBe(
      "Stored with no session, so memory_session_delete can't remove it with the rest of its conversation.",
    );
  });

  it("keeps deletes out until the app serves destructive tools too", async () => {
    const requests = stubService();
    const handler = createHttpHandler({ effects: ["read", "write"] });

    const response = await handler.fetch(
      post("/memory_delete", { namespace: "support", profile: "user-42", memoryIds: ["mem-1"] }),
    );

    expect(response.status).toBe(403);
    expect(requests).toEqual([]);
  });

  it("keeps a locked handler in its profile", async () => {
    const requests = stubService();
    const handler = createHttpHandler({ namespace: "support", profile: "user-42", locked: true });

    const listing = (await (await handler.fetch(new Request("http://localhost/"))).json()) as {
      tools: { name: string }[];
    };
    const response = await handler.fetch(
      post("/memory_recall", { namespace: "support", profile: "user-43", query: "who?" }),
    );

    expect(listing.tools.map((tool) => tool.name)).not.toContain("memory_namespace_list");
    expect(response.status).toBe(400);
    expect(requests).toEqual([]);
  });

  it("serves under the app's mount path", async () => {
    const handler = createHttpHandler({ base: "/api/memory" });

    expect((await handler.fetch(new Request("http://localhost/api/memory"))).status).toBe(200);
    expect((await handler.fetch(new Request("http://localhost/"))).status).toBe(404);
  });

  it.each([
    [{ namespace: "support" }, "Memory HTTP tool options must define both namespace and profile"],
    [{ locked: true }, "Locked memory HTTP tool options must define both"],
    [{ effects: ["delete"] }, "effects takes"],
  ])("refuses %j before serving anything", (options, message) => {
    expect(() => {
      Reflect.apply(createHttpHandler, undefined, [options]);
    }).toThrow(message);
  });
});
