# Persistent AgentMemory

By [Rohit Ghumare](https://github.com/rohitg00) · [AgentMemory](https://www.agent-memory.dev) · [Support](https://github.com/rohitg00/agentmemory/issues) · [Apache 2.0](https://github.com/rohitg00/agentmemory/blob/main/LICENSE)

Keep the reason behind a decision when you move between chats. Every skill works with the conversation or notes you provide. You can try this without a connected account.

## Try it in two chats

1. **First chat**. We switched invoices to cursor pagination because new invoices made rows repeat. The staging test passed. Production still needs a check. Make a handoff for the next engineer.
2. **New chat**. Paste the handoff and ask **Where did we leave off? What should I verify first?**

The new chat should explain why the team switched, cite the staging result and leave production unverified. Copying the note carries the context across chats.

## What to ask

| Skill | Try this |
| --- | --- |
| `getting-started` | Walk me through my first handoff between chats. |
| `remember` | Turn our pagination decision and its reason into one reusable note. |
| `recall` | Why did we switch to cursors? Show the note that explains it. |
| `lesson` | Turn that duplicate invoice bug into a rule for testing new lists. |
| `commit-context` | Which decision explains this diff? What evidence is missing? |
| `recap` | Compare these daily notes. What changed this week and what's still open? |
| `redact` | Make this handoff safe for a public issue. Tell me what you removed. |
| `handoff` | Brief the next engineer on the decision, the test and the next step. |
| `resume` | Pick up from this handoff and suggest the first check. |

## Check an existing AgentMemory connection

If personal AgentMemory tools are already available, ask **Check my AgentMemory connection without saving anything.** After a successful check, ask Claude to save a harmless test decision to a project you choose. Review the destination, scope and exact text first. Keep the returned record ID.

In a fresh chat with the same connection, ask for the decision by topic and project without giving the answer or ID. Compare the answer and ID with your receipt. A local fallback receipt confirms only a local write.

## What gets saved

This plugin provides instructions only. It includes no server, background capture, hooks or scripts. A draft stays in the conversation unless you copy it or explicitly save it. Redacting a draft leaves the original intact.

An optional connection check reads status or diagnostic counts. Requested lookups send the project and relevant search terms, record IDs or session filters. Saves send the approved note or rule and its scope. Personal notes can be scoped to an agent. Lessons apply across agents within a project.

Your AgentMemory server's storage and provider settings determine where records go. See the [privacy policy](https://www.agent-memory.dev/privacy) for retention and deletion.
