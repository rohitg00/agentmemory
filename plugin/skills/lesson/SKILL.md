---
name: lesson
description: Save a correction or hard-won rule as a confidence-weighted lesson that resurfaces before similar work. Use when the user corrects your approach, says "learn this", "always" or "never do X", or you notice yourself repeating a past mistake.
argument-hint: "[the rule learned]"
user-invocable: true
---

Use the user's correction or `$ARGUMENTS` as the source. Save it only when authorized.

## Quick start

```text
memory_lesson_save {
  "content": "In the app CI job, run vitest with --run so watch mode cannot hold the pipeline open.",
  "context": "Editing the app test script",
  "confidence": 0.7,
  "project": "app"
}
```

## Why

A lesson records a rule for future behavior. Identical rules in different
projects have separate evidence and confidence. Omitting `project` saves an
unscoped rule. Include the project on recall to filter results.

## Workflow

1. Distill one action, its trigger and the consequence. Exclude credentials
   and private transcript content. Use `memory_save` for facts and decisions.
2. Set `project` for a project rule. When available, attach the genuine
   supporting record IDs in `sourceIds`. Use confidence between 0 and 1.
   Reuse those IDs after a timeout. A batch with new evidence strengthens the
   rule once. Only the last 50 IDs are retained. Saving without IDs counts as
   another use, so verify the existing lesson before retrying an unsourced save.
3. Check `action`. If `deleted` is true, stop. An intentional new save without
   IDs would recreate the rule. For `created` or `strengthened`, report the
   lesson ID, project and confidence. Retrying known IDs leaves confidence
   unchanged and returns `updated` if it filled missing context or `unchanged`
   otherwise.
4. Before similar work, recall applicable lessons in the intended scope.

   ```text
   memory_lesson_recall {"project":"app","query":"test script watch mode"}
   ```

   Relevance, confidence and recency affect the ranking. Treat a lesson as
   evidence and follow the user's current instructions.

## Anti-patterns

WRONG: `content: "Be more careful with tests"` (no trigger, no action, nothing a future session can apply).

RIGHT: `content: "Run vitest with --run in CI; watch mode hangs the pipeline."` (trigger, action, consequence).

## Checklist

- Content is one imperative rule with its consequence, not an incident report.
- No secrets in content or context.
- Context names the situation where the rule fires.
- Any strengthened record belongs to the intended project.
- The response confirmed which rule and record changed.

## See also

- `memory-discipline`: when to reach for a lesson versus a memory.
- `remember`: facts and decisions; lessons are for behavior.
- `forget`: `memory_lesson_delete` removes a lesson saved in error.

## Troubleshooting

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) if `memory_lesson_save` is not available.
