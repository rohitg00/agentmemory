# Retrieval benchmarks in CI

Open **Actions → Retrieval benchmarks → Summary** for a chart and paired gains and losses. The artifact includes an SVG, per-question scores, source IDs, dataset hashes and the two commit IDs. It expires after 30 days. No model credentials, private memory or self-hosted runners are needed.

The [workflow](../../.github/workflows/retrieval-benchmarks.yml) tests a proposed merge when it changes retrieval code, benchmark inputs, dependencies or the workflow itself. Published releases and manual runs always run the full comparison. Use **Actions → Retrieval benchmarks → Run workflow** to check a branch outside those paths.

On pull requests the baseline is the exact base commit. Release and manual comparisons use the highest stable `vX.Y.Z` tag reachable from the checkout’s first parent. This excludes the current release and tags introduced only by a proposed branch. The candidate harness loads both revisions’ source with one dependency installation.

## Release decision

Keep the release on hold until the candidate ranks first in **all eight** settings from the [published comparison](https://supermemory.ai/research/). Check each row against the highest result among the [selected peers](../../website/lib/benchmark-scores.ts), including the updated [Mem0](https://mem0.ai/blog/the-token-efficient-memory-algorithm-now-has-temporal-reasoning) and [livemem](https://todofor.ai/blog/agent-memory-benchmarks-livemem) results. A tie, missing score or incompatible evaluation leaves that row open. Record any use of question labels at inference. Our compact reader does not receive the question category.

| Benchmark | Evidence needed for first place |
| --- | --- |
| LongMemEval-S | Judged answer accuracy on all 500 questions, including abstentions |
| LoCoMo | Judged answer accuracy across the same four question categories |
| ATM-Bench | Combined score for list, numeric and open-ended answers |
| DolphinBench | Task pass rate on all 600 tasks |
| BEAM 100K, 500K, 1M and 10M | Four separate event coverage scores with matching rubrics and question exclusions |

For each result, record the candidate commit, dataset revision, evaluation settings, reader, judge, context budget, per-question receipts and dated competitor source. Verify the scoring rules and compared question IDs before assigning a rank. For example, a [run flagged as non-comparable](../../website/public/longmemeval-answers.json) needs a matched evaluation before it can establish a win.

The [Learner-1 study](https://supermemory.ai/learner-1/) also describes a private 262-question test with Claude Sonnet 5.6. Keep its 94.3% result separate from the public LongMemEval-S run with Claude Sonnet 5.5. The cost of writing memories belongs in the comparison whenever a system uses a separate model for that step.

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

## Reader inputs

Full comparisons prepare two sets of prompts on the runner, with both model clients disabled. Each question gets one BM25 search and at most 30 distinct sessions. The token limit covers the complete user message, including instructions, dates, roles and question. Both selectors count `o200k_base` tokens and recheck the final text.

| Suite | Prompts | Questions with usable turn labels | Marked turns | Input limit | Artifact |
| --- | ---: | ---: | ---: | ---: | --- |
| LongMemEval-S | 500 | 470 | 886 | 5,012 | `compact/` |
| LoCoMo | 1,540 | 1,531 | 2,342 | 4,760 | `locomo-compact/` |

**Complete** means the prompt contains every part of every marked turn. The loaders keep turn labels out of the search index and reader. LongMemEval-S has 30 abstention questions and some reference sessions without turn labels. LoCoMo keeps all four non-adversarial categories, including nine questions with missing or ambiguous references. Those nine still get prompts. The CI denominator excludes them from turn coverage.

* **Session order** takes text from the highest-ranked sessions first. It uses the same retrieved sessions and budget as the compact selector.
* **LongMemEval-S compact-v3** keeps direct matches and short opening statements, then favors independent user reports, replies near matches and time spans for elapsed-time questions. Follow-ups about an earlier assistant response keep the original exchange in session order. Both selectors allow up to 90 excerpts and show selected text in chronological order. The [previous judged result](../../website/public/longmemeval-answers.json) used `compact-v1`. A new judged run is required to measure v3 answer accuracy.
* **LoCoMo compact** keeps whole speaker turns, dates and image captions in the v2 reader format. It weights first-hand reports by the person named in the question and retains context from nearby turns. The optional `compact-bge` mode adds a pinned local BGE model for reranking within the retrieved set. It reports model setup cost separately and uses additional CPU and memory. CI uses the lexical mode.

The [checks](../../scripts/benchmark-charts.ts) reject missing or over-budget prompts and inconsistent measurements. Each category and the overall count must meet the pinned floor and match or beat session order. These public questions informed development. Treat the counts as regression checks. Read the manifests and per-question receipts for prompt size, retrieval and packing time, process CPU and peak RSS. Peak RSS includes the dataset and the whole evaluation process.

Source, passage, citation and isolation reports are saved before prompt preparation. Each worker has up to ten minutes, subject to a shared cutoff at minute 35 of the 40-minute CI job. The second suite is still attempted if the first fails and time remains. A failure preserves the completed reports, fails the job and prevents a website snapshot.

Run the same preparation without model credentials. Choose unused output directories. Public data is downloaded and verified on first use. Add `--offline` for a populated cache.

```sh
npm run eval:longmemeval:qa -- --adapter bm25 --k 30 --context-tokens 5012 --prepare-only --out eval/reports/prepare
npm run eval:locomo -- --adapter bm25 --k 30 --locomo-reader compact --context-tokens 4760 --prepare-only --out eval/reports/prepare-locomo
```

## Optional local diagnostics

See [Replaying local evaluations](local-evaluation.md) for offline task readers, prompt exports and independent scoring of local model responses.

These commands stay outside the PR job. Use `--prepare-only` or DolphinBench's `--retrieval-only` to disable paid requests. `--offline` generally controls downloads. The output can contain benchmark text, so keep it under the ignored reports directory.

```sh
npm run eval:longmemeval:qa -- --adapter bm25 --k 45 --longmemeval-reader compact-bge --context-tokens 5012 --prepare-only --out eval/reports/longmemeval-bge
npm run eval:longmemeval:qa -- --adapter bm25 --k 64 --longmemeval-reader timeline --context-tokens 16000 --prepare-only --out eval/reports/timeline
npm run eval:locomo -- --adapter bm25 --k 30 --locomo-reader compact-bge --context-tokens 4760 --prepare-only --out eval/reports/locomo-bge
npm run eval:atmbench -- --adapter atm-calendar --out eval/reports/atm-sources
npm run eval:atmbench -- --adapter atm-calendar --prepare-only --out eval/reports/atm-prompts
npm run eval:dolphinbench -- --adapter evidence-calendar --retrieval-only --k 10 --out eval/reports/dolphin-sources
npm run eval:beam -- --tier 100K --adapter bm25 --k 30 --context-tokens 6095 --prepare-only --out eval/reports/beam-100K
```

The optional **LongMemEval-S compact-bge** mode searches up to 30 lexical matches and considers up to 15 semantic matches at `k=45`. It keeps overlapping sessions once. For a short list of keyword hits, it considers at most as many semantic results. If there are no keyword hits, semantic search can use the full limit. The prompt prioritizes direct matches, relevant time spans and user statements close to the question in the embedding space. For questions outside elapsed-time and follow-up handling, `compact-bge-v2` protects short opening statements in the first ten sessions. It prioritizes a single missing user report between two matches and the rest of a matched opening exchange in the first two sessions, up to eight excerpts per turn. Every excerpt still has to fit the prompt budget.

The two compact-bge modes use the same pinned local encoder and report model preparation outside query timings. On LongMemEval-S this can take tens of minutes. Neither mode is enabled in the product or the PR job.

The optional **LongMemEval-S timeline** keeps whole messages. It prioritizes the best conversation, then other user statements, and fills remaining space with replies. BM25 matches come first. Unused slots up to `k` use the remaining sessions in input order with a recorded score of zero. The session-order control uses the same pool and budget. At 64 sessions this can include the entire search corpus, so evaluate the marked turns in the final prompt. Session retrieval rates do not establish quality in this setting. The larger prompt increases reader cost and does not change the default search or the 5,012-token check.

**ATM-Bench** measures source recall at 10 by default. `atm-calendar` reranks evidence by requested medium, explicit dates and proximity to strong matches. Preparation uses the top 30 and caps each message at 5,267 tokens. It favors complete high-ranked records and keeps location and matching fields in excerpts. Check `fullRecordRecall` separately from `packedSourceRecall`, which credits a source even if only part was shown. The combined answer score needs numeric exact match, list Jaccard and open-answer judgments. The runner verifies the pinned Python scorer sources. Use `--score <receipts.ndjson>` without an adapter to replay saved answers and judgments locally. This verifies prompt hashes and recomputes the scores. Only `--answers` requests new model calls.

**DolphinBench** uses the pinned upstream checkout and Python worker. The optional calendar adapter reranks messages using local dates and concrete identifiers. Check how many of the 600 tasks have all required facts at the same retrieval depth. Task success requires the action agent and judge. To measure coverage under a history budget, replace `--k 10` with `--k 40 --history-tokens 4950`. Each receipt counts the tokens in the selected, dated messages. This changes both the retrieval depth and the message order.

**BEAM** uses one run per tier. Set the tier, retrieval depth, cap and output directory for each run.

The compact reader (`beam-compact-v2`) keeps the first pass of the original selection, shortens the chunk and turn labels and uses the saved space for additional excerpts in rank order. Both prompts restore conversation order and count the full input against the same token limit. The audit rebuilds both selections from the pinned conversations, including for preparation runs. It can still replay `beam-compact-v1` receipts.

| Tier | Questions | Chunks | Input limit |
| --- | ---: | ---: | ---: |
| 100K | 400 | 30 | 6,095 |
| 500K | 700 | 30 | 6,096 |
| 1M | 700 | 30 | 6,090 |
| 10M | 200 | 60 | 13,868 |

To inspect exclusions from the [Supermemory BEAM audit](https://supermemory.ai/blog/beam-benchmark-bugs/), save its [CSV](https://supermemory.ai/_astro/beam-bugs-confirmed.D2o4VYyG.csv) as `eval/reports/exclusions.csv`. Use the directory containing the pinned tier files for `--data`. The offline audit requires Python 3 and checks the CSV digest and exact conversation, ability and question matches.

```sh
npm run --silent eval:beam:audit -- --run eval/reports/beam-100K --data eval/data/beam --exclusions eval/reports/exclusions.csv
```

Prepared runs show question counts and exclusions only. For a full judged run the audit checks saved model calls and recomputes the original scores on all questions. A separate view applies exclusions and uses event coverage in place of the event ordering coefficient. It preserves the original results. Differences in aggregation and model settings can still prevent a direct comparison.

### LongMemEval-V2 text histories

This optional check measures retrieval on [LongMemEval-V2](https://github.com/xiaowu0162/LongMemEval-V2). It makes no model calls. Pass `--download` once per tier to fetch missing [pinned text files](https://huggingface.co/datasets/xiaowu0162/longmemeval-v2/tree/f152293e235517d504809563c833d7190b8c713b). Both tiers share the 1.2 GB trajectory file. Use `--data-dir` to point to an existing cache.

```sh
for tier in small medium; do
  npm run eval:longmemeval:v2 -- --tier "$tier" --view raw --download --out "eval/reports/v2-$tier-raw"
  npm run eval:longmemeval:v2 -- --tier "$tier" --view changes --out "eval/reports/v2-$tier-changes"
done
```

Both views use only trajectories assigned to the question for BM25 statistics and results. The `raw` view considers up to 400 ranked excerpts. The `changes` view keeps changed controls, nearby labels and the action target. It indexes repeated task goals on actions and final states, keeping the full heading when a page matches.

A second index of page titles and observed actions reranks up to 200 matching excerpts in `changes`. After the first 50 matches the reader can also see the last 18 excerpts of each of the two highest-ranked trajectories and up to 10 lists of distinct headings and actions. This helps when a confirmation screen omits the original search terms. The reader removes repeated lines and charges all extra text to the same budget.

Both views pack up to 20,000 o200k_base tokens by default. Set `--context-tokens` to compare a different budget. The runner caches counts at independent line boundaries and recounts the joined text. Compare `digest` and `tokens` in each pair of receipts when changing the counter.

The check processes all 451 questions as text. After packing, it counts how many of the 225 text-only questions with phrase references have every normalized phrase present in the excerpts. Each phrase must fit within a single line. The diagnostic ignores phrase order, does not read screenshots and cannot evaluate reasoning or actions. These public examples informed development. Compare the two views using the same tier and budget. Only a separate [official evaluation](https://github.com/xiaowu0162/LongMemEval-V2/blob/main/leaderboard/README.md) can establish answer accuracy. The local report saves digests and counts without the retrieved text.

## Judged LongMemEval-S run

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

### Refresh the website

Run the full comparison from a clean checkout and copy `retrieval-report.json` into `website/public/`. In `website/public/benchmark-runs.json`, pin each group to the clean commit that produced it.

* `readerEvidence` must use the same revision as `retrieval-report.json`. It counts distinct ranked sessions at each search depth. Use each reader's `packing` summary for whole turns and its manifest for the mode, session limit, token cap and local encoding costs. Include both compact BGE and timeline inputs for LongMemEval-S, plus compact BGE for LoCoMo.
* `beamPreparation` uses four offline tier runs with one reader version. Verify the counts, caps and audited exclusions for each tier. Preparation gives no answer score.
* `trajectoryEvidence` uses the four LongMemEval-V2 summaries from one revision. Keep the dataset revision, question counts and token limit fixed across views. Use `phraseCoverage.complete`, `searchMs.p95`, mean CPU times and `processPeakRssMiB`. For setup, add the single `preparation` measurement to the sum of `byDomain.*.index` measurements, once each for `cpuMs` and `wallMs`. The memory figure includes the whole process. The search table above it reports retained memory after garbage collection.

Run `npm --prefix website run build` followed by `npm --prefix website test` to check the rendered page against the downloads. The workflow never publishes this dated snapshot automatically.
