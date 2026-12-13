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

Expected output:

```text
Found 2 matching memories. Confirmed. Deleted 2 memories.
```

## Why

This is destructive and irreversible. Show exactly what will be deleted and get
an explicit yes before calling delete. Identify what the ID refers to first.

## Workflow

1. Identify the requested store and type. For personal memories, search with
   `memory_smart_search`, `targetLayer: "memory"` and the user's project and
   agent filters. Relevance matches are a partial inventory. For workspace
   batches, search within the requested team or private scope instead.
2. Show the matching IDs, redacted titles and scope. Proceed only after the
   user confirms the specific records and scope of deletion.
3. For a durable personal memory, check that the match has `layer: "memory"`.
   Pass the full `obsId` values as a comma-separated string to
   `memory_governance_delete` in `memoryIds`. For a lesson, use
   `memory_lesson_delete` with its `lessonId`. This soft-deletes the lesson.
4. For a captured observation, verify the exact session and observation IDs
   from `GET /agentmemory/observations?sessionId=<id>`. With separate approval
   for this scope and access to personal REST, `POST /agentmemory/forget`
   accepts `sessionId` and a **nonempty** `observationIds` array. Stop if that
   array is missing or empty. A bare `sessionId` or an empty array can delete
   the whole session, its observations and summary.
5. For a workspace batch, confirm the project, team and `sourceId`. Use
   `workspace_forget` with `id` set to that batch ID in the original scope.
   A passage ID cannot select one message for deletion. Confirm the entire
   batch before proceeding.
6. Check actual results. A successful response can report `deleted: 0`.
   Report `notFound`, `failed` and `cleanupFailed` where present. A workspace
   deletion returns the batch ID. Check for a local fallback warning or a
   partial failure before retrying. Never imply that backups or other copies
   were erased.

## Anti-patterns

WRONG: search returns matches, you immediately call `memory_governance_delete`
without showing them or waiting for a yes.

RIGHT: list the matches, ask "Delete these 2? (yes/no)", and only delete after
an explicit yes.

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
