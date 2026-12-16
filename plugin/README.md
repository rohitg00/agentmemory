# AgentMemory

Pick up a change in a new session without retelling the whole debugging story.
Start with `/agentmemory:handoff` and a task, such as finishing a retry fix.
Claude can turn the conversation into a short note covering the last verified
result, the decision behind it and the next check. Paste the note into another
agent to continue.

## Try it in this conversation

- `/agentmemory:recap` Summarize what we tested today. Separate passing tests from guesses.
- `/agentmemory:lesson` Draft a rule for when to retry a failed payment.
- `/agentmemory:handoff` Prepare a handoff for the agent taking over checkout.

## Use saved project history

If you already connected AgentMemory, use `/agentmemory:recall` to find an
earlier decision, `/agentmemory:commit-context` to trace a change to its session,
or `/agentmemory:remember` to save a fact in the project you name.
Use `/agentmemory:agentmemory-workspaces` to check a shared decision against its
source. Confirm the team before sharing anything.

## What happens to your data

This edition contains instructions you invoke by name. It installs no server,
runs no scripts and captures no activity in the background. It does not set up
a connection or read credentials. The skills can use tools you have already
connected and authorized. Those tools receive the relevant search terms,
project identifiers or text you choose to save. Deletion requires confirmation
of the individual records.

Without a connection, Claude can work with the conversation and excerpts you
provide. Drafts stay in the conversation. They do not become persistent records
in AgentMemory.

[Project](https://github.com/rohitg00/agentmemory) · [Privacy](https://www.agent-memory.dev/privacy) · [Support](https://github.com/rohitg00/agentmemory/issues)

Licensed under Apache-2.0.
