---
name: handoff
description: Resume the most recent agent session for the current working directory, leading with any unanswered question. Use when the user says "where were we", "resume", "handoff", "pick up where I left off", or starts a session with no fresh context.
argument-hint: "[optional cwd override]"
user-invocable: true
---

The user wants to resume work. Optional cwd override: $ARGUMENTS

## Quick start

```text
memory_sessions {"project":"app","limit":20}
```

Choose the most recent matching session by its `cwd` and project. With
authorized personal REST access, inspect its observations first using
`GET /agentmemory/observations?sessionId=<id>`. Encode the full session ID
and preserve any requested `agentId` filter.

If exact lookup is unavailable, use a concept from the summary for partial
evidence.

```text
memory_recall {"project":"app","query":"refresh rotation","targetLayer":"observation","limit":10}
```

Keep the same project and agent filters. `memory_recall` has no session filter.
Other sessions can fill the result limit. Use only hits with the chosen
`sessionId` and disclose that the search cannot establish the session’s
complete state, even if no hits remain.

## Why

Match the session by directory boundary, not raw prefix, so a sibling repo never
gets mistaken for this one. Never invent observations for an empty session.

## Workflow

1. Resolve the project path: if `$ARGUMENTS` is given, normalize it to absolute
   (`path.resolve(process.cwd(), $ARGUMENTS)`); else use the cwd.
2. Call `memory_sessions` with the exact project identifier when known, and
   `agentId` when requested. Otherwise follow `nextCursor` until the matching
   directory is found or pagination ends. Preserve filters between pages.
   Pick the most recent session whose normalized `cwd`
   matches by directory boundary: equality, OR `cwd.startsWith(projectPath + sep)`,
   OR `projectPath.startsWith(cwd + sep)`. Prefer `completed` over `abandoned`.
   No match: report that this project has no matching session and stop. Do not
   substitute a different project's session.
3. Check the returned `summary`. Structured summaries can include `title`,
   `narrative`, `keyDecisions`, `filesModified` and `concepts`. Some sessions
   have only a short string or no summary. Use `title` or `firstPrompt` when
   present to identify the task, without inferring its outcome.
4. Surface a genuinely unresolved question first. Inspect later observations
   from the exact session before treating a question as open. If you have
   only partial recall, say which decisions you could not verify.
5. Check current files and state before recommending a next step. A scheduled
   workspace job requires its own claim and lease check. Never resume a job
   from a personal session summary alone.

## Anti-patterns

WRONG: `session.cwd.startsWith(projectPath)` matches `/repo-a-staging` when the
project is `/repo-a`, resuming the wrong repo's session.

RIGHT: `session.cwd === projectPath || session.cwd.startsWith(projectPath + sep)`,
a directory-boundary check that cannot cross sibling repos.

## Checklist

- cwd override resolved to an absolute, normalized path.
- Match used a directory-boundary check, not a raw prefix.
- Unanswered question (if any) leads the response.
- Empty sessions are reported plainly. Any proposed action is grounded in current state.

## See also

- `recap`, `session-history` and `recall` for broader views.
- `agentmemory-workspaces` for a worker resuming a leased job.

## Troubleshooting

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) if `memory_sessions` or `memory_recall` is not available.
