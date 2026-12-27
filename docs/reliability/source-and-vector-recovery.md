# Source retention and vector recovery

Compressed observations retain sanitized source fields for replay and export. The source lives in the same observation row and follows its deletion lifecycle. Search, context expansion, observation listings, shared feeds, and compressed live updates continue to return summaries without the retained source.

## Storage and token bounds

Each serialized source is capped at 16 KiB, including its metadata. Oversized fields retain a prefix and set `truncated: true`; `originalBytes` records the source size before truncation. Previously discarded source cannot be reconstructed. Replay reports source availability and truncation separately for every observation.

Live compression and imports allocate new source from an 8 MiB session budget after subtracting already-retained source. Available response space can reduce that budget further. Existing source above the allowance is preserved, with no additional source allocated; it is not retroactively capped. Imports report `sourceTruncated` and `sourceOmitted`; omission preserves the summary when even source metadata will not fit. A batch that already fits keeps its source unchanged. Live writes and imports share the existing per-session write lock while checking the budget and writing observations. Model calls happen outside the compression write lock. JSONL observation writes run in sequential batches of 20.

These locks coordinate one worker process. They do not provide distributed transactions. JSONL imports commit one file at a time, so a rejected later file can leave earlier files imported. Raising the ordinary capture limit of 500 observations does not raise the retained-source allowance; summary data and temporary raw observations have separate storage and response-size requirements.

Failed opt-in model compression keeps a searchable synthetic observation and retryable status. See [compression recovery](compression-recovery.md) for scoped inspection and explicit retries of failed or legacy raw observations.

Retention adds storage and serialization work. It does not enable model compression, inject extra source into ordinary recall, or add a queue. Explicit replay and export responses can be larger and can consume agent context if an agent requests them.

## First checkpoint and crash window

A fresh vector index schedules its first checkpoint within five seconds of completed vector work, or sooner when the configured interval requires it. Subsequent checkpoints use the configured interval, which defaults to 600,000 ms. Saves write changed vector entries with bounded concurrency rather than rewriting the full index per observation.

Five seconds is a scheduling bound, not a disk-durability guarantee. Pending vector changes are also recorded separately in the state store; startup can replay persisted entries without embedding them again. Checkpoint writes clear the pending entries they cover. Both the log and checkpoints are subject to the storage backend's persistence window, so a crash can still lose a change not yet persisted.

Status distinguishes active vector backfill from backfill waiting for explicit opt-in. Missing vectors do not silently trigger unlimited embedding calls. Keyword recovery remains independent of vector coverage.

### Downgrading after offline deletions

Older workers check vector widths before applying pending deletions. If the last vector from a previous model was deleted while embeddings were offline, the saved checkpoint can still contain it. Pinning the new width alone can leave the older worker unable to start.

1. Back up the store and pause new writes. If recovery was interrupted, restart the current version with the intended embedding model available. Leave automatic index deletion disabled.
2. Check `indexPersistence` in the authenticated `GET /agentmemory/status?format=json` response. After replay, wait for `vector.lastSavedAt` to show a successful save covering the deletions. Confirm `saving` is false, `pendingChanges` and `pendingLog` are zero, and both `vector.lastError` and `pendingLogError` are clear. Repair storage errors and retry on the current version if needed.
3. Stop the worker cleanly and pin the verified width using `OPENAI_EMBEDDING_DIMENSIONS` or `OPENROUTER_EMBEDDING_DIMENSIONS` as appropriate. Verify that the older version starts against an isolated copy of the saved store before switching over.

### Reusing a completed capture embedding

A worker can stop after the iii file store acknowledges a vector but before it writes that vector to disk. With local capture spooling enabled, AgentMemory keeps a short-lived encrypted copy of each eligible capture embedding in `<data dir>/capture-vectors`. Recovery first needs the observation from the state store or a replayed capture with the same event ID. A file alone cannot recreate a deleted observation. Existing vectors take precedence.

The files contain encrypted vector bytes and an authentication tag. The worker derives a key from the server secret, data directory, application version and provider configuration. Reuse requires the same observation, capture key, session, agent and embedding text. Changing the model, endpoint, dimensions or server secret prevents reuse. The cache supports the standard OpenAI endpoint, OpenRouter, Cohere, Gemini and Voyage. Local models and custom OpenAI-compatible endpoints can replace weights under the same name, so the worker skips receipts for them. It also skips receipts with Redis, disabled spooling or unrecognized providers.

The cache tracks up to 256 embeddings of at most 4,096 dimensions each. Reuse expires after the capture durability window. On restart the worker allows at least 60 seconds for recovery, subject to a one-hour limit from the original write. Shutdown preserves completed receipts until expiry because the state worker may still be saving its last changes. A write still in progress when the cache closes is discarded on completion. The next start checks any remaining files.

Removing or replacing a vector also invalidates its receipt. If deletion fails, the running worker excludes that path from reuse and retries deletion every 30 seconds. A filesystem error can delay physical removal beyond the reuse limit. Ordinary JSON exports exclude receipts. Git snapshots stage and commit only `state.json`, even when the snapshot and data directories overlap. This does not remove files from earlier commits.

This is a process-crash optimization. Writes use the operating system's file cache without an extra disk sync per event. A failed write, corrupt file, full cache or power loss can require another embedding call. Capture acknowledgment, spool replay and the existing backfill policy remain independent.

## Resuming missing vector coverage

A full-store recovery marker stays in StateKV until the planned recovery is complete and its vector checkpoint succeeds. The checkpoint retains the active cutoff and widens its fallback to full recovery before completion, so a crash during marker deletion cannot lose a queued record whose timestamp moved backwards. Coverage is checked again after deletion, including snapshot replacements that keep old timestamps. Dimension resets and unreadable or wrong-dimension pending entries require full recovery. They no longer reuse the discarded checkpoint's timestamp as a cutoff.

Full recovery requires `AGENTMEMORY_VECTOR_BACKFILL=all` on each start. Each start processes at most `AGENTMEMORY_VECTOR_BACKFILL_MAX` missing records (default 500); remaining records stay pending and resume on the next start. A start means a new worker process: run `agentmemory stop`, then start it again. Starting the CLI while the daemon is running attaches to the running worker and does not resume the backfill. Status reports the backfill as paused with this reason until then. Existing vectors are reused. After completion, the checkpoint conservatively retains full recovery intent until a later ordinary checkpoint clears it, including after incremental recovery. If the process restarts before then, newly missing historical vectors still require the full-recovery opt-in; already-covered records incur no embedding calls. Removing the opt-in pauses old-record embeddings, and keyword search remains available. Explicit all-mode also checks old missing records in checkpoints created before this recovery marker existed.

Incremental recovery plans only records after its saved cutoff and processes successive bounded batches without requiring full-recovery opt-in for that run. Before embeddings start, it saves full restart intent. If a queued record is replaced with an older timestamp, that ID stays in the active coverage check. An interrupted incremental run therefore requires full-recovery opt-in on the next start; this prevents historical replacements from disappearing behind the old cutoff. If the restart intent cannot be saved, background embeddings and vector checkpoints stay paused. Provider failures, incomplete source scans and failed vector checkpoints retain recovery intent. A failed recovery-marker read or write pauses vector checkpoints and backfill until restart, preserving the previous cutoff while keyword search and source capture stay available. Repair access to the state store and restart to retry. The marker uses the existing index state scope and accepts the previous incremental marker format.

Run `npm run test:vector-recovery:packaged -- --tarball /path/to/package.tgz --engine /path/to/iii` after building and packing. The gate installs the tarball in an isolated home, runs the pinned native engine and a deterministic local embedding endpoint, and checks full recovery across forced restarts, opt-in withdrawal, provider outage, dimension changes, an empty saved checkpoint, an absent marker with checkpoint recovery intent, writes during backfill, and keyword search plus capture during recovery quarantine. `--dependencies /path/to/node_modules` reuses cached dependencies for offline runs; it does not establish clean-install compatibility.

## Changing the embedding model

Vectors from models of different widths cannot be compared. When the saved vectors do not fit the active model, agentmemory starts with keyword and graph search, leaves the saved vectors on disk and reports `vector-width-mismatch` in `agentmemory status`. Choose one and restart:

- Switch back to the model that wrote the vectors. They load again, and records deleted in the meantime stay deleted.
- Set `AGENTMEMORY_DROP_STALE_INDEX=true` and `AGENTMEMORY_VECTOR_BACKFILL=all` to discard them and embed every record with the current model. Remove `AGENTMEMORY_DROP_STALE_INDEX` afterwards.

## Verification

Validation used main `ab3e4efd282659b87d31b36c8514c6bc6b871f0b` as the baseline and an installed package built from the fix branch. Synthetic records and a deterministic local embedding fixture exercised persistence, not semantic retrieval quality.

- The baseline lost long source tails and had zero recovered vectors before its first scheduled checkpoint. The fixed package retained all 20 source records and vectors after a completed checkpoint, a six-second storage-persistence opportunity, and forced worker/service termination.
- Embedding requests stayed at 21 across restart: 20 captures and one search. The ordinary search response stayed at 4,288 wire bytes on both builds; capture hooks emitted no context.
- A 1,000-record import remained readable with explicit truncation. Three subsequent live captures preserved their summaries, truncated one source to the remaining allowance, and omitted the other two sources. Two concurrent 600-record imports remained readable as a 1,200-record session, with source omissions reported for the exhausted budget.
- The full suite passed 2,099 tests with one skipped; build and skill validation passed. Type checking reported the same 29 existing diagnostics as the baseline, with none added.

The initial 20-record fixed fixture used 156,762 bytes of state files versus 41,682 bytes on the baseline. Combined worker/service RSS after restart was 181,488 KiB versus 180,032 KiB. These are point measurements, not capacity or CPU benchmarks; the disk difference includes both retained source and saved vectors.
