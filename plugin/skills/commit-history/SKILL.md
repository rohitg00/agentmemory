---
name: commit-history
description: List recent git commits linked to agent sessions, optionally filtered by branch or repo. Use when the user asks "show agent commits", "what has the agent shipped", "list linked commits", or wants commits with their session context.
argument-hint: "[branch=... repo=... limit=...]"
user-invocable: true
---

The user wants a list of agent-linked commits. Filter args: $ARGUMENTS

## Quick start

```text
memory_commits {"branch":"main","limit":20}
```

Display `shortSha`, `linkedAt`, the first line of `message` and `sessionIds`
when present. The listing does not include session observation counts.

## Why

Render only the commits the tool returned, newest first. An empty result means
the filter matched nothing, not that work is missing.

## Workflow

1. Parse `$ARGUMENTS` for `branch=<name>`, `repo=<recorded-repo>` and
   `limit=<n>`. A bare number is the limit. The default is 100, capped at 500.
   Branch and repository filters require exact matches.
2. Call `memory_commits` with the parsed filters. Keep the returned order,
   newest `linkedAt` first. Label `authoredAt` separately if needed.
3. For each commit, count the entries in `files` only if the array is
   present. To include observation counts, pass the full `sha` to
   `memory_commit_lookup` and read `sessions[].observationCount`.
4. Report an empty result as no matches for the selected filters. A missing
   link tells you nothing about whether the commit shipped.

## Anti-patterns

WRONG (REST fallback): concatenate `?branch=` + raw branch name, so a name with
`?`, `&`, or `#` corrupts the query string.

RIGHT: URL-encode every value with `URLSearchParams`/`encodeURIComponent` before
appending to `GET /agentmemory/commits`.

## Checklist

- Filters parsed; bare number treated as limit; limit capped at 500.
- Output is reverse-chronological.
- Session IDs come from the links. Observation counts come from per-commit lookup.
- REST fallback URL-encodes branch, repo, and limit.

## See also

- `commit-context`: drill into one commit's session.
- `recall`: search the observations behind a linked session.

## Troubleshooting

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) if `memory_commits` is not available.
