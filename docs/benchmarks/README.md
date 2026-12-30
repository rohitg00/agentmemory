# AgentMemory benchmarks

Start with the [results in the README](../../README.md#benchmarks) or [explore all benchmarks](https://www.agent-memory.dev/benchmarks#all-benchmarks). Each result belongs to a particular build and configuration. Use the same dataset, reader, judge and context limit when comparing answer quality.

- **Answers:** the [LongMemEval-S report](../../website/public/longmemeval-answers.json) includes abstentions. The [grading report](../../website/public/benchmark-grades.json) records LoCoMo answer accuracy, BEAM rubric scores and other task results. A score from one reader does not transfer to a newer reader.
- **Retrieval:** the [local runs](../../website/public/benchmark-runs.json) measure how often search finds the required sources. The [build comparison](../../website/public/retrieval-report.json) also covers search speed, CPU and memory.
- **Reader inputs:** [prompt preparation](ci.md#reader-inputs) checks which evidence fits in the context window. It does not tell you whether the model answered correctly.

After updating a report, run `npm run docs:sync` to refresh the README table and `npm run docs:check` to check for drift. Both commands use the checked-in reports without calling a model.

## Multi-hop evidence in 200 tokens

On 450 HotpotQA questions, the revised selector fit all supporting sentences into 200 tokens for **369 questions (82.0%)**. GPT-6.3 Astra matched the reference answer on 278 questions and Claude Fable 5.2 on 292. [Explore the results](https://www.agent-memory.dev/benchmarks#multi-hop) or [check the methods, comparison questions and regressions](2026-12-14-multi-hop-evidence.md). This passage experiment runs separately from the eight workspace suites below.

## Run without model keys

Use Node.js 22, Git, curl and Python 3.12 available as `python3` with `venv` on Linux or macOS. Run from the repository root. Start with the small fixture, then use the workspace suite to exercise the built server.

```sh
npm install --legacy-peer-deps
npm run eval:check
npm run eval:atmbench:smoke
npm run eval:workspace:smoke
```

The last command builds the CLI, starts isolated local instances and uses `workspace-session` by default. Allow loopback connections. First use can download the pinned engine, public data, upstream scorers and Python dependencies. It never submits a result. A missing dependency or a failed check can leave a partial report.

Look in the new `eval/reports/workspace-*/checks.json`. Expect **seven** passing entries for eight suites. The `qa` entry covers both LongMemEval-S and LoCoMo. Check individual reports in the same directory for failures. Mock answers and grades verify the pipeline only.

## Choose a workload

The commands below need no paid API. Run them after setup. The last column describes the [explorer data](../../website/public/benchmark-runs.json), which identifies the builds, methods and denominators for each chart. Smoke tests use smaller fixtures and do not reproduce the published scores.

| Suite | Local starting point | What the explorer measured |
| --- | --- | --- |
| ATM-Bench | `npm run eval:atmbench` | Mean fraction of required archive items retrieved in the top ten. A single hit can still miss most of the evidence. |
| LongMemEval-S | `npm run eval:qa:smoke` | Complete session coverage at five results for 470 answerable questions out of 500. |
| LoCoMo | `npm run eval:qa:smoke` | Complete session coverage at ten results for 1,534 questions with labeled sources. |
| DolphinBench | `npm run eval:dolphinbench -- --retrieval-only --adapter workspace-session` | Coverage of individual facts and complete evidence sets across 600 tasks. These runs do not execute actions. |
| PersonaMem | `npm run eval:personamem:smoke` | Multiple-choice accuracy at 32K, 128K and 1M tokens. Failed replies count as misses. |
| BEAM | `npm run eval:beam -- --smoke` | Prompt preparation across four history sizes. See the [grading report](../../website/public/benchmark-grades.json) for separately scored answers. |
| MemoryAgentBench | `npm run eval:memoryagentbench:smoke` | Separate classification, next-event, fact and recommendation scores across 17 of the 22 sources. |
| EnterpriseRAG-Bench | `npm run eval:enterpriseragbench:smoke` | Mean document recall at ten results for 470 labeled queries over the full 511,958-document corpus. |

For the real LongMemEval-S retrieval workload, [download and verify the data](../../eval/README.md#longmemeval) and pass `--data` to `npm run eval:longmemeval`. For local hybrid search, cache the model with `npm run eval:atmbench -- --local-hybrid` before selecting `--adapter workspace-hybrid-session`. See the [runner guide](../../eval/README.md) for scoring, reader and judge requirements, and output formats. Full answer and action commands can incur charges.

## Why the comparisons differ

The [December 15 comparison](2026-12-15-retrieval.md) tested the 0.9.37 candidate against [archived local runs](../../website/public/comparison-runs.json). It checks whether all required **text** fits into 400 tokens, 1,200 tokens or five results. The LoCoMo comparison resolves individual turns. It uses 1,531 questions because three more have identifiable sessions but lack usable turn references. The separate HotpotQA sample uses the first 200 distractor validation questions and searches only their supplied articles. Neither comparison generated answers.

The [measurement guide](../../benchmark/COMPARISON.md) shows where the ordering changes. The [overlap counts](../../website/public/locomo-overlap-2026-12-12.json) let you check the LoCoMo totals. The [website instructions](../../website/README.md#cross-tool-comparisons) explain how to aggregate existing archives. Running the eight-suite smoke test does not regenerate the cross-tool archives.

## More checks and reports

- [Local memory, team and worker checks](../../eval/README.md#run-locally) exercise isolation, restarts and handoffs. [Add and Search](../../eval/contract.md) exposes a temporary HTTP service for paired experiments.
- [Capture costs and recovery](../../benchmark/README.md) measure the built CLI, storage and hooks.
- [October retrieval results](2026-10-28-retrieval-evaluation.md), [October baseline](2026-10-09-evaluation-baseline.md) and [May coding fixture](2026-05-20-coding-agent-life-v1.md) describe their own checked-out versions.
- [Report template](TEMPLATE.md) records the exact command, selection rules, failed cases and evidence for a new measurement.
