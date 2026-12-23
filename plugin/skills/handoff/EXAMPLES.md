# Resume a session

## A recorded decision with an open question

```text
memory_sessions {"project":"app","limit":20}
```

An abbreviated response can include a structured summary.

```json
{
  "sessions": [{
    "id":"7f3a9c21","project":"app","cwd":"/Users/dev/app",
    "status":"completed","startedAt":"2026-06-07T09:00:00Z","observationCount":14,
    "summary":{
      "title":"Refresh rotation",
      "narrative":"Still open: should logout revoke all device tokens?",
      "keyDecisions":["Rotate each refresh token on use."],
      "filesModified":["auth/refresh.ts"],
      "concepts":["rotation","logout"]
    }
  }],
  "nextCursor":null
}
```

With authorized personal REST access, check for later evidence in
`GET /agentmemory/observations?sessionId=7f3a9c21` before presenting a
question as unresolved. Preserve any requested `agentId` filter.

If exact lookup is unavailable, try a limited search.

```text
memory_recall {"query":"rotation logout","project":"app","targetLayer":"observation","limit":10}
```

Only attribute observations with `sessionId` equal to `7f3a9c21` to this
session. If other sessions fill all ten slots, say the search was incomplete
and you could not verify whether logout was resolved. Cite any answer from
another session separately.

## A sibling project

When resuming `/Users/dev/repo-a`, skip `/Users/dev/repo-a-staging`.
The paths share a prefix but belong to different directory trees. Use the
next cursor if available and keep the original project and agent filters.

## No recorded work

A session with zero observations and no summary provides no evidence of
completed work. Inspect the current checkout before suggesting a next step.
