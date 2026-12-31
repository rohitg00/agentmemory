---
name: handoff
description: Prepare a short project handoff from the current conversation when the user wants to switch chats, brief a teammate or save a decision for a later session.
---

Use only what the user shared in this conversation. If the project or topic is unclear, ask one focused question. Skip credentials, private passages, personal identifiers and unrelated history.

Write a copyable note headed **Unsaved handoff**. Keep it under 150 words unless the user asks for more.

- **Goal**. State the outcome and project.
- **Decision**. Give the choice and the reason. Mark proposals as open.
- **Evidence**. Include one concrete result or source the conversation supports. Distinguish a reported result from a verified one.
- **Next step**. Name the smallest remaining check and the expected outcome.

End with a question the user can paste alongside the note in a fresh chat. Stop here for an ordinary handoff. Do not write files or change settings.

If the user asks to save the handoff to AgentMemory, confirm the exact text and project first. Use only an already connected personal AgentMemory tool that offers `memory_save`. Send the approved content and project, never the transcript. Report success only with the returned memory ID (`memory.id`). Report any fallback storage warning. If the tool is missing, the result is unclear or the write fails, keep the draft available and explain what remains unconfirmed. Do not retry an uncertain write.
