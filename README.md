# @agntn/memory

Give an agent a way to remember facts between conversations. `@agntn/memory` provides one library contract for Cloudflare Agent Memory and OMP Mnemopi, plus memory tools for MCP, Pi, OMP, the AI SDK and plain HTTP.

> **Experimental and unstable.** APIs and behavior can change. Cloudflare Agent Memory is in private beta.

## Try it

You need Node.js 26 or newer and pnpm. Install the published package from npm:

```bash
pnpm add @agntn/memory
```

Check the provider registry without credentials:

```bash
node --input-type=module -e "import { registerAll, providers } from '@agntn/memory'; registerAll(); console.log(providers())"
```

Expected output:

```text
[ 'cloudflare', 'mnemopi' ]
```

Importing the package doesn't register providers. Call `registerAll()` explicitly, or construct a provider directly. Registration only sets up the registry. It doesn't connect to a backend.

To build from source instead:

```bash
git clone https://github.com/agntn/memory.git
cd memory
pnpm install
pnpm build
```

## Remember and recall

In a Cloudflare Worker with a configured Memory binding:

```ts
import { CloudflareMemoryProvider } from "@agntn/memory";

const provider = new CloudflareMemoryProvider({ binding: env.MEMORY });
const profile = await provider.getProfile("user-123");

await profile.remember({ content: "Prefers short answers." });
const results = await profile.recall("What does the user prefer?");
console.log(results);
```

Over HTTP, you can leave credentials out. The library has finally caught up with its own tools, so you don't have to copy what they already find. On each request, `@agntn/credentials` looks up omitted fields in the environment or your `cf auth login`. Explicit values win, and passing both skips lookup. `new CloudflareNamespaceClient()` works without options too.

```ts
const provider = new CloudflareMemoryProvider({ namespace: "default" });
```

Mnemopi requires Bun clients that you supply. The package doesn't import them for you.

| Provider     | Backend                 | Connection              |
| ------------ | ----------------------- | ----------------------- |
| `cloudflare` | Cloudflare Agent Memory | Workers binding or HTTP |
| `mnemopi`    | OMP Mnemopi             | Supplied Bun clients    |

Check provider `capabilities` before relying on a backend feature. Cloudflare HTTP lists profiles out of the box.

### Pick a profile in a Worker

Don't ask `getProfile()` whether Alice exists. You might get an Alice. For a profile picker, install `@agntn/databases` and bind a D1 database.

```ts
import { createD1 } from "@agntn/databases/d1/binding";
import { CloudflareMemoryProvider, createCloudflareProfileRegistry } from "@agntn/memory";

const registry = createCloudflareProfileRegistry("support", createD1(env.DB));
await registry.register("alice");
const provider = new CloudflareMemoryProvider({ binding: env.MEMORY, registry });
const names = await provider.listProfiles?.();
```

The first registry call applies the package's migrations in D1. Your app's migration history stays separate. If your app always uses the same profile, skip D1.

Use `register()` for profiles you already know. The list only includes registered names in `support`. It doesn't grant access.

`remember` and `ingest` add names. `deleteProfile` removes them. A `MemoryProfileRegistryError` means the binding succeeded. Retry the `register()` or `unregister()` call in the error, not the write.

Don't delete a profile while writing to it. The binding and D1 can finish in different orders. If two requests race, call `register()` for a profile you kept or `unregister()` for one you deleted.

### Start with the newest memories

On a profile with 22,500 memories, the latest one is on page 900 at 25 per page. Reversing page one still gives you the oldest 25.

```ts
import { createD1 } from "@agntn/databases/d1/binding";
import { CloudflareMemoryProvider, createCloudflareMemoryIndex } from "@agntn/memory";

const index = createCloudflareMemoryIndex("support", createD1(env.DB));
const provider = new CloudflareMemoryProvider({ namespace: "support", binding: env.MEMORY, index });
const profile = await provider.getProfile("alice");
const { caughtUp } = await profile.index!.sync({ limit: 100 });
const page = await profile.index!.newest({ type: "fact", limit: 25 });
```

Run `sync()` once per batch in a background job until `caughtUp` is true. D1 keeps the checkpoint. Retry a failed batch the same way. The next call after completion starts a fresh pass. Schedule regular passes to pick up outside writes, asynchronous extraction and supersessions. Only a complete pass removes entries missing from the source.

No session is a useful filter, too. Call `newest({ sessionId: null })` for memories without one. Leave out `sessionId` and both kinds share the page.

`caughtUp` describes the last scan, not a live check. A local write or delete marks the index dirty. `newest()` can show partial results during a scan. Keep the same filters (`type`, `sessionId`) when passing `page.cursor` to the next call. Ties go by descending ID. Ordinary `profile.list()` still starts with the oldest memories.

D1 holds IDs, types, sessions and timestamps, no content or summaries. Authorize the profile before opening it. Read content with `profile.get(id)` only when needed. Even a superseded record can answer by ID.

A `MemoryIndexError` means the binding already succeeded. Don't repeat the write. Start repairs with `sync({ restart: true })`, then continue with `sync()` until caught up. For a deleted profile, call `index.removeProfile(name)` instead.

## Use with an agent

The MCP, Pi, and OMP tools use Cloudflare over HTTP. The AI SDK tools can also go through a Workers binding. They don't expose Mnemopi. The CLI now gives every agent tool a command, built from the same definitions.

Drop the `memory_` prefix and use hyphens: `memory_remember` becomes `memory remember`. Arguments are flags, like `--content "Prefers short answers."`. Pass arrays and objects as JSON. Run `memory <command> --help` for the flags. You get exactly the text the agent sees, which makes the terminal a handy place to try things. Use `--json` for structured details.

The agent doesn't get the whole job anymore. `memory mcp` still runs the MCP server over stdio.

One meeting, two rooms? The package ships three Agent Skills: [save a fact](./skills/memory-remember/SKILL.md), [check the original](./skills/memory-recall/SKILL.md) and [correct it by ID](./skills/memory-supersede/SKILL.md). Look for `memory-remember`, `memory-recall` and `memory-supersede` in Pi or OMP. Each guide works with the `memory_*` tools alone. No tools? Try the CLI examples in a disposable profile.

From the checkout, configure an MCP client with:

```json
{
  "mcpServers": {
    "memory": {
      "command": "pnpm",
      "args": ["exec", "memory", "mcp"],
      "env": {
        "AGNTN_CLOUDFLARE_ACCOUNT_ID": "your-account-id",
        "CLOUDFLARE_API_TOKEN": "your-api-token",
        "AGNTN_MEMORY_NAMESPACE": "default",
        "AGNTN_MEMORY_PROFILE": "agent"
      }
    }
  }
}
```

Run the command from the checkout so `pnpm` can find the package. Pi and OMP don't load `.env`. Without these variables, both check `~/.config/agntn/memory.json`, or the same path under `XDG_CONFIG_HOME`. One file, two harnesses. If you kept settings in `~/.pi/agent/agntn/memory.json`, move the file there. Pi doesn't read the old path anymore, and a missing file gives no error.

Got other work to do while recall catches up? Pass `background: true` to `memory_remember`, `memory_supersede`, `memory_supersession_resume` or `memory_recall_wait` in Pi or OMP.

You get a `jobId`, not a memory ID. Give it to `memory_job_status` in the same session for the result or error. Check before you quit. Jobs live in the extension, and results expire 15 minutes after the call finishes.

Pi and OMP also ingest the conversation on their own, no tool call needed. OMP doesn't have to wait for the model to remember anymore. Every tenth turn, what you and the model wrote since the last batch goes to `memory_ingest` under the session ID. Both count a turn as one model response with its tool calls.

Thinking, tool calls and tool results stay out, and whatever's left when the session ends goes in one last batch.

The batch lands in the project, not on you. A checkout whose `upstream` or `origin` remote is `github.com/agntn/memory` ingests into `agntn/memory`, and `upstream` wins on a fork.

The owner hears about it too. A copy goes to `default/agntn`, and `oritwoen/website` feeds `default/oritwoen`. One profile per owner, every repo in it.

A move shouldn't split your history in two. Your repo moved house, but its memory can follow. Map its new remote to its existing history in `~/.config/agntn/memory.json`.

```json
{ "projects": { "acme-research/*": "acme/*", "acme-research/widgets": "acme/widgets-legacy" } }
```

Keys match the remote's `owner/repo` or `owner/*`, and an exact key wins. Values use `namespace/profile`, and `*` keeps the repo name as the profile. Set a value to `null` to use your own scope instead, and the owner copy follows the mapped namespace.

No remote? Then it's the scope above. The working directory alone doesn't count, since folders get renamed and moved.

And whatever the scope, every message also lands in `default/default`. That's the profile that remembers everything, even a session with neither a remote nor a scope.

OpenBot agents get a split of their own. Pi spots one by the `<agent_profile>` OpenBot puts in the prompt. The agent's namespace comes from `.pi/agntn/memory.json` in its folder, like `{"namespace": "iona"}`.

The profile is whoever's talking: your messages go to your profile, a teammate's to that teammate's namespace. Replies follow the last speaker, so Iona's chat with Mira lands in `iona/mira`.

Channels need one more trick. A lead's `channel_assign` reaches the member as plain text, no sender attached, so Pi reads OpenBot's own database, read-only, to see who gave each task. It files under whoever assigned it, even after the channel picks a new lead.

A channel about one project can skip the split and go straight there. Map its id, which survives a rename, in `openbotChannels`:

```json
{ "openbotChannels": { "bd143301-73a8-411f-9f4a-ecf8635ccac3": "puzzles/gsmg" } }
```

A channel with no project gets `null`. A channel missing from the map still works, it just splits by agent. The agent hears about it once per session, id included, so you can add it.

Ingest keeps the envelope out of the conversation. In OpenBot, a message ends with only `author` when Pi knows who wrote it: you, a teammate or the agent itself. Outside OpenBot, it adds nothing. The service doesn't need another memory saying the harness is Pi. The session ID already names the harness and project.

Agents delete things now and then. A missing file comes back from `agentNamespace` in `~/.config/agntn/memory.json` or `AGNTN_MEMORY_AGENT_NAMESPACE`, `{name}` by default, and Pi tells you it wrote one. `"{name}-bot"` turns Iona into `iona-bot`. Saved memories OpenBot pastes into a message stay out, so old facts don't come back as news.

Cloudflare lists profiles after the first write. A write won't create a namespace. Project namespace missing? Pi or OMP tells the agent at startup. The conversation goes to your scope if you set one. You can't call tools, the agent can. One `memory_namespace_create` later the next ingest goes to the project, and nobody restarts anything.

Change the interval with `AGNTN_MEMORY_INGEST_TURNS` or `"ingestTurns"` in `agntn/memory.json`. `0` switches it off. A refused batch shows a warning and waits for the next try. One that may have landed, like a dropped connection, is never sent twice.

Ingest strikes private keys, seed phrases and API tokens from messages before the batch leaves your machine. Got your own shapes? Add them with `AGNTN_MEMORY_REDACT` as a JSON array like `[{ "name": "ticket", "pattern": "ACME-\\d+" }]`.

The variables set the default: omit both namespace and profile to use `default/agent`. Half a pair is no pair at all: pass both to read or write another profile, or the call is refused.

MCP clients can share a process without sharing a default. Import `createMcpServer` from `@agntn/memory/mcp` and pass each client's pair, as in `createMcpServer({ namespace: "team", profile: "notes" })`.

Writes keep the host's session ID wherever they go, and the model can't pass `sessionId` as an argument. A default should be a starting point, not a fence.

Give `memory_remember` up to four `copies` and one call stores the same content and session in each profile. Pasting the same finding twice can finally retire. The main record lands first, but the writes aren't atomic. If a copy fails, the error shows what landed and which profiles still need a retry.

Opt in with `copySource: true` and copies get a parent. Each one ends with `Copied from memory "<id>" in <namespace>/<profile>.` after a blank line. The main record stays untouched.

That's handy once the tool result is gone. Cloudflare's remember API takes only content and a session ID, so the reference has to live in the content. It marks origin, not independent confirmation, and won't follow later edits. If the line would push a copy past 32768 bytes, nothing is written. Without the flag, copies stay verbatim.

A merged PR can still be ready to merge. At least according to `memory_recall`. Cloudflare decides whether the topics match, so `memory_remember` can leave both facts in circulation.

Correcting a particular record? Pass its `oldMemoryId` to `memory_supersede` with the new `content` and a `query`. If Cloudflare didn't supersede it, the tool deletes it only after recall finds the replacement.

You can pass `copies` and `copySource` to `memory_supersede` too. Give each copy an `oldMemoryId` or let recall find it by its source line. Missing or ambiguous matches stop everything before any write.

Want to know what a write superseded? Pass `reportSuperseded: true` for the ids. An empty list proves nothing. Only memories recall ranked are checked.

An old memory can now name its replacement. Call `memory_get` with `reportSuccessor: true` and each superseded record gets a `successor` with its id. That beats timestamps, which only hinted that something took over. Expect one listing page per supersession moment. An empty list means the successor is gone too.

Does the new memory correct, refute or narrow an older one? Give `memory_remember` a `relates` list to link them without forcing a replacement. Then `memory_get` with `reportRelations: true` shows the old record who's been arguing with it.

Call `memory_migrate` to move a whole profile, within or across namespaces. Four tools per record was a lot of packing. Try `dryRun: true` first to count the boxes. If the move stops halfway, repeat the same call. Records already at the destination aren't written twice. The source stays until they all read back. Each record gets a new id.

Set `AGNTN_MEMORY_FIELDS` once for MCP, CLI, Pi or OMP. Give it a JSON object of strings:

```json
{ "author": "support-bot", "platform": "web" }
```

You can stop trusting the model to sign its work. Every memory that `memory_remember` or `memory_supersede` writes ends with a blank line and your `key: value` lines. Copies get them too, before any `Copied from memory` line. The agent can add its own, like author or source, through `fields`. It can't touch yours, or the ones below.

The git remote supplies `repository`. Who signs `harness`? Pi and OMP write `pi` and `omp`. Pi under OpenBot adds `app: openbot`. Over MCP you can get `claude`, `grok`, `codex`, `opencode` or `chatgpt`. Set either field in `AGNTN_MEMORY_FIELDS` and yours wins. The AI SDK gets only what you pass.

The CLI signs the harness name and stamps the conversation session in Claude Code, Grok, opencode and Codex shells. Codex used to pass for a person, but now signs `codex`. Run it anywhere else and it just signs `cli`.

Already stamped? No encore: content that ends with those lines, or with them plus a copy line, stays as it is. If fields push content past 32768 bytes, nothing is written.

Automatic ingest is the exception: it doesn't use your fields. Those stamps belong on remembered memories, not inside the conversation.

Start keys with a lowercase letter, then use lowercase letters, digits or underscores. Values must be nonblank and single-line. A bad value stops the server, CLI or extension from starting, so it can't forge a second field.

Don't have an API token? The tools can also use `cf` CLI authentication. Run `cf auth login` and omit `CLOUDFLARE_API_TOKEN`. Keep the account ID when the login reaches more than one account.

`CLOUDFLARE_ACCOUNT_ID` counts too, so the one your shell already exports for wrangler just works. And when Cloudflare refuses a cf token mid-session, the next call goes back to cf for a fresh one instead of sulking until it expires.

### Native tools

Use `createMemoryTools` from `@agntn/memory/tools` to mix memory with other `@agntn/tools` definitions. It takes the same options as `createMemoryAiTools` below, including `locked`, `fields` and a Workers binding. Without options you get every tool, with no default profile from the environment.

Reading the schemas? Use `tool.input.required ?? []`. Even `required` is optional when a tool needs no arguments.

For a shared MCP server, build a set per client. `createMemoryMcpTools` uses the standalone server's defaults, reads session metadata and keeps answers in plain text. The profile is a default, not a lock.

```ts
import { createMemoryMcpTools, memoryMcpPrepareArguments } from "@agntn/memory/tools";
import { createMcpServer } from "@agntn/tools/mcp";

const tools = createMemoryMcpTools({ namespace: "team", profile: "notes" });
const server = createMcpServer({ name: "support", version: "1.0.0" }, tools, {
  prepareArguments: memoryMcpPrepareArguments,
});
```

The `prepareArguments` hook lets `memory_get` accept the `id` a record carries. On hosts without that hook, pass `memoryId`.

### AI SDK

For a per-user app, lock memory to that user. No more relying on the model to respect the neighbours. Install the optional AI SDK peer, version 7 or newer.

```bash
pnpm add @agntn/memory ai
```

```ts
import { createMemoryAiTools } from "@agntn/memory/ai";
import { generateText, isStepCount } from "ai";

const tools = createMemoryAiTools({
  namespace: "support",
  profile: "user-42",
  sessionId: "chat-7",
  locked: true,
});

const { text } = await generateText({
  model,
  tools,
  stopWhen: isStepCount(5),
  prompt: "What does this user prefer?",
});
```

Locked gives you 11 tools that work inside one profile. The six `memory_namespace_*` and `memory_profile_*` tools and `memory_migrate` aren't returned, and TypeScript knows they're missing.

No tool schema has a `namespace` or `profile` field. Calls that name either are refused before reaching Cloudflare. The model in user-42's chat can't read or delete user-43's memories. Creation throws unless both namespace and profile are set.

Without `locked`, you get the same 18 tools as MCP, Pi, and OMP. That's for an agent managing its own memory. Namespace and profile must still go together, or creation throws. Calls can name both to reach another profile, never just one.

With a profile set, writes carry your `sessionId`, and the model can't pass its own. Scope and session come from your code, never environment variables. No Claude Code session hides in your chat app.

Reads run right away, but every write waits for your code's approval. Your model shouldn't rewrite what you remember on its own. `toolApproval: { memory_remember: "approved" }` on `generateText` lets every `memory_remember` in that run through. Other writes need their own key.

Running inside a Worker? The Memory binding is already in `env`. Hand it over and the API token gets the day off. That's one less secret to rotate.

```ts
import { createMemoryAiTools } from "@agntn/memory/ai";

const tools = createMemoryAiTools({
  binding: env.MEMORY,
  namespace: "support",
  profile: "user-42",
  locked: true,
});
```

Namespace and profile are required. The binding serves one namespace. Calls that name another, copies and migration targets included, are refused before anything is written.

Without `locked`, the binding gives you 13 tools. Pass the [registry](#pick-a-profile-in-a-worker) for that namespace to get `memory_profile_list` too. Locked tools still write to the registry but can't list profiles.

With the AI SDK, you can pass the same fields as an option:

```ts
const tools = createMemoryAiTools({
  namespace: "support",
  profile: "user-42",
  locked: true,
  fields: { platform: "web" },
});
```

### HTTP

`createHttpHandler` gives you a Fetch handler. Request in, Response out. It takes the same options as the AI SDK tools above, including `binding` and `registry`. `GET /api/memory` lists the tools.

```ts
import { createHttpHandler } from "@agntn/memory/http";

const memory = createHttpHandler({
  namespace: "support",
  profile: "user-42",
  locked: true,
  base: "/api/memory",
});

export default { fetch: (request: Request) => memory.fetch(request) };
```

POST `{ "query": "What does this user prefer?" }` to `/api/memory/memory_recall`. You get JSON with the same `text` the agent sees.

Reads work right away. Writes get a 403 until you pass `effects: ["read", "write"]`. Deletes want `"destructive"` in there too. Nobody over HTTP can click approve, so that list is the gate. The handler doesn't care who's calling. Your auth goes in front of it.

## Behavior worth knowing

- **Treat generated text as untrusted.** Summaries and synthesized answers are service-generated. Check memory content before acting on them.
- **Replacement isn't atomic.** `memory_supersede` writes the replacement and reads it back by ID. If Cloudflare already kept the old ID as history, it returns immediately. No need to wait for the past to catch up. Otherwise, recall must find the replacement before the old ID is deleted. A failed check keeps both, and there's no in-place memory editing.
- **Ingest is asynchronous.** Extracted memories may not be available immediately.
- **A failed write may still have landed.** HTTP reads retry on certain failures. Writes go out once. When the answer gets lost, `memory_remember` and `memory_supersede` check the session for the record themselves and say if it's there. No session or no agent tools? Then the detective work is still yours.
- **Backends differ.** Cloudflare binding, Cloudflare HTTP, and Mnemopi don't all offer the same capabilities. Mnemopi isn't available through the agent tools.

For details and limitations, see [service behavior](./docs/service-behavior.md). Timing and failed writes matter more than a tidy demo.

## Thanks

Thank you to [Claude for Open Source](https://claude.com/contact-sales/claude-for-oss) and [Codex for Open Source](https://developers.openai.com/community/codex-for-oss).

## License

[MIT](./LICENSE)
