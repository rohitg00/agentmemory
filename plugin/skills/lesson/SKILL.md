---
name: lesson
description: Turn a correction into a reusable project rule and optionally save it to AgentMemory.
disable-model-invocation: true
---

Write one rule with a trigger, an action and a reason. For example, when
retrying a payment after a timeout, reuse the original idempotency key so a
second charge cannot be created. Preserve exceptions from the correction.

Return the draft unless the user explicitly requests saving it to an identified
project and an authorized AgentMemory connection offers `memory_lesson_save`.
Exclude private dialogue. Pass the rule as `content` with `project` and the
condition as `context`. Use only genuine evidence IDs in `sourceIds`.

Report the returned action, lesson ID and confidence when available. Respect
a deleted result. If the tool times out or reports local fallback, say that
persistence is unverified. Check with `memory_lesson_recall` in that project
before retrying. An unsourced repeat can raise confidence.
