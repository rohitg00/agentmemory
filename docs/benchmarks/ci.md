# Retrieval benchmarks in CI

Open **Actions → Retrieval benchmarks → Summary** for a chart and paired gains and losses. The artifact includes an SVG, per-question scores, source IDs, dataset hashes and the two commit IDs. It expires after 30 days. No model credentials, private memory or self-hosted runners are needed.

The [workflow](../../.github/workflows/retrieval-benchmarks.yml) tests a proposed merge when it changes retrieval code, benchmark inputs, dependencies or the workflow itself. Published releases and manual runs always run the full comparison. Use **Actions → Retrieval benchmarks → Run workflow** to check a branch outside those paths.

On pull requests the baseline is the exact base commit. Release and manual comparisons use the highest stable `vX.Y.Z` tag reachable from the checkout’s first parent. This excludes the current release and tags introduced only by a proposed branch. The candidate harness loads both revisions’ source with one dependency installation.

## Release decision

Keep the release on hold until the candidate ranks first in **all eight** results in the [published comparison](https://supermemory.ai/research/). Check each row against the strongest documented peer result, including newer reports such as [Mem0's updated evaluation](https://mem0.ai/blog/the-token-efficient-memory-algorithm-now-has-temporal-reasoning). A tie, missing score or incompatible evaluation leaves that row open.

| Benchmark | Evidence needed for first place |
| --- | --- |
| LongMemEval-S | Judged answer accuracy on all 500 questions, including abstentions |
| LoCoMo | Judged answer accuracy across the same four question categories |
| ATM-Bench | Combined score for list, numeric and open-ended answers |
| DolphinBench | Task pass rate on all 600 tasks |
| BEAM 100K, 500K, 1M and 10M | Four separate event coverage scores with matching rubrics and question exclusions |

For each result, record the candidate commit, dataset revision, evaluation settings, reader, judge, context budget, per-question receipts and dated competitor source. Verify the scoring rules and compared question IDs before assigning a rank. For example, a [run flagged as non-comparable](../../website/public/longmemeval-answers.json) needs a matched evaluation before it can establish a win.

This is a manual release decision. Passing the retrieval and performance checks below, leading a local passage comparison or running a simulated reader cannot establish an end-to-end ranking. Keep the latency, CPU and memory checks in place when improving scores.

## What the bars mean

A hit requires **every gold source in the top five**. Each query sees only its own corpus. SQLite FTS5 runs alongside both revisions using the same texts, Porter stemming, an OR query and row ID to break rank ties.

| Workload | Cases | Retrieval path |
| --- | ---: | --- |
| Coding Agent Life | 15 | BM25 on the bundled sessions |
| LoCoMo | 1,534 | BM25 on whole sessions. The 281 multi-hop questions are a subset. Six non-adversarial questions lack complete session references. |
| HotpotQA | 200 | The registered `mem::search` handler on saved memories with project and agent filtering. Each supplied article is a single memory with its original title. |
| LongMemEval-S | 470 | BM25 on whole sessions. Every CI comparison runs all 500 questions. The chart excludes 30 without reference sessions and shows coverage by question type. |

HotpotQA uses zero-based distractor validation rows 6000 through 6199 in [this revision](https://huggingface.co/datasets/hotpotqa/hotpot_qa/tree/1908d6afbbead072334abe2965f91bd2709910ab/distractor). Source IDs are hashed and sorted before indexing. A fresh in-memory state fixture serves each question. The measurement excludes HTTP, iii transport, vectors, graph expansion and model reranking. Finding the right articles does not establish sentence coverage or answer accuracy.

## Pull request checks

The workflow fails if a gold source retrieved by the base disappears from the first five distinct results for any question in these four workloads. A new gain cannot offset a lost source, even on a question where both builds found only partial evidence. Review the affected question IDs in `lostSources` in each workload’s `paired.json`. The job uploads the comparisons even when this check fails.

The LongMemEval-S table reports sample sizes and exact two-sided McNemar tests for complete evidence, with Bonferroni correction across scored categories. These scores describe retrieval only. Statistical significance does not decide the check. Passage losses also fail the check at each token cutoff, including cited JSON.

A separate in-memory fixture exercises smart search, project and agent isolation, context injection and skill ranking after a procedural consolidation pass with a fixed provider response.

## LongMemEval-S reader inputs

Full runs also prepare 500 prompts locally. Each question gets one BM25 search over its own history, up to 30 distinct sessions and a maximum of 5,012 `o200k_base` tokens for the complete user message, including the instructions, dates and question. The two selectors use the same tokenizer, source texts, excerpt boundaries, labels and 60-excerpt limit.

* **Session order** fills the budget from the highest-ranked sessions first.
* **Compact** scores excerpts by query terms, speaker, adjacent evidence and session rank. It discounts repeated matches within a session. Version 2 gives an opening user message 20% more weight if it fits in one excerpt. For follow-ups about a previous reply, it keeps the original exchange in session order. Both selectors present the selected excerpts chronologically.

The [published answer run](../../website/public/longmemeval-answers.json) used `compact-v1`. Report coverage for `compact-v2` separately until a new reader and judge run measures answer accuracy.

The [loader](../../eval/runner/load.ts) keeps `has_answer` labels separate from the indexed sessions. **Complete** means the prompt contains every part of every marked turn for a question. The pinned data has 886 marked turns across 470 answerable questions. Some reference sessions lack turn labels. A reader can still answer incorrectly or lack a required fact. The other 30 questions test abstention in a judged run.

CI rejects over-budget or missing prompts, missing categories and losses against the [per-category coverage floors](../../scripts/benchmark-charts.ts) or the session-order control. These public questions informed the selector. Treat the results as regression checks. The `compact/` artifact includes the manifest, per-question receipts and distributions for prompt size, retrieval and packing times, process CPU and peak RSS. Peak RSS includes the whole evaluation process and dataset. The tokenizer and prompt selector run only in evaluation.

The comparison saves source, passage, citation and isolation results before it starts prompt preparation. The worker has up to 10 minutes. In CI it must also finish by minute 35 of the 40-minute job so the runner has time to upload the results. If the deadline has passed, preparation fails without starting a worker. A failed or timed-out preparation leaves the retrieval report available and prevents a website snapshot.

Run preparation alone without API credentials.

```sh
npm run eval:longmemeval:qa -- --adapter bm25 --k 30 --context-tokens 5012 --prepare-only --out eval/reports/prepare
```

For a **paid** run, set `READER_API_KEY` for Anthropic and `OPENAI_API_KEY` for the judge in the environment. This one-question check verifies provider access. It cannot establish how many concurrent requests the providers can sustain. The `--offline` option only disables dataset downloads.

```sh
READER_BASE_URL=https://api.anthropic.com/v1 OPENAI_BASE_URL=https://api.openai.com/v1 \
  npm run eval:longmemeval:qa -- --adapter bm25 --k 30 --context-tokens 5012 \
  --reader-model claude-sonnet-5-5 --judge-model gpt-4o-2024-08-06 \
  --limit 1 --concurrency 1 --out eval/reports/compact-qa-check
```

For all 500 questions, remove `--limit 1` and choose a new output directory. Compact QA processes one question at a time by default. Set `--concurrency` explicitly to overlap questions if both providers can handle the load. Batch mode keeps its default of four.

The judged summary includes accuracy by question type, provider token usage and separate reader and judge timings. Check the response models, dataset digest, failed calls and prompt receipts before citing a score. The model choices follow [Supermemory's published LongMemEval-S run](https://supermemory.ai/research/runs/longmemeval/). Its 5,012 tokens are an average. AgentMemory uses a hard ceiling, its own reader prompt and local BM25. These protocols differ.

## Search speed, CPU and memory

`performance.svg` and the Actions summary compare the same seeded workloads in six pairs of fresh Node processes. The order reverses each round. Each number is the median of six measurements. Download `performance.json` for individual samples, runner details and limits.

If a timing worker fails or returns an invalid sample, the workflow still runs the isolation and retrieval checks. The summary marks the measurement as failed. The job keeps the retrieval evidence, exits unsuccessfully and omits the performance files and website snapshot.

* Keyword search returns five hits from 10,000 observations for short queries and natural-language questions.
* Exact vector search returns 20 hits from 2,048 vectors of 3,072 dimensions. Both workloads exclude network, model and daemon time.
* Each process times 448 keyword searches and 200 vector searches after warmup. The worker records the sample size and CI rejects fewer than 200 timings per workload, so at least ten samples lie above the nearest-rank p95 position.
* Search latency is wall time after warmup. CPU counts user and system time. Write CPU measures index insertion per 1,000 records, excluding input generation. Retained memory is the increase in heap and array buffer bytes after garbage collection. It excludes the initial runtime footprint and does not measure peak RSS.

Each pull request metric fails independently if its increase exceeds **both** tolerances. The absolute floor limits noise on short operations. Smaller changes remain visible. Release and manual runs show the same limits for comparison with the older tag.

| Metric | Relative increase | Absolute increase |
| --- | ---: | ---: |
| Search p50 | 20% | 0.12 ms |
| Search p95 | 35% | 0.30 ms |
| CPU per query | 20% | 0.12 ms |
| Retained memory | 8% | 0.75 MiB |
| Write CPU per 1,000 | 25% | 3 ms |

## Matched passage comparison

Both AgentMemory revisions run on the same two passage sets. The chart sorts the measured and archived counts for each cutoff. Each public dataset, transformed workload and peer score set has a pinned digest. The same queries and source texts go to both builds. Reference text stays with the scorer.

| Passage set | Queries | Path |
| --- | ---: | --- |
| HotpotQA | 200 | Distractor rows 0 through 199. Saved-memory search over passages of up to 900 UTF-16 code units with sentence boundaries where possible. |
| LoCoMo | 1,531 | One workspace evidence index per conversation. Each session supplies its original messages, roles, timestamps and image captions. Three extra questions lack complete turn references even though their sessions are known. |

A hit requires all annotated text after whitespace normalization. For the first five results, the scorer joins five complete passages. For token budgets, it joins up to 100 passages in retrieval order with a newline and takes the prefix. The counter uses the [pinned Qwen3 tokenizer](https://huggingface.co/Qwen/Qwen3-0.6B/tree/c1899de289a04d12100db370d81485cdf75e47ca) without special tokens. A 200-token prefix compares the builds only.

The **Cited JSON** panel applies the same candidate packer to both HotpotQA rankings. Each gets five sources and 200 tokens for the serialized JSON, including source IDs, offsets and punctuation. Every quote must match its source at its offset. Each required sentence must occur in a quote. This controls for packing differences. Earlier releases did not have this output format. The model's instructions and question are outside this budget.

[Local peer measurements](../../website/public/comparison-runs.json) are dated, archived counts. Mem0 used local Qdrant with inference disabled. Supermemory Local 0.0.9 used chunk search and BGE-small with query rewriting and reranking off. Hindsight used chunks without fact extraction or a cross-encoder. CI does not contact these products. The artifact keeps their full settings, the older AgentMemory bars in `history.svg` and the paired outcomes in `passages.json`. Both passage sets informed development. Small leads can change across samples, especially for LoCoMo where questions share ten conversations. See the [benchmark guide](README.md) for the wider suite.

## Replay

Use Node 24, Git with full history and stable tags, and tar. Run from the repository root after installing dependencies. The public datasets download on first use and are SHA-256 checked. Choose a new output directory for every run.

```sh
node --import tsx scripts/benchmark-ci.ts --base origin/main --full --out eval/reports/pr-check
node --import tsx scripts/benchmark-ci.ts --full --out eval/reports/release-check
```

Use `--base origin/main` without `--full` for a 50-question LongMemEval-S smoke sample. Omit both flags to skip LongMemEval-S and its dataset download.

Inspect `paired.json` under each workload for gains, regressions and misses. Invalid receipts or incomplete runs fail the workflow.

To refresh the website, run the full comparison from a clean checkout and copy the resulting `retrieval-report.json` into `website/public/`. Review the measured revisions and results before committing. The page is a dated snapshot. The workflow never publishes it automatically.
