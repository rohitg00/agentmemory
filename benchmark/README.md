# Capture, recovery and load benchmarks

[**The AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](../docs/benchmarks/2026-12-15-retrieval.md) on HotpotQA and LoCoMo against archived peer runs. At 400 tokens, it covered 175 of 200 HotpotQA questions and 978 of 1,531 LoCoMo questions.

For the eight evaluation suites, visit the [benchmark guide](../docs/benchmarks/README.md). For cross-tool evidence coverage, see [Choosing a memory system](COMPARISON.md).

This directory contains the isolated capture harness, a legacy HTTP load generator and older retrieval experiments. The [LongMemEval](LONGMEMEVAL.md), [quality](QUALITY.md), [embeddings](REAL-EMBEDDINGS.md) and [scale](SCALE.md) reports retain their original inputs, metrics and version assumptions.

## capture-costs.ts

![Capture costs and crash recovery](../docs/benchmarks/capture-costs.svg)

This harness runs the built CLI, worker and hooks in `dist/`. It creates
a temporary home and data directory for each run. By default, REST uses
port 4900, the viewer uses 4902, the engine uses 50100 and the fake
OpenAI-compatible provider uses 4950. The harness stops the processes
it starts. These benchmarks run separately from the default test suite.

**Use the file backend for local checks.** Redis mode runs `FLUSHALL`
before each run, clearing every database on the server selected by
`BENCH_REDIS_URL`. Use only a dedicated disposable instance. A separate
database number on a shared server does not isolate this operation.

**Leave `BENCH_ROOT` unset or use a disposable directory.** Unless you set
`BENCH_KEEP=1`, the harness deletes each run directory after use and then
recursively deletes the entire root, including unrelated files. Even with
`BENCH_KEEP=1`, each run replaces any matching directory under that root.

Run from the repository root with the pinned iii binary installed.

```sh
npm run build
BENCH_STATE_BACKEND=file BENCH_PROVIDER=fake npm run bench:capture-costs
BENCH_STATE_BACKEND=file BENCH_N=10000 BENCH_PROFILES=keyless npm run bench:capture-costs
```

Each standard run starts cold on an empty store. It captures N observations,
waits for activity to settle, samples idle resources and checks the stored
evidence and agent-visible context. It then kills the process tree with
`SIGKILL`, verifies the evidence after recovery, stops gracefully and
measures a warm start.

### Profiles

| profile | provider config | automatic processing |
|---|---|---|
| `keyless` | no keys; BM25 only | synthetic compression, no provider calls |
| `embed` | `EMBEDDING_PROVIDER=openai` with `BENCH_EMBED_DIMS` (default 768) | chat and compression off |
| `embed-llm` | `EMBEDDING_PROVIDER=openai` and `AGENTMEMORY_LLM_PROVIDER=openai` | `AGENTMEMORY_AUTO_COMPRESS=true` |

The OpenAI-compatible endpoint runs on loopback with a synthetic key.
These profiles use `BENCH_PROVIDER=fake` by default. Choosing `ollama`
for the provider forwards model requests to `BENCH_OLLAMA_URL` (default
`http://127.0.0.1:11434`). Record the embedding and chat models used.

Set `BENCH_SCENARIO=crash-offline` to interrupt capture and continue
sending hooks while the service is down. The harness reports offline
records separately from acknowledgements retained for crash recovery.
Embedding runs require acknowledged pending vectors before the first
vector checkpoint. An empty store can already have a metadata save at
boot. Recovery must restore all observations and vectors and empty the spool.

Context injection stays at its default (off) for the instance. The probe
turns it on only in the environment of single hook processes to measure
what an agent would receive.

### What it reports

- **Storage**: bytes on disk per state scope, grouped into source,
  summary, index, queue, failed-delivery, diagnostic, config and stream.
  Fixed overhead (empty instance) and growth are separate. The builtin
  queue adapter keeps nothing on disk, so queue and failed-delivery bytes
  read 0 on the file store.
- **Memory and CPU**: process-tree RSS (engine and worker split) sampled
  every 250 ms during capture, at idle, after recovery and after a warm
  start; CPU seconds from `ps` for the capture and recovery windows.
- **Capture**: latency of the real `post-tool-use` hook process for the
  first `BENCH_HOOK_SAMPLE` observations (the hook spawns Node and posts
  to `/agentmemory/observe`), its stdout and stderr bytes, then the
  remaining observations posted to the same endpoint with the same body at
  `BENCH_CONCURRENCY`.
- **Provider calls**: requests, inputs, repeated inputs and returned usage
  counted on the fake server for capture, the context probe, recovery and
  warm start separately. Counters a run cannot observe are `unknown`.
- **Agent-visible context**: bytes and the server's own token estimate
  (`tokens_used`, `tokens`) for `/search` in full, compact and narrative
  formats, `/smart-search` and `/context` at `BENCH_CONTEXT_BUDGET`, plus
  stdout bytes of the `SessionStart` and `PreToolUse` hooks with injection
  off and on. These are server estimates, not provider billing.
- **Recovery and evidence**: time to `livez`, time to the BM25 rebuild log
  line, rebuild duration and doc count, vectors loaded, backfill queued,
  re-embedding requests, logical observation count, keyword hits for a
  per-observation head marker and whether the stored source still holds
  the tail marker (via `/agentmemory/replay/load`). A smaller store that
  lost source fails the invariants.

### Invariants and budgets

The standard run requires N observations before the kill and after recovery.
It checks every sampled source for its tail marker, rejects observation
errors and verifies that hooks emit no stdout with injection off. The
`/context` estimate must stay within the declared cap. A failed check
exits with status 1.

Budgets live in `benchmark/capture-costs-budgets.json`, keyed by profile
and N, separately for storage, memory, latency and context. They were
derived from repeated runs with `BENCH_REPEATS=2
BENCH_WRITE_BUDGETS=<file>`, which takes the worst repeat and applies a
per-metric headroom. Results show pass or fail per budget; set
`BENCH_ENFORCE_BUDGETS=1` to exit 2 on a breach. Budgets are
hardware-bound: re-derive them on the machine that enforces them.

### Knobs

`BENCH_N` (default `100,1000`), `BENCH_PROFILES`, `BENCH_REPEATS`,
`BENCH_OBS_PER_SESSION` (100), `BENCH_HOOK_SAMPLE` (100),
`BENCH_CONCURRENCY` (8), `BENCH_OUTPUT_BYTES` (`400,4000`),
`BENCH_SEED`, `BENCH_EMBED_DIMS` (768), `BENCH_CONTEXT_BUDGET` (2000),
`BENCH_SEARCH_LIMIT` (10), `BENCH_EVIDENCE_SAMPLE` (50), `BENCH_REST_PORT` or `BENCH_PORT`
(4900), `BENCH_ENGINE_PORT` (50100), `BENCH_FAKE_PORT`, `BENCH_ROOT`,
`BENCH_KEEP=1` (keep data dirs and CLI logs), `BENCH_OUT_DIR`,
`BENCH_BUDGETS` (path or `off`), `BENCH_WRITE_BUDGETS` (derive budgets
from this report), `BENCH_ENFORCE_BUDGETS=1`, `BENCH_MERGE` (comma list
of report JSON files from one commit: merges them, rechecks invariants
and budgets, and renders one table without starting an instance),
`AGENTMEMORY_BENCH_III` (engine binary;
defaults to a binary matching the pinned version in `~/.agentmemory/bin`
or `~/.local/bin`). Tool outputs come from the same `mulberry32` corpus
generator as `load-100k.ts` (`lib/corpus.ts`).

## load-100k.ts

**Use a disposable target only.** This load generator writes synthetic
memories and leaves them in the selected store. Set `AGENTMEMORY_URL` to the
test server’s origin and supply its bearer token through `AGENTMEMORY_SECRET`
before running `npm run bench:load`. With a token, the benchmark requires an
explicit loopback origin. It refuses redirects and never reads a saved token
from disk. Without a token it sends unauthenticated requests and defaults
to `http://localhost:3111`.

Keep authentication enabled. `AGENTMEMORY_BENCH_AUTOSTART=1` inherits the
caller’s environment and does not create an isolated home. The script exercises
`POST /agentmemory/remember`, `POST /agentmemory/smart-search` and
`GET /agentmemory/memories?latest=true`.

| Setting | Default | Interpretation |
| --- | --- | --- |
| `BENCH_N` | `1000,10000,100000` | Cumulative seed targets. Additional writes during measurement also add records. |
| `BENCH_C` | `1,10,100` | Concurrent requests per endpoint |
| `BENCH_OPS` | `200` | Requests per endpoint at each size and concurrency |
| `BENCH_SEED` | `12648430` | Seed for the synthetic corpus |
| `BENCH_OUT_DIR` | `benchmark/results/` | Report directory. Use a fresh one for repeated trials of the same commit. |

Each `load-100k-<short-git-sha>.json` records throughput, errors and
latency percentiles for each cell. Check seed errors and request failures
before interpreting p99. A target size alone cannot establish the number
of distinct stored memories.
