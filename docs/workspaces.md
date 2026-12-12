# Private and team workspaces

A local agent, a cloud worker and a scheduled bot can use the same HTTP operation through `POST /agentmemory/workspace`. Each client gets its own random bearer token. The worker derives the author from that token. Omitting `team` selects the author's private records. An explicit team selects only that team's records. A stable `project` is required in both modes.

This endpoint uses separate state scopes. Your existing memories, legacy team feed, admin API and MCP tools retain their current semantics. The default server secret cannot grant workspace access on its own. Keep the engine, state files, viewer, admin credentials and administrative routes private. Expose only this operation through an authenticated TLS proxy when clients run remotely. Use one agentmemory writer process per state store. The per-scope mutex and index cache are local to that worker.

## Provision a client

Keep the normal server secret enabled. Put `workspaces.json` in the server's data directory, beside its state store. Only the server administrator should be able to change this file. Missing, invalid or ambiguous policies deny access. Each principal ID and token hash must be unique.

Generate a different random token per principal in a secret manager. Pass it through the environment as `AM_WORKSPACE_TOKEN`. The following prints only its SHA-256 digest. Use a random token of at least 32 bytes encoded as hex or base64url.

```sh
node -e 'const token = process.env.AM_WORKSPACE_TOKEN; if (!token || token.length < 32) process.exit(1); console.log(require("node:crypto").createHash("sha256").update(token).digest("hex"))'
```

Replace both placeholders below with distinct lowercase hex digests. Use a temporary file with mode 0600 and rename it into place. The worker reads the policy on each request and rechecks it after waiting for the project lock. To revoke a principal, remove it. To rotate a token, keep the ID and replace the digest. Never reassign an ID to a different person. Optional `expiresAt` is Unix time in milliseconds.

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

Run `npm run build` and `node --import tsx eval/runner/workspace.ts` to exercise the built service in a disposable home.
