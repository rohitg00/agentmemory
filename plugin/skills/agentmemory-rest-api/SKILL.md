---
name: agentmemory-rest-api
description: The agentmemory HTTP REST API surface, the primary protocol for talking to the memory server. Use when calling agentmemory over HTTP, when MCP is unavailable and you need a fallback, or when integrating a host that does not speak MCP.
user-invocable: false
---

REST is agentmemory's primary surface. MCP is a bridge on top of it. Every memory operation has an HTTP endpoint under `http://localhost:3111/agentmemory/*`.

## Quick start

```bash
# liveness
curl -fsS http://localhost:3111/agentmemory/livez

# For this fixed loopback URL only. Do not print the value or enable shell tracing.
agentmemory_secret="${AGENTMEMORY_SECRET:-$(cat "$HOME/.agentmemory/secret")}"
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
  -d '{"query":"auth token strategy","limit":5}'
```

## Auth

Liveness is public. For personal operations, send `Authorization: Bearer <secret>`. The server uses `AGENTMEMORY_SECRET` when configured or generates a secret at first start. If the daemon uses a secret from its `.env`, load that value locally without displaying it.

For private and team workspaces, use `POST /agentmemory/workspace` with a separate bearer token provisioned for that principal. A required `project` and optional `team` scope each operation. Omit `team` for private memory. A team grant is specific to the requested action.

For a remote daemon, require an explicit credential for that endpoint and HTTPS. Never forward a local-file secret or follow an authenticated redirect to another host. See [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## Conventions

- Save returns `201`, reads return `200`, validation errors return `400`.
- Use documented fields only. A successful response does not prove an unsupported field was applied.
- `GET /agentmemory/sessions` filters by `startedAfter`, `startedBefore`, `endedAfter` and `endedBefore`. `GET /agentmemory/status` reports `index.vectorBackfillReason` when the vector backfill is paused.
- Streamable HTTP clients use `POST /agentmemory/mcp` with the server secret or `POST /agentmemory/workspace/mcp` with a workspace token.
- The REST port defaults to `3111` and is configurable with `--port` or `--instance`. The viewer defaults to `3113`; the internal engine WebSocket defaults to `49134`.

## See also

- agentmemory-mcp-tools for the MCP equivalents.
- agentmemory-config for local configuration and the secret.

## Reference

The full endpoint list with methods lives in REFERENCE.md, generated from `src/triggers/` and `src/mcp/`.
