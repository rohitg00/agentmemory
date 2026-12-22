---
name: forget
description: Identifies the correct store and removes only explicitly confirmed records from agentmemory. Use when the user says "forget this", "delete memory", "remove that note", or wants to scrub specific data for privacy.
argument-hint: "[what to forget - session ID, file path, or search term]"
user-invocable: true
---

The user wants to remove data from agentmemory: $ARGUMENTS

## Quick start

```text
memory_smart_search { "query": "old api key in config", "targetLayer": "memory", "limit": 20 }
```

Only after the user confirms the exact returned memory IDs, pass those IDs in place of these examples.

```text
memory_governance_delete { "memoryIds": "abc12345,def67890", "reason": "user privacy request" }
```

See [EXAMPLES.md](EXAMPLES.md) for a session erasure request.

## Why

This is destructive and irreversible. Show exactly what will be deleted and get
an explicit yes before calling delete. Identify what the ID refers to first.

## Workflow

1. Identify the requested store and type. For personal memories, search with
   `memory_smart_search`, `targetLayer: "memory"` and the user's project and
   agent filters. Relevance matches are a partial inventory. For workspace
   batches, search within the requested team or private scope instead.
2. Show the matching IDs, redacted titles and scope. Proceed only after the
   user confirms the specific records and scope of deletion. For an entire
   session, complete the cross-agent check below before asking.
3. For a durable personal memory, check that the match has `layer: "memory"`.
   Pass the full `obsId` values as a comma-separated string to
   `memory_governance_delete` in `memoryIds`. For a lesson, use
   `memory_lesson_delete` with its `lessonId`. This soft-deletes the lesson.
4. For a captured observation, verify the exact session and observation IDs
   from `GET /agentmemory/observations?sessionId=<id>` within the requested
   agent scope. With approval for these observations, pass their full `obs_`
   IDs to `memory_governance_delete` in `memoryIds`. It removes each one from
   its own session, with the text derived from it. Without that tool, send
   `sessionId` and a **nonempty** `observationIds` array to
   `POST /agentmemory/forget`. Stop if the array is missing: a bare session
   ID deletes the entire session.
5. For a workspace batch, confirm the project, team and `sourceId`. Use
   `workspace_forget` with `id` set to that batch ID in the original scope.
   A passage ID cannot select one message for deletion. Confirm the entire
   batch before proceeding.
6. Check actual results. A successful response can report `deleted: 0`.
   Report `notFound`, `failed` and `cleanupFailed` where present. A workspace
   deletion returns the batch ID. Check for a local fallback warning or a
   partial failure before retrying. Never imply that backups or other copies
   were erased.

## Whole-session requests

A bare session ID deletes across agents, including observations captured
**after** confirmation. The server cannot bind that operation to a reviewed
list. Never send a bare session ID or an empty observation list.

1. Require authorization for cross-agent access to personal REST. Verify the
   full session ID, project and summary using
   `GET /agentmemory/sessions?q=<id>&agentId=*`. Match the ID exactly.
2. Fetch `GET /agentmemory/observations?sessionId=<id>&agentId=*` with the
   encoded session ID and no other filters. Include unassigned observations.
   Check that the number of distinct IDs equals `total`. Stop if access or
   coverage is incomplete.
3. Show the session ID, project, redacted summary and all observation IDs
   with redacted titles and counts by agent. Offer to delete only the listed
   observations. Explain that the session, summary, later captures, memories
   and lessons will remain. Stop unless the user approves this narrower scope.
4. Send only the confirmed IDs as in step 4 above. Recheck and report what
   remains. Never append newly discovered IDs to an approved list.

## Anti-patterns

WRONG: Call `memory_governance_delete` immediately after a search.

RIGHT: List the matches and delete only the IDs the user confirms.

## Checklist

- Matches were shown to the user before any delete.
- An explicit yes was received, not assumed.
- The operation matches the intended store and ID type. No empty observation list was sent.
- The report identifies confirmed deletions and any unresolved records.

## See also

- `remember`: the write side; forget is its undo.
- `recall`: find the exact memory id before deleting.

## Troubleshooting

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) if `memory_smart_search` or `memory_governance_delete` is not available.
