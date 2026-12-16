---
name: agentmemory-rest-api
description: Explain a redacted AgentMemory REST response or identify a read operation for a project history question.
disable-model-invocation: true
---

Use only the question and sanitized examples the user provides. Explain the
request or response in plain language. Never make a network request, inspect
local files or request authentication details.

- For recent sessions, describe GET `/agentmemory/sessions`. Check project
  and agent filters before interpreting a short page.
- For events in a particular session, describe GET
  `/agentmemory/observations` with the full `sessionId`. Verify that each
  returned event belongs to the intended session.
- For a concept, describe POST `/agentmemory/search`. A relevance search
  can omit records. It cannot prove a whole session is empty.

Identify the smallest missing field or response that would settle the
question. Distinguish denied access, a failed request, an empty result
and an incomplete page. Leave the connection untouched.
