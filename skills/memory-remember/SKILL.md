---
name: memory-remember
description: Save a new fact or preference in Cloudflare Agent Memory with @agntn/memory. Use when choosing where to write, trying a disposable profile or checking whether a fresh write has reached recall.
license: MIT
compatibility: Requires Cloudflare Agent Memory read and write access through the tools or CLI from @agntn/memory. Only the CLI example needs Bash, Node.js and jq.
---

# Save a fact and find it again

Got a receipt already? Skip the write and check that ID. To correct a specific record, use `memory_supersede` instead. A second write can leave both answers in circulation.

## Check the destination

Confirm the account, namespace and profile before writing. A first write creates the profile, not the namespace. A typo can give you a perfectly good write in the wrong profile.

- Where available, call `memory_namespace_get` with `namespace` and check the returned name. Give `memory_profile_list` the same `namespace`. Follow each `cursor` until the name matches or the pages run out. For a demo, choose a fresh name and stop on a match.
- For calls inside a profile, pass `namespace` and `profile` together or omit both for a confirmed default. A locked host supplies the pair and hides the scope fields. If the tools can't list profiles, confirm the destination with the host. Don't run the demo in an unverified profile.

## Save and verify with tools

Use `memory_remember` once with `content`. Keep secrets out. For this example, replace the pair below with the disposable profile you checked. Omit the pair if the host locks you to that test profile.

```json
{
  "namespace": "demo",
  "profile": "skill-demo-acorn",
  "content": "The Acorn team meets in room 12."
}
```

If the host offers `background: true` for the write or wait, a `jobId` is a ticket, not a memory ID. Pass it to `memory_job_status` in the same session for the result.

1. Keep the returned `id`. Call `memory_get` in the same profile with that `memoryId` and compare the stored content, not the summary.
2. In that profile, call `memory_recall_wait` with the same `memoryId` and the English `query` you'll use later, such as `Where does the Acorn team meet?`. Success means that exact ID appeared among the candidates.
3. A timeout doesn't undo the write. Retry only the wait. Lost the receipt? Check `memory_list` and read likely matches by ID before considering another write.

Need the fact elsewhere too? Where supported, include `copies` in the original call with additional authorized namespace and profile pairs. `copySource: true` marks their origin. Match each `id` in `records` to its `target`. Copies don't follow later edits.

If a copy fails, don't repeat the main write. Check `memory_list` in each failed profile and verify likely matches with `memory_get`. For each confirmed gap, call `memory_remember` once in that profile without `copies` or `copySource`. If the error gives a source line, append it to `content` exactly as shown.

## CLI alternative

Use a fresh Bash shell with `memory` on PATH and configured Cloudflare credentials or `cf auth login`. Set `namespace` to an existing namespace where you can create a test profile. The first block only reads. Stop on any error.

```bash
set -euo pipefail
memory namespace-get --namespace "${namespace:?Set namespace first}" --json |
  jq -e --arg ns "$namespace" '.name == $ns'
profile="skill-demo-$(node -p 'crypto.randomUUID()')"
printf 'Test profile: %s/%s\n' "$namespace" "$profile"
cursor=''
while true; do
  page=$(memory profile-list --namespace "$namespace" ${cursor:+--cursor "$cursor"} --json)
  jq -e --arg p "$profile" 'all(.profiles[]; .name != $p)' <<<"$page"
  cursor=$(jq -r '.cursor // empty' <<<"$page")
  [[ -n $cursor ]] || break
done
```

Check the printed pair before running the next block in that shell. This writes a fictional meeting to Cloudflare.

```bash
scope=(--namespace "$namespace" --profile "$profile")
query='Where does the Acorn team meet?'
set +e
if id=$(memory remember "${scope[@]}" --content 'The Acorn team meets in room 12.' --json | jq -er .id); then
  printf 'Stored ID: %s\n' "$id"
  memory get "${scope[@]}" --memory-id "$id" &&
    memory recall-wait "${scope[@]}" --memory-id "$id" --query "$query"
else
  printf 'Check memory list in %s/%s before another write.\n' "$namespace" "$profile" >&2
fi
```

Check room 12 in the full content. If the wait times out, repeat only the last command. If the write outcome is unclear, check `memory list` with the same scope first.

Keep `namespace`, `profile` and `id` for `memory-recall` and `memory-supersede`. The demo leaves the profile in place. Remove it only with permission and only after checking that it still contains just the demo data.
