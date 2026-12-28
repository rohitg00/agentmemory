---
name: remember
description: Save an insight, decision, or learning to agentmemory's long-term storage with searchable concept tags. Use when the user says "remember this", "save this", "note that", "don't forget", or wants to preserve knowledge for future sessions.
argument-hint: "[what to remember]"
user-invocable: true
---

The user wants to save this to long-term memory: $ARGUMENTS

## Quick start

```text
memory_save {
  "project": "app",
  "content": "Rotate JWT refresh tokens on every use. Revoke the old token in auth/refresh.ts.",
  "concepts": "jwt-refresh-rotation, token-revocation, auth-flow",
  "files": "src/auth/refresh.ts"
}
```

On a successful daemon write, use `memory.id` to identify the saved record and
`memory.concepts` to report how it was tagged. An example ID is not a receipt.

## Why

A memory is only as useful as the terms that retrieve it. Tag with specific
concepts so a future `recall` finds it, and preserve the user's own phrasing.

## Workflow

1. Pull the core insight, decision, or fact out of `$ARGUMENTS`.
2. Extract 2-5 lowercased concept phrases. Prefer specific over generic
   (`jwt-refresh-rotation` beats `auth`).
3. Include only real file paths and, when available, the source observation
   IDs as an array in `sourceObservationIds`. For project knowledge, use the
   same stable `project` identifier that future searches will use.
4. Call `memory_save` with `content` and comma-separated `concepts` and `files`.
   Use `agentId` for the intended writer when relevant. A workspace uses
   `workspace_save` with its own token and message batch instead. Never move
   content between these stores without authorization.
5. Check the actual result. With `success: true` confirm the returned memory ID
   and tags. If the bridge returns `storage: "local"`, report the fallback
   warning. Confirm daemon state before retrying an uncertain write.
6. When correcting a fact, check `memory.supersedes` for the earlier ID.
   A `similarTo` hint means the older record may still be current. A changed
   sentence alone cannot guarantee replacement.

## Anti-patterns

WRONG: `concepts: "stuff, code, notes"` (generic tags nothing can find later).

RIGHT: `concepts: "jwt-refresh-rotation, token-revocation"` (specific, retrievable).

## Checklist

- Content preserves the user's phrasing, not a paraphrase.
- Concepts are specific, lowercased, 2-5 items.
- File paths are real references, not guesses.
- Confirmation echoes the exact concepts tagged.

## See also

- `recall`: retrieve what you save here (the pair to this skill).
- `forget`: remove a memory you saved by mistake.
- `lesson`: behavioral rules from corrections; memories are for facts.
- `memory-discipline`: when to save unprompted.

## Troubleshooting

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) if `memory_save` is not available.
