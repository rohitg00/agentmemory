# Recap worked examples

## Recent work

```text
memory_sessions {"project":"app","limit":30}
```

Suppose the following two sessions fall inside the requested local window.
These are selected fields from the response.

```json
{
  "sessions": [
    {"id":"7f3a9c21","project":"app","cwd":"/Users/dev/app","status":"completed",
     "startedAt":"2026-06-07T09:00:00Z","observationCount":14,
     "title":"Refresh rotation",
     "summary":{"title":"Refresh rotation","keyDecisions":["Rotate tokens on use."]}},
    {"id":"b21d004e","project":"app","cwd":"/Users/dev/app","status":"completed",
     "startedAt":"2026-06-05T14:00:00Z","observationCount":9,
     "title":"Audit rate limits","firstPrompt":"Audit rate limits."}
  ],
  "nextCursor": null
}
```

For a UTC user, report two sessions across two days and 23 observations.
Attribute the rotation decision to `7f3a9c21`. The second prompt names an
audit but gives no findings. Search for supporting observations if needed.

```text
memory_recall {"query":"rate limits","project":"app","targetLayer":"observation","limit":3}
```

Use only hits whose `sessionId` matches `b21d004e` for the audit.

## A count instead of a date

For the last three sessions in a known project, request the three most recent
matches. If the identifier is unknown, page through results and check the
directory boundary before selecting three.

## No matches today

Report no recorded sessions for the requested project today after checking
the relevant pages. Do not infer the most recent date without a matching row.
