# Replaying local evaluations

Use these runs to diagnose missed evidence and wrong answers before paying for a matched benchmark. The adapters run inside the evaluation harness. None changes the production search path. The extra embeddings and pair scoring have their own cost.

Use Node 24 and the pinned Python environments in the [evaluation guide](../../eval/README.md). Choose a new output directory for each run. The examples assume populated dataset and model caches. On a first run, omit `--offline` to download the pinned files. Keep the other switches. `--offline` controls downloads and does not disable paid inference by itself.

## Preparing questions without model calls to a provider

```sh
npm run eval:longmemeval:qa -- --offline --adapter bm25 --k 45 --longmemeval-reader compact-bge --context-tokens 5012 --prepare-only --save-prompts --out eval/reports/local-long
npm run eval:locomo -- --offline --adapter bm25 --k 30 --locomo-reader compact-bge-dated --context-tokens 4760 --prepare-only --save-prompts --out eval/reports/local-loco
npm run eval:beam -- --offline --tier 10M --adapter beam-hybrid --k 60 --context-tokens 13868 --prepare-only --save-prompts --out eval/reports/local-beam
npm run eval:atmbench -- --offline --adapter atm-hybrid-rerank --concise --prepare-only --out eval/reports/local-atm
```

For a separate LongMemEval-S run, use `--longmemeval-reader compact-bge-context --k 30` and a new output directory. This option combines BM25 with the strongest user statement in each session. It uses the opening messages to find related conversations, reusing the same local embeddings. For sequences, the ranker reduces the weight of repeated dates after two sessions on the same day. A named weekday gets extra weight only if at least three distinct dates in the top five support it. These adjustments keep the first result and the same ten candidates. Keyword indexing limits each assistant reply to 200 characters when the session includes a user message. The reader packs excerpts from the original messages. Compare the recorded session IDs for top-five retrieval and the complete turns for prompt coverage. Only a graded reader run measures answer accuracy.

Use the full split without a question limit. LoCoMo covers categories 1 through 4. The dated reader converts relative dates using the timestamp of the speaker's turn. BEAM combines lexical chunks with individual user messages and reserves up to an eighth of the input, capped at 1,700 tokens, for standing instructions. For the 100K, 500K and 1M tiers, use `--k 30` and caps of 6,095, 6,096 and 6,090 respectively. All caps use o200k_base.

ATM-Bench searches the full text and stores one vector per record. Email summaries and a blend of short and detailed visual descriptions feed the vector index. Images and videos also draw context from original records within four hours. Missing times skip that step. The hybrid ranker favors an unambiguous month or year, then the local pair model rescores the first ten of thirty candidates. The 5,267-token cap includes the question and instructions.

BEAM removes dataset annotations from both speakers before it splits messages into chunks. New manifests record `beamInput: conversation-v2`. The audit can reconstruct older runs with their original input. Regenerate any local prompts that still contain annotations before scoring.

Check the complete prompt file before sending requests to a model. The check verifies question IDs, question text, token counts, digests and the absence of BEAM reference markers.

```sh
npm run eval:qa:audit-local -- --check-prompts --benchmark beam --tier 10M --prompts eval/reports/local-beam/prompts.ndjson --context-tokens 13868
```

Use the same dataset path as the preparation run if you set `--data`. For `longmemeval-s`, `locomo` or `atmbench`, omit `--tier` and set the corresponding input limit. Compare `promptSetSha256` with the later replay to confirm the same inputs were scored. This check produces no answer grade.

Add `--beam-reader dated` to the BEAM hybrid command to try the dated reader. For time and sequence questions it includes the opening user messages of dated sessions in conversation order, using at most 40% of the same input budget. For time questions it also dates retrieved user messages. It uses only unambiguous chat timestamps. Missing or contradictory dates stay unknown. The reader distinguishes when a message was sent from the date of an event in it. The index and retrieval ranks are identical for the two readers on the same cleaned history.

Keep `prompts.ndjson`, predictions and judge outputs private under `eval/reports/`. They can contain benchmark text. Pass only the prepared prompt to the reader. Freeze the answers before applying reference answers, judge prompts or exclusions.

## Checking recorded model calls

```sh
npm run eval:qa:audit-local -- --benchmark locomo --context-tokens 4760 --prompts eval/reports/local-loco/prompts.ndjson --responses eval/reports/local-loco/responses.ndjson
```

Supply one JSON line per question with `id`, `reader` and `judges`. The reader is a single call. Judges are an ordered array of calls, one per BEAM rubric criterion, one per binary answer, or empty for ATM-Bench questions graded by code. Each call contains `model`, `modelSha256`, `promptSha256` (the UTF-8 text before chat formatting), positive native `inputTokens` and `outputTokens`, `finish` equal to `stop`, and the original `output` string.

The default audit rejects incomplete calls. If the run used a fixed generation cap, pass `--reader-max-tokens` with that cap. For example, use `--reader-max-tokens 384` if each reader call was limited to 384 output tokens. Keep the partial text and an empty `judges` array for each `length` finish. It must use exactly the declared cap and scores zero. No completed answer can exceed the cap. Judges and calibration calls still require `stop`. The report includes `truncated` across all questions and `retainedTruncated` after exclusions.

Use `--benchmark longmemeval-s`, `locomo`, `beam` or `atmbench` with the matching token cap. BEAM also requires `--tier` and `--exclusions` pointing to the [pinned CSV](https://supermemory.ai/_astro/beam-bugs-confirmed.D2o4VYyG.csv) from the [BEAM audit](https://supermemory.ai/blog/beam-benchmark-bugs/). Grade every question before applying the exclusion list. The report includes both the full and retained scores. Event ordering here measures coverage of the requested events. It does not grade their order.

Before grading BEAM, run `npm run --silent eval:qa:audit-local -- --print-beam-controls`. Send those three prompts through the same judge and decoder as the benchmark. Save each result as one JSON line with `id` and `judge` (the call format above), then supply that file with `--controls`. Include the same `setupSha256` on each BEAM judge call, computed from the fixed inference configuration including the chat template, decoding options and response schema. Exclude credentials and per-question inputs.

The controls check full, partial and zero credit. The report lists the number of real judgments at each score in `gradeCounts`, including judgments on questions later excluded. Every judgment must include a nonempty reason. Some constrained decoders that accept only the literal numbers `0`, `0.5` and `1` can force the next token after `0.` to be `5`. Allow the exact decimals in the rubric, including `0.0`. The checks validate the scoring scale and run separately from the benchmark denominator. They do not establish agreement with another judge.

The replay checks dataset pins, question IDs, prompt hashes, token budgets, model consistency and judge inputs. It recomputes the aggregate. It cannot authenticate the origin of submitted text, establish that a model ran, or verify a retrieval algorithm from prompts alone. Preserve the preparation manifest, retrieval receipts, raw inference records and model digests separately. Changing the reader, judge, prompt or scoring rule prevents a controlled comparison with another system.

## Running local task readers

```sh
npm run eval:personamem:local -- --offline --split 32k
npm run eval:memoryagentbench:local -- --offline --task classification
npm run eval:memoryagentbench:local -- --offline --task events
npm run eval:memoryagentbench:local -- --offline --task facts
npm run eval:memoryagentbench:local -- --offline --task recommendations
npm run eval:enterpriseragbench -- --retrieval-only --adapter evidence
npm run eval:enterpriseragbench -- --retrieval-only --adapter evidence-window
```

PersonaMem also accepts `128k` and `1M`. The default reader selects an option from messages before each question's cutoff. Ties earn zero.

For a local model run, prepare the split first. The compact reader (`persona-compact-v3`) can resolve a request for ideas or several options when earlier user messages favor one choice. For the broader requests for options, it defers to the model if the user asks about past or changing preferences, if a choice expresses an exclusion, or if several choices describe a change. For other direct questions, it checks for at least two matching terms and affirmative evidence in two different user messages. The leading choice must score at least 50% above the runner-up. The reader sends the remaining questions to the model with up to 12 earlier user messages in chronological order. The 700-token excerpt allowance excludes instructions, the question and the options.

```bash
npm run eval:personamem:local -- --offline --split 32k --prepare-only --out eval/reports/persona-prompts
npm run eval:personamem:local -- --offline --split 32k --score eval/reports/persona-replies.ndjson
```

Generate one reply per row of `persona-prompts/prompts.ndjson`. Save `id`, `promptSha256`, `model`, `modelSha256` (weights), `setupSha256` (runner and decoding settings), `inputTokens`, `outputTokens`, `finish` and `output` as NDJSON. Use lowercase SHA-256 hex digests. The output is a string such as `{"choice":"b"}`, with a single letter from a to d. A `length` finish or empty answer earns zero. A completed answer uses `stop`. Replay regenerates the prompts and local choices, rejects mixed model settings and requires the complete split. The token averages include zero tokens for local choices. Keep prompt and response files private.

MemoryAgentBench evaluates classification, event QA, fact consolidation and movie recommendations separately. For classification, each history supplies its own labeled examples. A validation fold selects cosine voting, a linear softmax classifier or a blend of softmax and ridge regression. Repeated copies of an example count once in both training and validation. The vocabulary and class weights come from the training fold. The selected method then refits on the full history. The fact reader applies updates to structured statements. The event reader locates each question’s preceding events in the story and scores alternatives using nearby passages. It reuses only the locations and match scores of repeated events. Each question supplies its own history and choices. The pinned scorer evaluates these predictions for exact or substring matches.

The ReDial reader learns which movies and words occur together in the provided dialogues. Release years distinguish titles from ordinary words. The reader scores title and word associations, then reranks the first ten candidates using recent mentions, the order of past recommendations and how closely the surrounding movies match the conversation. It returns 20 titles per question, excluding ones already identified in that conversation. The pinned scorer calculates the fraction of reference titles in the first five suggestions, averaged over 200 questions. This is Recall@5. Report each task separately.

EnterpriseRAG-Bench reports mean recall at ten over questions with labeled documents. The report counts unlabeled questions separately and records the digest of the ranking. The optional `evidence-window` adapter reorders the first 100 lexical results. It rewards distinct query terms found within 140 characters and ordered pairs separated by at most 18 characters. Each pair counts once. The adapter passes 12 ranked documents to the same retrieval scorer as `evidence`. Both index the same text. The full corpus is large. The retrieval run skips reader and judge execution and cannot produce an answer accuracy score.
