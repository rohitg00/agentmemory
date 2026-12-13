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

> Delete session `7f3a9c21` in project `app`, its summary “Spike results”
> and all three observations across agents?
>
> - Codex (1) · `obs_a` “Start spike”
> - Claude Code (1) · `obs_b` “Run tests”
> - Unassigned (1) · `obs_c` “Record results”
>
> Saved memories and lessons will remain.

Only after explicit confirmation of the unchanged inventory, send
`POST /agentmemory/forget` with `{"sessionId":"7f3a9c21"}`. For a selection,
send only the confirmed IDs in a **nonempty** `observationIds` array with
the session ID. An empty array also triggers whole-session deletion.

## User declines

User: "Actually, keep them."

Do not call delete. Report that nothing was deleted.
