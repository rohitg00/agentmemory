# Retrieval benchmarks in CI

Open **Actions → Retrieval benchmarks → Summary** for a chart and paired gains and losses. The artifact includes an SVG, per-question scores, source IDs, dataset hashes and the two commit IDs. It expires after 30 days. No model credentials, private memory or self-hosted runners are needed.

The [workflow](../../.github/workflows/retrieval-benchmarks.yml) tests the proposed merge on each pull request and the tagged code on each published release. It uses the highest stable `vX.Y.Z` tag reachable from the checkout’s first parent. This excludes the current release and tags introduced only by a proposed branch. The candidate harness loads both revisions’ source with one dependency installation.

## What the bars mean

A hit requires **every gold source in the top five**. Each query sees only its own corpus. SQLite FTS5 runs alongside both revisions using the same texts, Porter stemming, an OR query and row ID to break rank ties.

| Workload | Cases | Retrieval path |
| --- | ---: | --- |
| Coding Agent Life | 15 | BM25 on the bundled sessions |
| LoCoMo | 1,534 | BM25 on whole sessions. The 281 multi-hop questions are a subset. Six non-adversarial questions lack complete session references. |
| HotpotQA | 200 | The registered `mem::search` handler on saved memories with project and agent filtering. Each supplied article is a single memory with its original title. |
| LongMemEval-S | 470 | BM25 on whole sessions, release and manual runs only. All 500 questions run, with 30 unanswerable cases excluded from coverage. |

HotpotQA uses zero-based distractor validation rows 6000 through 6199 in [this revision](https://huggingface.co/datasets/hotpotqa/hotpot_qa/tree/1908d6afbbead072334abe2965f91bd2709910ab/distractor). Source IDs are hashed and sorted before indexing. A fresh in-memory state fixture serves each question. The measurement excludes HTTP, iii transport, vectors, graph expansion and model reranking. Finding the right articles does not establish sentence coverage or answer accuracy.

## Matched passage comparison

A second HotpotQA run uses rows 0 through 199. It ranks passages of up to 900 UTF-16 code units, preserving sentence boundaries where possible. It measures complete supporting text within the first five passages after whitespace normalization. Before ranking, CI checks the SHA-256 of the ordered question IDs, queries, passages and reference text against the original study. It also checks the archived score identity and sample size. The candidate and preceding release each use their own saved-memory handler. Only aggregate peer scores from the dated local runs enter this chart. Their settings and versions are in the artifact. This sample informed development, so use the separate article panel as a second check.

The lower chart reproduces [archived peer measurements](../../website/public/comparison-runs.json) with their original ranking and date. That study checks whether every required passage fits within five results, 400 tokens or 1,200 tokens. It uses individual LoCoMo turns and samples the first 200 HotpotQA questions. Its results cannot establish a ranking for the new build. The [benchmark guide](README.md) describes the wider suite and model-dependent evaluations.

## Replay

Use Node 24, Git with full history and stable tags, and tar. Run from the repository root after installing dependencies. The public datasets download on first use and are SHA-256 checked. Choose a new output directory for every run.

```sh
node --import tsx scripts/benchmark-ci.ts --out eval/reports/pr-check
node --import tsx scripts/benchmark-ci.ts --full --out eval/reports/release-check
```

Inspect `paired.json` under each workload for gains, regressions and misses. Invalid receipts or incomplete runs fail the workflow. A lower score remains visible for review.
