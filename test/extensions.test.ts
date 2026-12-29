import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { settle, useRetryTimers } from "./fake-timers.ts";
import type { ExtensionAPI as PiExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentToolResult, ExtensionAPI as OmpExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import piMemoryExtension from "../extensions/pi/memory.ts";
import ompMemoryExtension from "../extensions/omp/memory.ts";
import { drawnText, painted, type RegisteredTool } from "./extensions.types.ts";
import { memoryToolExecutors, memoryToolProgress } from "../extensions/shared/memory-tools.ts";
import type { MemoryToolResult } from "../extensions/shared/memory-tools.types.ts";

/** Keep the rendered string so a test can read what Pi would print. */
vi.mock("@earendil-works/pi-tui", () => ({
  Text: class Text {
    text: string;
    constructor(text: string) {
      this.text = text;
    }
  },
}));

/** OMP's host `Type.Unsafe` emits the JSON Schema it gets; standalone omptype shares one object. */
const ompTypebox = { Type: { Unsafe: (schema: unknown) => schema } };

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
  "memory_job_status",
];

function sharedListLimit(parameters: RegisteredTool["parameters"] | undefined): number | undefined {
  return parameters?.properties?.limit?.maximum;
}

function ompListLimit(parameters: RegisteredTool["parameters"] | undefined): number | undefined {
  return parameters?.ir?.props?.find((property) => property.key === "limit")?.val?.max;
}

function listLimit(tools: RegisteredTool[]): number | undefined {
  const parameters = tools.find((tool) => tool.name === "memory_list")?.parameters;
  return sharedListLimit(parameters) ?? ompListLimit(parameters);
}

function requiredFields(tool: RegisteredTool): string[] {
  const required = tool.parameters.required;
  if (Array.isArray(required)) return required;
  return (
    tool.parameters.ir?.props
      ?.filter((property) => property.opt === false)
      .map((property) => property.key)
      .filter((key): key is string => typeof key === "string") ?? []
  );
}

function requiresNamespace(tool: RegisteredTool): boolean {
  return requiredFields(tool).includes("namespace");
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("memory extensions", () => {
  it("registers the complete Pi tool surface", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    const tools = piTools();

    expect(tools.map((tool) => tool.name)).toEqual(expectedNames);
    expect(listLimit(tools)).toBe(100);
    expect(
      tools
        .filter(({ name }) => name !== "memory_namespace_list" && name !== "memory_job_status")
        .every(requiresNamespace),
    ).toBe(true);
    expect(requiresNamespace(tools[0]!)).toBe(false);
  });

  it("hands a Pi codemode script the memory_list cursor as data", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    const entry = {
      id: "01M68PEFCXSAR3SJXQ5Q7NZZY0",
      type: "fact",
      summary: "remembered",
      sessionId: null,
      createdAt: "2026-08-17T00:00:00.000Z",
      updatedAt: "2026-08-17T00:00:00.000Z",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ success: true, result: [entry], result_info: { cursor: entry.id } }),
      ),
    );
    const list = tool(piTools(), "memory_list") as RegisteredTool & {
      outputSchema?: unknown;
      execute(...args: unknown[]): Promise<{ structuredContent?: unknown }>;
    };

    const result = await list.execute(
      "call-1",
      { namespace: "scripted", profile: "agent" },
      undefined,
      undefined,
      { cwd: "/workspace", sessionManager: { getSessionId: () => "pi-session" } },
    );

    expect(list.outputSchema).toBeDefined();
    expect(result.structuredContent).toEqual({
      memories: [entry],
      cursor: entry.id,
      hasMore: true,
    });
  });

  it("gives every Pi tool one sentence in the prompt, not its description", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");

    for (const { name, promptSnippet, description } of piTools()) {
      expect(promptSnippet, name).toMatch(/^[^\n]+\.$/u);
      expect(promptSnippet, name).not.toMatch(/\.\s/u);
      expect(promptSnippet, name).not.toBe(description);
    }
  });

  it("registers the complete OMP tool surface with native approvals", () => {
    const tools = ompTools();

    expect(tools.map((tool) => tool.name)).toEqual(expectedNames);
    expect(listLimit(tools)).toBe(100);
    expect(
      tools
        .filter(({ name }) => name !== "memory_namespace_list" && name !== "memory_job_status")
        .every(requiresNamespace),
    ).toBe(true);
    expect(requiresNamespace(tools[0]!)).toBe(false);
    expect(tools.map((tool) => tool.approval)).toEqual([
      "read",
      "read",
      "write",
      "write",
      "read",
      "write",
      "write",
      "write",
      "read",
      "write",
      "read",
      "read",
      "read",
      "write",
      "read",
      "write",
      "write",
      "write",
      "read",
    ]);
  });

  it.each([false, true])(
    "OMP keeps Bash and job cancellation separate (cancel: %s)",
    async (cancel) => {
      const tools = ompTools();
      const bash = new AbortController();
      const job = new AbortController();
      const finish = Promise.withResolvers<void>();
      const receipt = {
        content: [{ type: "text" as const, text: "Found" }],
        details: { found: true },
      };
      vi.spyOn(memoryToolExecutors, "waitForRecall").mockImplementation(
        async (_params, { signal } = {}) => {
          await finish.promise;
          signal?.throwIfAborted();
          return receipt;
        },
      );
      let completion: Promise<string> | undefined;
      const call = jobCaller(tools, "a", {
        signal: bash.signal,
        startAsyncJob(_label: string, run: (context: { signal: AbortSignal }) => Promise<string>) {
          completion = run({ signal: job.signal });
          return "recall";
        },
      });
      const pending = await call("memory_recall_wait", {
        namespace: "test",
        profile: "agent",
        memoryId: "mem-1",
        query: "a fact",
        background: true,
      });
      expect(pending.content[0]).toMatchObject({ text: expect.stringContaining("OMP job recall") });
      const { jobId } = pending.details!;
      bash.abort(new Error("Bash exited"));
      if (cancel) job.abort(new Error("Job cancelled"));
      finish.resolve();
      const status = () => jobCaller(tools, "a")("memory_job_status", { jobId });
      if (cancel) {
        await expect(completion).rejects.toThrow("Job cancelled");
        await expect(status()).rejects.toThrow("Job cancelled");
      } else {
        await expect(completion).resolves.toContain(jobId);
        await expect(status()).resolves.toMatchObject(receipt);
      }
    },
  );

  for (const [harness, register] of [
    ["Pi", piTools],
    ["OMP", ompTools],
  ] as const) {
    it(`${harness} returns before storage and keeps the receipt in the calling session`, async () => {
      vi.useFakeTimers();
      const tools = register();
      const write = Promise.withResolvers<MemoryToolResult>();
      const remember = vi.spyOn(memoryToolExecutors, "remember").mockReturnValue(write.promise);
      const call = jobCaller(tools, "a");
      const input = { namespace: "test", profile: "agent", content: "a fact", background: true };
      const { jobId } = (await call("memory_remember", input)).details!;
      expect((await call("memory_job_status", { jobId })).details).toEqual({
        jobId,
        status: "pending",
      });
      const receipt = {
        content: [{ type: "text" as const, text: "Stored" }],
        details: { id: "m" },
      };
      write.resolve(receipt);
      await vi.advanceTimersByTimeAsync(0);
      await expect(jobCaller(tools, "b")("memory_job_status", { jobId })).rejects.toThrow(
        "No such job",
      );
      await expect(call("memory_job_status", { jobId })).resolves.toMatchObject(receipt);
      expect(remember).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await expect(call("memory_job_status", { jobId })).rejects.toThrow("No such job");
    });

    it(`${harness} stops a background recall wait when the host aborts`, async () => {
      const tools = register();
      const controller = new AbortController();
      const wait = vi
        .spyOn(memoryToolExecutors, "waitForRecall")
        .mockImplementation(async (_params, { signal } = {}) => {
          const aborted = Promise.withResolvers<void>();
          signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
          await aborted.promise;
          throw new Error("Recall cancelled");
        });
      const { jobId } = (
        await jobCaller(tools, "a", { signal: controller.signal })("memory_recall_wait", {
          namespace: "test",
          profile: "agent",
          memoryId: "mem-1",
          query: "a fact",
          background: true,
        })
      ).details!;
      await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce());
      controller.abort();
      await vi.waitFor(async () => {
        await expect(jobCaller(tools, "a")("memory_job_status", { jobId })).rejects.toThrow(
          "Recall cancelled",
        );
      });
    });

    it(`${harness} keeps both ids when a background supersession fails`, async () => {
      const call = jobCaller(register(), "a");
      const failure = "Stored replacement new-id for old-id. Nothing was deleted.";
      vi.spyOn(memoryToolExecutors, "supersede").mockRejectedValue(new Error(failure));
      const { jobId } = (
        await call("memory_supersede", {
          namespace: "test",
          profile: "agent",
          oldMemoryId: "old-id",
          content: "a correction",
          query: "what changed?",
          background: true,
        })
      ).details!;
      await vi.waitFor(async () => {
        await expect(call("memory_job_status", { jobId })).rejects.toThrow(failure);
      });
    });
  }

  it("binds Pi operational tools to the canonical scope and session", async () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    const tools = piTools();
    const remember = tools.find((tool) => tool.name === "memory_remember") as
      | (RegisteredTool & {
          execute(...args: unknown[]): Promise<AgentToolResult<Record<string, unknown>>>;
        })
      | undefined;
    expect(remember).toBeDefined();
    expect(requiresNamespace(remember!)).toBe(false);
    expect(requiredFields(remember!)).toEqual(["content"]);
    const execute = vi
      .spyOn(memoryToolExecutors, "remember")
      .mockResolvedValue({ content: [{ type: "text", text: "remembered" }], details: {} });

    const { signal } = new AbortController();
    const context = {
      cwd: "/workspace/movie-enigma",
      sessionManager: { getSessionId: () => "pi-session-123" },
    };
    await expect(
      remember!.execute(
        "call-0",
        { content: "canonical", sessionId: "model-selected-session" },
        signal,
        undefined,
        context,
      ),
    ).rejects.toThrow('unknown property "sessionId"');
    expect(execute).not.toHaveBeenCalled();
    await remember!.execute("call-1", { content: "canonical" }, signal, undefined, context);

    expect(execute).toHaveBeenCalledWith(
      {
        namespace: "default",
        profile: "oritwoen",
        content: "canonical\n\nharness: pi",
        sessionId: expect.stringMatching(/^pi-movie-enigma-[0-9a-f]{16}$/),
      },
      { signal },
    );
  });

  it("lets bound Pi and OMP writes pick a profile and keeps the host session", async () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    const execute = vi
      .spyOn(memoryToolExecutors, "remember")
      .mockResolvedValue({ content: [{ type: "text", text: "remembered" }], details: {} });
    const { signal } = new AbortController();

    for (const [harness, tools] of [
      ["pi", piTools()],
      ["omp", ompTools()],
    ] as const) {
      const remember = tool(tools, "memory_remember") as RegisteredTool & {
        execute(...args: unknown[]): Promise<AgentToolResult<Record<string, unknown>>>;
      };
      const context = {
        cwd: "/workspace/movie-enigma",
        sessionManager: { getSessionId: () => `${harness}-session` },
      };
      await expect(
        remember.execute(
          "call-0",
          { profile: "project", content: "half" },
          signal,
          undefined,
          context,
        ),
      ).rejects.toThrow("pass namespace and profile together, or neither for default/oritwoen");
      await remember.execute(
        "call-1",
        { namespace: "research", profile: "project", content: "project fact" },
        signal,
        undefined,
        context,
      );
      expect(execute).toHaveBeenLastCalledWith(
        {
          namespace: "research",
          profile: "project",
          content: `project fact\n\nharness: ${harness}`,
          sessionId: expect.stringMatching(new RegExp(`^${harness}-movie-enigma-[0-9a-f]{16}$`)),
        },
        { signal },
      );
    }
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("stamps Pi and OMP writes with their harness, then the fields from AGNTN_MEMORY_FIELDS", async () => {
    vi.stubEnv("AGNTN_MEMORY_FIELDS", '{"author":"Aei Two En"}');
    const execute = vi
      .spyOn(memoryToolExecutors, "remember")
      .mockResolvedValue({ content: [{ type: "text", text: "remembered" }], details: {} });
    const { signal } = new AbortController();

    for (const [harness, tools] of [
      ["pi", piTools()],
      ["omp", ompTools()],
    ] as const) {
      const remember = tool(tools, "memory_remember") as RegisteredTool & {
        execute(...args: unknown[]): Promise<AgentToolResult<Record<string, unknown>>>;
      };
      await remember.execute(
        "call-0",
        { namespace: "research", profile: "project", content: "project fact" },
        signal,
        undefined,
        {},
      );
      expect(execute).toHaveBeenLastCalledWith(
        expect.objectContaining({
          content: `project fact\n\nharness: ${harness}\nauthor: Aei Two En`,
        }),
        { signal },
      );
    }
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("stamps Pi and OMP writes with the remote's repository before the caller's fields", async () => {
    const repo = mkdtempSync(join(tmpdir(), "agntn-memory-repository-"));
    try {
      execFileSync("git", ["init", "-q", repo]);
      execFileSync("git", [
        "-C",
        repo,
        "remote",
        "add",
        "origin",
        "git@github.com:acme/Widgets.git",
      ]);
      const execute = vi
        .spyOn(memoryToolExecutors, "remember")
        .mockResolvedValue({ content: [{ type: "text", text: "remembered" }], details: {} });
      const { signal } = new AbortController();

      for (const [harness, tools] of [
        ["pi", piTools()],
        ["omp", ompTools()],
      ] as const) {
        const remember = tool(tools, "memory_remember") as RegisteredTool & {
          execute(...args: unknown[]): Promise<AgentToolResult<Record<string, unknown>>>;
        };
        const call = { namespace: "research", profile: "project", content: "project fact" };
        await remember.execute(
          "call-0",
          { ...call, fields: { author: "Aei" } },
          signal,
          undefined,
          { cwd: repo },
        );
        expect(execute).toHaveBeenLastCalledWith(
          expect.objectContaining({
            content: `project fact\n\nharness: ${harness}\nrepository: acme/Widgets\nauthor: Aei`,
          }),
          { signal },
        );
        expect(execute.mock.lastCall?.[0]).not.toHaveProperty("fields");
        await expect(
          remember.execute(
            "call-1",
            { ...call, fields: { repository: "acme/other" } },
            signal,
            undefined,
            { cwd: repo },
          ),
        ).rejects.toThrow("the host writes repository: acme/Widgets itself");
      }
      expect(execute).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("uses a lone Pi id as memoryId and leaves ambiguous calls to validation", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    const { prepareArguments } = tool(piTools(), "memory_get");
    const call = { namespace: "research", profile: "project" };
    const native = { ...call, memoryId: "mem-1" };
    const conflicting = { ...native, id: "mem-2" };
    const both = { ...call, id: "mem-1", memoryIds: ["mem-2"] };
    const numeric = { ...call, id: 7 };

    expect(prepareArguments!({ ...call, id: "mem-1" })).toEqual(native);
    expect(prepareArguments!(native)).toBe(native);
    expect(prepareArguments!(conflicting)).toBe(conflicting);
    expect(prepareArguments!(both)).toBe(both);
    expect(prepareArguments!(numeric)).toBe(numeric);
  });

  it("parses Pi copies and fields sent as JSON text and leaves other text to validation", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    const tools = piTools();
    const remember = tool(tools, "memory_remember").prepareArguments!;
    const supersede = tool(tools, "memory_supersede").prepareArguments!;
    const call = { namespace: "research", profile: "project", content: "fact" };
    const copies = [{ namespace: "research", profile: "shared" }];
    const fields = { author: "Aei" };
    const native = { ...call, copies, fields };
    const broken = { ...call, copies: "[{namespace: research}]" };
    const misshapen = { ...call, fields: '["author"]' };

    expect(
      remember({ ...call, copies: JSON.stringify(copies), fields: JSON.stringify(fields) }),
    ).toEqual(native);
    expect(supersede({ ...call, oldMemoryId: "mem-1", fields: JSON.stringify(fields) })).toEqual({
      ...call,
      oldMemoryId: "mem-1",
      fields,
    });
    expect(remember(native)).toBe(native);
    expect(remember(broken)).toBe(broken);
    expect(remember(misshapen)).toBe(misshapen);
  });

  it("binds Pi operational tools from the settings file", async () => {
    const agentDir = mkdtempSync(join(tmpdir(), "agntn-memory-pi-"));
    mkdirSync(join(agentDir, "agntn"), { recursive: true });
    try {
      writeFileSync(
        join(agentDir, "agntn", "memory.json"),
        JSON.stringify({ namespace: "default", profile: "oritwoen" }),
      );
      vi.stubEnv("XDG_CONFIG_HOME", agentDir);
      const tools = piTools();
      const remember = tools.find((tool) => tool.name === "memory_remember") as
        | (RegisteredTool & {
            execute(...args: unknown[]): Promise<AgentToolResult<Record<string, unknown>>>;
          })
        | undefined;
      expect(remember).toBeDefined();
      expect(requiredFields(remember!)).toEqual(["content"]);
      expect(requiresNamespace(remember!)).toBe(false);
      const execute = vi
        .spyOn(memoryToolExecutors, "remember")
        .mockResolvedValue({ content: [{ type: "text", text: "remembered" }], details: {} });

      const { signal } = new AbortController();
      await remember!.execute("call-1", { content: "canonical" }, signal, undefined, {
        cwd: "/workspace/movie-enigma",
        sessionManager: { getSessionId: () => "pi-session-file" },
      });

      expect(execute).toHaveBeenCalledWith(
        {
          namespace: "default",
          profile: "oritwoen",
          content: "canonical\n\nharness: pi",
          sessionId: expect.stringMatching(/^pi-movie-enigma-[0-9a-f]{16}$/),
        },
        { signal },
      );
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("fails closed when the settings file cannot be read", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "agntn-memory-pi-"));
    mkdirSync(join(agentDir, "agntn"), { recursive: true });
    try {
      mkdirSync(join(agentDir, "agntn", "memory.json"), { recursive: true });
      vi.stubEnv("XDG_CONFIG_HOME", agentDir);

      expect(() =>
        piMemoryExtension({
          registerTool() {},
        } as unknown as PiExtensionAPI),
      ).toThrow("Cannot read memory settings");
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("binds OMP operational tools to the canonical scope and session", async () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    const tools = ompTools();
    const remember = tools.find((tool) => tool.name === "memory_remember") as
      | (RegisteredTool & {
          execute(...args: unknown[]): Promise<AgentToolResult<Record<string, unknown>>>;
        })
      | undefined;
    expect(remember).toBeDefined();
    expect(requiresNamespace(remember!)).toBe(false);
    expect(requiredFields(remember!)).toEqual(["content"]);
    const execute = vi
      .spyOn(memoryToolExecutors, "remember")
      .mockResolvedValue({ content: [{ type: "text", text: "remembered" }], details: {} });

    const { signal } = new AbortController();
    const context = {
      cwd: "/workspace/movie-enigma",
      sessionManager: { getSessionId: () => "omp-session-123" },
    };
    await expect(
      remember!.execute(
        "call-0",
        { content: "canonical", sessionId: "model-selected-session" },
        signal,
        undefined,
        context,
      ),
    ).rejects.toThrow('unknown property "sessionId"');
    expect(execute).not.toHaveBeenCalled();
    await remember!.execute("call-1", { content: "canonical" }, signal, undefined, context);

    expect(execute).toHaveBeenCalledWith(
      {
        namespace: "default",
        profile: "oritwoen",
        content: "canonical\n\nharness: omp",
        sessionId: expect.stringMatching(/^omp-movie-enigma-[0-9a-f]{16}$/),
      },
      { signal },
    );
  });

  it("gives the OMP extension a display label", () => {
    const labels: string[] = [];

    ompMemoryExtension({
      typebox: ompTypebox,
      setLabel: (label: string) => labels.push(label),
      registerTool() {},
    } as unknown as OmpExtensionAPI);

    expect(labels).toEqual(["Memory"]);
  });

  it("streams a progress line while recall visibility is pending", async () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    const execute = vi.spyOn(memoryToolExecutors, "waitForRecall").mockResolvedValue({
      content: [{ type: "text", text: "visible" }],
      details: {},
    });
    const updates: Array<AgentToolResult<Record<string, unknown>>> = [];
    const controllers = [new AbortController(), new AbortController()];

    for (const [index, tools] of [piTools(), ompTools()].entries()) {
      const wait = tools.find((tool) => tool.name === "memory_recall_wait") as
        | (RegisteredTool & {
            execute(...args: unknown[]): Promise<AgentToolResult<Record<string, unknown>>>;
          })
        | undefined;
      expect(wait).toBeDefined();
      await wait!.execute(
        "call-1",
        { memoryId: "mem-1", query: "durable marker", timeoutSeconds: 30 },
        controllers[index]?.signal,
        (update: unknown) => updates.push(update as AgentToolResult<Record<string, unknown>>),
      );
    }

    expect(execute).toHaveBeenNthCalledWith(
      1,
      {
        namespace: "default",
        profile: "oritwoen",
        memoryId: "mem-1",
        query: "durable marker",
        timeoutSeconds: 30,
      },
      { signal: controllers[0]?.signal },
    );
    expect(execute).toHaveBeenNthCalledWith(
      2,
      {
        namespace: "default",
        profile: "oritwoen",
        memoryId: "mem-1",
        query: "durable marker",
        timeoutSeconds: 30,
      },
      { signal: controllers[1]?.signal },
    );
    expect(updates).toHaveLength(2);
    expect(
      updates.map((update) => {
        const first = update.content[0];
        return first?.type === "text" ? first.text : undefined;
      }),
    ).toEqual([memoryToolProgress.memory_recall_wait, memoryToolProgress.memory_recall_wait]);
  });

  it("streams a progress line before a recall answers", async () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");
    const recall = ompTools().find((tool) => tool.name === "memory_recall") as
      | (RegisteredTool & {
          execute(...args: unknown[]): Promise<AgentToolResult<Record<string, unknown>>>;
        })
      | undefined;
    expect(recall).toBeDefined();
    vi.spyOn(memoryToolExecutors, "recall").mockResolvedValue({
      content: [{ type: "text", text: "recalled" }],
      details: {},
    });
    const updates: Array<AgentToolResult<Record<string, unknown>>> = [];

    await recall!.execute("call-1", { query: "what do we know" }, undefined, (update: unknown) => {
      updates.push(update as AgentToolResult<Record<string, unknown>>);
    });

    expect(updates).toHaveLength(1);
    expect(updates[0]?.content[0]).toMatchObject({ text: memoryToolProgress.memory_recall });
  });

  it("selects the Cloudflare namespace independently for every tool call", async () => {
    const urls: string[] = [];
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        urls.push(String(input));
        return Response.json({
          success: true,
          result: {
            id: `memory-${urls.length}`,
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

    try {
      await memoryToolExecutors.remember({
        namespace: "first",
        profile: "agent",
        content: "one",
      });
      await memoryToolExecutors.remember({
        namespace: "second",
        profile: "agent",
        content: "two",
      });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }

    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("/namespaces/first/profiles/agent/remember");
    expect(urls[1]).toContain("/namespaces/second/profiles/agent/remember");
  });

  it("ignores empty optional strings emitted by an extension host", async () => {
    const urls: string[] = [];
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        urls.push(String(input));
        return Response.json({ success: true, result: [] });
      }),
    );

    try {
      await memoryToolExecutors.list({
        namespace: "empty-option-test",
        profile: "agent",
        limit: 1,
        cursor: "",
        sessionId: "",
      });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }

    expect(urls).toEqual([
      "https://api.cloudflare.com/client/v4/accounts/account/agent-memory/namespaces/empty-option-test/profiles/agent/memories?per_page=1",
    ]);
  });
});

function jobCaller(
  tools: RegisteredTool[],
  session: string,
  { signal, ...extra }: { signal?: AbortSignal; startAsyncJob?: unknown } = {},
) {
  const host = { cwd: "/workspace", sessionManager: { getSessionId: () => session }, ...extra };
  return (name: string, input: object) => {
    const registered = tool(tools, name) as RegisteredTool & {
      execute(...args: unknown[]): Promise<AgentToolResult<{ jobId: string }>>;
    };
    return registered.execute("call", input, signal, undefined, host);
  };
}

function piTools(): RegisteredTool[] {
  const tools: RegisteredTool[] = [];
  piMemoryExtension({
    registerTool(tool: RegisteredTool) {
      tools.push(tool);
    },
  } as unknown as PiExtensionAPI);
  return tools;
}

function ompTools(): RegisteredTool[] {
  const tools: RegisteredTool[] = [];
  ompMemoryExtension({
    typebox: ompTypebox,
    setLabel() {},
    registerTool(tool: RegisteredTool) {
      tools.push(tool);
    },
  } as unknown as OmpExtensionAPI);
  return tools;
}

function tool(tools: RegisteredTool[], name: string): RegisteredTool {
  const found = tools.find((candidate) => candidate.name === name);
  expect(found).toBeDefined();
  return found!;
}

describe("memory tool renderers", () => {
  it("shows a job id without the default profile in Pi and OMP", () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "agent");
    const args = { jobId: "job-42" };
    for (const rendered of [
      tool(piTools(), "memory_job_status").renderCall!(args, painted, {}),
      tool(ompTools(), "memory_job_status").renderCall!(args, {}, painted),
    ]) {
      const text = drawnText(rendered);
      expect(text).toContain("Memory job");
      expect(text).toContain("job-42");
      expect(text).not.toContain("default/agent");
    }
  });

  it("renders a Pi call line with Pi's argument order", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    const recall = tool(piTools(), "memory_recall");

    const { text } = recall.renderCall!(
      { namespace: "default", profile: "oritwoen", query: "what do I know" },
      painted,
      { isPartial: false, expanded: false },
    );

    expect(text).toBe(
      "<success>✓ <accent>🔎 <toolTitle><b>Recall <dim>what do I know <muted>default/oritwoen",
    );
  });

  it("renders an OMP call line with OMP's argument order", () => {
    const recall = tool(ompTools(), "memory_recall");

    const text = drawnText(
      recall.renderCall!(
        { namespace: "default", profile: "oritwoen", query: "what do I know" },
        { isPartial: true, expanded: false, spinnerFrame: 3 },
        painted,
      ),
    );

    expect(text).toBe(
      "<accent>⠸ <accent>🔎 <toolTitle><b>Recall <dim>what do I know <muted>default/oritwoen",
    );
  });

  it("names the bound profile the model never passed", () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");

    for (const tools of [piTools(), ompTools()]) {
      const text = drawnText(tool(tools, "memory_recall").renderCall!({ query: "bound" }, {}, {}));
      expect(text).toContain("default/oritwoen");
    }
  });

  it("names the profile a bound call picked instead of the default", () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");

    for (const tools of [piTools(), ompTools()]) {
      const text = drawnText(
        tool(tools, "memory_recall").renderCall!(
          { namespace: "research", profile: "project", query: "elsewhere" },
          {},
          {},
        ),
      );
      expect(text).toContain("research/project");
      expect(text).not.toContain("oritwoen");
    }
  });

  it("leaves the profile out of a namespace call, which has none", () => {
    vi.stubEnv("AGNTN_MEMORY_NAMESPACE", "default");
    vi.stubEnv("AGNTN_MEMORY_PROFILE", "oritwoen");

    for (const tools of [piTools(), ompTools()]) {
      const create = tool(tools, "memory_namespace_create");
      const text = drawnText(create.renderCall!({ namespace: "scratch" }, {}, {}));
      expect(text).toContain("scratch");
      expect(text).not.toContain("oritwoen");
    }
  });

  it("reads a Pi failure from the render context, which is the only place it is", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    const get = tool(piTools(), "memory_get");

    const { text } = get.renderResult!(
      { content: [{ type: "text", text: "404: no such memory" }], details: {} },
      { expanded: false, isPartial: false },
      painted,
      { isError: true },
    );

    expect(text).toBe("<error>✗ <dim>404: no such memory <accent>(failed)");
  });

  it("reads an OMP failure from the result object, which is where OMP puts it", () => {
    const get = tool(ompTools(), "memory_get");

    const text = drawnText(
      get.renderResult!(
        { content: [{ type: "text", text: "404: no such memory" }], details: {}, isError: true },
        { expanded: false, isPartial: false },
        painted,
      ),
    );

    expect(text).toBe("<error>✗ <dim>404: no such memory <accent>(failed)");
  });

  it("keeps the tool name out of the result line both harnesses print below the call", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    const result = {
      content: [{ type: "text", text: "stored" }],
      details: { id: "01M0", type: "fact" },
    };

    for (const tools of [piTools(), ompTools()]) {
      const text = drawnText(tool(tools, "memory_remember").renderResult!(result, {}, painted, {}));
      expect(text).toContain("01M0");
      expect(text).not.toContain("Remember");
    }
  });

  it("uses the same memory-specific emoji in both harnesses", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");

    const calls = [
      tool(piTools(), "memory_remember").renderCall!({ content: "keep this" }, painted, {}),
      tool(ompTools(), "memory_remember").renderCall!({ content: "keep this" }, {}, painted),
    ];

    for (const call of calls) expect(drawnText(call)).toContain("🧠");
  });

  it("draws no state icon when Pi gives the call renderer no context", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");

    const bare = drawnText(tool(piTools(), "memory_remember").renderCall!({ content: "x" }, {}));
    const pending = drawnText(
      tool(piTools(), "memory_remember").renderCall!({ content: "x" }, {}, {}),
    );

    expect(bare).toBe(pending.slice(pending.indexOf("🧠")));
  });

  it("strips terminal control sequences out of arguments in both harnesses", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/nonexistent/agntn-memory-test");
    const query = `${String.fromCodePoint(27)}[2Jwiped${String.fromCodePoint(0)}query`;

    const pi = tool(piTools(), "memory_recall").renderCall!({ query }, painted, {});
    const omp = tool(ompTools(), "memory_recall").renderCall!({ query }, {}, painted);

    for (const text of [pi, omp].map((rendered) => drawnText(rendered))) {
      expect(text).toContain("wiped query");
      expect(text).not.toContain(String.fromCodePoint(27));
      expect(text).not.toContain(String.fromCodePoint(0));
    }
  });
});

describe("OMP rows", () => {
  it("loads without Text, which OMP 19.2 stopped exporting", async () => {
    vi.resetModules();
    vi.doMock("@oh-my-pi/pi-tui", () => {
      throw new Error("OMP 19.2 has no Text");
    });
    vi.doMock("@oh-my-pi/pi-coding-agent", () => {
      throw new Error("OMP 19.2 has no Text");
    });
    try {
      const fresh = await import("../extensions/omp/memory.ts");
      const names: string[] = [];
      fresh.default({
        typebox: ompTypebox,
        setLabel() {},
        registerTool: (registered: RegisteredTool) => names.push(registered.name),
      } as unknown as OmpExtensionAPI);
      expect(names).toEqual(expectedNames);
    } finally {
      vi.doUnmock("@oh-my-pi/pi-tui");
      vi.doUnmock("@oh-my-pi/pi-coding-agent");
    }
  });

  it("wraps a long call line instead of letting OMP cut it", () => {
    const rows = tool(ompTools(), "memory_recall").renderCall!(
      { namespace: "default", profile: "oritwoen", query: "q".repeat(60) },
      {},
      {},
    ).render!(30);

    expect(rows.length).toBeGreaterThan(1);
    expect(rows.join("")).toContain("q".repeat(60));
    for (const row of rows) expect(row.length).toBeLessThanOrEqual(30);
  });

  it("wraps an expanded result and keeps each body line on its own rows", () => {
    const rows = tool(ompTools(), "memory_get").renderResult!(
      { content: [{ type: "text", text: `${"a".repeat(25)}\nshort` }], details: {} },
      { expanded: true, isPartial: false },
      {},
    ).render!(20);

    expect(rows.slice(1)).toEqual([`  ${"a".repeat(18)}`, `  ${"a".repeat(7)}`, "  short"]);
    for (const row of rows) expect(row.length).toBeLessThanOrEqual(20);
  });

  it("fits text symbols in a single cell after the result indent", () => {
    const rows = tool(ompTools(), "memory_get").renderResult!(
      { content: [{ type: "text", text: "1234567890123456↗⚙x" }], details: {} },
      { expanded: true, isPartial: false },
      {},
    ).render!(20);

    expect(rows.slice(1)).toEqual(["  1234567890123456↗⚙", "  x"]);
  });

  it("never draws a row wider than a narrow terminal", () => {
    const rendered = tool(ompTools(), "memory_get").renderResult!(
      { content: [{ type: "text", text: "日日" }], details: {} },
      { expanded: true, isPartial: false },
      {},
    );

    for (const width of [1, 2, 3]) {
      const rows = rendered.render!(width);
      for (const row of rows)
        expect(row.replaceAll("日", "日日").length).toBeLessThanOrEqual(width);
    }
  });

  it("draws again only when the width changes", () => {
    const rendered = tool(ompTools(), "memory_recall").renderCall!({ query: "same" }, {}, {});

    expect(rendered.render!(40)).toBe(rendered.render!(40));
    expect(rendered.render!(41)).not.toBe(rendered.render!(40));
  });
});

describe("OMP execution errors", () => {
  it("keeps the network cause in a thrown failure", async () => {
    vi.stubEnv("AGNTN_CLOUDFLARE_ACCOUNT_ID", "account");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", {
          cause: new Error("getaddrinfo ENOTFOUND example.invalid"),
        });
      }),
    );
    const recall = tool(ompTools(), "memory_recall") as RegisteredTool & {
      execute(...args: unknown[]): Promise<unknown>;
    };

    useRetryTimers();
    const execution = recall
      .execute(
        "call-1",
        { namespace: "test", profile: "agent", query: "synthetic" },
        new AbortController().signal,
        undefined,
      )
      .catch((failure: unknown) => failure);
    await settle(execution);
    expect(String(await execution)).toContain(
      "fetch failed: getaddrinfo ENOTFOUND example.invalid",
    );
  });
});
