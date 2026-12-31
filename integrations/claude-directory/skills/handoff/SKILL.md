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

Only call `memory_save` when the user chooses AgentMemory as the destination and approves the exact text and project. A request to save a file or share a note does not authorize an AgentMemory write. If the destination is unclear, ask first. Send only the approved content and project through an existing personal AgentMemory connection.

- When the server reports success, give the returned `memory.id`.
- For `storage: "local"`, give the ID in `saved` and relay the storage warning, including any risk of loss on exit. Only the local fallback confirmed the write. Do not promise recall from the server.
- If the tool is missing, the write fails or the receipt is unclear, keep the draft available. Explain what remains unconfirmed. Do not retry an uncertain write.
