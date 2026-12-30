# REST API operations

[AgentMemory](../README.md) · [Documentation](https://www.agent-memory.dev/docs)

See the [endpoint reference](../plugin/skills/agentmemory-rest-api/REFERENCE.md) for the full route list and the [save and recall example](https://www.agent-memory.dev/docs/guides/save-and-recall) for a first request.

## Authentication and request rules

The REST API listens on `http://localhost:3111` by default. Protected personal endpoints use `Authorization: Bearer <secret>`. Mesh sync requires an explicitly set `AGENTMEMORY_SECRET` on both peers. The [workspace endpoints](workspaces.md) require separate per-client tokens.

**Authentication is on by default.** Set `AGENTMEMORY_SECRET` in the server environment or `~/.agentmemory/.env`. If unset, the CLI generates a secret, stores it at `~/.agentmemory/secret` and mirrors it to `secret` in the [data directory](architecture.md#data-storage) with mode `0600`. The CLI and hooks can read local credentials for loopback connections (`localhost`, `127.0.0.0/8`, `::1`). For a remote personal daemon, use HTTPS and supply its secret through the client's environment or secure settings. See the [deployment guide](../deploy/README.md) for container credentials.

For a local health check, set `AGENTMEMORY_SECRET` in this terminal if you supplied it to the daemon. Otherwise, the example reads the generated credential. Keep shell tracing off.

```bash
if [ -z "${AGENTMEMORY_SECRET:-}" ]; then
  read -r AGENTMEMORY_SECRET < "$HOME/.agentmemory/secret"
fi
curl -fsS -H "Authorization: Bearer ${AGENTMEMORY_SECRET:?missing server secret}" \
  http://localhost:3111/agentmemory/health
```

**Request rules for writes.** `POST`, `PUT`, `PATCH` and `DELETE` requests to the REST API and the viewer must send `Content-Type: application/json` (a `charset` parameter is fine) whenever they carry a body, and an `Origin` header, when present, must be a loopback origin for the configured REST or viewer port or be listed in `VIEWER_ALLOWED_ORIGINS` (comma-separated, e.g. `https://memory.example.com`). Clients that send no `Origin` header (CLI, hooks, MCP, curl, server-to-server) are unaffected. The viewer also accepts its own origin.

**File paths.** Endpoints that read or write files (`/compress-file`, `/replay/import-jsonl`, `/graph/import-graphify`) only accept paths under `~/.agentmemory`, the instance data directory, or a directory listed in `AGENTMEMORY_IMPORT_ROOT` (separate several with `:`, or `;` on Windows). `/replay/import-jsonl` also accepts `~/.claude/projects` and, when `CLAUDE_CONFIG_DIR` is set, `$CLAUDE_CONFIG_DIR/projects`. `/obsidian/export` stays inside `AGENTMEMORY_EXPORT_ROOT` and `/migrate` inside `~/.agentmemory`. Symlinks are resolved before every check.

**Secret scrubbing.** API keys, bearer tokens, PEM private key blocks and credentials embedded in URLs (`scheme://user:password@host`) are redacted before text is stored, on every write path: observations, remember, evolve, slots, lessons, actions, sketches, signals, checkpoints, imports, jsonl replay, mesh sync, team shares, compression and summary output, crystals and graph nodes.

## Capture delivery

Hooks send each observation once to `POST /agentmemory/observe` with an `eventId`. It is the host's own id for the call when the payload has one (for example Claude Code's `tool_use_id`), otherwise a hash of the session, hook type, tool name, input, output and host timestamp. The server writes the event to a capture inbox in the state store, stores the observation, then removes the inbox entry. The status code says what happened:

| Status | `status` field | Meaning |
|---|---|---|
| `201` | `accepted` | Stored. `observationId` is the new observation. |
| `202` | `accepted` (`state: "retrying"`) | Accepted, but storing failed. The server retries it, also after a restart. |
| `200` | `duplicate` | This `eventId` was already accepted. `observationId` is the existing observation; nothing new is stored. |
| `400` / `422` | `rejected` | Invalid payload, or storing failed for good (the event is kept as a dead letter). |
| `503` | `rejected` (`retryable: true`) | The inbox is full (`AGENTMEMORY_CAPTURE_INBOX_MAX`, `AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES` (256 MiB)). Hooks spool the event and send it later. |

Failed events are retried every `AGENTMEMORY_CAPTURE_RETRY_INTERVAL_MS` (10 s) with doubling backoff, up to `AGENTMEMORY_CAPTURE_MAX_ATTEMPTS` (5). Events that still fail stay in the inbox as dead letters, are listed on `/agentmemory/status` and the viewer Health page, and can be retried with `POST /agentmemory/capture/retry` (`{"eventId": "..."}` or `{"all": true}`). Accepted event ids are remembered for `AGENTMEMORY_CAPTURE_DEDUP_HOURS` (168 hours, at most `AGENTMEMORY_CAPTURE_EVENTS_MAX` ids), so a hook replayed after a timeout or a restart is stored once, while two separate tool calls with their own host ids are stored twice even when their content is identical. When an observation is deleted (forget, session delete, eviction, auto-forget or an import that replaces the store), its event is marked as deleted before the observation is removed, so a replay of that event inside the same window is answered as a duplicate and stores nothing. The state store writes to disk every 2 seconds, so an answered event can still be only in memory for a moment. To cover that, every `2xx` answer also carries the server's `bootId` (new at every start), `acceptedAt` and `durableAfterMs` (the save interval plus 1.5 s on the file store, 1.5 s on redis, where persistence is the operator's setting). Hooks keep the event in the local spool until that window has passed and delete it on a later call without another request. If the `bootId` has changed by then, the server restarted, so the hook sends the event again with the same `eventId`; an event that did reach the disk is not stored twice. The server also sends such events itself at start and every retry interval, so a restart loses nothing even when no hook runs afterwards. Older hooks ignore the extra fields, and new hooks against an older server discard the event on `2xx` as before.

If you move an HTTP server to HTTPS on a different port or use an SSH tunnel, the old queue stays on disk. Set `AGENTMEMORY_URL` to the **same server** at its new secure address. Run `agentmemory capture --from-url http://memory.example:3111` with the old address to inspect the queue. Add `--drain` to send pending records to the new address. The old URL only selects a local file. Never point a project’s queue at an unrelated server.

When the server is down, does not answer in time or returns a 5xx, the hook appends the observation to a local spool file, `<data dir>/capture-spool/<host>-<port>.jsonl` (override the folder with `AGENTMEMORY_CAPTURE_SPOOL_DIR`). The file is private to your user (mode 600), secrets are redacted the same way the server redacts them, its default limit is 5 MiB (100 MiB with `AGENTMEMORY_RETAIN_TURN_TEXT=true`), and it drops entries older than `AGENTMEMORY_CAPTURE_SPOOL_MAX_AGE_HOURS` (168). Set `AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES` to override either limit. When it is full, new entries are dropped and counted, and `/agentmemory/status` reports it. The hook still exits 0 within its time limit and adds no request when the server is healthy. The spool is sent at the next start and by the first hook that reaches the server again, in a background process so the agent does not wait. Event ids make this safe: an observation that did arrive before a timeout is not stored twice. `npx -y @agentmemory/agentmemory@latest capture` shows the spool and the server inbox, `--drain` sends the spool now, and `GET /agentmemory/capture` returns the same as JSON. Set `AGENTMEMORY_CAPTURE_SPOOL=false` to turn the spool off.

## Graph maintenance

### Reset the graph

Call `POST /agentmemory/graph/reset` to start a new graph generation. The previous graph becomes inaccessible to graph queries, node lookups, statistics, and MCP reads; new imports and extraction populate the new generation. Existing observations and memories remain available. Old graph storage is retained.

**Upgrading from v0.9.30:** if you already reset the graph before upgrading, run `POST /agentmemory/graph/reset` again after the upgrade. Earlier reset timestamps are not used to infer a completed generation reset.

### Compact provenance

Legacy provenance compaction is deferred at startup because it reads complete legacy scopes. `/agentmemory/status` reports `deferred`, or `off` with `AGENTMEMORY_GRAPH_COMPACT_ON_BOOT=false`. Run the manual compaction below during maintenance. Retrieval index migration is separate: use `agentmemory graph-index migrate --allow-legacy-scan` as described in the [maintenance guide](reliability/graph-index-migration.md).

Compaction keeps the newest 32 unique source observation IDs per oversized record. It permanently discards older references. Normal snapshot restore also caps this list at 32. If you need to retain those references, keep a separate, verified copy of the original data before proceeding.

Check your installed version before sending a preview. **Version 0.9.40 ignores `dryRun` on this endpoint and can trim records immediately.** On a build that supports previews, send `"dryRun": true` to `POST /agentmemory/graph/compact` for counts such as `nodesTrimmed` and `idsRemoved`. Send options in the JSON body. A preview skips writes and audit entries. If an import is pending or the graph changes during the scan, the preview returns HTTP 409. Finish recovery or wait for writes to settle, then retry. A POST with no body runs compaction and can remove references.

A `graph-index-partial` warning can also come from long names, aliases, or properties. Compaction only helps with oversized source lists. The preview counts all records that would lose references, including records that fit the index.

```bash
curl -fsS -X POST http://localhost:3111/agentmemory/graph/compact -H "Authorization: Bearer ${AGENTMEMORY_SECRET:?missing server secret}" -H "Content-Type: application/json" -d '{"dryRun":true}'
```

Pause graph writes, imports and resets before previewing. Keep them paused until compaction finishes. The live request reads the graph again, so intervening changes can move different records into the same slice. If the graph changed, repeat the preview before proceeding. Trimming writes a `graph_compact` audit entry.

```bash
curl -fsS -X POST http://localhost:3111/agentmemory/graph/compact -H "Authorization: Bearer ${AGENTMEMORY_SECRET:?missing server secret}" -H "Content-Type: application/json" -d '{}'
```

On a large store, or when the call returns 504, run it in slices. Send `scope` (`nodes`, `edges` or `history`), `offset` and `limit`, then call again with the returned `nextOffset` until it is `null`. Do this for `nodes`, `edges` and `history`, and finish with one `{"scope":"snapshot"}` call, because a sliced run does not touch the cached snapshot.

```bash
curl -fsS -X POST http://localhost:3111/agentmemory/graph/compact -H "Authorization: Bearer ${AGENTMEMORY_SECRET:?missing server secret}" -H "Content-Type: application/json" -d '{"scope":"nodes","offset":0,"limit":200}'
curl -fsS -X POST http://localhost:3111/agentmemory/graph/compact -H "Authorization: Bearer ${AGENTMEMORY_SECRET:?missing server secret}" -H "Content-Type: application/json" -d '{"scope":"snapshot"}'
```
