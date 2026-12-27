# Commit history worked examples

## Branch filter

```text
memory_commits {"branch":"main","limit":5}
```

A link includes the following fields when recorded.

```json
{
  "commits": [{
    "sha":"9a1b2c3d4e5f60718293a4b5c6d7e8f901234567",
    "shortSha":"9a1b2c3","branch":"main",
    "authoredAt":"2026-06-07T09:12:00Z","linkedAt":"2026-06-07T09:45:00Z",
    "message":"rotate refresh tokens","sessionIds":["7f3a9c21"],
    "files":["src/auth/refresh.ts"]
  }]
}
```

Show one file and one linked session. Use `linkedAt` for the list order.
For the number of observations, retrieve the session record separately.

```text
memory_commit_lookup {"sha":"9a1b2c3d4e5f60718293a4b5c6d7e8f901234567"}
```

## No matching repository

The `repo` value must exactly match the stored string. Do not treat an empty
result for a short name as proof that a remote URL has no linked commits.
For REST queries encode branch, repo and limit with `URLSearchParams`.
