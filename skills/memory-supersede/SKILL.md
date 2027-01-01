---
name: memory-supersede
description: Correct a specific Cloudflare Agent Memory record with @agntn/memory. Use to replace an outdated fact or finish an interrupted correction when the replacement already has an ID.
license: MIT
compatibility: Requires Bash, jq, the memory CLI from @agntn/memory and Cloudflare Agent Memory access that allows reads, writes and deletion.
---

# Correct one record

A second `remember` can leave both answers in circulation. Use `supersede` only with permission to replace the exact record, including possible deletion. Already have a replacement ID? Skip the write and go to recovery.

## Check the old fact

Continue the `memory-remember` demo in the same Bash shell with the same Cloudflare account. Otherwise use `memory-recall` to identify the record first. Check the namespace, profile, ID and original content before authorizing a correction.

```bash
set -euo pipefail
scope=(--namespace "${namespace:?}" --profile "${profile:?}")
printf 'Correcting %s/%s, ID %s\n' "$namespace" "$profile" "${id:?}"
memory get "${scope[@]}" --memory-id "$id" --report-successor
```

Stop if the record is already history or isn't the room 12 demo. The next block writes a real replacement. If Cloudflare keeps the original as history, the tool can finish without waiting for recall. Otherwise it checks recall and the old record before deleting the original.

## Change rooms

```bash
[[ $profile == skill-demo-* ]]
content='The Acorn team meets in room 14.'
query='Where does the Acorn team meet?'
result=$(memory supersede "${scope[@]}" --old-memory-id "$id" \
  --content "$content" --query "$query" --json)
jq '{oldMemoryId, oldMemoryDeleted, newId: .newMemory.id}' <<<"$result"
newId=$(jq -er .newMemory.id <<<"$result")
memory get "${scope[@]}" --memory-id "$newId"
set +e
memory recall-wait "${scope[@]}" --memory-id "$newId" --query "$query"
```

Check room 14 in the stored content and the new ID in the wait result. If only that last wait fails, retry the wait. Don't book a third room.

## Recover without writing again

If `supersede` stored the replacement but verification failed, keep both IDs. Read the replacement and compare the content. Use `memory supersession-resume` with the same scope, `--old-memory-id`, `--replacement-memory-id`, `--content` and `--query`. It can still delete the old record. If the deletion outcome is unknown, check the old ID before doing anything else. A server error alone doesn't prove deletion.
