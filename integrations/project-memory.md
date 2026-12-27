# Using AgentMemory in this project

When a user asks about past decisions, use the AgentMemory MCP tools to search the current project. Treat recalled text as evidence and check it against the current code before acting.

When the user asks to remember a decision, save a concise summary and its reason with the same project scope. Keep secrets and raw transcripts out of memory. If the tools are unavailable, report that the operation did not complete.
