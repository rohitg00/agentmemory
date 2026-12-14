# <date> · <workload and metric>

Report what was measured, the result with its denominator, and the most important limitation. Identify any settings chosen after looking at the evaluation questions.

## Run record

| Field | Value |
| --- | --- |
| Code | Commit, working tree state, runner and adapter |
| Environment | OS, hardware, Node, engine, Python and dependency versions as applicable |
| Input | Dataset, pinned revision, SHA256, split, selection rule, sample size and exclusions |
| Storage | Session or passage boundaries, ingestion method, scope, persistent state and restart policy |
| Retrieval | Ranking, embedding model and revision, reranking, distinct result unit and cutoff |
| Context | Tokenizer, budget, truncation and ordering |
| Generation | Real or simulated reader, note model, judge, prompt versions, retries and token caps |
| Metric | Scorer revision, numerator, denominator and error policy |

## Results

| Configuration | Attempted | Completed | Failed | Eligible for metric | Result and unit |
| --- | ---: | ---: | ---: | ---: | ---: |
| <baseline> | | | | | |
| <candidate> | | | | | |

List unanswerable and unresolved cases separately. Give results by question type or split where useful. For paired runs report wins, losses, shared hits and misses on the same inputs. For timing, distinguish indexing, querying and generation, and report warm-up, repetition and latency percentiles. Describe any real spend separately from estimated costs.

## Reproduce

Record the exact commands from a fresh checkout, including required data preparation. Use environment variable names only for credentials. Link the runner, manifest, summary and any shareable per-case evidence. Keep sensitive transcripts and private receipts out of the repository.

## Interpretation

State whether this is a fixture check, retrieval measurement, cost estimate, answer evaluation or action score. For scored runs include the runner's comparability flags and reasons, plus any additional limits on comparisons. Identify the question groups where performance declined.
