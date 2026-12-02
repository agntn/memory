import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it } from "vite-plus/test";

const root = resolve(import.meta.dirname, "..");
const cli = resolve(root, "src/cli.ts");
const bin = resolve(root, "dist/cli.mjs");
const hook = resolve(root, "test/record-loads.ts");

const { MEMORY_DIST: _inherited, ...environment } = process.env;

const initialize = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "memory-test", version: "1.0.0" },
  },
})}\n`;

/**
 * Run a CLI entry under the load hook, which reports at exit.
 */
function runCli(
  args: readonly string[],
  options: Readonly<{
    entry?: string;
    env?: Readonly<Record<string, string>>;
    input?: string;
  }> = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "memory-loads-"));
  const report = join(directory, "loaded.json");
  try {
    const result = spawnSync(process.execPath, ["--import", hook, options.entry ?? cli, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...environment, ...options.env, MEMORY_RECORD_LOADS: report },
      input: options.input,
      timeout: 20_000,
    });
    expect(existsSync(report), `the load hook wrote no report:\n${result.stderr}`).toBe(true);
    const loaded: unknown = JSON.parse(readFileSync(report, "utf8"));
    expect(Array.isArray(loaded)).toBe(true);
    return { ...result, loaded: (loaded as unknown[]).map(String) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The server name from the first line `memory mcp` answered, or undefined without a reply. */
function serverName(stdout: string): unknown {
  const line = stdout.trim().split("\n")[0];
  if (!line) return undefined;
  const response: unknown = JSON.parse(line);
  return (response as { result?: { serverInfo?: { name?: unknown } } }).result?.serverInfo?.name;
}

/** Which copy of the server a run of the bin in `base` loaded, judged by its `src/mcp.ts`. */
function servedFrom(loaded: readonly string[], base: string): "bundle" | "source" {
  return loaded.includes(pathToFileURL(join(base, "src/mcp.ts")).href) ? "source" : "bundle";
}

/** Copy the named package entries into a fresh directory, run `check` on it, then remove it. */
function withCopy(parent: string, entries: readonly string[], check: (copy: string) => void) {
  mkdirSync(parent, { recursive: true });
  const copy = mkdtempSync(join(parent, "memory-cli-"));
  try {
    for (const entry of entries) cpSync(join(root, entry), join(copy, entry), { recursive: true });
    check(copy);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

/** pnpm's store paths carry peer hashes in their names, so only the package directory itself counts. */
function loadedFrom(loaded: readonly string[], directory: string): string[] {
  return loaded.filter((url) => url.includes(directory));
}

/** Connect a client of one protocol era to `memory mcp` from the built bin. */
async function connectBin(
  mode: "legacy" | Readonly<{ pin: string }>,
  env: Readonly<Record<string, string>>,
): Promise<Client> {
  const client = new Client(
    { name: "memory-test", version: "1.0.0" },
    { versionNegotiation: { mode } },
  );
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bin, "mcp"],
      cwd: root,
      env: { ...environment, ...env } as Record<string, string>,
      stderr: "ignore",
    }),
  );
  return client;
}

/** List the tool names over one connection, then close it. */
async function listedNames(client: Client): Promise<string[]> {
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await client.close();
  }
}

/** Antigravity's opening, sent raw so nothing stamps the bare notification. */
async function answerAfterBareNotification(env: Readonly<Record<string, string>>) {
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "raw", version: "0" },
    "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  };
  const opening = [
    { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } },
    { jsonrpc: "2.0", method: "notifications/roots/list_changed", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } },
  ];
  const child = spawn(process.execPath, [bin, "mcp"], {
    cwd: root,
    env: { ...environment, ...env },
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 4_000,
  });
  child.stdin.write(opening.map((message) => `${JSON.stringify(message)}\n`).join(""));
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const message = JSON.parse(line) as { id?: unknown; result?: { resultType?: unknown } };
      if (message.id === 2) return message;
    }
    throw new Error("memory mcp closed before answering tools/list");
  } finally {
    child.kill();
  }
}

const builds = [
  { from: "source", env: {} },
  { from: "bundle", env: { MEMORY_DIST: "1" } },
] as const;

describe("memory usage paths", () => {
  it.each([
    {
      args: ["--help"],
      usage: /^USAGE memory <command>.*^ {2}mcp {2,}Run the memory MCP server/msu,
    },
    { args: ["-h"], usage: /^USAGE memory <command>.*^ {2}mcp {2,}Run the memory MCP server/msu },
    { args: ["mcp", "--help"], usage: /^USAGE memory mcp$/mu },
  ])("memory $args prints the usage without the server", ({ args, usage }) => {
    const result = runCli(args);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(usage);
    expect(loadedFrom(result.loaded, "/node_modules/@modelcontextprotocol/")).toEqual([]);
    expect(loadedFrom(result.loaded, "/node_modules/typebox/")).toEqual([]);
    expect(result.loaded.filter((url) => url.endsWith("/src/mcp.ts"))).toEqual([]);
    expect(
      result.loaded.filter((url) => url.endsWith("/extensions/shared/memory-tools.ts")),
    ).toEqual([]);
  });

  it("names an unknown command on stderr", () => {
    const result = runCli(["no-such-command"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unknown command "no-such-command"');
    expect(loadedFrom(result.loaded, "/node_modules/@modelcontextprotocol/")).toEqual([]);
  });

  it("names a half-set scope in one line instead of a stack trace", () => {
    const result = runCli(["--help"], {
      env: { AGNTN_MEMORY_NAMESPACE: "default", AGNTN_MEMORY_PROFILE: "" },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      "AGNTN_MEMORY_NAMESPACE and AGNTN_MEMORY_PROFILE must be set together\n",
    );
  });

  it("names a malformed AGNTN_MEMORY_FIELDS in one line instead of a stack trace", () => {
    const result = runCli(["--help"], { env: { AGNTN_MEMORY_FIELDS: "author=Aei" } });

    expect(result.status).toBe(1);
    expect(result.stderr).toBe("AGNTN_MEMORY_FIELDS must be a JSON object\n");
  });

  it("memory mcp serves the server over stdio", () => {
    const result = runCli(["mcp"], { input: initialize });

    expect(result.status).toBe(0);
    expect(serverName(result.stdout)).toBe("memory");
    expect(loadedFrom(result.loaded, "/node_modules/@modelcontextprotocol/")).not.toEqual([]);
  });

  it("stops before serving when the scope is half set", () => {
    const result = runCli(["mcp"], {
      env: { AGNTN_MEMORY_NAMESPACE: "default", AGNTN_MEMORY_PROFILE: "" },
      input: initialize,
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "AGNTN_MEMORY_NAMESPACE and AGNTN_MEMORY_PROFILE must be set together",
    );
  });
});

describe.skipIf(!existsSync(bin))("memory mcp from the built bin", () => {
  it.each(builds)("lets a client pinned to 2026 listen, from the $from", async (build) => {
    const legacy = await listedNames(await connectBin("legacy", build.env));
    const client = await connectBin({ pin: "2026-07-28" }, build.env);
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      const subscription = await client.listen({ toolsListChanged: true });
      await subscription.close();
    } catch (error) {
      await client.close();
      throw error;
    }

    expect(legacy).toContain("memory_remember");
    expect(await listedNames(client)).toEqual(legacy);
  });

  it.each(builds)("stays on 2026 after a bare notification, from the $from", async (build) => {
    const answer = await answerAfterBareNotification(build.env);

    expect(answer.result?.resultType).toBe("complete");
  });

  it.each(builds)("still opens a 2025 client with initialize, from the $from", async (build) => {
    const client = await connectBin("legacy", build.env);

    expect(client.getNegotiatedProtocolVersion()).toMatch(/^2025-/u);
    expect(await listedNames(client)).toContain("memory_remember");
  });

  it("serves the live source inside a checkout", () => {
    const result = runCli(["mcp"], { entry: bin, input: initialize });

    expect(result.status).toBe(0);
    expect(serverName(result.stdout)).toBe("memory");
    expect(servedFrom(result.loaded, root)).toBe("source");
  });

  it("keeps the bundle under MEMORY_DIST=1", () => {
    const result = runCli(["mcp"], { entry: bin, env: { MEMORY_DIST: "1" }, input: initialize });

    expect(result.status).toBe(0);
    expect(serverName(result.stdout)).toBe("memory");
    expect(servedFrom(result.loaded, root)).toBe("bundle");
  });

  /** No load hook here, it's TypeScript too. A reply is proof enough, since `src/` can't load. */
  it("keeps the bundle when Node does not strip types", () => {
    const result = spawnSync(process.execPath, ["--no-strip-types", bin, "mcp"], {
      cwd: root,
      encoding: "utf8",
      env: environment,
      input: initialize,
      timeout: 20_000,
    });

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(serverName(result.stdout)).toBe("memory");
  });

  it("keeps the bundle when the package sits under node_modules", () => {
    withCopy(
      join(root, "node_modules/.cache"),
      ["dist", "src", "extensions", "package.json"],
      (copy) => {
        const result = runCli(["mcp"], { entry: join(copy, "dist/cli.mjs"), input: initialize });

        expect(result.status).toBe(0);
        expect(serverName(result.stdout)).toBe("memory");
        expect(servedFrom(result.loaded, copy)).toBe("bundle");
      },
    );
  });

  it("keeps the bundle in a package that ships no src", () => {
    withCopy(tmpdir(), ["dist", "extensions", "package.json"], (copy) => {
      symlinkSync(join(root, "node_modules"), join(copy, "node_modules"), "dir");
      const result = runCli(["mcp"], { entry: join(copy, "dist/cli.mjs"), input: initialize });

      expect(result.status).toBe(0);
      expect(serverName(result.stdout)).toBe("memory");
    });
  });

  it("serves the source in a checkout installed without devDependencies", () => {
    withCopy(tmpdir(), ["dist", "src", "extensions", "package.json"], (copy) => {
      const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
      };
      for (const name of Object.keys(manifest.dependencies ?? {})) {
        mkdirSync(join(copy, "node_modules", name, ".."), { recursive: true });
        symlinkSync(join(root, "node_modules", name), join(copy, "node_modules", name), "dir");
      }
      const result = runCli(["mcp"], { entry: join(copy, "dist/cli.mjs"), input: initialize });

      expect(result.status).toBe(0);
      expect(serverName(result.stdout)).toBe("memory");
      expect(servedFrom(result.loaded, copy)).toBe("source");
    });
  });
});
