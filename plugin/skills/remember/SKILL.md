---
name: remember
description: Draft a durable project fact or save it when the user explicitly requests a personal AgentMemory write.
disable-model-invocation: true
---

Preserve the user's wording, project and the reason that will matter later.
A useful decision says what changed and which constraint ruled out the
alternative. Exclude sensitive details, transient status and raw logs.

For a draft, unclear destination or absent connection, show the note here and
say it has not been saved. Never substitute another store. For a request to
share with a team, stop and confirm the separate workspace scope.

For an explicitly requested save through an authorized AgentMemory connection,
call `memory_save` with `content`, the exact `project` and any requested
`agentId`. Include specific comma-separated `concepts` and only real `files`
when known. Report the returned memory ID after a confirmed success.
A `storage` value of `local` indicates a separate fallback. Explain the
warning and leave server persistence unconfirmed. Verify an uncertain result
before retrying. Only claim replacement when `supersedes` links the old record.
