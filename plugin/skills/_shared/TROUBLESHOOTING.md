# Troubleshooting agentmemory skills

Recovery steps for separately installed skills. This document is generated into
each skill directory so native skill readers can open it without parent traversal.

## "MCP tool not available"

First identify the intended store. A working personal client cannot establish
workspace access, and a healthy workspace client cannot see personal tools.

- For workspace tools, check the separate connection to
  `/agentmemory/workspace/mcp` or the standalone stdio process. In stdio,
  `AGENTMEMORY_URL` must be the server origin and
  `AGENTMEMORY_WORKSPACE_TOKEN` must hold a valid workspace credential.
  Even an empty token variable selects workspace mode and disables personal
  tools and local fallback. Unset it only on a separate personal connection.
- Use the same principal, `project` and optional `team` when retrying a
  workspace call. Check token validity for 401 and team grants for 403.
  A 503 can mean an unavailable policy or hybrid embedding worker.
  Never retry denied workspace operations using the server secret.

For a missing personal tool, check these in order.

1. Identify the host. In Claude Code, inspect `/plugin list` and `/mcp`.
   In Hermes, inspect the configured memory provider and `mcp_servers` separately.
   In OpenClaw, validate the host configuration and inspect its MCP servers and
   native plugins separately. In Pi or OMP, inspect `/agentmemory-status` and the
   MCP inventory separately; native save/search does not prove the broader tools
   are connected. Do not run another host's setup commands.
2. Restart or reload the affected host connection after configuration changes.
3. Inspect the connected tool inventory. Hermes may namespace MCP tools; invoke
   the actual advertised names and schemas. A native memory provider is not
   proof that every MCP tool or shared skill is available.
4. Check `agentmemory status` and the daemon's `AGENTMEMORY_TOOLS` setting.
   `core` limits the tool list. Even in `all` mode the slot tools require
   `AGENTMEMORY_SLOTS=true`. A standalone bridge can fall back to a smaller
   tool list and separate local store during an outage. A save or deletion
   reporting `storage: "local"` does not confirm a server write. Where the
   daemon is required, set `AGENTMEMORY_FORCE_PROXY=1` on the standalone
   personal bridge and restart the connection.
5. The skills-only Codex listing needs a separate MCP connection. Keep an existing
   one. Only the full plugin bundles MCP. Check for two active connections before
   suggesting removal, and check `/hooks` before adding global hook fallbacks.

Hermes, OpenClaw, Pi and OMP connector installations bundle skills; other hosts
may install them separately. Check the host's skill inventory and open this file
from the installed skill directory. Test automatic capture with a real turn and
a recorded observation; tool connectivity alone does not establish lifecycle
capture.

An outage or timeout is not an empty search result. Report the failure. A write
may have committed before the response was lost; inspect state before retrying.

## REST fallback

For a workspace, POST to `/agentmemory/workspace` with the same bearer token,
`project` and optional `team`. Set `op` to the tool name without `workspace_`.
Use HTTPS outside loopback and reject redirects. Never send a lease receipt
to a personal endpoint.

For an authorized personal operation on a running daemon, use the following checks.

1. Set `AGENTMEMORY_URL` to the daemon base URL (default `http://localhost:3111`).
2. The REST API requires a bearer credential by default. Use the host's explicit
   `AGENTMEMORY_SECRET`; for loopback URLs only, fall back to the secret in
   `~/.agentmemory/.env` and then `~/.agentmemory/secret`. Load the value locally
   without displaying it. Never send a local-file secret to a remote URL.
   If `AGENTMEMORY_CREDENTIAL_MODE=explicit`, require the explicit host credential
   and do not read local credential files.
   Authenticated REST fallback requests require HTTPS for non-loopback
   URLs; HTTP is allowed for loopback URLs (`localhost`, `127.0.0.0/8`, or `[::1]`).
   Reject redirects on authenticated requests. Do not print or save the secret.

Personal endpoint map

| Skill           | REST call                                                        |
| --------------- | --------------------------------------------------------------- |
| remember        | `POST /agentmemory/remember`                                     |
| recall          | `POST /agentmemory/search` for budgeted recall or `POST /agentmemory/smart-search` for expansion |
| recap           | `GET /agentmemory/sessions` + `POST /agentmemory/smart-search`   |
| handoff         | `GET /agentmemory/sessions` + `POST /agentmemory/smart-search`   |
| session-history | `GET /agentmemory/sessions`                                      |
| commit-context  | `GET /agentmemory/session/by-commit?sha=<sha>`                   |
| commit-history  | `GET /agentmemory/commits` (URL-encode every query param)       |

URL-encode query values. Confirm the session scope before using
`GET /agentmemory/observations?sessionId=<id>` for exact session highlights.
For erasure, follow the `forget` skill and verify the object type before any write.

The MCP host reads the plugin MCP configuration. Restart the daemon after
changing its configuration, then restart or reconnect the host MCP process after
changing its URL or explicit secret. The local bridge reads the credential files
for each request; it does not inherit other daemon `.env` settings.
