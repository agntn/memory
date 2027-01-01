#!/usr/bin/env node
/*
 * Packed-package smoke test for every published entry: the Pi and OMP extensions,
 * the MCP server, the AI SDK tools and the HTTP handler.
 *
 * Unit tests always run from the checkout, where the shared executors load
 * src/index.ts directly. The published tarball ships no src/, so there the
 * executors resolve "@agntn/memory" through the package's own export map
 * instead. That distribution path never runs in the repository, which is why
 * this test packs the real tarball, loads every entry from it, and executes one
 * tool per surface against a stubbed fetch. A missing file in "files", a broken
 * export map, or a dist layout the self-reference cannot resolve surfaces here
 * and nowhere else.
 *
 * Run: pnpm test:packed. Add --omp to check skill discovery with Bun, as CI does.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  DefaultPackageManager,
  loadSkillsFromDir,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

const root = path.resolve(import.meta.dirname, "..");

// Assert the raw multi-profile surface even when the contributor's shell carries
// the bound production scope, and keep the settings file fallback away from any
// real ~/.config. The credentials are fake on purpose: every request must
// end in the fetch stub below, and a request that escapes the stub then dies on
// Cloudflare's auth check instead of writing under a real account.
for (const key of [
  "AGNTN_MEMORY_NAMESPACE",
  "AGNTN_MEMORY_PROFILE",
  "AGNTN_MEMORY_FIELDS",
  "CLAUDE_PROJECT_DIR",
  "CLAUDE_CODE_SESSION_ID",
]) {
  delete process.env[key];
}
process.env.XDG_CONFIG_HOME = "/nonexistent/agntn-memory-packed-test";
process.env.AGNTN_CLOUDFLARE_ACCOUNT_ID = "packed-account";
process.env.CLOUDFLARE_API_TOKEN = "packed-token";

const expectedToolNames = [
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

// Packages Pi hands its extensions. A copy in "dependencies" can bypass the
// host's module mapping, and Pi 0.99 warns on every load of such a package.
const hostProvidedPackages = [
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
];

const memoryResult = {
  id: "packed-memory-1",
  type: "fact",
  summary: "packed",
  content: "packed",
  sessionId: null,
  createdAt: "2026-08-22T00:00:00.000Z",
  updatedAt: "2026-08-22T00:00:00.000Z",
};
const requests = [];
/* Set it and the next request gets a 500, so a tool fails the way a real outage would. */
let failNextRequest = false;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  requests.push({
    url,
    body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
  });
  if (failNextRequest) {
    failNextRequest = false;
    return new Response("unavailable", { status: 500 });
  }
  const result = url.endsWith("/recall")
    ? {
        count: 1,
        answer: "packed recall answer",
        candidates: [
          { id: memoryResult.id, summary: memoryResult.summary, sessionId: null, score: 1 },
        ],
      }
    : memoryResult;
  return Response.json({ success: true, result });
};

function run(command, args) {
  return execFileSync(command, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Load one packed extension through a host stub and return what it registered. */
async function registerPacked(extensionPath, api) {
  const extension = await import(pathToFileURL(extensionPath).href);
  const tools = new Map();
  extension.default({
    on() {},
    ...api,
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
  });
  assert.deepEqual(
    [...tools.keys()],
    [...expectedToolNames, "memory_job_status"],
    `wrong tool set in ${extensionPath}`,
  );
  return tools;
}

async function checkPackedSkills(packageRoot) {
  const manager = new DefaultPackageManager({
    cwd: packageRoot,
    agentDir: packageRoot,
    settingsManager: SettingsManager.inMemory(),
  });
  const resources = await manager.resolveExtensionSources([packageRoot]);
  const enabled = new Set(resources.skills.filter((s) => s.enabled).map((s) => s.path));
  const dir = path.join(packageRoot, "skills");
  const { skills, diagnostics } = loadSkillsFromDir({ dir, source: packageRoot });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(skills.map((skill) => skill.name).sort(), [
    "memory-recall",
    "memory-remember",
    "memory-supersede",
  ]);
  for (const skill of skills) {
    const file = path.join("skills", skill.name, "SKILL.md");
    assert.equal(skill.filePath, path.join(packageRoot, file));
    assert.ok(enabled.has(skill.filePath), `Pi didn't enable ${file}`);
    assert.equal(
      await readFile(skill.filePath, "utf8"),
      await readFile(path.join(root, file), "utf8"),
    );
  }
  if (process.argv.includes("--omp")) {
    const entrypoint = path.join(packageRoot, "extensions/omp/memory.ts");
    const omp = JSON.parse(run("bun", ["test/discover-omp-skills.mjs", packageRoot, entrypoint]));
    const pi = skills.map((skill) => [skill.name, skill.filePath, skill.description]);
    const byName = ([a], [b]) => a.localeCompare(b);
    assert.deepEqual(omp.sort(byName), pi.sort(byName));
  }
}

const temporaryRoot = await mkdtemp(path.join(root, ".memory-packed-test-"));
try {
  // pnpm pack runs prepack, so the tarball always carries a fresh build.
  const tarball = path.join(temporaryRoot, "memory.tgz");
  run("pnpm", ["pack", "--out", tarball]);
  run("tar", ["-xzf", tarball, "-C", temporaryRoot]);

  const packageRoot = path.join(temporaryRoot, "package");
  for (const entry of [
    "dist/index.mjs",
    "dist/cli.mjs",
    "dist/tools.mjs",
    "dist/tools.d.mts",
    "dist/mcp.mjs",
    "dist/ai.mjs",
    "dist/http.mjs",
    "extensions/shared/memory-tools.ts",
    "extensions/shared/memory-tool-definitions.ts",
    "extensions/pi/memory.ts",
    "extensions/omp/memory.ts",
  ]) {
    assert.ok(existsSync(path.join(packageRoot, entry)), `packed tarball is missing ${entry}`);
  }
  const manifest = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
  assert.deepEqual(manifest.pi.skills, ["./skills"]);
  await checkPackedSkills(packageRoot);
  assert.deepEqual(
    hostProvidedPackages.filter((name) => name in (manifest.dependencies ?? {})),
    [],
    "Pi supplies these packages, so they belong in peerDependencies",
  );
  /* OMP rewrites a bare typebox import, and this checkout's node_modules would hide one. */
  for (const file of await readdir(path.join(packageRoot, "dist"), { recursive: true })) {
    if (!file.endsWith(".mjs")) continue;
    const code = await readFile(path.join(packageRoot, "dist", file), "utf8");
    assert.doesNotMatch(
      code,
      /(?:from|import)\s*\(?\s*["']typebox(?:\/[^"']*)?["']/,
      `dist/${file} imports typebox, which OMP would rewrite`,
    );
    if (file === "cli.mjs") continue;
    assert.doesNotMatch(
      code,
      /import\.meta\.url/,
      `dist/${file} reads import.meta.url, which a deployed Worker leaves undefined`,
    );
  }
  assert.ok(
    !existsSync(path.join(packageRoot, "src/index.ts")),
    "packed tarball ships src/, so the checkout source loader would mask the distribution path",
  );

  const ompTools = await registerPacked(path.join(packageRoot, "extensions/omp/memory.ts"), {
    typebox: { Type: { Unsafe: (schema) => schema } },
    setLabel() {},
  });
  /* A repository of its own, so the stamped `repository` never depends on this checkout's remote. */
  const project = path.join(packageRoot, "packed-project");
  execFileSync("git", ["init", "-q", project]);
  execFileSync("git", [
    "-C",
    project,
    "remote",
    "add",
    "origin",
    "https://github.com/acme/widgets",
  ]);
  const ctx = { cwd: project, sessionManager: { getSessionId: () => "packed-conversation" } };
  const remembered = await ompTools
    .get("memory_remember")
    .execute(
      "packed-omp",
      { namespace: "packed", profile: "agent", content: "one packed memory" },
      undefined,
      undefined,
      ctx,
    );
  assert.match(remembered.content[0].text, /packed-memory-1/);
  const rememberRequest = requests.at(-1);
  assert.match(rememberRequest.url, /\/namespaces\/packed\/profiles\/agent\/remember$/);
  assert.equal(
    rememberRequest.body.content,
    "one packed memory\n\nharness: omp\nrepository: acme/widgets",
  );
  // A write without a caller session still carries the harness-derived one.
  assert.match(rememberRequest.body.sessionId, /^omp-[a-z0-9-]+-[0-9a-f]{16}$/);

  const visible = await ompTools.get("memory_recall_wait").execute("packed-wait", {
    namespace: "packed",
    profile: "agent",
    memoryId: memoryResult.id,
    query: "packed",
    timeoutSeconds: 5,
  });
  assert.match(visible.content[0].text, /"packed-memory-1" reached recall/);

  // The Pi extension ships from the same tarball and reaches the library through
  // the shared executors, so it has to work from the packed layout too.
  const piTools = await registerPacked(path.join(packageRoot, "extensions/pi/memory.ts"), {});
  const recalled = await piTools
    .get("memory_recall")
    .execute("packed-pi", { namespace: "packed", profile: "agent", query: "what is packed?" });
  assert.match(recalled.content[0].text, /answerTrust: "service-generated-untrusted"/);
  assert.match(recalled.content[0].text, /packed recall answer/);
  assert.match(requests.at(-1).url, /\/namespaces\/packed\/profiles\/agent\/recall$/);

  /* The MCP bundle is the only entry that loads the SDK: a missing dependency surfaces here. */
  const { createMcpServer } = await import(
    pathToFileURL(path.join(packageRoot, "dist/mcp.mjs")).href
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  const client = new Client({ name: "packed-test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      expectedToolNames,
      "wrong tool set from packed dist/mcp.mjs",
    );
    const response = await client.callTool({
      name: "memory_remember",
      arguments: { namespace: "packed", profile: "agent", content: "one packed mcp memory" },
    });
    assert.notEqual(response.isError, true, JSON.stringify(response.content));
    assert.match(response.content[0].text, /packed-memory-1/);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }

  /* A self-reference inside the package walks the export map, like an app importing it. */
  const toolsProbe = path.join(packageRoot, "tools-probe.mjs");
  await writeFile(
    toolsProbe,
    'export { createMemoryTools, createMemoryMcpTools, memoryMcpPrepareArguments } from "@agntn/memory/tools";\n',
  );
  const { createMemoryTools, createMemoryMcpTools, memoryMcpPrepareArguments } = await import(
    pathToFileURL(toolsProbe).href
  );
  const native = createMemoryTools();
  assert.deepEqual(
    native.map((tool) => tool.name),
    expectedToolNames,
  );
  assert.ok(native.find((tool) => tool.name === "memory_list").output);
  const mcp = createMemoryMcpTools();
  assert.deepEqual(
    mcp.map((tool) => tool.name),
    expectedToolNames,
  );
  assert.ok(mcp.every((tool) => !("output" in tool)));
  assert.deepEqual(memoryMcpPrepareArguments.memory_get({ id: "one" }), { memoryId: "one" });
  assert.throws(() => createMemoryTools({ locked: "true" }), /locked must be a boolean/);
  const scope = { namespace: "packed", profile: "app" };
  const bound = createMemoryTools({
    ...scope,
    binding: { getProfile: assert.fail, deleteProfile: assert.fail },
  });
  assert.ok(bound.some((tool) => tool.name === "memory_recall"));
  assert.ok(!bound.some((tool) => tool.name === "memory_namespace_list"));
  const locked = createMemoryTools({
    ...scope,
    locked: true,
    sessionId: "native-session",
    fields: { source: "app" },
  });
  assert.ok(!locked.some((tool) => tool.name === "memory_profile_delete"));
  const remember = locked.find((tool) => tool.name === "memory_remember");
  await remember.execute({ content: "native write" }, {});
  assert.match(requests.at(-1).url, /\/namespaces\/packed\/profiles\/app\/remember$/);
  assert.equal(requests.at(-1).body.content, "native write\n\nsource: app");
  assert.equal(requests.at(-1).body.sessionId, "native-session");

  const aiProbe = path.join(packageRoot, "ai-probe.mjs");
  await writeFile(
    aiProbe,
    'export { createMemoryAiTools } from "@agntn/memory/ai";\nexport { MemoryError } from "@agntn/memory";\n',
  );
  const { createMemoryAiTools, MemoryError } = await import(pathToFileURL(aiProbe).href);
  const aiTools = createMemoryAiTools({ namespace: "packed", profile: "app", sessionId: "chat-1" });
  assert.deepEqual(
    Object.keys(aiTools),
    expectedToolNames,
    "wrong tool set from packed dist/ai.mjs",
  );
  const aiOutput = await aiTools.memory_remember.execute(
    { content: "one packed ai memory" },
    { toolCallId: "packed-ai", messages: [], context: {} },
  );
  assert.match(aiOutput.text, /packed-memory-1/);
  assert.match(requests.at(-1).url, /\/namespaces\/packed\/profiles\/app\/remember$/);
  assert.equal(requests.at(-1).body.sessionId, "chat-1");

  /* The locked form README leads with: no administration tools, and no way out of the profile. */
  const lockedTools = createMemoryAiTools({ namespace: "packed", profile: "app", locked: true });
  assert.deepEqual(
    Object.keys(lockedTools),
    expectedToolNames.filter((name) => !/^memory_(namespace_|profile_|migrate$)/.test(name)),
    "wrong locked tool set from packed dist/ai.mjs",
  );
  const sentBeforeEscape = requests.length;
  await assert.rejects(
    lockedTools.memory_recall.execute(
      { namespace: "packed", profile: "other", query: "who?" },
      { toolCallId: "packed-ai-locked", messages: [], context: {} },
    ),
    /unknown property "namespace"/,
  );
  assert.equal(requests.length, sentBeforeEscape, "a locked call left its profile");

  /* An app that imports MemoryError has to recognize the one a failed tool call carries. */
  failNextRequest = true;
  const aiFailure = await aiTools.memory_remember
    .execute(
      { content: "one failed ai memory" },
      { toolCallId: "packed-ai-failure", messages: [], context: {} },
    )
    .then(
      () => assert.fail("memory_remember succeeded against a 500"),
      (error) => error,
    );
  assert.ok(
    aiFailure.cause instanceof MemoryError,
    `the AI tools threw a ${aiFailure.cause?.name} from their own copy of the core`,
  );

  /* The HTTP handler ships without the AI SDK and serves reads only by default. */
  const httpProbe = path.join(packageRoot, "http-probe.mjs");
  await writeFile(httpProbe, 'export { createHttpHandler } from "@agntn/memory/http";\n');
  const { createHttpHandler } = await import(pathToFileURL(httpProbe).href);
  const handler = createHttpHandler({ namespace: "packed", profile: "app" });
  const listing = await (await handler.fetch(new Request("http://localhost/"))).json();
  assert.ok(
    listing.tools.some((tool) => tool.name === "memory_recall") &&
      !listing.tools.some((tool) => tool.name === "memory_remember"),
    "wrong tool set from packed dist/http.mjs",
  );
  const httpAnswer = await handler.fetch(
    new Request("http://localhost/memory_recall", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "who?" }),
    }),
  );
  assert.equal(httpAnswer.status, 200);
  assert.match(requests.at(-1).url, /\/namespaces\/packed\/profiles\/app\/recall$/);

  console.log(
    `Packed entries served ${expectedToolNames.length} shared tools plus job status on Pi and OMP, and HTTP answered, against the stubbed API`,
  );
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
