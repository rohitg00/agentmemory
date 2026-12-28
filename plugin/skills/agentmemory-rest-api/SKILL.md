---
name: agentmemory-rest-api
description: The agentmemory HTTP REST API surface, the primary protocol for talking to the memory server. Use when calling agentmemory over HTTP, when MCP is unavailable and you need a fallback, or when integrating a host that does not speak MCP.
user-invocable: false
---

Choose the endpoint and credential for the intended store before sending a request.

## Quick start

For an authorized test on a disposable local daemon using its generated secret
or an explicit environment credential, save and retrieve one sample decision.
Run only the liveness command if a write is outside the request.

```bash
# liveness
curl -fsS http://localhost:3111/agentmemory/livez

# For this fixed loopback URL only. Do not print the value or enable shell tracing.
agentmemory_secret="${AGENTMEMORY_SECRET:-}"
if [ -z "$agentmemory_secret" ] && [ "${AGENTMEMORY_CREDENTIAL_MODE:-}" != explicit ]; then
  agentmemory_secret="$(cat "$HOME/.agentmemory/secret")"
fi
test -n "$agentmemory_secret" || exit 1

# save
curl -fsS -X POST http://localhost:3111/agentmemory/remember \
  -H "Authorization: Bearer $agentmemory_secret" \
  -H "Content-Type: application/json" \
  -d '{"content":"chose JWT refresh rotation","concepts":["jwt-refresh-rotation"]}'

# recall
curl -fsS -X POST http://localhost:3111/agentmemory/smart-search \
  -H "Authorization: Bearer $agentmemory_secret" \
  -H "Content-Type: application/json" \
  -d '{"query":"JWT refresh rotation","targetLayer":"memory","limit":5}'
```

## Why

Liveness is public. For personal operations, send `Authorization: Bearer <secret>`. The server uses `AGENTMEMORY_SECRET` when configured or generates a secret at first start. If the daemon uses a secret from its `.env`, load that value locally without displaying it.

For private and team workspaces, use `POST /agentmemory/workspace` with a separate bearer token provisioned for that principal. A required `project` and optional `team` scope each operation. Omit `team` for private memory. A team grant is specific to the requested action.

For a remote daemon, require an explicit credential for that endpoint and HTTPS. Never forward a local-file secret or follow an authenticated redirect to another host. See [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## Workflow

1. Verify the intended daemon with an authenticated read. Public liveness alone does not test the credential.
2. Inspect the response body and HTTP status. A personal `POST /agentmemory/remember` returns `201`. A workspace save may return `200` for a replay. Check the returned ID before retrying a write.
3. Use `POST /agentmemory/search` for budgeted recall. With `POST /agentmemory/smart-search`, select `obsId` values from compact results and request `expandIds` under the same filters.

## Conventions
- Use documented fields only. A successful response does not prove an unsupported field was applied.
- `GET /agentmemory/sessions` filters by `startedAfter`, `startedBefore`, `endedAfter` and `endedBefore`. `GET /agentmemory/status` reports `index.vectorBackfillReason` when the vector backfill is paused.
- Streamable HTTP clients use `POST /agentmemory/mcp` with the server secret or `POST /agentmemory/workspace/mcp` with a workspace token.
- The REST port defaults to `3111` and is configurable with `--port` or `--instance`. The viewer defaults to `3113`; the internal engine WebSocket defaults to `49134`.

## Anti-patterns

WRONG: Try the personal server secret after a team grant fails.

RIGHT: Confirm the workspace principal, project, team and required grant.

## Checklist

- The intended server, credential and authorized operation match.
- The response confirms the expected record and scope.

## See also

- agentmemory-mcp-tools and agentmemory-workspaces for the corresponding MCP workflows.
- agentmemory-config for local configuration and the secret.

## Reference

[HTTP routes and methods](REFERENCE.md).
