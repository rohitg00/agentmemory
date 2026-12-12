# Private and team workspaces

A local agent, a cloud worker and a scheduled bot can use the same HTTP operation through `POST /agentmemory/workspace`. Each client gets its own random bearer token. The worker derives the author from that token. Omitting `team` selects the author's private records. An explicit team selects only that team's records. A stable `project` is required in both modes.

This endpoint uses separate state scopes. Your existing memories, legacy team feed, admin API and MCP tools retain their current semantics. The default server secret cannot grant workspace access on its own. Keep the engine, state files, viewer, admin credentials and administrative routes private. Expose only the workspace endpoints you need through an authenticated TLS proxy when clients run remotely. Use one agentmemory writer process per state store. The per-scope mutex and index cache are local to that worker.

## Provision a client

Keep the normal server secret enabled. Put `workspaces.json` in the server's data directory, beside its state store. Only the server administrator should be able to change this file. Missing, invalid or ambiguous policies deny access. Each principal ID and token hash must be unique.

Generate a different random token per principal in a secret manager. Pass it through the environment as `AM_WORKSPACE_TOKEN`. The following prints only its SHA-256 digest. Use a random token of at least 32 bytes encoded as hex or base64url.

```sh
node -e 'const token = process.env.AM_WORKSPACE_TOKEN; if (!token || token.length < 32) process.exit(1); console.log(require("node:crypto").createHash("sha256").update(token).digest("hex"))'
```

Replace both placeholders below with distinct lowercase hex digests. Use a temporary file with mode 0600 and rename it into place. The worker reads the policy on each request and rechecks it after acquiring the project's memory or job queue lock. A slow memory lookup leaves the queue free for lease checks and renewals. To revoke a principal, remove it. To rotate a token, keep the ID and replace the digest. Never reassign an ID to a different person. Optional `expiresAt` is Unix time in milliseconds.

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

For Streamable HTTP, configure the endpoint `/agentmemory/workspace/mcp` with the client's bearer token. For stdio, pass the token and the server origin through the process environment when launching the built MCP executable.

```sh
AGENTMEMORY_URL="$AM_URL" AGENTMEMORY_WORKSPACE_TOKEN="$AM_WORKSPACE_TOKEN" node dist/standalone.mjs
```

Use HTTPS outside loopback. Keep credentials out of arguments, prompts and checked-in configuration. Setting the workspace token, even to an empty value, disables the personal tools and local fallback in this stdio process. Leave the variable unset for a separate personal client.

Both transports list the same 14 tools. Prefix each operation below with `workspace_` and omit `op` from its arguments. For example, call `workspace_search` with `{"team":"atlas","project":"release","query":"billing"}`. Listing a tool does not grant access. The server checks the current policy for every call.

Legacy Streamable HTTP batches accept only read-only tools. Send writes and job transitions such as `workspace_claim` as individual requests. The server rejects a batch containing a state change with HTTP 400 before running any call, so a large export cannot hide a lease receipt.

After building, run `node --import tsx eval/runner/workspace-mcp.ts` to verify both transports with disposable credentials.

## Save and recall

Set `AM_URL` to the server origin and use the developer's token. Use the same event ID for retries. A new ID represents a new event even when the message is identical.

The server filters private text before storing a batch or comparing a retry. A change confined to redacted values still counts as a retry. JSON strings under credential keys such as `auth` and `token` are redacted even when short. For nonsecret metadata, use more specific keys such as `authMode` and `tokenKind` so readers can search for those values.

```sh
curl -fsS "$AM_URL/agentmemory/workspace" \
  -H "Authorization: Bearer $AM_WORKSPACE_TOKEN" -H 'Content-Type: application/json' \
  -d '{"op":"save","team":"atlas","project":"release","eventId":"decision-37","session":"review","messages":[{"role":"user","content":"Use Zephyr for billing."},{"role":"assistant","content":"Zephyr expires on Friday."}]}'
```

Use the cloud reader's token for retrieval.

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

## Scheduled work and handoff

A scheduled job stores an instruction and an execution window. A bot or cloud worker calls `claim` from its existing scheduler. The memory server never executes instructions or contacts a model on its own. For private work, the principal owns the queue. For a shared project, give the coordinator `schedule`, `steer`, `cancel` and `read`. Give workers `run`. A worker with this grant can see a claimed job and its latest checkpoint but has no general memory access unless separately granted.

Use a stable `eventId` per intended job. Dates are absolute Unix milliseconds. The example schedules a task now with one hour to finish. The server clock controls delivery and expiry.

```js
const now = Date.now()
const job = {
  op: "schedule", team: "atlas", project: "release", eventId: "calendar-42",
  content: "Check leap years at the century boundary",
  runAt: now, expiresAt: now + 3600000, requirements: ["year-1900"]
}
```

Send each operation to the workspace endpoint with the same project and team. Retain the job ID and keep lease receipts private.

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

Workers may receive a job more than once during its execution window. Use the job ID as the downstream idempotency key. A check and an external action cannot form one transaction. Cancellation cannot undo an effect already sent. Completion and cancellation discard the instruction and checkpoint contents and retain the final step number. Expiration prevents delivery and does not erase stored data. This queue scans the project's job records on claim and fits modest local deployments.

A successful response means the state worker accepted the transition. The [default file store](reliability/state-storage.md) normally flushes every two seconds. A crash before the next flush can lose a new job, roll back a checkpoint or make a cancelled or completed job eligible for delivery again. Keep an independent record of consequential actions and reconcile it after a crash before resuming workers. Audit logging is best effort.

Run `node --import tsx eval/runner/workspace-jobs.ts` after building for a full handoff with simultaneous claims, a failed check, revised acceptance criteria, restart, redelivery and cancellation.

Run `npm run build` and `node --import tsx eval/runner/workspace.ts` to exercise the built service in a disposable home.
