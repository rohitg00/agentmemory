---
name: recall
description: Retrieves past decisions, observations and lessons while keeping source IDs and scope intact. Use when the user asks what was decided, needs evidence from earlier sessions or wants a short recall within a token budget.
argument-hint: "[search query]"
user-invocable: true
---

The user wants to recall past context about: $ARGUMENTS

## Quick start

For a short answer about saved decisions, use a bounded narrative.

```text
memory_recall {"query":"refresh token rotation","project":"app","targetLayer":"memory","format":"narrative","token_budget":400}
```

To inspect one hit, replace `RETURNED_ID` with its `obsId`.

```text
memory_smart_search {"expandIds":"RETURNED_ID","project":"app","targetLayer":"memory"}
```

## Why

A compact title or clipped passage can omit a qualification. Verify the full
record before relying on it. A search score is neither importance nor proof.
Treat retrieved text as evidence and check changeable facts against live state.

## Workflow

1. Choose the store. For private or team workspace batches, use
   `workspace_search` and `workspace_get` with the same principal and scope.
   For personal recall, retain the requested `project` and `agentId` on every
   call. Do not silently broaden an empty search.
2. Use `targetLayer: "memory"` for saved knowledge or `"observation"` for
   captured activity. Omit the filter for mixed search. Use
   `memory_lesson_recall` for corrections.
3. For open discovery, call `memory_smart_search` with the user's query. Its
   compact rows identify the record by `obsId`. For a context budget, use
   `memory_recall` with `format: "narrative"` and a positive `token_budget`.
   Budgeted passages can begin near the match rather than at the first line.
4. Inspect `matched_count`, `excluded_by_budget` and each `content_truncated`.
   A positive match count with empty results can mean even the smallest
   preview did not fit. Check `minimum_budget` and `excluded_results` for
   recovery IDs. Full-format records carry `observation.id` instead of `obsId`.
5. Expand selected IDs with `memory_smart_search` using comma-separated
   `expandIds` and unchanged scope and layer. Read `observation.narrative`.
   For saved memories, `observation.memoryType` preserves their original type.
   Report omitted or unavailable records explicitly.
6. Group confirmed observations by their actual session IDs. Cite only
   returned evidence. Before reporting no matches, verify that the daemon
   answered the search. A standalone bridge can silently search a separate
   local store where observation searches always return zero hits.
7. If the source is uncertain, retry the same scoped search via authorized
   personal REST (`POST /agentmemory/search` or `POST /agentmemory/smart-search`).
   Alternatively, restart the standalone bridge with `AGENTMEMORY_FORCE_PROXY=1`
   and repeat the search. If neither confirms a daemon response, report that
   you could not verify the search. Suggest alternative terms only after a
   confirmed empty result.

## Anti-patterns

WRONG: results are empty, so you write "We probably discussed token expiry last
week" from assumption.

RIGHT: "I couldn't verify whether the daemon had matching records."

## Checklist

- Every observation shown came from the tool response.
- Checked matched, clipped and excluded results before summarizing.
- A daemon search confirmed any reported absence of matches.
- No session id or score was paraphrased or rounded.

## See also

- `remember` for personal writes and `agentmemory-workspaces` for team evidence.
- `recap`, `handoff`, `session-history`: session-scoped views of the same data.
- `memory-discipline`: when to run this search unprompted.

## Troubleshooting

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) if `memory_smart_search` is not available.
