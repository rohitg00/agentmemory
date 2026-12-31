# Persistent AgentMemory

Pick up a project in a new conversation without pasting the entire chat. Copy a short handoff with the decision, the evidence behind it and the next step. To save and recall it across chats, use an existing AgentMemory connection.

## Try it in two chats

1. In a conversation where you made a decision, ask **Make a handoff for the next person working on this project.** Review the draft and copy it.
2. In a new chat, paste the note and ask **Resume from this handoff. What did we decide, and what should I check first?**

For example, a handoff about a slow checkout might say that the team kept the retry limit at two, the staging test passed, and production latency still needs a check. The next chat can tell you which result you already have and which one you still need.

## What gets saved

The two skills work with text you provide. This plugin includes no server, background capture, hooks or scripts. A draft stays in the conversation unless you copy it or explicitly save it.

If you already have an AgentMemory connection, you can ask to save a reviewed note or look up a previous decision. Saving sends the approved text and project to that connection. Searching sends the query and project. The server's storage and provider settings apply. You can always use the copy and paste workflow without a connection.
