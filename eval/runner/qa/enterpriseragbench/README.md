# EnterpriseRAG-Bench for AgentMemory

[**The AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](../../../../docs/benchmarks/2026-12-15-retrieval.md) on HotpotQA and LoCoMo against archived peer runs.

[EnterpriseRAG-Bench](https://github.com/onyx-dot-app/EnterpriseRAG-Bench)
evaluates answers to 500 employee questions over 511,958 synthetic enterprise
documents. The harness uses the core questions only, not the 100 extra
metadata questions.

## Run

On Linux or macOS, use Node 22+, Git, curl, and Python 3.10+ with `venv`.
From the repository root:

```sh
npm install --legacy-peer-deps
npm run build
npm run eval:enterpriseragbench:smoke
```

The smoke imports two synthetic documents into a disposable AgentMemory
daemon, runs search, exercises the three reader passes with a stub, and
invokes the actual Onyx evaluator with a deterministic judge. It also runs
unit tests against the upstream scorer and corpus indexing. No model service is contacted and
the fixture score is **not** a benchmark result. On first use, the runner
downloads the pinned Python scorer files and creates a cached virtual
environment; it uses the local iii 0.25.1 binary or installs it if missing.
Set `AGENTMEMORY_EVAL_III` to an absolute path to use an existing pinned binary.

For workspace retrieval, append `-- --adapter workspace-session` to the smoke command. The [workspace adapter table](../../../README.md#test-workspaces-across-all-eight-benchmarks) lists the other modes. Workspace runs store each canonical document as a session and check the indexed count. The default adapter uses bulk memory import.

## Full run

First [estimate the workload](#measure-before-spending). After securing budget approval, supply `OPENAI_API_KEY` through the environment and run the following command.

```sh
npm run build
npm run eval:enterpriseragbench -- --allow-paid
```

The full command downloads the approximately 1 GB public archive on first
use, verifies it on each run, and streams documents into a fresh daemon with
a 12 GiB Node heap limit. Use a host with at least 24 GiB RAM and ample free
disk for the cache, temporary state and outputs. The large import and the
sequential reader calls can take a long time. A full paid run has not been
executed.

If judging fails after the reader has run, retry into a new output directory
with `--reader-cache <previous-output>/reader-responses.ndjson` on the paid
command. Reuse only a file from a run you trust. The runner redoes retrieval
and judging but reuses completed reader calls when the exact prompt and model
settings match. Uncached calls and judging can still incur charges.

By default, `eval/reports/enterpriseragbench-<mode>-<timestamp>/` holds the
source fingerprint and command, benchmark provenance, ranked canonical IDs,
reader checkpoint, submitted answer JSONL, and upstream results and
gold-question corrections. `--out` selects a new directory. Runs never write to
an existing AgentMemory store. Mock results have a separate filename and
must not be uploaded to the leaderboard.

## Optional 25-question sample

The separate, **non-comparable 25-question sample** reuses the retrieval
artifacts from a keyless `--estimate` run (978-document index, not the full
corpus). It selects questions proportionally by type with seed `1912`, uses
Claude Opus 4.8 to read and GPT-5.4 to judge, and takes one document vote
where the upstream evaluator may take more. The following preflight uses the estimate directory created by the first command. The estimate can download the archive. If you have already run the estimate, substitute its output path for `eval/reports/erb-cost-final` and skip the first command.

```sh
npm run eval:enterpriseragbench -- --estimate --out eval/reports/erb-cost-final
eval/data/enterpriseragbench/venv/bin/python eval/runner/qa/enterpriseragbench/sample.py \
  --cache eval/data/enterpriseragbench --retrieval eval/reports/erb-cost-final \
  --out eval/reports/erb-sample25-preflight --preflight
```

Only with explicit sample budget approval, securely provide `ANTHROPIC_API_KEY`
and `OPENAI_API_KEY`, replace `--preflight` with `--allow-paid-sample`, and
use a new output directory. The runner repeats the keyless preflight and
reserves each generation's counted input and maximum output against its
$3 OpenAI and $15 total caps. It writes provenance, the spend ledger, and
the aggregate and per-type scores (only if the sample completes).

To resume an interrupted sample before judging has begun, use the same output
directory and add `--resume`. First pass `--preflight` to check the cumulative
projection. Resume requires reader checkpoint hashes and request settings
that match the new run and a settled, non-stopped spend ledger. A stopped
ledger cannot be resumed even if judging has not begun. Older checkpoints
without this metadata cannot be reused.

## Protocol and provenance

- **Data:** [Onyx commit `d36685e273713975ee20299bbf1ab64165575b3c`](https://github.com/onyx-dot-app/EnterpriseRAG-Bench/tree/d36685e273713975ee20299bbf1ab64165575b3c),
  same source revision as HydraDB. The [archive](https://codeload.github.com/onyx-dot-app/EnterpriseRAG-Bench/tar.gz/d36685e273713975ee20299bbf1ab64165575b3c)
  SHA-256 is `bf7dc587f7ab239fddadc5a1a03f90b7a1c777a4e531f03104f40ddff5685bb2`;
  `questions.jsonl` SHA-256 is `f9524b9157cd43aae36b99333a124738804306ea6d07f332d49faa6d3d147905`.
  The harness uses Onyx's canonical title/content extraction and preserves
  the original JSON for the judge's document-correction phase.
- **Retrieval:** bulk import one memory per canonical document ID (so
  near-duplicates with different IDs remain separately searchable). If
  the archive repeats an ID, the last entry in archive order wins in both
  retrieval and hydration. AgentMemory's live
  `/search` ranks the first 250 title and 2,048 body characters using its
  keyless BM25 memory layer. Only the question text enters search. The top
  12 hits are hydrated from the canonical corpus text; whole documents are
  dropped from the reader context's tail at a 240,000-character limit.
  The top 10 hit IDs go to the scorer.
- **Reader:** Onyx does not require a reader model. To approximate the
  [HydraDB recipe](https://github.com/hydra-db/enterpriserag-bench-hydradb/blob/4a50aa35db0d92ef9aa4b09dafe3288a3da2f9c1/METHODOLOGY.md),
  this harness uses GPT-5.4 with its published
  [draft, critique, and rewrite prompts](https://github.com/hydra-db/enterpriserag-bench-hydradb/blob/4a50aa35db0d92ef9aa4b09dafe3288a3da2f9c1/src/erb_hydradb/prompts.py).
  Unlike HydraDB's OpenRouter chat completions, it uses OpenAI Responses,
  medium reasoning, and a 4,000-token total output cap per pass. It stops if
  a pass fails instead of silently substituting the draft.
- **Judge:** the unchanged Onyx
  [`metrics_based_eval.py`](https://github.com/onyx-dot-app/EnterpriseRAG-Bench/blob/d36685e273713975ee20299bbf1ab64165575b3c/src/scripts/answer_evaluation/metrics_based_eval.py)
  at the data revision uses GPT-5.4 (medium reasoning) via OpenAI Responses.
  It strips citations, evaluates retrieved vs. gold documents (up to three
  votes, stopping early when a vote confirms the original required set),
  regenerates gold answers/facts when necessary, and scores correctness,
  per-fact completeness, document recall and invalid extra documents. The
  official overall score is mean per-question completeness gated by
  correctness. The harness does not reimplement this arithmetic.

[HydraDB reports 88.7 overall](https://benchmarks.hydradb.com/enterprise-rag-bench).
The full run uses the same benchmark revision, scoring protocol, and
reader model, but it is not a reproduction of HydraDB's typed ingestion,
hybrid search and reranking or its provider settings. No AgentMemory
leaderboard score has been measured.

## Measure before spending

```sh
npm run eval:enterpriseragbench -- --estimate
```

This is a keyless measurement, not a scored run. It tokenizes the **entire**
canonical corpus (title plus body per unique ID) with GPT-5.4's
`o200k_base` tokenizer, then imports the
deterministic document-only sample selected by
`uint32_be(SHA-256(document_id)[0:4]) % 512 == 0`. It queries all 500 official
questions against that real AgentMemory index and measures the actual
hydrated contexts. Reader and judge input counts come from the actual
formatted prompts, with the reference answer as a length proxy for model
answers and an empty structured critique. The stub judge confirms the
original gold sets, so the measured document prompts are for one vote per
applicable question. A full index may return a different distribution of
context sizes and trigger additional votes and corrections.

Measured with `npm run eval:enterpriseragbench -- --estimate --out eval/reports/erb-cost-final`.
The raw counts are written to `token-counts.json`:

| Measurement | Count |
| --- | ---: |
| Corpus (511,962 source rows; 511,958 distinct documents) | 612,668,961 tokens |
| Documents actually indexed for the estimate | 978 |
| Questions queried | 500 |
| Hydrated contexts: total / median / max | 7,536,972 / 14,763 / 24,699 tokens |
| Reader input: draft / critique / rewrite | 7,687,857 / 7,730,385 / 7,685,561 tokens |
| Judge input: citation stripping / document vote / fact / correctness | 108,205 / 9,131,025 / 1,096,605 / 344,736 tokens |
| Judge calls in that same order | 500 / 470 / 2,427 / 500 |

Using the recorded [GPT-5.4 rate assumptions](https://developers.openai.com/api/docs/models/gpt-5.4)
of $2.50 per million uncached input tokens and $15 per million output tokens
(including reasoning), those 33,784,374 measured prompt tokens cost about
**$84.46**. Assuming 3,000 output tokens per reader call (1,500 calls, each
capped at 4,000) and 500 per judge call (3,897 calls), output adds about
**$96.73**, for **$181.19**. Two more document votes on every question that
needed one, at the same measured prompt size and assumed output, raise
the estimate to **$233.89** before gold-answer regeneration.

These are planning scenarios, not an upper bound. Output lengths are
assumptions, not model measurements; the estimate excludes retries,
gold-answer/fact regeneration, API framing and cache discounts. It assumes
standard rates for prompts up to 272K input tokens. Corpus tokens are not
billed (indexing is local), and the sampled retrieval sizes are not guaranteed
to match a full index. For comparison, HydraDB's
[reproduction guide](https://github.com/hydra-db/enterpriserag-bench-hydradb/blob/4a50aa35db0d92ef9aa4b09dafe3288a3da2f9c1/REPRODUCE.md)
quotes about $200 for retrieval through judging on its system.
