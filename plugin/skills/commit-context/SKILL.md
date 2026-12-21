---
name: commit-context
description: Trace a file, function, or line back to the agent session that produced its current commit. Use when the user asks "why is this code here", "what was the agent doing when this changed", "who wrote this", or wants context on a specific location in the codebase.
argument-hint: "[file, function, or line]"
user-invocable: true
---

The user wants commit context for: $ARGUMENTS

## Quick start

```bash
git blame --porcelain -L 40,52 -- src/auth/refresh.ts
```

Use the full SHA from the relevant committed line. For example,

```text
memory_commit_lookup {"sha":"9a1b2c3d4e5f60718293a4b5c6d7e8f901234567"}
```

## Why

Lookup uses the exact stored SHA. A missing record gives no evidence about
the reason a link is absent, or who wrote the code.

## Workflow

1. Resolve the SHA with `git blame --porcelain -L <start>,<end> -- <file>`,
   `git log -L :<function>:<file>` or `git log -n 1 --format=%H -- <file>`.
   Uncommitted lines can have an all-zero SHA. Report those separately.
2. Request `memory_commit_lookup` with the full SHA. Read `commit` and
   `sessions` separately. A link can exist even when the linked session no
   longer exists. If `commit` is null, check the SHA and the intended store.
3. Report metadata present in the returned commit, including `shortSha`,
   branch, message and author. For each returned session, report its ID,
   project, time and observation count where available.
4. When the user needs the reasoning, search for the changed file with
   `memory_recall`. Retain project and agent scope and verify each observation's
   `sessionId` belongs to the linked sessions before citing it.

## Anti-patterns

WRONG: Assume a missing record means the commit predates session linking.

RIGHT: Report that the store returned no link for the SHA. Present facts
from `git show` separately from recorded session evidence.

## Checklist

- The exact SHA came from Git and identifies committed work.
- Session details and intent are supported by recorded evidence.
- Empty links, missing sessions and transport errors are distinguished.

## See also

- `commit-history`: list many agent-linked commits at once.
- `recall`: dig deeper into the linked session's observations.

## Troubleshooting

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) if `memory_commit_lookup` is not available.
