# forget worked examples

## Delete a selected durable memory

User: "Forget that note where I pasted the API key."

```text
memory_smart_search { "query": "api key", "targetLayer": "memory", "project": "app", "limit": 20 }
```

Show the returned memory ID and title without displaying the secret value:

> Found memory `abc12345` in project `app`: "Staging API configuration".
> Delete this memory?

After explicit confirmation:

```text
memory_governance_delete { "memoryIds": "abc12345", "reason": "user privacy request" }
```

If the response reports `deleted: 1`, report one deletion. If it reports
`deleted: 0` and `notFound: ["abc12345"]`, report that the memory was not found.
For mixed results, state the actual count and any failed or missing IDs.

## A request to erase a whole session

User: "Delete everything from the throwaway spike session."

Explain that this tool deletes selected durable memories only. A relevance
search limited to 20 results cannot enumerate all session data, and observation
IDs are not accepted as durable-memory IDs. Do not claim complete erasure.
For a whole-session request, verify the scope of `POST /agentmemory/forget`
with the user first. Confirm the session and its associated observations and
summary before using the session-wide operation. For a single observation send
the confirmed session ID and a nonempty `observationIds` array. If no eligible
IDs were found, stop without making a request.
Lessons have a separate `memory_lesson_delete` operation.

## User declines

User: "Actually, keep them."

Do not call delete. Report that nothing was deleted.
