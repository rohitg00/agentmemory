# Persistent AgentMemory

Ask **Help me get started with AgentMemory. Check my connection first and ask before changing anything.** The getting-started skill helps you choose a path for your client and verify your first recall. You can also use the handoff and resume skills right away without a server.

## Try it in two chats

1. In a conversation where you made a decision, ask **Make a handoff for the next person working on this project.** Review the draft and copy it.
2. In a new chat, paste the note and ask **Resume from this handoff. What did we decide, and what should I check first?**

For example, a handoff about a slow checkout might say that the team kept the retry limit at two, the staging test passed, and production latency still needs a check. The next chat can tell you which result you already have and which one you still need.

## Connect your first project

Follow [Your first handoff](https://www.agent-memory.dev/docs/quickstart) to start a personal server and connect your client. Save a harmless test decision, then ask about it in a fresh session in the same project. Compare the returned ID with the ID from the save. A local fallback receipt only confirms a local write.

For automatic capture, see the [Claude Code setup guide](https://www.agent-memory.dev/docs/integrations/claude-code). Choose one connection method and review what the hooks record before enabling them. A successful manual save does not verify capture.

## What gets saved

This plugin includes no server, background capture, hooks or scripts. A draft stays in the conversation unless you copy it or explicitly save it.

A connection check reads server status or diagnostics. Saving sends the text and project you approve. A lookup sends your query, project and any requested agent ID. Claude can request matching records by ID to verify a result.

Your AgentMemory server keeps saved notes until you delete them or they expire. Its storage and provider settings determine where the data goes. If only local fallback storage is available, Claude reports that limitation. See the [privacy policy](https://www.agent-memory.dev/privacy) for storage options and deletion instructions.
