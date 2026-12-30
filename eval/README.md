# AgentMemory evaluations

[**The AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](../docs/benchmarks/2026-12-15-retrieval.md) on HotpotQA and LoCoMo against archived peer runs. At 400 tokens, it covered 175 of 200 HotpotQA questions and 978 of 1,531 LoCoMo questions.

Use the [benchmark guide](../docs/benchmarks/README.md) to choose among eight suites and read the [recorded measurements](../website/public/benchmark-runs.json). This page describes how to run the code from the repository root. For cross-tool evidence checks, see the [local comparison](../benchmark/COMPARISON.md).

## Before you start

For all eight suites use Linux or macOS with Node.js 22, Git, curl and Python 3.12 available as `python3` with `venv`. Run `npm install --legacy-peer-deps` and `npm run eval:check`. The latter type-checks and tests the harness. Run `npm run eval:atmbench:smoke` for a quick fixture that needs no downloads after setup.

Use a fresh `--out` directory for each run that supports this flag. Cache files live in `eval/data/` and reports in `eval/reports/`. Keep raw prompts, model outputs and private data local. A dataset's `--offline` switch only controls the downloads that runner checks. It does not turn off model calls or install missing dependencies. Use a smoke command or an explicit keyless path below for local validation.

## Test workspaces across all eight benchmarks

```sh
npm run eval:workspace:smoke -- --adapter workspace-session
```

This runs LongMemEval-S, LoCoMo, BEAM, MemoryAgentBench, PersonaMem, DolphinBench,
ATM-Bench and EnterpriseRAG-Bench through an authenticated, disposable local server.
The suite passes no provider keys to its children. It uses fixtures or small samples
with local stubs for generation and judging. The first run may fetch pinned public
data, Python dependencies and the iii binary. Inspect `checks.json` and each
runner's receipts. The seven entries in `checks.json` should all be true. Look
under `qa/longmemeval-s` and `qa/locomo` for the two runs behind `qa`. The
other six commands each run one suite. Mock answers and judgments only
exercise the pipeline.

| Adapter | Ranking | Selection |
| --- | --- | --- |
| `workspace` | Lexical | First passage per source from up to 100 hits |
| `workspace-session` | Lexical | Server groups and ranks sessions |
| `workspace-hybrid` | Local MiniLM and lexical | First passage per source from up to 100 hits |
| `workspace-hybrid-session` | Local MiniLM and lexical | Server groups hybrid hits by session |

The hybrid adapters require the cached q8 model from the ATM-Bench
`--local-hybrid` run below. They reject missing local weights or a missing worker.
Every source keeps its original benchmark ID in the runner. Only opaque keys
go into the session and event ID fields. Source text uses the same date prefix
as the HTTP baseline. Messages over 128,000 characters are split within one
session. Queries over 4,096 characters use reciprocal rank fusion across windows
with a constant of 60. The runner checks the indexed session count and verifies
the source and session of every hit before hydrating the original benchmark
context. A fresh project isolates each history, including PersonaMem prefixes.
The QA and retrieval loops restart their disposable host after 32 histories or
8,388,608 imported text characters, whichever comes first. At that size a
single history starts with an empty-project check. This builds the index as
independent sessions arrive. The import includes this work in its timing.
The query timeout, questions and evidence budget stay the same.

Use `--adapter` to select one workspace mode in an individual suite. Use
`--adapters` with a comma-separated list for LongMemEval retrieval or the
coding fixture. After building, setting up the pinned engine and caching
the [LongMemEval](#longmemeval), LoCoMo and ATM datasets, try the following. The final
estimate can download the entire enterprise archive on first use.

```sh
npm run eval:longmemeval -- --data ~/datasets/longmemeval/longmemeval_s_cleaned.json --adapters bm25,workspace-session --k 5
npm run eval:locomo -- --offline --mock --adapter workspace-session
npm run eval:atmbench -- --offline --adapter workspace-session
npm run eval:enterpriseragbench -- --estimate --adapter workspace-session
```

The EnterpriseRAG estimate scans the corpus and indexes the upstream sample.
The full run still requires explicit budget approval. The workspace path keeps
the same title and body limits as the import baseline. It saves the latest
document version, then verifies the number of indexed sessions before searching.

## Run locally

```sh
npm run eval:coding-life -- --adapters grep,bm25

npm run build
npm run eval:coding-life -- --adapters grep,bm25,agentmemory
npm run eval:lifecycle
npm run eval:recall
```

These commands run locally without model API keys. The HTTP adapter and lifecycle suite require an installed **iii 0.25.1** binary, matching the version pinned by the CLI. Set `AGENTMEMORY_EVAL_III` to its absolute path, or use the binary installed by AgentMemory at `~/.agentmemory/bin/iii`.

The live adapter uses a temporary home, state directory and port block with the built CLI. The sandbox excludes provider credentials and disables automatic compression, consolidation and graph extraction. `AGENTMEMORY_EVAL_KEEP=1` preserves scratch files for diagnosis. Cleanup still stops the daemon. Run these checks with permission to bind local ports. Avoid using a personal memory store for tests.

After the build, exercise the same sandbox with these targeted checks.

| Command | Behavior under test |
| --- | --- |
| `npm run eval:handoff` | Bounded recall through REST and MCP across projects and agents |
| `node --import tsx eval/runner/workspace.ts` | Private and team visibility, retries, revocation and corrections across restarts |
| `node --import tsx eval/runner/workspace-jobs.ts` | Competing claims, lease expiry, delayed work, cancellation and recovery |
| `node --import tsx eval/runner/workspace-mcp.ts` | Stdio to HTTP handoff, grant enforcement and job acknowledgement |
| `npm run eval:workers` | Python records a decision, Go finds it after a restart and Rust reads it. Requires uv, Go and Cargo and can fetch dependencies. |
| `node --import tsx eval/runner/contract-check.ts` | [Add and Search contract](contract.md) including duplicate writes and user isolation |

## EnterpriseRAG-Bench: enterprise document QA

Run `npm run build` then `npm run eval:enterpriseragbench:smoke` for a keyless
test of AgentMemory retrieval, the reader pipeline, and the published Onyx
evaluator. See the [harness README](runner/qa/enterpriseragbench/README.md) for
the pinned dataset and scorer, a measured cost estimate, and the full run
command (requires budget approval).

## ATM-Bench: evidence retrieval

[ATM-Bench](https://github.com/JingbiaoMei/ATM-Bench) tests retrieval of evidence
from a shared archive of emails, photos and videos. By default, the harness indexes all
11,034 items once using AgentMemory's local BM25 component, then retrieves up to
10 evidence IDs per question. It uses released email text and precomputed media
captions, OCR, tags, timestamps and locations. It does not start a daemon,
download raw media, generate answers or call any model APIs.

After `npm install`, with Python 3.8+ available as `python3`, run:

```sh
npm run eval:atmbench:smoke
npm run eval:atmbench
npm run eval:atmbench -- --split hard
```

The first command exercises the same retrieval and scoring code with a
synthetic fixture (no network). The second scores all 1,013 questions; the hard
split scores the 31 released hard questions against the same corpus. The real
commands download the pinned public release from
[Hugging Face](https://huggingface.co/datasets/Jingbiao/ATM-Bench/tree/78e826dc07e97466b2f54443831ef9a83ab8b27c)
(CC BY-NC 4.0). Use `--offline` to require cached files under
`eval/data/atmbench/`; cached and downloaded files must match their pinned SHA256s.

To compare BM25 with AgentMemory's local BM25/vector fusion, add
`--local-hybrid`. This runs the existing weighted RRF ranker with graph and
reranking disabled and embeds the same corpus text with pinned
`Xenova/all-MiniLM-L6-v2` q8 weights on-device; it does not call a model API.
Run it once without `--offline` to cache the model, then add `--offline`
to require both the dataset and model to be cached. Hybrid reports record
the model revision and ranking settings. The fixture rejects `--local-hybrid`.
To test workspace retrieval with the fixture, build the CLI, provide the
pinned engine and pass `--adapter workspace-session` to `eval:atmbench:smoke`.
The workspace hybrid adapters use the cached weights. Choose one adapter
or `--local-hybrid` per run.

The vendored [official scorer](https://github.com/JingbiaoMei/ATM-Bench/blob/ef4e5dff1a47ec71213a06e359f02753defa8fb1/memqa/utils/evaluator/evaluate_retrieval/comprehensive_eval.py)
computes **recall@10** as the mean fraction of distinct gold IDs retrieved in
the first ten results per question. The harness separately reports
**any-evidence hit@10**, the fraction of questions with at least one gold ID
in the first ten results. This is what [HydraDB's report](https://benchmarks.hydradb.com/atm-bench)
calls recall@10; compare only this second metric to its self-reported 0.918.

Each run writes `summary.json` and `retrieval_recall_details.json` under a new
directory in `eval/reports/` (or a new directory specified with `--out PATH`).
The summary records the exact command, source revision/fingerprint, dataset
revision and hashes, scorer revision and hash, and scores overall and by
question type and evidence modality.

## DolphinBench: memory to simulated action

[DolphinBench](https://github.com/mem0ai/dolphinbench) scores the actions an
agent takes, not the text of its final answer. The harness ingests the dated
history of each persona into its own disposable AgentMemory daemon. For each
task it retrieves from that memory without writing to it, starts a fresh
conversation and upstream simulated app state, and runs the upstream scorer on
the app server's recorded calls. The answer model never receives fact labels,
expected calls, or grading rules.

After `npm install`, on Linux or macOS with Git, curl and Python 3.10+ with
`venv`, run:

```sh
npm run eval:dolphinbench:smoke
```

To check retrieval on all 600 tasks without an answer model, app calls or a judge, run

```sh
npm run eval:dolphinbench -- --retrieval-only --adapter workspace-session --k 10
```

Each task uses its persona's full released history. The retriever receives only
the task and its timestamp. After retrieval, each distinct required fact counts
as covered if at least one of its annotated source sessions appears in the first
k results. `factCoverage` divides the number covered by the number of required
facts across tasks. `allFactsRate` measures the fraction of tasks with all
required facts covered. These are local evidence diagnostics. The summary sets
`accuracy` to null and `comparable` to false. The official score requires the
action and grading stages.

To compare retrieval under a fixed history budget, run

```sh
npm run eval:dolphinbench -- --retrieval-only --adapter evidence-calendar --k 40 --history-tokens 4950
```

With `--history-tokens`, the runner first reserves space for messages in
rank order, skipping any that do not fit. It then uses ISO 8601 basic form
for whole-second timestamps with a numeric offset, such as
`20261108T143000-0500`. It spends the saved tokens on skipped messages in
rank order, preserving the first selection. Each receipt records the token
count, limit and SHA-256 of the chronological JSON lines. The Python worker
checks the exact text before use. The budget uses `o200k_base`
and covers the dated messages only. Instructions, the task and tool calls
consume additional context. These runs set `comparable` to false. Omit the
option to retain the original ranked JSON array.

Smoke uses one released Morgan task and the first 450 released history
messages, real AgentMemory retrieval, a deterministic tool-calling answerer,
and the official deterministic scorer. It makes no model calls and is not a
comparable score. Both commands build AgentMemory and bootstrap the pinned
DolphinBench checkout, Python virtual environment and iii-engine as needed.

For the full 600-task run, set `AZURE_OPENAI_ENDPOINT` to the HTTPS origin of an
Azure OpenAI resource and provide its key as `AZURE_OPENAI_API_KEY`. That **one
key** serves both the OpenAI-compatible answer model and DolphinBench's required
Azure `gpt-5.6-sol` judge (medium reasoning). Deploy `gpt-5.6-sol` under that
name; the default answer model is the same deployment. Set
`DOLPHINBENCH_ANSWER_MODEL` to choose another answer deployment on the same
resource. This command makes paid model calls:

```sh
npm run eval:dolphinbench
```

Use `-- --out PATH` for a new output directory or `-- --k N` to change the
default top 10. Each run writes `manifest.json` (command, commit, runtime,
dataset revision and release manifest SHA256, and configured models),
`receipts.ndjson` (each recorded task, ranked retrieved messages, answer,
app calls, expected actions, and scorer evidence), and `summary.json`.
The dataset manifest authenticates the upstream release files. Only a
completed, clean full run is marked accuracy-comparable; a stopped run keeps
its partial receipts. The output is local evidence, not DolphinBench's separate
leaderboard submission ZIP.

## Retrieval adapters

These are the shared adapter names for `eval:coding-life` and `eval:longmemeval`, in addition to the four [workspace modes](#test-workspaces-across-all-eight-benchmarks). Individual QA and task runners can restrict the set. A mock reader does not make the paid `vector` adapter local.

| CLI name | Measured path | Limitations |
|---|---|---|
| `evidence` | Lexical retrieval with structured turn weights | Experimental component, no model required |
| `evidence-local` | Lexical and local passage retrieval | Requires verified local weights |
| `grep` | Token substring overlap over complete supplied sessions | Lexical baseline with input-order tie breaking |
| `bm25` | Production `SearchIndex`, one document per supplied session | Component only; no persistence, compression, embeddings, graph, or reader |
| `agentmemory` | Built CLI + iii, `/remember` then full `/search` | Retrieval-only ingestion of whole sessions; normal deduplication/supersession remains active |
| `vector` | OpenAI `text-embedding-3-small` and cosine similarity | Explicit opt-in, paid API, first 8,000 characters per session; not an equal-context comparison |

The HTTP adapter maps returned memory IDs to source sessions outside the searchable content. It fails on unknown sources or unsuccessful writes. It uses full search results rather than silently replacing failed smart-search expansion with the source fixture. The lifecycle suite separately exercises smart search.

The `vector` adapter sends input to the OpenAI embeddings API using `OPENAI_API_KEY` even if a separate endpoint was configured for the reader. It was excluded from the published local runs. Set a spending budget before using it.

## Local evidence experiments

Like the BM25 baseline, these rankers run in the evaluation process on an
isolated collection. They measure retrieval independently of iii storage,
access control and network latency. Use the HTTP adapter to test the daemon.
Use `evidence` for a model-free run. It weights human statements separately in a
mixed conversation and scores every word in the full session, including assistant
replies. A history with only user messages gets no second weight.

`evidence-local` adds cosine similarity from BGE-small-en-v1.5. It takes the
best human turn per session, falling back to speaker lines or the whole text.
The encoder sees up to 256 tokens per passage. Lexical and cosine scores are
each scaled to the candidate range and added with equal weight. These scores
are relative to one query and corpus. Both adapters return original sessions.

```sh
npm run eval:models
npm run eval:coding-life -- --adapters bm25,evidence,evidence-local --k 10 --out eval/reports/trial
npm run --silent eval:compare -- --baseline eval/reports/trial \
  --baseline-adapter agentmemory-bm25-component --candidate-adapter agentmemory-evidence-local --at 5
```

Model preparation requires the optional Transformers.js dependency and downloads
a pinned ONNX model and tokenizer to `eval/reports/models`. Inference verifies
SHA-256 hashes and loads only local files. The optional `--pairs` flag also
fetches the MiniLM cross-encoder. Allow about 230 MB for both sets of files.

For LongMemEval retrieval, use the same `--adapters` list with the cleaned data
below. The QA runners for LongMemEval, LoCoMo, BEAM, MemoryAgentBench and
PersonaMem, plus ATM-Bench and DolphinBench, accept `--adapter evidence`
or `--adapter evidence-local`. A local retriever does not make a remote
reader or judge free. Use the documented mock or smoke flags for QA wiring,
and `--retrieval-only` for DolphinBench. EnterpriseRAG-Bench accepts
`evidence` only for smoke and cost estimation. Use a server for the full run.

### Rank individual turns or linked passages

Pass one authorized collection per JSON line. Group consecutive turns by
session and supply unique IDs. The command outputs ranked IDs and scores.
It never reads your running memory store.

```sh
npm run eval:models -- --pairs
npm run --silent eval:passages <<'JSONL'
{"questions":["What did we adopt?"],"sessions":[[{"id":"a","content":"We adopted a parrot."},{"id":"b","content":"We named it Kiwi."}]]}
{"questions":["Where do jaguars live?"],"articles":[{"id":"a","title":"Jaguar","content":"The jaguar lives in the Pantanal."},{"id":"b","title":"Pantanal","content":"The Pantanal is a wetland."}]}
JSONL
```

In turn mode, the ranker retrieves up to 100 turns, then scores the first
30 alone and with their immediate neighbors inside the same session. Each
pair uses up to 192 tokens. Once the first ten turns are fixed, a strong
match can bring its previous or next turn into the remaining results.
This expansion stops after one step. Every returned ID names a single
original turn. In article mode, pass at most 100 shortlisted passages.
The ranker combines cosine similarity and 384-token pair scores, then adds
weight for titles in the question and the strongest explicit link between
passages. Use the original text to measure coverage after applying your
reader's token limit. A source hit alone cannot establish answer accuracy.

### Fit multiple sources into a context budget

The [HotpotQA report](../docs/benchmarks/2026-12-14-multi-hop-evidence.md)
compares complete evidence at 128, 200 and 400 tokens with exact answers at
200 tokens. [Explore the results](https://www.agent-memory.dev/benchmarks#multi-hop)
or inspect the [aggregate data](../website/public/multi-hop-evidence.json).

Use `multiHop` for a shortlist of up to 100 passages. The ranker scores pairs
that cover different parts of the question and rewards title links that
introduce another subject. Each passage keeps its strongest pair score.
Use `dialogue` for ordered turns with explicit speaker metadata. A single
named speaker gets priority, and each reply can inherit support from the
question immediately before it in the same session.

```sh
npm run eval:models -- --pairs --budget
npm run --silent eval:passages <<'JSONL'
{"questions":["Who approved the Oak rollout?"],"multiHop":[{"id":"a","title":"Oak","content":"The rollout followed the River Review."},{"id":"b","title":"River Review","content":"Dana approved the change."}],"budgets":[128,200,400]}
{"questions":["Where did Dana move?"],"dialogue":[[{"id":"a","speaker":"Rae","content":"Where did you move?"},{"id":"b","speaker":"Dana","content":"I moved to Oslo."}]]}
JSONL
```

The budget flag downloads only the pinned Qwen3-0.6B tokenizer files in
addition to the ranking models. Each multi-hop result includes ranked IDs
and one `pack` per budget in `packs`. By default, to recreate the text, take each
span's source by ID, call `content.slice(start, end)` in JavaScript and join
the slices with a newline. The offsets count UTF-16 code units. The recorded
token count includes separators and excludes special tokens, the question,
prompt formatting and metadata. Reserve room for these separately.

The packer considers up to 12 sentences from each of the first 12 passages.
It scores each sentence with the local cross-encoder at 192 input tokens
and keeps whole, nonduplicate sentences in source order within a passage.
When the question names two distinct subjects, the packer favors their
introductions and sentences about the requested property. It also favors
links from a named subject to a new source and discounts repeated titles
outside the leading pair. Punctuation within a known single-line title
of up to 160 UTF-16 code units does not split the title across excerpts.

A sentence that cannot fit is skipped. The result can be empty. Each of
up to eight positive integer budgets is packed independently, so a smaller
pack can contain different sentences. Compare full supporting text at each
budget separately from passage recall or answer correctness.

### Prepare evidence for a short-answer reader

Set `reader` to `true` on a multi-hop request to include source text in stdout.
Only enable this when the output can contain the original passages.

```sh
npm run --silent eval:passages <<'JSONL'
{"questions":["Who approved the Oak rollout?"],"multiHop":[{"id":"a","title":"Oak","content":"The rollout followed the River Review."},{"id":"b","title":"River Review","content":"Dana approved the change."}],"budgets":[200],"reader":true,"readerPrompt":"compact"}
JSONL
```

Set `readerPrompt` only with `"reader": true`. Switching prompts leaves the
evidence and its token count unchanged.

- `"compact"` uses the exact [short instruction from the local reader study](../docs/benchmarks/2026-12-14-multi-hop-evidence.md#small-local-readers)
  for every question.
- `"prefill"` returns the same compact instruction plus `assistantPrefix` set
  to `Answer:` with no trailing space. Append its token IDs after the native
  assistant generation prompt. Count them as extra input. Keep the prefix out
  of the evidence and user message. If your client cannot prefill an assistant
  reply, use `"compact"`.
- `"standard"` (the default when you omit `readerPrompt`) selects an instruction
  for each question. The English word “or” triggers guidance on comparing
  options and preserving complete names and titles. Other questions get the
  general short-answer instruction.

Use each result's `readerInstruction` as the system instruction. In the user
message, send `Evidence`, a newline, `pack.text` verbatim, a blank line,
`Question`, a newline and the question. The CLI makes no model API calls.

The packer removes duplicates within each source and keeps identical facts
from different sources. A blank line separates sources. If the first excerpt
does not mention its source title, the packer adds a heading when space
remains. The token count includes these headings and separators. The spans
still point to the original sentences, so joining them loses the formatting.
The question and system instruction need their own budget.

To try `"prefill"`, change `readerPrompt` in the example above and parse one
output line as `receipt`. With a local [Qwen3](https://huggingface.co/Qwen/Qwen3-0.6B#enable_thinkingfalse)
`model` and `tokenizer` already loaded in [Transformers 4.57.3](https://huggingface.co/docs/transformers/v4.57.3/en/main_classes/text_generation),
use the matching question and the first evidence pack.

```python
import torch
from transformers import GenerationConfig

question = "Who approved the Oak rollout?"
pack = receipt["packs"][0]
messages = [
    {"role": "system", "content": receipt["readerInstruction"]},
    {"role": "user", "content": f"Evidence\n{pack['text']}\n\nQuestion\n{question}"},
]
ids = tokenizer.apply_chat_template(
    messages, tokenize=True, add_generation_prompt=True, enable_thinking=False,
)
if "assistantPrefix" in receipt:
    ids += tokenizer.encode(receipt["assistantPrefix"], add_special_tokens=False)
inputs = torch.tensor([ids], device=model.device)
eos = model.generation_config.eos_token_id
output = model.generate(
    input_ids=inputs, attention_mask=torch.ones_like(inputs),
    generation_config=GenerationConfig(
        do_sample=False, max_new_tokens=64,
        pad_token_id=tokenizer.pad_token_id, eos_token_id=eos,
    ),
    do_sample=False, use_model_defaults=False,
)
continuation = output[0, len(ids):].tolist()
complete = bool(continuation) and continuation[-1] in (eos if isinstance(eos, list) else [eos])
answer = tokenizer.decode(continuation, skip_special_tokens=True).strip() if complete else ""
```

Score only the generated continuation. Count empty replies and replies
truncated before an end token as misses.

## LongMemEval

Use the pinned **cleaned S dataset**, not the oracle subset that removes distractors:

```sh
mkdir -p ~/datasets/longmemeval
curl -fL \
  https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json \
  -o ~/datasets/longmemeval/longmemeval_s_cleaned.json
shasum -a 256 ~/datasets/longmemeval/longmemeval_s_cleaned.json

npm run eval:longmemeval -- \
  --data ~/datasets/longmemeval/longmemeval_s_cleaned.json \
  --adapters grep,bm25

npm run eval:longmemeval -- \
  --data ~/datasets/longmemeval/longmemeval_s_cleaned.json \
  --adapters grep,bm25,agentmemory --stratify 2
```

Expected SHA256: `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442` (277,383,467 bytes). External data is downloaded separately, not redistributed here. Dataset terms remain those of its publisher.

`--stratify N` selects the first N rows in each question type, in sorted type order. `--limit N` applies afterward. This deterministic development slice is not a random sample or a substitute for full coverage. The default cutoff is `--k 5`; valid values are 1–100.

The loader validates the entire dataset before selecting rows. It removes per-turn answer labels and replaces source IDs with opaque per-question IDs. Answers and gold IDs stay in the controller. Session and question dates retain their supplied strings. Source dates are included in searchable text; `/remember` still records ingestion time, so these runs do not simulate historical clocks, TTL, or decay.

The pinned dataset contains 13 repeated distractor IDs with identical transcripts but different dates. The loader coalesces only identical transcripts with the same ID and retains all supplied dates as text. Conflicting transcripts are rejected. The manifest records the transformation and coalesced count. This affects lexical inputs and must be reproduced in any matched comparison.

## Answer accuracy: LongMemEval-S and LoCoMo

These commands retrieve up to `k` sessions, present selected context to a reader and judge the answers with a model. They can incur charges. Provide `OPENAI_API_KEY` through your environment after checking the budget. Use `OPENAI_BASE_URL` to select an OpenAI-compatible endpoint over HTTPS or loopback HTTP. The default live adapter requires the built CLI and pinned engine.

```sh
npm run build
npm run eval:longmemeval:qa          # all 500 LongMemEval-S questions
npm run eval:locomo                  # all 1,540 LoCoMo-10 questions in categories 1 to 4
```

To answer with a model from another provider while the judge stays on `OPENAI_API_KEY`, set `READER_BASE_URL` to that provider's OpenAI-compatible endpoint and `READER_API_KEY` to its key, for example `READER_BASE_URL=https://api.anthropic.com/v1` with `--reader-model claude-opus-5-5`. The manifest records it as `readerEndpoint`. Claude models from Opus/Sonnet/Haiku 4.7 and 5 onward reject `temperature`, so it is left out for them. Claude 5 models think before answering by default, so they also get the 4,096-token allowance, and a reply cut off at the limit fails the question. On LongMemEval-S and LoCoMo the reader is a free choice, as on their leaderboards: a reader on the OpenAI or Anthropic API stays comparable, and `summary.json` records the requested `readerModel` and the `readerResponseModels` the endpoint reported. An alias answered by its dated snapshot (`gpt-4o-mini` → `gpt-4o-mini-2024-07-18`) still counts; any other reader endpoint, or an endpoint answering with a different model, makes the run non-comparable. `READER_BASE_URL` also applies to PersonaMem.

With `READER_BASE_URL=https://api.anthropic.com/v1`, `--batch` sends reader and note calls through Anthropic's Message Batches API. Check the batch cost before running. Each request uses the same model, prompt, `max_tokens` and `temperature` as a synchronous call. The judge still uses `OPENAI_API_KEY`. The manifest records `reader.batch` as `anthropic-message-batches`. Batching preserves comparability.

The runner collects requests for five seconds before submitting a batch. While one group waits for answers, the runner can ingest and retrieve the next groups. Set `--concurrency` from 1 to 32 to limit how many groups can wait at once. The default is 4.

Overloaded or expired requests get up to three attempts in total. Each HTTP attempt has a two-minute deadline, extended to ten minutes for downloading results. If batch creation times out, loses its connection or returns a server error, the runner stops that submission because Anthropic may already have created the batch.

Reasoning models (`o1`/`o3`/`o4` and `gpt-5` families) are called without `temperature`, which those endpoints reject, and with `max_completion_tokens` set to the benchmark budget plus a 4,096-token allowance. That limit covers reasoning and the visible answer together, so a model that reasons past the allowance can still run out; a reply cut off that way (`finish_reason: "length"`) fails the question, which counts as wrong. The manifest records the exact request settings under `reader.request` and `judge.request`.

Each command downloads its dataset on first use to `eval/data/` and refuses a file whose SHA256 differs from the pin (`--allow-unpinned` runs anyway and marks the run non-comparable). `--offline` requires cached dataset files. Use `--data` or `LONGMEMEVAL_PATH` / `LOCOMO_PATH` to select an existing copy.

| Benchmark | Dataset pin | Reader prompt | Judge | Default reader / judge |
|---|---|---|---|---|
| LongMemEval-S | `xiaowu0162/longmemeval-cleaned@98d7416c`, SHA256 `d6f21ea9…c442` | Official `run_generation.py` session template: `nl` history by default, `--history-format json`, `--cot` for the step-by-step variant, `--con` for chain-of-note (json only) | Official `evaluate_qa.py` task prompts, `yes` in the reply, 10 tokens | `gpt-4o-2024-08-06` / `gpt-4o-2024-08-06` |
| LoCoMo-10 | `snap-research/locomo@cbfbc1db`, SHA256 `79fa87e9…a698ff4` | Mem0 `ANSWER_PROMPT` instructions over retrieved session excerpts | Mem0 `ACCURACY_PROMPT` (`CORRECT`/`WRONG` JSON), plus the official LoCoMo token F1 | `gpt-4o-mini-2024-07-18` / `gpt-4o-mini-2024-07-18` |

Prompts are copied verbatim from LongMemEval `9e0b455f` and the mem0 `aae5989e` judge. The LoCoMo reader is adapted from mem0 `d85fcda`. LoCoMo category 5 (adversarial) is excluded from the main score as in the Mem0 protocol and added with `--include-adversarial`. Options: `--adapter` (default `agentmemory`), `--k` (default 10), `--reader-model`, `--judge-model`, `--concurrency` (questions in flight per ingested haystack, default 4), `--limit`, `--stratify N` (first N per question type), `--types a,b` (only these question types), `--out`.

LongMemEval-S follows `run_generation.py` exactly: `nl` history renders each turn as `role: content`, `json` renders the session's turns with Python's `json.dumps`, and the answer budget is 500 tokens (800 with `--cot`). `--con` first asks the reader model for a reading note on each retrieved session with the official chain-of-note prompt (500 tokens each), then answers from those notes; the notes are kept per question under `notes` in `receipts.ndjson` and counted under `usage.notes` in `summary.json`. A session recorded on several dates gets one note per date. `--note-model` writes the notes with another model on the reader's endpoint (e.g. `--reader-model claude-opus-5-5 --note-model claude-haiku-5-5`); `manifest.json` records it under `reader.notes.model` and `summary.json` as `noteModel` with `noteResponseModels`. The official modes (`--cot`, `--history-format json`, `--con`) count as standard runs: they do not block comparability, and the mode is recorded as `reader.mode` in `manifest.json` and `readerMode` in `summary.json`.

LoCoMo's `--categories 1,3` selects multi-hop and open-domain questions from the pinned dataset before stratification or limiting. The manifest records the selected categories and question IDs and marks it as a subset.

LoCoMo defaults to `--locomo-reader v2`, which asks for complete answers across sessions and permits grounded inference. It changes the historical reader protocol, so the summary marks it as non-leaderboard-comparable. Use `--locomo-reader v1` to reproduce the historical reader prompt. Both versions use the same Mem0 judge prompt.

Every run directory holds:

- `manifest.json`: git revision and dirty flag, source and dependency digests, exact invocation, dataset URL, revision, expected and actual SHA256, adapter, `k`, reader and judge model IDs, prompt sources and the endpoint (no key).
- `receipts.ndjson`: one line per question with the ranked session IDs, scores, gold flags and content hashes, the reader and judge prompt SHA256, requested and returned model IDs, request IDs, token usage, latency, raw outputs, the label and the failing phase if any.
- `hypotheses.jsonl`: `{question_id, hypothesis}` lines. For LongMemEval-S this is the format the official `evaluate_qa.py` reads, for an independent re-judge. A question that failed before producing an answer, or whose reasoning answer was cut off, gets an empty hypothesis; check `status` in `receipts.ndjson` and leave those placeholders out when reading a re-judge. LoCoMo IDs are `sample_id:index`, which `evaluate_qa.py` does not know, so re-judge a LoCoMo run from the `question`, `goldAnswer` and `reader.output` fields of `receipts.ndjson` with the mem0 judge.
- `summary.json`: accuracy over all planned questions (errors count as wrong), per-type accuracy, task-averaged accuracy, LoCoMo F1, retrieval hit rates, token totals, and `comparable` with reasons a run is not leaderboard-comparable. Questions with unresolved evidence (e.g. LoCoMo's `D:11:26`) keep those references in `retrieval.unresolvedEvidence` and are excluded from retrieval hit rates. Comparability requires a clean revision, the full pinned dataset, `k=10`, the standard judge at the default OpenAI endpoint, a reader on the OpenAI or Anthropic API that answers as the requested model, and no failures. Check `comparableBlockers` before quoting a result. Mock runs, LoCoMo's default v2 reader and adversarial LoCoMo runs block comparability. LongMemEval's official `--cot` mode alone does not.

`npm run eval:qa:smoke` uses an extractive reader and a containment judge on loopback. It runs one LongMemEval-S question per type and two LoCoMo questions per category, including adversarial. The default adapter is `bm25`. Other choices are `grep`, `agentmemory` and the four workspace modes. Use `npm run eval:qa:smoke -- --adapter workspace-session` after building the CLI and setting up the engine. It checks the pipeline with simulated answers.

## MemoryAgentBench: all four competencies

Use Python 3.10 through 3.13 with `venv` on Linux or macOS. The full run requires a budget and `OPENAI_API_KEY` in the environment. For keyless checks, use the smoke or mock command at the end of this section.

```sh
npm run eval:memoryagentbench
```

The default command builds AgentMemory from the checkout. It reuses an installed iii-engine that matches the pinned version. Otherwise it installs a checksum-verified copy in a separate benchmark cache without replacing the existing binary. If set, `AGENTMEMORY_EVAL_III` must point to the pinned version. The runner caches the Python evaluator environment and dataset under `eval/data/memoryagentbench/`. The first run needs network access.

The full run answers **3,671 questions** across 146 corpora in the pinned [ai-hyz/MemoryAgentBench revision](https://huggingface.co/datasets/ai-hyz/MemoryAgentBench/tree/7ea066982b140a19337e17e60d45d4076e042faf). Expect paid API calls and a longer runtime than the smoke. The runner checks each Parquet shard, the ReDial movie vocabulary and the Punkt tokenizer archive against pinned SHA256 hashes. Record the Python dependency versions alongside comparisons because sentence boundaries affect the chunks. See [data.ts](runner/qa/memoryagentbench/data.ts) and the run manifest.

| Competency | Sub-datasets | Published primary metric |
|---|---|---|
| Accurate Retrieval (2,000) | RULER QA1/QA2; EventQA full/64K/128K; LongMemEval-S* | Normalized substring exact match for RULER/EventQA; GPT-4o yes/no judge for LongMemEval-S* |
| Test-Time Learning (700) | ICL Banking77, CLINC150, NLU, TREC coarse/fine; ReDial | Exact match after official answer parsing for ICL; nearest-movie recall@5 for ReDial |
| Long-Range Understanding (171) | InfiniteBench book summarization; DetectiveQA | GPT-4o-2024-05-13 fluency-gated precision/recall F1 for summaries; exact match for DetectiveQA |
| Conflict Resolution (800) | FactConsolidation, single- and multi-hop at 6K/32K/64K/262K | Normalized substring exact match |

Reader prompts, sentence/token chunking, and evaluators come from [MemoryAgentBench `53802608`](https://github.com/HUST-AI-HYZ/MemoryAgentBench/tree/538026089d1a8a8eff05121d0db89b388f360eba): `utils/templates.py`, `utils/eval_other_utils.py`, `agent.py` (RAG), `configs/data_conf/`, and `llm_based_eval/{longmem_qa,summarization}_evaluate.py`. The runner sends the official nonempty 4,096-token sentence chunks through ordered `remember` writes once per corpus in an isolated iii sandbox. It then uses AgentMemory search for up to 10 distinct chunks per question, presents them in retrieval rank order, and uses the RAG reader prompt with `gpt-4o-mini-2024-07-18`. This measures the AgentMemory chunk-retrieval adapter, not upstream's optional fact-only AgentMemory bridge. The three InfiniteBench judge prompts use normal chat requests rather than the Batch API. There is no combined accuracy across unlike metrics.

Options: `--adapter` (default `agentmemory`), `--k` (10), `--reader-model`, `--judge-model` (override both standard judges), `--concurrency` (4), `--limit`, `--stratify N` (first N questions per sub-dataset), `--offline` (require cached dataset files), and `--out`. `OPENAI_BASE_URL` selects an OpenAI-compatible endpoint. Per-source means and all secondary metrics (e.g. EventQA all-elements recall, token F1, ROUGE-L/Lsum and ReDial recall@1/10) are in `summary.json`. The shared `manifest.json`, `receipts.ndjson`, and `hypotheses.jsonl` preserve the exact command, commit, dataset revision and digests, reader and every judge call, raw answers, metric results, and both unique run IDs and original upstream question IDs. Comparability requires a clean revision, the full pinned dataset, `k=10`, the standard reader and judges at the default OpenAI endpoint, and no failures. Mock runs are non-comparable.

```bash
npm run eval:memoryagentbench:smoke
npm run eval:memoryagentbench -- --mock --stratify 1 --adapter bm25
```

The first command uses nine synthetic questions and the live AgentMemory sandbox, exercises all four competencies and both judge protocols, and needs neither a key nor Hugging Face access. First use may still download the runtime dependencies and iii-engine. The second checks the real pinned files, chunker and all 22 sources with one question per source. Neither smoke produces a model or AgentMemory benchmark score.

## BEAM: 100K, 500K, 1M and 10M

From an installed checkout on Linux or macOS (Node.js, Python 3 on `PATH` for
the official dataset's Python-literal probing questions), set `OPENAI_API_KEY`
and run one of:

```sh
npm run eval:beam -- --tier 100K
npm run eval:beam -- --tier 500K
npm run eval:beam -- --tier 1M
npm run eval:beam -- --tier 10M
```

The command builds the CLI, uses or downloads the checksum-verified pinned iii
binary, and caches the official Parquet shards in `eval/data/beam/`. It uses
[`Mohammadta/BEAM@3205395e`](https://huggingface.co/datasets/Mohammadta/BEAM/tree/3205395e897e7318c7b094ef4e6047b9b82dbb03)
for the first three tiers (the paper calls 100K “128K”) and
[`Mohammadta/BEAM-10M@9b209619`](https://huggingface.co/datasets/Mohammadta/BEAM-10M/tree/9b2096193fe74e2837e4713e483351e19817773c)
for 10M. The manifest records the full revision and actual and expected SHA256
for every shard. `--data /path/to/directory --offline` uses local shards and an
installed or cached engine. The full tiers run 400, 700, 700 and 200 questions;
budget for an answer call and multiple judge calls per question.

Each conversation is ingested into a fresh agentmemory sandbox as chronological
role/content chunks of at most 8,000 characters. The reader sees the top 10
retrieved chunks in conversation order, not the full history or any rubrics.
The reader and judge default to `gpt-4.1-mini-2025-04-14`; the API endpoint and
models can be changed as above.

`summary.json` → `beamScore` reports the BEAM metric, not binary accuracy.
The [official nugget prompt](https://github.com/mohammadtavakoli78/BEAM/blob/b2da22eac88bb0874c64665f13457eb99835774a/src/prompts.py#L11547)
scores each criterion separately as 0, 0.5 or 1; their mean is the question
score. For event ordering, BEAM's
[reporter](https://github.com/mohammadtavakoli78/BEAM/blob/b2da22eac88bb0874c64665f13457eb99835774a/src/evaluation/report_results.py)
uses normalized Kendall τ-b after judge-assisted event matching; the receipts
still include the event-ordering nugget grades. Scores are averaged within
each conversation by ability, then across conversations and across abilities.
Failed questions suppress the BEAM aggregate. Per-question receipts contain
the retrieved chunk IDs, generated answer, dataset reference (or expected
compliance), separate rubric, and each judge call's nugget score and rationale
or event-match verdict. The manifest also records the command,
git commit and model IDs. A subset, mock run or nonstandard judge is marked
non-comparable.

```sh
npm run eval:beam -- --smoke
```

The smoke run uses a bundled synthetic BEAM-format fixture, real agentmemory
retrieval, and deterministic local reader/judge stubs; it needs no API key or
benchmark dataset download. The first run may download iii. Its receipts
verify the pipeline only, not benchmark performance.

## Answer accuracy: PersonaMem

For the full reader run on Linux or macOS with Node 22, provide `OPENAI_API_KEY` in the environment or configure a separate reader endpoint with `READER_BASE_URL` and `READER_API_KEY`. Check the reader cost before starting.

```sh
npm run eval:personamem           # all 589 questions in the official 32k split
```

The command builds AgentMemory, installs checksum-verified iii 0.25.1 if absent, and downloads and verifies both PersonaMem files on first use. Use `AGENTMEMORY_EVAL_III` to point to an existing pinned binary, and `-- --offline` to use cached data without downloading it. `OPENAI_BASE_URL` can select an OpenAI-compatible endpoint. The default reader is `gpt-4o-mini-2024-07-18`; override it with `-- --reader-model MODEL`. No second model or judge API key is needed.

- Select `-- --split 128k` or `-- --split 1M` to run all questions in that context-length split instead. The split and both immutable file digests are recorded; compare scores for the same split. Larger splits can take substantially longer. `--limit N` runs a non-comparable development subset.
- The harness uses the original [bowen-upenn/PersonaMem dataset](https://huggingface.co/datasets/bowen-upenn/PersonaMem/tree/a8076d5608c93ba2a28983cd78aa99b01a163ae7) (not v2 or v3). It follows the upstream question-specific history cutoff, ingests consecutive four-message chunks into an isolated AgentMemory sandbox, and retrieves the top 10 chunks by default (`--k` changes this). Only questions sharing the exact history prefix share a sandbox. The reader gets those chunks in original order and the published choices, not the gold answer or later history.
- The pinned [official `extract_answer`](https://github.com/bowen-upenn/PersonaMem/blob/d07e6ade22e85e0e5d562247323a9c3e07553226/inference_standalone_openai.py#L48-L78) is ported to TypeScript for local scoring. It checks the final-answer section first, then falls back to the whole reply as upstream does. The main metric is the fraction of questions answered correctly. Failed calls block comparability. The reader uses retrieved excerpts rather than the official baseline's entire conversation, so report it as a retrieval-augmented PersonaMem result.
- The run directory under `eval/reports/` (or `--out DIR`) contains `manifest.json` (git commit, invocation, dataset revision and both SHA256s, reader model, scorer and retrieval settings), `receipts.ndjson` (question ID, ranked context IDs, raw answer, requested/returned model IDs, gold option and correctness), `hypotheses.jsonl` and `summary.json`.

`npm run eval:personamem:smoke` runs the same retrieval and scoring path against a tiny synthetic dataset and a local deterministic reader with no key. It must find the correct options in retrieved history to pass. Its result is a plumbing check, not a benchmark score.

## Retrieval metrics and receipts

For `eval:longmemeval` and `eval:coding-life`, each adapter initializes a separate search history for each question. Ranked IDs are deduplicated before taking the first k distinct source sessions.

- **Precision@k**: retrieved gold sessions divided by k, including unused slots.
- **Fractional recall@k**: retrieved gold sessions divided by all required gold sessions.
- **Strict recall-all@k**: 1 only when every required source is retrieved.
- **Any hit**: at least one required source, reported separately.
- **Strict success over attempts**: complete-evidence successes divided by all answerable attempts, including errors.

Unanswerable questions have null retrieval metrics and separate attempted/completed/failed counts. Returning nothing is not proof of a correct abstention. Answerable questions with empty gold, missing gold sources, duplicate gold IDs, unknown returned sources, malformed adapter output, and non-finite scores cannot silently improve accuracy.

Reports go to a fresh, gitignored `eval/reports/<run>/` directory:

- `manifest.json`: code, dependency, dataset and selection fingerprints; built artifacts and engine hash for HTTP runs.
- `scores.ndjson`: every attempted case, explicit failure phase, ingestion time and query time.
- `evidence.ndjson`: returned source IDs, scores, content hashes, and controller-only gold IDs.
- `summary.json`: attempted/completed/failed coverage and metrics by adapter/type.

Query timing excludes initialization and cleanup. Ingestion timing includes sandbox startup for the HTTP adapter. Latency figures are diagnostic, with no warmup or repeated timing trials. No reader/judge tokens or dollars are measured. Existing output directories are refused; there is no mixed-configuration resume. Interrupted runs lack a complete summary and cannot support a claim. Keep private datasets and their receipts private.

## Compare before and after

To find the specific questions that changed, run the same retrieval command
before and after an edit with separate output directories. For example,
use `npm run eval:coding-life -- --adapters bm25 --out eval/reports/before`,
repeat with `--out eval/reports/after`, then run

```sh
npm run --silent eval:compare -- \
  --baseline eval/reports/before --baseline-adapter agentmemory-bm25-component \
  --candidate eval/reports/after --candidate-adapter agentmemory-bm25-component \
  --fail-on-regression
```

For an immediate example, compare two adapters in one archived run.

```sh
npm run --silent eval:compare -- \
  --baseline docs/benchmarks/receipts/2026-10-28/longmemeval \
  --baseline-adapter grep --candidate-adapter agentmemory-bm25-component
```

The comparison accepts `distinct-session-retrieval-v2` reports from
`eval:longmemeval` and `eval:coding-life`, including compressed receipts.
It checks that both runs finished, match on data hashes, transformation,
retrieval unit, depth, questions, types and gold IDs, then recomputes
the selected adapters' scores from distinct returned sessions. Review
source fingerprints and adapter settings in each manifest separately.

Use `--at K` for a shorter prefix of a recorded ranking. Both runs must
have the same original depth. The CLI first verifies the full receipts,
then deduplicates source IDs before applying the smaller cutoff. For strict
coverage, `maxPossible` counts questions with at most K required sources.
Questions above that limit still count as misses.

The default metric requires all evidence. Use `--metric hit` for any
evidence. Output includes gains, regressions and shared misses by ID, with
counts by question type. Unanswerable questions are counted separately.
An invalid comparison exits 2. With `--fail-on-regression`, any lost case
exits 1 even when more questions improved. Keep sensitive IDs private.

To check whether a skill selects the right tools, run
`npm run eval:skills -- --help` and follow the
[paired skill example](../plugin/skills/write-agentmemory-skill/EXAMPLES.md).
It uses independent action traces with separate development and holdout cases.
Evaluate tool selection and retrieval separately.

## Original lifecycle fixture

`eval:lifecycle` runs `coding-memory-lifecycle-v1`, an original synthetic fixture, through the public REST API. It checks positive recall, supersession, project filtering, full-content expansion, forgetting, capture provenance, restart persistence, and creating an Action record from retrieved text. Missing-memory and conflicting-memory controls require abstention; the conflict control first proves both memories were retrieved.

The reader is a deterministic command selector over returned text. The fixture creates an Action record and verifies its stored arguments/provenance. It does not run shell commands or measure LLM reasoning. All assertions must pass for a successful exit; current runtime failures remain red rather than being marked expected failures.

## Methodology and publication

`eval:recall` runs a synthetic saved-memory regression against the built CLI and
iii. Each of five queries has one long saved memory and 360 short tool observations;
a separate-project memory tests scope preservation. It checks filtering before
retrieval limits, all recall formats over REST and MCP, tiny-budget disclosure,
full-content expansion, observation-only search, and restart persistence.
It also checks filename lookup across a restart, identical lessons in separate
projects and a REST write retried through MCP with the same evidence. Reports
include mixed and memory-only result IDs, source fingerprints, and every check.
The distractors exceed both keyword and hybrid candidate windows, and the mixed
search control must miss the saved record before filtered recall is tested.
These checks measure the response contract on a development fixture, not general
answer accuracy or competitor performance.

Useful methods were adapted from [gbrain-evals](https://github.com/garrytan/gbrain-evals) (strict evidence and lifecycle controls), [Mem0 memory-benchmarks](https://github.com/mem0ai/memory-benchmarks) (long-history coverage), [DolphinBench](https://github.com/mem0ai/dolphinbench) (memory-to-action checks), and [Supermemory MemoryBench](https://github.com/supermemoryai/memorybench) (provider separation and per-case reporting). This is an independent implementation, not an official run of those suites.

A public competitive claim requires the same dataset revision and split, ingestion semantics, context budget, reader model/prompt, judge/rubric, retries and failure accounting across systems. Publish full per-case receipts, operational failure rates, phase costs and paired uncertainty estimates. Keep development tuning separate from held-out evaluation; freeze configuration before the held-out run. A tie or a small selected slice does not establish leadership. Vendor headline answer scores cannot be compared with these retrieval scores.

The [cross-tool comparison data](../website/public/comparison-runs.json) records a separate local text coverage study. Its LoCoMo questions require resolvable turns. The session-level explorer can score questions with only resolvable session IDs. BEAM's published execution counts used simulated answers and grades. See the [benchmark guide](../docs/benchmarks/README.md) for the scope of each measurement.

To add an adapter, implement `Adapter<State>` in `runner/types.ts` and register it in `runner/cli.ts`. `init` receives only projected session fields and non-secret configuration; `query` receives the question and optional question date. Return actual retrieved text and source IDs. Clean partially initialized resources before throwing from `init`, and implement `teardown` for successful initialization. Configuration is recorded in receipts, so never put credentials there.
