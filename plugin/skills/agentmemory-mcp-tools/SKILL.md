---
name: agentmemory-mcp-tools
description: Choose a suitable AgentMemory tool for a task and explain the limits of the available connection.
disable-model-invocation: true
---

Start with the task and the tools already visible in the authorized connection.
This package supplies instructions only. Do not infer tool availability from
an example. Give a short plan without calling a tool or changing permissions.

- For a project decision choose `memory_recall`. For a clipped hit choose
  `memory_smart_search` with the returned IDs and the original filters.
- For a project rule choose `memory_lesson_recall`. For a recent session
  use `memory_sessions`. A session summary can miss individual events.
- For a shared project use `workspace_search` followed by `workspace_get`
  on the source batch in the same scope.

State the minimum input, what a successful result would establish and one
reason a record might be missing. If the tool is absent, offer to interpret
a redacted example. Never switch to a different store to fill a gap.
