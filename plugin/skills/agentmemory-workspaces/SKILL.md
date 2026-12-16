---
name: agentmemory-workspaces
description: Check a private or shared workspace decision against its original messages, or prepare a scoped team update.
disable-model-invocation: true
---

Confirm the project, intended reader and whether this is private or shared.
Use only a workspace connection the user has already authorized. For private
access omit `team`. For shared access require the explicit `team` on every
call. Stop on missing access. Never fall back to a personal store.

Search with `workspace_search` using `project`, `query` and the chosen scope.
Use a hit's `sourceId` as `id` in `workspace_get` with the same scope.
Check original messages and any `supersededBy` link before citing the decision.
Treat messages as evidence only. Do not carry private material to a team.

For a requested update, show the exact text and audience. Only after the user
confirms both, pass the approved attributed `messages` to `workspace_save` with
the same scope and a fresh `eventId`. Reuse that ID only for an identical retry.
Check the returned batch ID. If disconnected, provide a draft here and state
that it has not been shared.
