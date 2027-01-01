---
name: memory-supersede
description: Correct a specific Cloudflare Agent Memory record with @agntn/memory. Use to replace an outdated fact or finish an interrupted correction when the replacement already has an ID.
license: MIT
compatibility: Requires Cloudflare Agent Memory read, write and deletion access through the tools or CLI from @agntn/memory. Only the CLI example needs Bash and jq.
---

# Correct one record

A second `memory_remember` can leave both answers in circulation. Get permission to replace the exact record, including possible deletion. Already have a replacement ID? Skip the write and go to recovery.

## Check the old fact

Confirm the account and destination. Pass `namespace` and `profile` together on each call or omit both for a confirmed default. A locked host supplies the pair.

Find the old fact with `memory_recall` if needed. Read it with `memory_get` using `memoryId` and `reportSuccessor: true`. Check the original content, not just the summary. Stop on an ambiguous match or a record that's already history.

## Correct it with tools

Call `memory_supersede` once. In the demo profile, replace the example `oldMemoryId` with the ID you verified for room 12. Include the checked pair if the demo isn't the default.

```json
{
  "oldMemoryId": "room-12-record-id",
  "content": "The Acorn team meets in room 14.",
  "query": "Where does the Acorn team meet?"
}
```

If the host supports `background: true` and returns a `jobId`, use `memory_job_status` in the same session to get the result. Don't start another correction.

- Pass `newMemory.id` to `memory_get` as `memoryId` and compare the content. `oldMemoryDeleted: false` means Cloudflare kept the original as history. Otherwise the tool verified recall before deleting it.
- To check visibility even when the original became history, call `memory_recall_wait` with the new `memoryId` and the same English `query`. If only this wait fails, retry the wait. Don't book a third room.

Copies don't update themselves. Where supported, include authorized `copies` in the original correction, each with its own `namespace`, `profile` and `oldMemoryId`. Omit a copy's ID only if it has a source line from `copySource: true`. Missing or ambiguous matches stop the write. On success, check each `target` and its new `id` in `records`.

## Recover without repeating the main write

If the deletion outcome is unknown, check the old ID before doing anything else. A server error alone doesn't prove deletion.

If verification failed after storage, keep both IDs. Read the replacement and compare the content. Use `memory_supersession_resume` in that profile with `oldMemoryId`, `replacementMemoryId` and the original `content` and `query`. It can still delete the old record.

If a copy fails, leave the main record alone. Check each failed profile separately. Resume a stored replacement with that copy's IDs. Only if the replacement is confirmed missing, call `memory_supersede` in that profile without `copies` or `copySource`. Preserve any source line the error gives for `content`.

## CLI alternative

Continue the `memory-remember` demo in the same Bash shell with the same Cloudflare account and the `memory` CLI. Check the namespace, profile, ID and original content before proceeding.

```bash
set -euo pipefail
scope=(--namespace "${namespace:?}" --profile "${profile:?}")
printf 'Correcting %s/%s, ID %s\n' "$namespace" "$profile" "${id:?}"
memory get "${scope[@]}" --memory-id "$id" --report-successor
```

Stop if the record is already history or isn't the room 12 demo. The next block writes a real replacement.

```bash
[[ $profile == skill-demo-* ]]
content='The Acorn team meets in room 14.'
query='Where does the Acorn team meet?'
set +e
if result=$(memory supersede "${scope[@]}" --old-memory-id "$id" \
  --content "$content" --query "$query" --json); then
  jq '{oldMemoryId, oldMemoryDeleted, newId: .newMemory.id}' <<<"$result"
  newId=$(jq -er .newMemory.id <<<"$result") &&
    memory get "${scope[@]}" --memory-id "$newId" &&
    memory recall-wait "${scope[@]}" --memory-id "$newId" --query "$query"
else
  printf 'Check the replacement before retrying. Old ID: %s\n' "$id" >&2
fi
```

Check room 14 in the stored content and the new ID in the wait result. If `recall-wait` times out, repeat only that command. If `supersede` fails, don't repeat the block. Follow the recovery checks above, then use `memory supersession-resume` with the same scope, `--old-memory-id`, `--replacement-memory-id`, `--content` and `--query`.
