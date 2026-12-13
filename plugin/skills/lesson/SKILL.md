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

A lesson records a rule for future behavior. Saving identical normalized
content strengthens an existing lesson, including when a different project
was passed. Include the actual project context in the rule when it affects
what to do. Never assume another save moved a lesson to a new project.

## Workflow

1. Distill one action, its trigger and the consequence. Exclude credentials
   and private transcript content. Use `memory_save` for facts and decisions.
2. Set `project` for a project rule. When available, attach the genuine
   supporting record IDs in `sourceIds`. Use confidence between 0 and 1.
3. Check the response. Report `action` as `created` or `strengthened` and
   confirm the actual `lesson.id`, `lesson.project` and `lesson.confidence`.
   Verify the existing lesson before repeating a save after a timeout.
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
