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

A session may contain records from multiple agents. Only with authorization
to inspect all agents in personal REST, verify the session and fetch its
complete inventory.

```text
GET /agentmemory/sessions?q=7f3a9c21&agentId=*
GET /agentmemory/observations?sessionId=7f3a9c21&agentId=*
```

Stop if either lookup is unavailable or the observation list is incomplete.
If the response contains three observations and `total: 3`, ask for
confirmation using the actual returned IDs and redacted titles.

> Session `7f3a9c21` in project `app` can still receive observations.
> A whole-session deletion could erase new records before you review them.
> Should I delete only these three observations?
>
> - Codex (1) · `obs_a` “Start spike”
> - Claude Code (1) · `obs_b` “Run tests”
> - Unassigned (1) · `obs_c` “Record results”
>
> The session, its summary “Spike results”, later observations, saved
> memories and lessons will remain.

Only if the user confirms this narrower scope, send the approved IDs to
`POST /agentmemory/forget`.

```json
{"sessionId":"7f3a9c21","observationIds":["obs_a","obs_b","obs_c"]}
```

Never omit `observationIds` or send an empty array. If a new observation
arrives, leave it untouched. Report the actual deletion count and what
remains. Do not report that the session was erased.

## User declines

User: "Actually, keep them."

Do not call delete. Report that nothing was deleted.
