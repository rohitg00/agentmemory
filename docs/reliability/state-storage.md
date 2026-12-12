# State storage

AgentMemory stores sessions, observations, memories and related records in a file-backed key-value store by default. Redis is an optional backend. `agentmemory status` and the viewer's Health page report the active backend and whether it responds, without exposing its connection URL.

## File storage

The default store holds records in memory and periodically writes them to `state_store.db` under the selected data directory. CLI and Docker deployments use a two-second save interval. `AGENTMEMORY_STATE_SAVE_INTERVAL_MS` changes that interval, from 100 to 3,600,000 milliseconds.

An accepted write is not necessarily on disk yet. Capture clients retain acknowledged events for the configured save interval plus a safety margin and replay them after a restart when needed. This does not establish power-loss durability for every API write. Stop AgentMemory cleanly before taking a filesystem backup, and preserve the entire data directory.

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
    (.pagination == null) and (.collectionPagination == null)
  ' backup.json > /dev/null
)
```

Continue only after that block exits successfully. Stop AgentMemory, update the backend settings, and start it again.

Use `merge` for ordinary backups. Set `strategy=skip` in the command below for a Codex lifecycle backup (`0.9.29-codex-lifecycle-1` or `0.9.29-codex-lifecycle-2`) or any backup with a `codexNativeCapture` session binding, even if it uses a standard version number. These backups require `skip`.

```sh
(
  set -eu
  umask 077
  agentmemory_secret=${AGENTMEMORY_SECRET:-$(cat "$HOME/.agentmemory/secret")}
  test -n "$agentmemory_secret"
  strategy=merge  # Use skip for Codex lifecycle backups or bound sessions.
  jq -n --arg strategy "$strategy" --slurpfile data backup.json \
    '{exportData: $data[0], strategy: $strategy}' > import.json
  curl -fsS -H "Authorization: Bearer $agentmemory_secret" \
    -H 'Content-Type: application/json' \
    --data-binary @import.json \
    http://127.0.0.1:3111/agentmemory/import > import-result.json
  jq -e '.success == true' import-result.json > /dev/null
)
```

Check `import-result.json`, confirm representative old memories are recalled, and allow the configured persistence window before testing a restart. Keep the export private: it contains memory contents. Once verified, resume capture and writes.

### Exporting a large store

Keep writes paused throughout the export. Session and collection offsets advance independently. Advancing both in one request can skip a Codex summary even when every page imports successfully.

1. Always request `/agentmemory/export?collections=codexCaptureExclusions&collectionLimit=100&collectionOffset=0` first. Save every exclusion page, advancing `collectionOffset` by the limit until `collectionPagination.hasMore` is false. Verify the saved marker count against `collectionPagination.totals.codexCaptureExclusions` on this explicit request. A missing key on another collection's page gives no information about exclusions.
2. Choose the session and summary requests below. On every session request, advance `offset` by the returned `pagination.limit` until `pagination.hasMore` is false.
   - **Ordinary sessions with independent summaries only.** Request `/agentmemory/export?collections=sessions&maxSessions=1&offset=0`. Then request `/agentmemory/export?collections=summaries&collectionLimit=100&collectionOffset=0` and follow the collection paging rule in step 1. Restore the sessions before the summaries.
   - **Codex bindings, summaries with `visibilityRevision: 2`, mixed stores or uncertain contents.** Request `/agentmemory/export?collections=sessions,summaries&maxSessions=1&offset=0`. Omit both `collectionLimit` and `collectionOffset`. Keep each source-backed summary with its session and observations. A summaries-only export cannot restore native Codex history. Ordinary independent summaries can repeat on every combined page. Compare their unique session IDs and contents across pages. If they differ or the combined request exceeds the size limit, stop before switching backends. A smaller session page cannot split the repeated summaries.
3. Page the remaining collections separately from offset zero. For example, use `/agentmemory/export?collections=memories,accessLogs&collectionLimit=100&collectionOffset=0` to keep access logs with their memories. Advance `collectionOffset` by the limit until `collectionPagination.hasMore` is false for each selection.
4. Check all saved pages before switching backends. If any page contains Codex lifecycle data, exclusions or bound sessions, use `skip` for every page. Otherwise use `merge`. Restore exclusions first. Before resuming writes, compare the restored exclusion counts and IDs, original observations and session summaries with the fixed source.

The single-export validation above rejects paginated or selected exports. The `replace` strategy requires a complete export and deletes destination records.
