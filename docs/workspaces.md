# Private and team workspaces

A local agent, a cloud worker and a scheduled bot can use the same HTTP operation through `POST /agentmemory/workspace`. Each client gets its own random bearer token. The worker derives the author from that token. Omitting `team` selects the author's private records. An explicit team selects only that team's records. A stable `project` is required in both modes.

This endpoint uses separate state scopes. Your existing memories, legacy team feed, admin API and MCP tools retain their current semantics. The default server secret cannot grant workspace access on its own. Keep the engine, state files, viewer, admin credentials and administrative routes private. Expose only the workspace endpoints you need through an authenticated TLS proxy when clients run remotely. Use one agentmemory writer process per state store. The per-scope mutex and index cache are local to that worker.

The examples follow the current source. If workspace endpoints or tools are missing from a release, [build from the checkout](../README.md#from-source) and use its matching stdio entry point. See the [agent workflow](../plugin/skills/agentmemory-workspaces/SKILL.md) and [generated workspace tool reference](../plugin/skills/agentmemory-workspaces/REFERENCE.md).

## Provision a client

Keep the normal server secret enabled. Put `workspaces.json` in the server's data directory, beside its state store. Only the server administrator should be able to change this file. Missing, invalid or ambiguous policies deny access. Each principal ID and token hash must be unique.

Generate a different random token per principal in a secret manager. The shell examples use `AM_WORKSPACE_TOKEN` for the current principal and `AM_URL` for the server origin, such as `http://127.0.0.1:3111` for local development. The following prints only its SHA-256 digest. Use a random token of at least 32 bytes encoded as hex or base64url.

```sh
node -e 'const token = process.env.AM_WORKSPACE_TOKEN; if (!token || token.length < 32) process.exit(1); console.log(require("node:crypto").createHash("sha256").update(token).digest("hex"))'
```

Replace both placeholders below with distinct lowercase hex digests. Use a temporary file with mode 0600 and rename it into place. The worker reads the policy on each request and rechecks it after acquiring the project's memory or job queue lock. Hybrid searches check again after ranking. A slow memory lookup leaves the queue free for lease checks and renewals. To revoke a principal, remove it. To rotate a token, keep the ID and replace the digest. Never reassign an ID to a different person. Optional `expiresAt` is Unix time in milliseconds.

```json
{
  "principals": [
    {
      "id": "developer",
      "tokenSha256": "<developer digest>",
      "grants": [{ "team": "atlas", "permissions": ["read", "write", "forget", "export"] }]
    },
    {
      "id": "cloud-reader",
      "tokenSha256": "<cloud digest>",
      "grants": [{ "team": "atlas", "permissions": ["read"] }]
    }
  ]
}
```

## Connect an MCP client

For Streamable HTTP, connect directly to `/agentmemory/workspace/mcp` with the client’s bearer token. For stdio, supply the server origin without a path, query, fragment or embedded credentials. Pass the token through the MCP process environment. From a built checkout, launch the shim with the following command.

```sh
AGENTMEMORY_URL="$AM_URL" AGENTMEMORY_WORKSPACE_TOKEN="$AM_WORKSPACE_TOKEN" node dist/standalone.mjs
```

Use HTTPS outside loopback. Keep credentials out of arguments, prompts and checked-in configuration. Setting the workspace token, even to an empty value, disables the personal tools and local fallback in this stdio process. Leave the variable unset for a separate personal client.

Both transports list the same 14 workspace tools. Prefix each operation below with `workspace_` and omit `op` from its arguments. For example, call `workspace_search` with `{"team":"atlas","project":"release","query":"billing"}`. Listing a tool does not grant access. The server checks the current policy for every call.

Legacy Streamable HTTP batches accept only read-only tools. Send writes and job transitions such as `workspace_claim` as individual requests. The server rejects a batch containing a state change with HTTP 400 before running any call, so a large export cannot hide a lease receipt.

After building, run `node --import tsx eval/runner/workspace-mcp.ts` to verify both transports with disposable credentials.

The stdio shim can list tools before authenticating. Verify access with an authorized `workspace_search`. A personal `memory_*` list means the host selected a different connection. The personal plugin bridge uses the daemon’s personal MCP interface.

## Save and recall

Set `AM_URL` to the server origin and use the developer's token. Use the same event ID for retries. A new ID represents a new event even when the message is identical.

The server filters private text before storing a batch or comparing a retry. A change confined to redacted values still counts as a retry. JSON strings under credential keys such as `auth` and `token` are redacted even when short. For nonsecret metadata, use more specific keys such as `authMode` and `tokenKind` so readers can search for those values.

```sh
curl -fsS "$AM_URL/agentmemory/workspace" \
  -H "Authorization: Bearer $AM_WORKSPACE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"op":"save","team":"atlas","project":"release","eventId":"decision-37","session":"review","messages":[{"role":"user","content":"Use Zephyr for billing."},{"role":"assistant","content":"Zephyr expires on Friday."}]}'
```

Switch `AM_WORKSPACE_TOKEN` to the cloud reader’s token in its own environment. Keep the same `team` and `project`.

```sh
curl -fsS "$AM_URL/agentmemory/workspace" \
  -H "Authorization: Bearer $AM_WORKSPACE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"op":"search","team":"atlas","project":"release","query":"billing","limit":5}'
```

| Operation | Team permission | Request and response |
| --- | --- | --- |
| `save` | `write` | Supply up to 512 messages with `role`, `content` and optional millisecond `timestamp`. The request limit is 1 MiB. A successful write returns HTTP 201 and an ID. A retry returns 200 with the same ID. A change to the filtered payload for the same actor, project, team and event returns 409. Omitting `eventId` creates a new ID each time. |
| `search` | `read` | Supply a query. Limit defaults to 10 and accepts 1 through 100. Set `expand` to false to search only direct passages. |
| `get` | `read` | Supply a result's `sourceId` as `id` to recover its complete batch under the same scope. |
| `forget` | `forget` | Supply `id`. The operation removes content from the live store and invalidates recall. A content-free tombstone prevents delayed replay and returns 410 on retry. Manage old backups separately. |
| `export` | `export` | Return the live records for this project in this private or shared scope. Intended for projects that fit in one transport frame. |

Search returns verbatim slices of the stored, privacy-scrubbed text. The message number and UTF-16 offsets are zero-based with an exclusive end. The author is authenticated. Roles and event dates are supplied by writers. Missing dates stay absent. The same session can contain multiple disjoint matches. A result with `via` names an earlier passage that led to it through a neighboring message or a matching name or identifier. These are leads to verify. A name match establishes neither causality nor which decision is current.

## Follow an answer back to the source

When a result leaves a question open, request the surrounding passages. Pass its `sourceId` as `id` and copy `message` and `start` from the result. The example values below assume the match was at the beginning of the second message.

```json
{
  "op": "get",
  "team": "atlas",
  "project": "release",
  "id": "REPLACE_WITH_SOURCE_ID",
  "window": { "message": 1, "start": 0, "before": 2, "after": 3 }
}
```

The response contains `window.anchor`, `window.passages`, `window.hasBefore` and `window.hasAfter`. The window stays in the anchor's session. It can cross saved batches. Batches follow server creation time, then ID, then message and slice order. Each side defaults to two passages and accepts 0 through 10. Use the first or last returned passage as the next anchor. A missing slice returns 404. Omit `window` for the original batch.

An agent can then search a second time for a name or identifier it found. Set `session` to restrict the search to that session, or omit it to look across this project. Set `from` and `until` to select message timestamps in Unix milliseconds. The lower bound is inclusive and the upper bound is exclusive. Undated passages are skipped when a bound is present. Pass up to 100 passage IDs in `exclude` to avoid repeating earlier results. The filters apply before the limit, including to linked neighbors and semantic matches. Every follow-up checks the current grants. Set a call and context budget in the caller.

## Search across conversations

Set `"groupBy": "session"` when the question spans several conversations. For example, send `{"op":"search","team":"atlas","project":"release","query":"billing dates","groupBy":"session","limit":5}` to get up to five different sessions. The default search can return several passages from one session.

With grouping, lexical search combines two rankings using reciprocal rank fusion with a constant of 60. One ranks each session by its strongest matching passage. The other searches all eligible text in each session together. Both honor time and exclusion filters. The result still points to a single passage you can inspect with a window. Follow up with `session` and omit `groupBy` to find more evidence in that conversation.

Hybrid search uses the grouped lexical order for its ranking bonus and keeps the best final passage per session before applying the limit. In a large project the candidate pool is then up to 100 separate sessions. Grouping builds a second text index on demand. Filtered searches rebuild it for the selected passages.

## Correct a decision

A writer can attach an optional `summary` of up to 2,048 characters when saving a batch. It is scrubbed with the message text. Search indexes it with the first passage and returns it separately from the original content. Summaries are supplied by the writer. Verify them against the stored messages.

To replace a batch, save a new event with a new `eventId` and set `supersedes` to the earlier batch ID. This operation requires both `write` and `forget` in a shared team. Two different corrections of the same batch cannot both succeed. The second returns 409. Retry the same correction with the same event ID and payload for idempotent delivery.

Search and windows use only current batches. A direct `get` of a superseded batch includes `supersededBy` beside `record`. Follow the link to find the replacement. A window anchored on the outdated batch returns 409. Export includes live historical versions with their replacement IDs. Forgetting a replacement removes its text and summary and retains the link on its tombstone, so earlier decisions stay superseded. A link can point to a forgotten record. Correcting a batch keeps the historical text available by ID. To remove that text, forget the corresponding version explicitly.

## Use local semantic search

The default `lexical` ranking needs no model. For semantic matches, start the [optional Python worker](../examples/workers/python/embed.py) on the trusted engine. It uses the CPU, verifies the model and tokenizer by SHA-256 and sends no text to a model service. Download the two files once. Set the engine URL and namespace to match the daemon. The values below are the defaults for port 3111.

```sh
export AGENTMEMORY_EMBED_DIR="$HOME/.agentmemory/models/bge-small-en-v1.5"
mkdir -p "$AGENTMEMORY_EMBED_DIR"
base=https://huggingface.co/Qdrant/bge-small-en-v1.5-onnx-Q/resolve/aa8f8b060edb00e03bfdd08813a2949946c8ba55
for file in model_optimized.onnx tokenizer.json; do
  curl -fsSL "$base/$file" -o "$AGENTMEMORY_EMBED_DIR/$file" || exit 1
done
export AGENTMEMORY_III_URL=ws://127.0.0.1:49134
export AGENTMEMORY_III_NAMESPACE=agentmemory-3111
uv run --python 3.12 examples/workers/python/embed.py
```

Send `{"op":"search","team":"atlas","project":"release","query":"billing","ranking":"hybrid","limit":5}` to the workspace endpoint. The same option works with `workspace_search` over either MCP transport. A hybrid request with candidates returns 503 if the embedding worker fails. To retry with word matches only, request `ranking: "lexical"`.

Hybrid search ranks up to 1,024 passages totaling at most 131,072 UTF-16 code units after filters by cosine similarity plus a bounded bonus for the leading 100 lexical matches. With expansion enabled, a strong adjacent match by a different role can also raise a short reply in the ranking. This uses the original scores once and never brings back excluded passages. For larger scopes hybrid search reorders only those 100 lexical matches. It applies the requested limit last. A high similarity does not establish that a claim is true. Check the original source. The first search can take several seconds. Passage vectors stay in the scoped in-memory index until a write, deletion, eviction or restart. Queries are embedded on each request.

A trusted worker written in any language can register `workspace::embed` with the same iii namespace. Its input is `{texts: string[]}` with 1 to 32 scrubbed texts. Return `{model: string, vectors: number[][]}` in input order. Each vector needs 1 to 4,096 finite coordinates and a nonzero norm. Give each model and preprocessing configuration its own stable identifier. Only run workers authorized to process private text for the whole instance. The caller cannot select an endpoint or a worker.

## Scheduled work and handoff

The sample policy above grants memory access only. To add a bot, provision a separate worker identity and grant the coordinator and worker their respective team permissions.

A scheduled job stores an instruction and an execution window. A bot or cloud worker calls `claim` from its existing scheduler. The memory server never executes instructions or contacts a model on its own. For private work, the principal owns the queue. For a shared project, give the coordinator `schedule`, `steer`, `cancel` and `read`. Give workers `run`. A worker with this grant can see a claimed job and its latest checkpoint but has no general memory access unless separately granted.

Use a stable `eventId` per intended job. Persist the exact request for retries, including `runAt` and `expiresAt`. Recomputing them on a retry causes a conflict. Dates are absolute Unix milliseconds. The example schedules a task now with one hour to finish. The server clock controls delivery and expiry.

```js
const now = Date.now()
const job = {
  op: "schedule", team: "atlas", project: "release", eventId: "calendar-42",
  content: "Check leap years at the century boundary",
  runAt: now, expiresAt: now + 3600000, requirements: ["year-1900"]
}
```

Send each operation to the workspace endpoint with the same project and team. Retain the job ID and keep lease receipts private. For example, a worker can ask for the next due job with the following request.

```json
{"op":"claim","team":"atlas","project":"release","leaseSeconds":60}
```

If `job` is null, wait for your next scheduled poll. Otherwise keep `job.id` and `job.receipt` in the worker and use `check` to re-read the instructions. A successful `checkpoint` returns the **new** step number. Pass it to `ack` along with the current revision. For `calendar-42`, include a passing check named `year-1900` with evidence from an actual test.

| Operation | Team permission | Fields and behavior |
| --- | --- | --- |
| `schedule` | `schedule` | Creates a job once per actor and event. Conflicting replays fail with 409. An identical replay returns its current state. |
| `claim` | `run` | Selects the oldest due job or returns a null job. `leaseSeconds` defaults to 60 and accepts 1 through 3600. The reply includes `id`, `receipt`, `revision`, `step`, `leaseUntil`, `expiresAt` and any previous checkpoint. |
| `check` | `run` | Send `id` and `receipt` immediately before an external effect. Read the current instructions, revision and checks again. Stop if ownership, authorization or the deadline changed. |
| `renew` | `run` | Send `id`, `receipt`, `revision` and `leaseSeconds`. Renewal cannot move the original deadline. |
| `checkpoint` | `run` | Send `id`, `receipt`, `revision`, current `step`, `progress`, `next` and `checks`. Each check has a unique `name`, boolean `passed` and nonempty `evidence`. The server increments the step. Save observed outcomes and artifact references. Exclude secrets, transcripts and private reasoning. |
| `steer` | `steer` | Send `id`, current `revision`, replacement `content` and optionally replacement `requirements`. Existing progress stays tagged with its old revision. The job keeps its original deadline. |
| `ack` | `run` | Send `id`, `receipt`, `revision` and `step`. Completion requires an active lease, the latest step, no failed checks and passing evidence for all required names under the current revision. Replay requires the original worker, receipt, revision and step, even after lease expiry. |
| `cancel` | `cancel` | Send `id`. The server invalidates the current receipt and stops redelivery. |
| `status` | `read` | Send `id` for state, attempt count, revision, step and dates. Responses omit job contents and receipts. |

A lost worker's lease eventually expires. The next worker receives a fresh receipt and the previous checkpoint. A stale revision or step returns 409. Re-read with `check` before retrying. Never acknowledge a check that has not run. A worker supplies its own evidence, so use independent validation for consequential actions.

Workers may receive a job more than once during its execution window. Use the job ID as the downstream idempotency key. A check and an external action cannot form one transaction. Cancellation cannot undo an effect already sent. Completion and cancellation discard the instruction and checkpoint contents and retain the final step number. Expiration prevents delivery and does not erase stored data. The first file-backed claim reconciles the project's job history. Later polls use a local index of pending job IDs and times. Each due job is checked against storage before a lease is granted. A quiet queue can return an empty result without contacting the state worker, so use the health endpoint to check availability.

The index holds up to 4,096 pending entries per scope and 16 scopes per state client. Completed jobs take no index space. Eviction, a storage error, a backward clock change or an unindexed job reaching its delivery time triggers reconciliation on the next claim. Cold starts and large active backlogs can still require a full scan. During file recovery the worker fetches the next page from iii while verifying the previous page, repairs stale entries in order, and drops completed jobs from the scan as each page finishes. It checks recovery files missing from iii before granting a lease. Redis queues continue to check the store on every claim.

With the [default file store](reliability/state-storage.md), AgentMemory syncs the latest workspace record or job transition to a private recovery file before acknowledging it. After a state worker restart, authorized reads and claims restore missing or older rows. A completed or cancelled job stays closed. Workers should check for due jobs at startup, after reconnecting and when a lease or schedule becomes due. Notifications can be missed while a worker is offline.

If the server returns 503 during a write or the connection drops, the outcome can be uncertain. Retry the original request with the same identity and event ID. For a job transition, check its status or lease first. A different worker saving a result with the same event ID is a different writer. Deduplicate external actions at the receiver across workers. Keep an independent record of consequential actions. Audit logging remains best effort.

Run `node --import tsx eval/runner/workspace-jobs.ts` after building for a full handoff with simultaneous claims, a failed check, revised acceptance criteria, restart, redelivery and cancellation.

Run `npm run build` and `node --import tsx eval/runner/workspace.ts` to exercise the built service in a disposable home.
