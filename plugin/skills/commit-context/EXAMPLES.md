# Commit context worked examples

## A linked line range

```bash
git blame --porcelain -L 40,52 -- src/auth/refresh.ts
```

Look up the relevant line's SHA.

```text
memory_commit_lookup {"sha":"9a1b2c3d4e5f60718293a4b5c6d7e8f901234567"}
```

Selected fields from an example response follow.

```json
{
  "commit":{"sha":"9a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
    "shortSha":"9a1b2c3","branch":"main","message":"rotate refresh tokens",
    "sessionIds":["7f3a9c21"]},
  "sessions":[{"id":"7f3a9c21","project":"app","observationCount":14}]
}
```

Report the link between `9a1b2c3` and session `7f3a9c21` with 14 observations.
The response does not establish why a particular line was added.

## No link

```json
{"commit":null,"sessions":[]}
```

Report no recorded link for this SHA. The equivalent REST lookup returns
HTTP 404 for a missing link. Use `git show` to describe the change if helpful,
without attributing unrecorded intent.
