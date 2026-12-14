---
name: recap
description: Summarize the last N agent sessions for the current project, grouped by date, with highlight observations per session. Use when the user asks "recap", "what have we been doing", "today", "this week", or wants a rollup of recent work.
argument-hint: "[last N | today | this week]"
user-invocable: true
---

The user wants a recap. Time window args: $ARGUMENTS

## Quick start

```text
memory_sessions {"project":"app","limit":30}
```

For a session about refresh rotation, retrieve candidate highlights.

```text
memory_recall {"query":"refresh rotation","project":"app","targetLayer":"observation","limit":3}
```

Keep the same `agentId` when requested. Verify each returned `sessionId`.

## Why

Only summarize sessions and observations the tools returned. An empty window is
a real answer, not a prompt to invent activity.

## Workflow

1. Parse `$ARGUMENTS`: `today` = current local date; `this week` = last 7 days;
   `last <n>` or bare numeric = most recent N; empty = `last 10`.
2. Call `memory_sessions` with the exact recorded project identifier when known
   and the requested `agentId`. Follow `nextCursor` with the same filters until
   the requested window is covered or pages end. When the project identifier is
   unknown, match normalized `cwd` by directory boundary across pages before
   applying the time/count window. Sort by `startedAt` descending.
3. Group survivors by local calendar date (YYYY-MM-DD).
4. Per session, include its short ID, time, status and `observationCount`.
   Prefer `summary.title` when a structured summary exists. Report
   `summary.keyDecisions` if available. Otherwise use a short, safe excerpt of
   `firstPrompt` to identify the task. A prompt alone does not prove completion.
5. Use `memory_recall` under the original project and agent filters for
   highlights. Only attribute a hit to its returned session. Skip unrelated
   results and disclose gaps when the selected window is incomplete.
6. Total the sessions, local dates and observation counts for the covered
   window only. Keep counts separate from the number of highlights shown.

## Anti-patterns

WRONG: window is empty, so you summarize "a productive week of auth work" from
memory of the conversation.

RIGHT: "No sessions in the last 7 days for this project."

## Checklist

- Window parsed correctly from the argument.
- Sessions filtered to the current project's cwd.
- Highlights are supported by the session summary or a session-matched result.
- Totals line reflects the actual counts shown.

## See also

- `handoff`, `session-history`, `recall`: same session data, different lens.

## Troubleshooting

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) if `memory_sessions` or `memory_recall` is not available.
