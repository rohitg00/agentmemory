# Recall worked examples

## Find and expand a decision

```text
memory_smart_search {"project":"app","query":"session caching","targetLayer":"memory","limit":5}
```

A compact result may include the following fields.

```json
{
  "mode": "compact",
  "results": [
    {"obsId":"mem_example","layer":"memory","title":"Cache session state locally","type":"decision","memoryType":"architecture"}
  ]
}
```

Keep the project and layer when requesting the full record.

```text
memory_smart_search {"project":"app","targetLayer":"memory","expandIds":"mem_example"}
```

Read the returned `results[0].observation.narrative` before reporting why the
decision was made. If unavailable, report only the compact title.

## Recover an omitted observation

```text
memory_recall {"project":"app","query":"rate limiter","targetLayer":"observation","format":"narrative","token_budget":400}
```

When `excluded_by_budget` is positive, inspect `excluded_results`. For example,
if it lists `obs_example`, request the observation directly.

```text
memory_smart_search {"project":"app","targetLayer":"observation","expandIds":"obs_example"}
```

When an evidence packet includes the session ID, preserve it in the expansion.

```text
memory_smart_search {"project":"app","targetLayer":"observation","expandIds":[{"obsId":"obs_example","sessionId":"ses_one"}]}
```

Check the returned session ID before attributing it to a specific conversation.

## No results

A standalone bridge can return `matched_count: 0` from local fallback without
a warning. Retry the same request against the authorized daemon using
`POST /agentmemory/search` or restart the standalone bridge with
`AGENTMEMORY_FORCE_PROXY=1` and rerun the query. If that request fails, report
that daemon results are unavailable. If it confirms zero matches, try a file
name or identifier in the same scope.
