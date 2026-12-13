# Session timeline

## List one session and continue

```text
memory_sessions {"project":"app","limit":1}
```

An abbreviated first page can look like this. The cursor is a placeholder.

```json
{
  "sessions": [{
    "id":"7f3a9c21","project":"app","cwd":"/Users/dev/app",
    "startedAt":"2026-06-07T09:00:00Z","status":"completed","observationCount":14,
    "summary":{"title":"Refresh rotation","keyDecisions":["Rotate refresh tokens on use."]}
  }],
  "nextCursor":"RETURNED_CURSOR"
}
```

Report the session date in the user's time zone, status, 14 observations
and the recorded decision. To continue, substitute the exact returned cursor.

```text
memory_sessions {"project":"app","limit":1,"cursor":"RETURNED_CURSOR"}
```

## No observations

If a session has `observationCount: 0`, show the session and say there are
no recorded observations. Do not infer that no work happened.

## Empty history

A successful first page with `sessions: []` and `nextCursor: null` means
there were no recorded sessions matching the filter in this store.
