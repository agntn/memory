# Verified service behavior

What a run against the live Cloudflare Agent Memory API did. Keep the date where a number can drift.

## Names and limits

- Namespaces and profiles take lowercase letters, numbers and internal hyphens.
- `per_page` caps at 500 on memories and profiles and 1000 on namespaces, so the listings do not share one bound.
- `remember` takes at most 32,768 UTF-8 bytes of content, the same cap as one ingested message, and answers more with 400 `content must not exceed 32768 bytes`. The limits page names only the message cap.

## Listings and reads

- A profile listing orders by name, includes a profile once something was written to it, and ends with `cursor: null`.
- A memory listing pages by id from the oldest memory up, takes no order, and its cursor is the last id of the page.
- Any 26-character id works as a cursor, even one spelled from an instant with a zero random part. The page starts right after it. Measured 2026-11-20.
- An unknown memory id returns 500, not a 404, with code 10000 and the same `You may contact support with the following Cf-Ray request id` text a passing server failure carries, so the answer alone does not tell the two apart. Measured 2026-10-05. An unknown namespace name returns a real 404 from its own endpoint and from its profile listing.
- A listing takes a session and such a cursor together. Measured 2026-12-29 on one session in each of three profiles.
- A summary always covers the whole profile, and its `sessionId` only picks the session named on its `Current session` line.

## Failed writes

- A `remember` that fails may have stored its record anyway. Of 50 failed writes in local session logs, 45 with a 500 and 5 without a whole answer, 5 had. Records deleted or superseded since don't show, so that's a floor. Measured 2026-12-29.
- Each of those 5 records was older than the error, by 112 to 271 ms under a 500 and by three minutes where the connection dropped. The later ones came from sessions that had sent the same content again. So one listing after the error usually settles it.

## Refusals

- A token Cloudflare does not accept gets 401 with code 10000 and `Authentication error`. So does a working token sent to an account it cannot reach, and the answer alone won't say which one to fix. Measured 2026-11-02 on the namespace listing.

## Sessions

- Deleting a session that holds nothing still succeeds.
- `remember` without a `sessionId` stores `sessionId: null`. Pi and OMP supply one. Over MCP, the server can derive it from Claude Code, Grok, Codex, opencode or ChatGPT.
- Two ChatGPT conversations with the same user? By default, two sessions. The MCP server hashes `openai/session` from the call's `_meta` into the session key. It ignores `openai/subject`. That's the user, not the chat. Neither field grants access.
- `ingest` without a `sessionId`, or with `null`, files the extracted memories under a session the service derives from the message content, `hash-` and then the id, the same for the same messages in every profile, while the call itself returns nothing.

## Supersession

- Cloudflare decides whether a new fact or instruction matches an older one's topic. When it supersedes the older record, that record leaves the listing and recall. You can still read it by id. Its `updatedAt` moves to the new record's `createdAt`.
- `remember` answers with the new record alone and never names what it superseded. The first read by id after the write, about half a second later, already showed the moved `updatedAt`.
- A recall of the new content just before the write held the memory that write then superseded. Measured 2026-11-17 on all 13 supersessions that 14 rewrites caused, ranked first among memories in the 5 where the rank was read.
- The listing still shows the newer record, and its `createdAt` equals the older one's moved `updatedAt` to the millisecond. A listing from a cursor one minute earlier named the right successor in all 3 supersessions of one run on 2026-11-20. Once deleted, it named none.
- One correction on 2026-11-23 superseded the old fact. In [#244](https://github.com/agntn/memory/issues/244), the same PR was both ready to merge and merged. The listing and recall still returned both facts in the same profile. The first record's `updatedAt` hadn't moved.
- Need to correct a specific record? Don't rely on a topic match. Pass `oldMemoryId` to `memory_supersede`. It reads back the replacement. If this write superseded the old record, it stays as history. Otherwise the tool waits for recall to find the replacement and checks the old id again before deleting it. A late match saves the history too.
- Remembering identical content twice produced two records. The second superseded the first.
- Events accumulate.
- Deleting the newest version does not bring back the one it superseded.
- A session delete removes superseded memories the listing does not show.
- Ingesting the same messages again reruns extraction. New facts and instructions can supersede earlier ones. Check the ids in `memory_list` even if the count stays the same.

## Recall

- `recall` ranks the raw ingested messages next to the memories, as candidates with the same four fields: the message text as `summary`, verbatim with its newlines and cut at about 3,500 characters with an ellipsis, the ingest session or the derived `hash-` one as `sessionId`, and an id that is 26 Crockford base32 characters derived from the content, so its ULID time part decodes to an instant thousands of years off. A memory id is a ULID minted at write time, 26 ms to 30.2 s before `createdAt`. Measured 2026-11-20 on 3,921 live records in two profiles.
- `get` and `delete` answer a message id with the same server error as an unknown id, a listing never shows it, and a session delete removes it. Measured 2026-09-19: two message candidates in every recall on a 4,280-memory profile, ranked as high as second.
- Four fresh memories reached recall 14, 16, 24 and 252 seconds after their write. Measured 2026-12-02. Three were quick and one took over four minutes, so the recall checks wait the full 300 seconds unless the call says otherwise.
- A `low`, `short` recall took 4 to 16 seconds. Measured 2026-11-17 over 27 calls, on profiles from a dozen memories to over 8,000.
- The fused score separates a real hit from the rest by orders of magnitude, so recall trims the candidates under 1% of the best one when the call names no cap. Measured 2026-09-22 over 24-candidate responses: an answered query scored 0.98 on the first line and 0.0011 on the second, a well-matched one kept nine lines within one order of magnitude of the top, and an unanswerable one flattened every line onto the same 0.0000374 floor.
- A recall for a bare memory id ranks the memories whose content quotes that id. Measured 2026-11-23 on 24 ids from a busy profile: all 26 quoting memories came back among 30 candidates, 23 above the 1% floor and 22 in the top ten.
- Summaries come out in English whatever the content's language. All 60 did on one page of mostly Polish facts. So a Polish query has to match across languages, and it usually loses to its English translation.
- That gap is a tendency, not a law. Measured 2026-11-15 on 12 query pairs, each run twice. English kept the target in the default view 12 of 12 times, first 8 times. Polish managed 9 or 10, first 6 times. Four Polish queries topped out under 0.05, and two still beat their English twins.

## Extraction

- Extraction reads field lines at the end of an ingested message as conversation. Measured 2026-11-15 on three real OpenBot channel windows of 3, 8 and 10 messages. With every field, 1 to 7 memories per window restated them, like `The harness used is pi`. With `author` alone, none did, and chat facts named the agent.
