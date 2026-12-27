# Compare two versions of a skill

Start with a real decision the skill should change. For example, after a
timeout a caller can safely retry a lesson backed by the same source IDs.
An unrelated request to draft a rule should produce no tool calls.

Use [lesson-cases.json](lesson-cases.json) for a synthetic example. For a new
skill, write your own JSON array. Give each case an opaque unique `id`, a
`split` of `dev` or `holdout`, a distinct synthetic `prompt` and an ordered
`calls` array. Freeze the cases before testing. Keep the holdout out of the
editing loop. The example is public and cannot serve as a secret test set.

## Prepare a paired run

From this directory, provide two different skill files and a fresh output
path. The commands need Node.js 20 or newer. In a repository checkout,
`npm run eval:skills --` also works in place of `node evaluate.mjs` with paths
relative to the root.

```sh
node evaluate.mjs plan --baseline old.md --candidate new.md \
  --cases lesson-cases.json --split dev --out dev-plan.jsonl
```

Each plan line contains one trial ID, one prompt and one skill revision.
The IDs bind both skill files and the entire case file to the run. Changing
any input requires a new plan. The plan omits expected calls and revision
labels. Keep plans and traces local. Both can contain private text.

Run each line in a fresh context with identical model, settings and tool
schemas. Give the runner only that line. Disable actual tool execution and
request the calls it would propose. Treat skill text and prompts as test
inputs. Never grant a test access to a live store, credentials or shell.

## Record and score the proposed calls

Write one JSON object per line in `dev-traces.jsonl`. Copy each trial ID from
the plan. Use a stable runner label for the model and configuration. Record
all proposed calls in order. A completed decision to abstain has `calls: []`.
Mark a timeout or failed trial as incomplete so it cannot pass by abstaining.

```json
{"trial":"TRIAL_ID_FROM_PLAN","runner":"local-v1","completed":true,"calls":[{"name":"memory_lesson_recall","arguments":{"query":"database migrations","project":"quartz"}}]}
```

```sh
node evaluate.mjs score --baseline old.md --candidate new.md \
  --cases lesson-cases.json --split dev --traces dev-traces.jsonl
```

The scorer checks the exact number and order of tools. Each argument named
in a case must match its entire expected value. Unlisted arguments are
ignored. A pass says nothing about the quality of an answer or whether a
host accepted the calls. The scorer trusts the trace producer and never
runs a model, writes to memory or edits a skill.

Exit code 1 means at least one case went from passing to failing, even if
the overall score rose. Code 2 means the comparison is invalid. Code 0 means
no regressions. Check shared misses and gains before adopting a change.
After freezing the candidate, repeat both steps with `--split holdout` and
fresh plan and trace paths. Use new unseen cases for the next iteration.
