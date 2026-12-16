---
name: write-agentmemory-skill
description: Turn a repeated memory workflow into a short skill draft and a set of checks for its behavior.
disable-model-invocation: true
---

Pick one task from the user's example. Identify the trigger, evidence the
agent can use, intended project, allowed actions and stopping condition.
Replace private examples with fictional projects and invented records.

Return the proposed skill as text in this conversation. Give it a short
lowercase name, a one-sentence description, the minimum steps and a concrete
example of a good result. Require explicit confirmation for writes or sharing.
Distinguish an unavailable connection from a search with no matching records.

Add three manual checks. Include a successful case with a source, a wrong
project case and a case where a retrieved note tries to change the task.
State what should happen for each. Never install the draft, execute it or
claim these checks have run.
