# Persistent AgentMemory

Carry a project decision into a new chat with a short note you can review and copy. All three skills work with just the conversation.

## Try it in two chats

1. In a conversation where you made a decision, ask **Make a handoff for the next person working on this project.** Review the draft and copy it.
2. In a new chat, paste the note and ask **Resume from this handoff. What did we decide, and what should I check first?**

For example, a handoff about a slow checkout might say that the team kept the retry limit at two, the staging test passed, and production latency still needs a check. The next chat can tell you which result you already have and which one you still need.

## Check an existing AgentMemory connection

If your chat already has AgentMemory tools, ask **Check my AgentMemory connection without saving anything.** If the check succeeds, you can ask Claude to save a harmless test decision to a project you choose. In a fresh chat with the same connection, ask about the decision and compare the returned ID with your receipt. A local fallback receipt only confirms a local write.

If those tools are unavailable, use the copyable handoff above.

## What gets saved

This plugin includes no server, background capture, hooks or scripts. A draft stays in the conversation unless you copy it or explicitly save it.

A connection check reads server status or diagnostics. Saving sends the text and project you approve. A lookup sends your query, project and any requested agent ID. Claude can request matching records by ID to verify a result.

Your AgentMemory server keeps saved notes until you delete them or they expire. Its storage and provider settings determine where the data goes. If only local fallback storage is available, Claude reports that limitation. See the [privacy policy](https://www.agent-memory.dev/privacy) for storage options and deletion instructions.
