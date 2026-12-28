# State storage

AgentMemory stores sessions, observations, memories and related records in a file-backed key-value store by default. Redis is an optional backend. `agentmemory status` and the viewer's Health page report the active backend and whether it responds, without exposing its connection URL.

## File storage

The default store holds records in memory and periodically writes them to `state_store.db` under the selected data directory. CLI and Docker deployments use a two-second save interval. `AGENTMEMORY_STATE_SAVE_INTERVAL_MS` changes that interval, from 100 to 3,600,000 milliseconds.

An accepted write is not necessarily on disk yet. Capture clients retain acknowledged events for the configured save interval plus a safety margin and replay them after a restart when needed. This does not establish power-loss durability for every API write. Stop AgentMemory cleanly before taking a filesystem backup, and preserve the entire data directory.

The state worker saves each scope as one value and cannot save a scope past 1 GiB. `agentmemory status` and the Health page report `state-scope-limit` when a scope that holds every record of one kind passes half of that. Insight records written before their source lists were capped shrink in the insight sweep, which runs ten minutes after a start and then once a day.

The capture inbox accepts up to 256 MiB of payloads by default across ordinary, Codex and recovery queues. `AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES` changes this limit. File storage also reserves 4 KiB per queued event for headers and retry errors and keeps payloads plus that reserve within 512 MiB. This leaves room for fields stored twice. Redis uses the configured payload limit without the file storage ceiling.

### Queued Codex turns

In shared mode, a queued turn keeps its original identity when the same agent resumes the session in another project. Changing the agent or forgetting the session invalidates the queued turn.

Keep hook and daemon clocks synchronized. When a spooled turn first arrives after a whole-session forget, the daemon rejects it if the hook queued it at or before the deletion time. A slow hook clock can make a new turn look old, and a fast clock can make an old turn look new. Check the daemon log and the rejected count from `agentmemory capture --drain`. Rejected turns leave the spool. Use a new session ID for work after a forget.

### Retained Codex turns and older workers

Keep a worker that understands retained turns on any store that has used them. Before switching versions, pause hooks and check `agentmemory capture` for pending events and local spool files. Resolve those events on the current worker. If an older worker is necessary, use a separate store and keep its hooks and spool separate.

An older worker can report a successful forget while leaving text pages or queued turns behind. On return to a compatible worker, cleanup can recover native turn pages from surviving deletion receipts. Retries for a turn queued against an existing session check its original start, project and agent. A missing receipt, an older queue entry without that identity, or a first turn queued before the session existed can leave too little evidence to establish what was deleted. Do not rely on a downgrade and restart to erase retained data.

### Git snapshots

With `SNAPSHOT_ENABLED=true`, `POST /agentmemory/snapshot/create` commits the store to `state.json` in the snapshot directory. A snapshot holds sessions, observations, memories, summaries, profiles, access logs, the graph, lessons, insights, crystals, facts, procedures, actions, routines and their runs, signals, checkpoints, slots, commit links, relations, superseded graph links, image references and image vectors. It does not hold leases, audit entries, mesh peers, workspaces, team records, search indexes or the image files themselves. Search indexes are rebuilt from the restored records.

If the store contains retained Codex turns, Git also commits their full text under `turn-text/<sha256>.txt`. Use a dedicated private snapshot repository and reserve `turn-text/` for AgentMemory. Forgetting a live turn leaves its text in earlier commits, clones and exports. Restoring an older snapshot or importing an earlier export can make it searchable again, even if capture is now off. Restore only trusted archives and apply your deletion policy to each copy.

`POST /agentmemory/snapshot/restore` takes a `commitHash` and a `mode`:

- `merge` is the default. It writes the snapshot's sessions, observations, memories, access logs and graph over the current store and keeps everything made since. Images of the restored records are searchable again if their files are still on disk.
- `replace` returns the store to the snapshot and deletes records made since. It first commits the current state, checks that this commit can be restored, and returns it as `previousCommit`, so you can go back. Images captured since stay on disk for that until the image store needs the space. It refuses a snapshot from a version that did not save every store, a snapshot whose record counts do not match, and a store with a session that captured something in the last ten minutes. It also stops without changing anything if a record is saved or changed while it prepares. A slot, commit link or relation that changes while it runs keeps the change, but an edit to another existing record can be replaced, so pause agents first. Until it ends, other snapshots and restores are refused. A graph takes about 10 ms per node or link, so with more than about 15,000 of them the request ends after 180 seconds while the restore goes on. The server log says `Snapshot restored` when it is done. Pass `"force": true` to replace the store while a session is active.

To undo a replacement, send `previousCommit` as the next `commitHash` with `"mode": "replace"` on the same server version. Do this before downgrading. AgentMemory 0.9.39 and earlier only merge snapshots, so they cannot undo a replacement.

### Workspace recovery

File-backed [workspaces](../workspaces.md) also keep one private recovery file per written record or job in `state_store.db/.workspace-recovery/`. New records, instruction changes, replacement checkpoints and final states use an atomic file replacement. An initial claim, renewal or first checkpoint can append a checksummed copy to an existing file. In both cases the file sync finishes before the state worker receives the update. A short final write leaves the last complete copy available. A complete copy that fails validation produces HTTP 503. An authorized read or claim repairs the state worker if its last snapshot is missing a write. A forget replaces the recovery content with a tombstone. Completion and cancellation remove the instruction and checkpoint from the recovery file. Include the hidden directory in backups and restore it together with its matching store.

Allow space for one recovery copy per workspace record or job. Active jobs can retain up to eight copies in a file. If the next append would exceed eight copies or 128 KiB, AgentMemory replaces the file with the latest copy. A single large copy can exceed 128 KiB. Use one AgentMemory writer per data directory. This protects against state worker crashes with the same disk intact. It does not cover disk failure, external side effects, a rollback to an older program that ignores the recovery files, or unrelated personal memory writes. Redis uses its own persistence settings.

Run `node --import tsx eval/runner/workspace-durability.ts` after building to measure a local schedule, claim, checkpoint and acknowledgement. The runner warms up with four jobs, reports median and 95th percentile times for the next 24, then restarts its sandbox with only the recovery files. It checks every completion and resumes a checkpoint without resubmitting any jobs.

### Checking the managed store

For a managed engine, `agentmemory status` prints `State store: <path>` for a configured file store (or `State store: redis` for Redis), prints `State store: unverified (...)` without failing if the Worker Compose file cannot be read, and logs an error and exits 1 when the Compose config is not persistent (an adapter other than `redis` or file-backed `kv`, a missing or relative `file_path`, or no store file on disk after the worker runs past the flush window). When the managed server's health endpoint answers, `agentmemory doctor` runs the same check and reports a non-persistent store as `state-store-not-persistent`; if the health endpoint does not answer, `doctor` skips the Compose file inspection and leaves the check unverified.

## Redis

For a CLI installation, add these settings to `~/.agentmemory/.env`, then restart AgentMemory:

```env
AGENTMEMORY_STATE_BACKEND=redis
AGENTMEMORY_REDIS_URL=redis://localhost:6379/0
```

`AGENTMEMORY_STATE_BACKEND` accepts `file` or `redis`; an unknown value stops startup. Redis requires a connection URL. See the [deployment guide](../../deploy/README.md) for Docker configuration.

- **Transport:** the pinned state worker supports plain `redis://`, not `rediss://`. Use a local/private network or an encrypted tunnel for a TLS-only service. Percent-encode reserved characters in URL credentials.
- **Isolation:** give each AgentMemory instance its own Redis database or server. Application locks coordinate one process, not multiple instances sharing a database.
- **Persistence:** configure Redis persistence for the loss window you can tolerate. Enable AOF with `appendonly yes` when snapshot-only persistence is insufficient. Acknowledging a write does not guarantee it has been flushed to disk.
- **Retention:** use `maxmemory-policy noeviction`. Eviction policies can silently discard memories when Redis reaches its memory limit.
- **Credentials:** use a restricted Redis ACL user. The data directory and generated worker configuration can contain the URL, including credentials; restrict their permissions and do not commit or share them.

Redis stores each scope as a hash. Listing a scope reads the whole hash, so Redis does not make large scope reads bounded or a single worker connection parallel. AgentMemory orders Redis results by record creation time, with timestamp and ID fallbacks. Supported partial updates use a local per-key lock to preserve values such as `tags: []`. Legacy audit migration reads Redis records instead of inspecting files.

Viewer updates use the AgentMemory SSE endpoint. They do not use Redis pub/sub. A Redis outage affects state reads and writes; status reports an unavailable state store.

## Moving between backends

Changing `AGENTMEMORY_STATE_BACKEND` selects the target backend's existing data. It does not copy or delete the old backend. A new target starts empty.

Pause capture and other writes during migration. Keep a backup of the original backend until you have checked the destination. Export/import transfers the supported memory and session collections; it is not a replacement for a full backup of credentials and operational state.

Run the following commands in a new private directory. They require `curl` and `jq` and work in bash or zsh. They use the local daemon on port 3111 and read its generated secret from `~/.agentmemory/secret`. If you configured an explicit secret, set `AGENTMEMORY_SECRET` in the shell to the same value. Do not enable shell tracing while running them.

While the old backend is still running, export and validate the backup:

```sh
(
  set -eu
  umask 077
  agentmemory_secret=${AGENTMEMORY_SECRET:-$(cat "$HOME/.agentmemory/secret")}
  test -n "$agentmemory_secret"
  curl -fsS -H "Authorization: Bearer $agentmemory_secret" \
    http://127.0.0.1:3111/agentmemory/export > backup.json
  jq -e '
    (.version | type == "string") and
    (.exportedAt | type == "string") and
    (.sessions | type == "array") and
    (.memories | type == "array") and
    (.summaries | type == "array") and
    (.observations | type == "object") and
    (.pagination == null) and (.collectionPagination == null) and
    (.observationPagination == null)
  ' backup.json > /dev/null
)
```

Continue only after that block exits successfully. Stop AgentMemory, update the backend settings, and start it again. Import into the new backend:

```sh
(
  set -eu
  umask 077
  agentmemory_secret=${AGENTMEMORY_SECRET:-$(cat "$HOME/.agentmemory/secret")}
  test -n "$agentmemory_secret"
  jq -n --slurpfile data backup.json \
    '{exportData: $data[0], strategy: "merge"}' > import.json
  curl -fsS -H "Authorization: Bearer $agentmemory_secret" \
    -H 'Content-Type: application/json' \
    --data-binary @import.json \
    http://127.0.0.1:3111/agentmemory/import > import-result.json
  jq -e '.success == true' import-result.json > /dev/null
)
```

Check `import-result.json`, confirm representative old memories are recalled, and allow the configured persistence window before testing a restart. Keep the export private: it contains memory contents. Once verified, resume capture and writes.

For larger stores, use `maxSessions` and `offset` for sessions, `collectionLimit` and `collectionOffset` for other collections and `collections` for a named subset. Collect every page before switching backends and import each with `merge`. The single-export validation above deliberately rejects paginated or selected exports. Import also supports `skip` and `replace`. Use `replace` only with a complete export because it deletes destination records.

If one session still exceeds the export limit, page its observations. For example, start the first session with this authenticated GET request.

```text
/agentmemory/export?collections=sessions,accessLogs&maxSessions=1&offset=0&observationLimit=1&observationOffset=0
```

1. Save each response separately, including `turnTextData` and any access logs. Check that `sessions[0].id` stays the same for this session.
2. Keep `offset` fixed. Read `observationPagination[sessionId].nextOffset` using that session ID as the key. Pass the returned number as `observationOffset` until `nextOffset` is `null`.
3. If `pagination.hasMore` is true, increase `offset` by one and reset `observationOffset` to zero. Continue until both the last session and its observations are complete. Export the remaining collections separately.
4. Import every saved page with `merge` and check `success` on each response. Verify that the destination contains the expected observation IDs and retained text before resuming writes.

Access logs follow each exported memory, lesson or observation. Selecting `accessLogs` alone returns no rows. For large backups, page `collections=memories,lessons,accessLogs` with `collectionLimit` and `collectionOffset`, then page `collections=sessions,accessLogs` with `maxSessions` and `offset` to include observation logs. Export other collections separately. The `accessLogs` total counts all stored logs. Continue until the target collections report no more pages. With `skip`, existing targets keep their local access history. If an import saves a target but fails to save its log, retry the same backup page with `skip`. The importer can finish the interrupted pair without rewriting the target or replacing any local history recorded since the failure.
