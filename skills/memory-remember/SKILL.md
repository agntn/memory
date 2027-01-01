---
name: memory-remember
description: Save a new fact or preference in Cloudflare Agent Memory with @agntn/memory. Use when choosing where to write, trying a disposable profile or checking whether a fresh write has reached recall.
license: MIT
compatibility: Requires the memory CLI from @agntn/memory, Bash, Node.js, jq and access to an existing Cloudflare Agent Memory namespace.
---

# Save a fact and find it again

Got a receipt already? Skip the write. Use its ID with `recall-wait` below. To change a specific record, use `memory-supersede` instead.

## Check the destination

Use a fresh Bash shell with `memory` on PATH. Check `memory --help` and sign in with `cf auth login` or use configured Cloudflare credentials. Confirm the account and set `namespace` to an existing namespace where you have permission to create a test profile.

Run the blocks in order in that shell. Stop on any error. The first block only reads. It checks every page for a name collision.

```bash
set -euo pipefail
memory namespace-get --namespace "${namespace:?Set namespace first}" --json |
  jq -e --arg ns "$namespace" '.name == $ns'
profile="skill-demo-$(node -p 'crypto.randomUUID()')"
printf 'Test profile: %s/%s\n' "$namespace" "$profile"
cursor=()
while true; do
  page=$(memory profile-list --namespace "$namespace" "${cursor[@]}" --json)
  jq -e --arg p "$profile" 'all(.profiles[]; .name != $p)' <<<"$page"
  next=$(jq -r '.cursor // empty' <<<"$page")
  [[ -n $next ]] || break
  cursor=(--cursor "$next")
done
```

For an existing profile, look for its exact name instead. A typo can give you a perfectly good write in a brand new profile.

## Write once

Check the printed pair before proceeding. This writes a fictional meeting to Cloudflare. Keep secrets out of the content.

```bash
scope=(--namespace "$namespace" --profile "$profile")
query='Where does the Acorn team meet?'
id=$(memory remember "${scope[@]}" --content 'The Acorn team meets in room 12.' --json | jq -er .id)
printf 'Stored ID: %s\n' "$id"
memory get "${scope[@]}" --memory-id "$id"
memory recall-wait "${scope[@]}" --memory-id "$id" --query "$query"
```

Check the full content from `get`. The wait succeeds when that ID appears among the candidates for that question. A timeout doesn't undo the write. Retry only the wait with the same pair, ID and query. Lost the receipt? Check `memory list` in that profile before considering another write.

Keep `namespace`, `profile` and `id` for `memory-recall` and `memory-supersede`. The demo leaves the profile in place. Remove it only with permission and only after checking that it still contains just the demo data.
