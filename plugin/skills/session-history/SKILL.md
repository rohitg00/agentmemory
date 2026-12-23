---
name: session-history
description: Show what happened in recent past sessions on this project as a clean timeline. Use when the user asks "what did we do last time", "session history", "past sessions", or wants an overview of previous work.
user-invocable: true
---

The user wants an overview of recent sessions on this project.

## Quick start

```text
memory_sessions {"project":"app","limit":20}
```

When `nextCursor` is present, request another page with `cursor` set to the
exact returned value. Preserve `project` and any selected `agentId`.

## Why

Only show sessions and observations the tool returned. An empty history is a
real answer, never a cue to invent past work.

## Workflow

1. Use the exact project identifier recorded by the host and pass it to
   `memory_sessions`, with `agentId` when requested. If it is unknown, page
   through sessions using `nextCursor` and match normalized `cwd` by directory
   boundary before choosing the most recent 20. Never substitute another project.
2. Preserve scope filters on every page; stop at the requested count or a null
   `nextCursor`. State when the displayed history is a partial page. Present in
   reverse chronological order: session id (first 8), project, start
   time, status.
3. Use `observationCount` as the recorded count. Each session can include a
   `title`, `firstPrompt` and an optional `summary`. A structured summary can
   carry `title`, `keyDecisions` and `filesModified`. Handle missing summaries.
4. For highlights, prefer `GET /agentmemory/observations?sessionId=<id>`
   with authorized personal REST access. Use the full session ID, keep any
   requested `agentId` filter and encode all query values.
5. If exact lookup is unavailable, use `memory_recall` with the same project,
   agent filter and `targetLayer: "observation"`. Keep only hits matching the
   full session ID. Disclose that highlights may be incomplete. Recall has no
   session filter, so other sessions can fill the result limit even when the
   selected session has matching observations.

## Anti-patterns

WRONG: the tool returns two sessions, you describe "several sessions of steady
progress" and add ones you remember from the conversation.

RIGHT: show exactly the two sessions returned, each with its real id, status, and
observation count.

## Checklist

- Every session shown came from the tool response.
- Project/directory scope was checked before selecting the displayed window.
- Order is reverse-chronological.
- Per-session observation counts match the response.
- No session or highlight was invented or merged.

## See also

- `recap`: same data grouped by date with highlights.
- `handoff`: jump straight into the most recent session.
- `recall`: search across all sessions by topic.

## Troubleshooting

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) if `memory_sessions` is not available.
