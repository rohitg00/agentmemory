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

Hooks send ordinary observations to `POST /agentmemory/observe` with an `eventId`. Tool calls use the host’s call ID (such as Claude Code’s `tool_use_id`) when available. Otherwise the hook hashes the session, hook type, content and host timestamp. Codex turns have separate identity rules below. The server queues each accepted event in its state store and removes it from the inbox after storing the observation.

| Status | `status` field | Meaning |
|---|---|---|
| `201` | `accepted` | Stored. `observationId` is the new observation. |
| `202` | `accepted` (`state: "retrying"`) | Accepted, but storing failed. The server retries it, also after a restart. |
| `200` | `duplicate` | No new observation. A deleted event replayed without a queue time can receive this response without a durability mark. |
| `400` / `422` | `rejected` | Invalid payload, permanent failure or replay of a deleted queued event. Do not retry. |
| `413` | `rejected` | With turn text retention, the text exceeds 16 MiB or the serialized turn payload exceeds 24 MiB. |
| `503` | `rejected` (`retryable: true`) | The inbox reached `AGENTMEMORY_CAPTURE_INBOX_MAX` or `AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES` (default 256 MiB). A single prompt can also wait for legacy verification (`ambiguous_prompt`), identity checks (`prompt_identity`) or room for a legacy handoff (`handoff_capacity`). Updated drainers defer just that prompt. |

### Codex turn capture

Upgrade the daemon, the hooks and the CLI on each machine that drains a queue. Set `AGENTMEMORY_CODEX_TURNS=true` on both the hooks and the daemon. The daemon requires exactly `MAX_OBS_PER_SESSION=5000` and checks existing session sizes at startup. The default of 500 prevents startup in this mode. Enabling only the hooks can leave prompts queued with `prompt_identity`.

Forward `POST /agentmemory/codex/observe` through your proxy for the first user prompt and every follow-up. The same normalized, redacted text in the same project, session and turn reuses its `eventId` even if the host ID or timestamp changes. Final answers normally go to `POST /agentmemory/observe`, with one ID per turn. If the project name or session ID has surrounding whitespace, the hook sends the final answer to `POST /agentmemory/codex/observe` so the daemon can check both addresses before acknowledging the trimmed ID.

Older workers used one prompt ID per turn. A deletion at that ID still covers the whole prompt slot. If a clipped preview or a masked prompt from an older hook cannot establish identity, the server returns `ambiguous_prompt`.

#### Recover a queued masked prompt

On the machine with the pending copy, enable `AGENTMEMORY_CODEX_TURNS=true` for the CLI. Use the original unmasked Codex transcript, project, session, agent and spool directory. Select the original local daemon with `AGENTMEMORY_URL` and make sure its local credential is configured. Run the offline preview with ISO timestamps (end exclusive), then repeat it with the returned `fingerprint` before the copy expires.

```sh
agentmemory import codex <file> --reconcile-turns --project <name> --session <id> --from <start> --to <end>
agentmemory import codex <file> --reconcile-turns --project <name> --session <id> --from <start> --to <end> --recover-pending --expect-preview <fingerprint>
```

The preview skips prompts reduced to redaction markers and rejects conflicting originals with the same event ID. Recovery requires an unchanged transcript and a unique match for the old masked spelling within the turn. It sends only matching pending prompts through the current hook route, with fresh redaction and the original deletion cutoff. It cannot import missing history or override a deletion.

Only a completed acknowledgement with the matching ID and a retained recovery copy counts as `confirmed`. An unverifiable queued prompt stays pending until expiry without blocking independent matches. If `confirmed` is lower than `matched`, the command exits unsuccessfully. Check the queue with `agentmemory capture --json`.

#### Mixed versions

Hooks queue events for the dedicated route if the route is missing or the response carries the wrong `eventId`. On first write, ordinary events and unversioned prompts use `<data dir>/capture-spool/<host>-<port>.jsonl`. Content-addressed prompts and any Codex turn with surrounding whitespace in the project name or session ID use `<data dir>/capture-spool/<host>-<port>.prompts.jsonl`. When an updated drainer requeues a pending Codex turn prompt, even a legacy one without padding moves to the second file. The two files share size and age limits. Older drainers cannot see the second file. Pending prompts can expire.

The daemon checks deletions at both the original and trimmed addresses before committing a padded Codex turn. Older workers cannot finish this handoff. When admitting it, the daemon leaves room for an ordinary request (60 MiB or half the inbox byte limit, whichever is smaller) and accounts for both inbox headers on the file store. If even an empty inbox returns `handoff_capacity`, raise the byte limit before retrying. Check the server inbox as well as the client queues before downgrading.

An older drainer can stop at the first ambiguous prompt (HTTP 503). Run the updated `agentmemory capture --drain --json` on the machine that owns the queue, using the original URL and spool directory. Check `drain.remaining` and the waiting and retained counts for each folder. A daemon upgrade cannot drain remote files. Before a downgrade, pause capture and settle both queues on every client. Keep unresolved copies for an updated drainer. Older workers cannot distinguish forgotten prompts from other messages in the same turn.

### Retries and retention

After the server acknowledges a replay, its recovery copy gets a fresh retention window. A retry alone does not extend it. Deletion checks still use the original time the hook queued the event.

Failed writes normally retry every `AGENTMEMORY_CAPTURE_RETRY_INTERVAL_MS` (10 s) with doubling backoff, up to `AGENTMEMORY_CAPTURE_MAX_ATTEMPTS` (5). A wait for `session_capacity` or `prompt_identity` does not by itself send an event to the dead-letter queue. Dead letters appear on `/agentmemory/status` and the viewer Health page. Retry them with `POST /agentmemory/capture/retry` (`{"eventId": "..."}` or `{"all": true}`).

The server remembers accepted IDs for `AGENTMEMORY_CAPTURE_DEDUP_HOURS` (168 hours, up to `AGENTMEMORY_CAPTURE_EVENTS_MAX` IDs). Deleting an observation marks its event before removing the row. A replay during that window cannot recreate it. A queued replay of a deleted event returns `422`.

The file store normally saves every 2 seconds. For live events, a `2xx` response includes `bootId`, `acceptedAt` and `durableAfterMs` (the save interval plus 1.5 s for files, 1.5 s for Redis, whose persistence is operator-configured). Hooks keep a local copy through that window. On a later call they can release it without another request or resend the same `eventId` if `bootId` changed. The server checks its local queues at startup and on each retry interval.

If you move an HTTP server to HTTPS on a different port or use an SSH tunnel, the old queue stays on disk. Set `AGENTMEMORY_URL` to the **same server** at its new secure address. Run `agentmemory capture --from-url http://memory.example:3111` with the old address to inspect the queue. Add `--drain` to send pending records to the new address. The old URL only selects a local file. Never point a project’s queue at an unrelated server.

When the server is down, does not answer in time or returns a 5xx, the hook tries to append the event to the appropriate local spool file (override the folder with `AGENTMEMORY_CAPTURE_SPOOL_DIR`). The files are private to your user (mode 600). The spool redacts secrets, defaults to 5 MiB (100 MiB with `AGENTMEMORY_RETAIN_TURN_TEXT=true`) and drops entries older than `AGENTMEMORY_CAPTURE_SPOOL_MAX_AGE_HOURS` (168). Set `AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES` to override either limit. When the spool is full, new entries can be dropped. Check the drop counters on the machine that owns the files. The hook still exits 0 within its time limit and adds no request when the server is healthy. The spool is sent at the next start and by the first hook that reaches the server again, in a background process so the agent does not wait. `npx -y @agentmemory/agentmemory@latest capture` shows the spool and the server inbox, `--drain` sends the spool now, and `GET /agentmemory/capture` reports the server's queues. Set `AGENTMEMORY_CAPTURE_SPOOL=false` to turn the spool off.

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
