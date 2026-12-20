---
name: agentmemory-config
description: Set up and diagnose local agentmemory, including MCP, environment variables, ports, and feature flags. Use when getting started, checking a connection, enabling a feature, configuring auth, or explaining why a feature is off by default.
user-invocable: false
---

## Quick start

Run `agentmemory status` to locate the daemon and active viewer. Use
`agentmemory capture` to inspect the observation queue separately.

## Why

The daemon reads the environment and `~/.agentmemory/.env`. Hooks and stdio bridges
can have different environments. Restart affected processes after a change.

## Workflow

1. Identify the intended store. A workspace client uses its own token with
   `/agentmemory/workspace/mcp` or the standalone process environment
   (`AGENTMEMORY_URL` and `AGENTMEMORY_WORKSPACE_TOKEN`). In the latter, even
   an empty token variable selects workspace mode. Check the intended
   `workspace_search` scope before attempting personal diagnostics.
2. For personal tools, check the host's agentmemory MCP connection. If available, read the
   `agentmemory://status` resource; otherwise call `memory_sessions` without
   creating data. A successful handshake alone does not prove the daemon is up.
3. If it fails, check Node.js 20+ and `agentmemory status`. For a source checkout,
   use `node dist/cli.mjs status` after building. Start the installed runtime with
   `agentmemory` (or `node dist/cli.mjs`). Keep it running while using the plugin.
4. The full Codex plugin supplies MCP. The skills-only package needs a connection. `agentmemory connect codex` is the
   alternative for MCP-only installation. If both are configured, explain the
   duplicate and let the user choose which connection to retain.
5. In Claude Code, the plugin asks for the server URL and secret through its
   plugin options (`agentmemory_url`, and `agentmemory_secret`, which is stored
   in the secure credential store). Leave both empty for the default local
   server. Local authentication is automatic: the bridge first uses the
   configured secret, then the secret in `~/.agentmemory/.env`, then the
   daemon-generated `~/.agentmemory/secret`. For a custom port, pass
   `AGENTMEMORY_URL` through the host environment and restart the MCP server.
   Remote URLs require an explicit host secret; local files are never forwarded.
   Authenticated bridge requests require HTTPS for non-loopback URLs; HTTP is
   allowed for loopback URLs (`localhost`, `127.0.0.0/8`, or `[::1]`).
   Configure the host's URL explicitly when it differs from the default.
   The host does not automatically inherit the server's full environment.
   `AGENTMEMORY_CREDENTIAL_MODE=explicit` disables local credential discovery.
6. Describe the observed mode. Codex's bundled bridge requires the daemon and
   never silently saves into a fallback store. Other hosts using the standalone
   shim may expose only seven basic tools when the daemon is unavailable.
7. Inspect hook support and trust before promising automatic capture. Check
   `/hooks` in Codex. Use `connect codex --with-hooks` only for a host that needs
   the global fallback; duplicate native and global hooks can double capture.

## Optional features

- Basic keyword recall requires no model key. Enable `EMBEDDING_PROVIDER=local`
  for on-device embeddings after a model download. Remote providers receive the text they embed.
- A key alone does not select an LLM. With no provider selected,
  `AGENTMEMORY_ALLOW_AGENT_SDK=true` enables the SDK unless a provider's
  first valid chat key is unclaimed by embeddings. An unclaimed key blocks
  automatic selection. To opt in explicitly, keep the flag and set
  `AGENTMEMORY_LLM_PROVIDER=agent-sdk`.
  With Gemini embeddings and no other providers, `GEMINI_API_KEY` takes
  precedence, so the SDK runs even if `GOOGLE_API_KEY` is also set.
  With only `GOOGLE_API_KEY`, LLM features stay off.
  Summaries, consolidation and reflection can send session excerpts to the
  configured provider. Per-observation LLM compression also needs
  `AGENTMEMORY_AUTO_COMPRESS=true`.
- Preview approved files or Entire checkpoints privately with a source build. Run `agentmemory import <source> <file> --dry-run` or `agentmemory import entire --dry-run`.
  Check `agentmemory status` before saving. Use `--require-on-device` for local indexing.
- Hook context injection is off by default. Supply
  `AGENTMEMORY_INJECT_CONTEXT=true` to the host launching SessionStart,
  PreToolUse and PreCompact. Pi and OMP recall before prompts by default and
  use `AGENTMEMORY_INJECT_CONTEXT=1` for optional file enrichment.
- `AGENTMEMORY_TOOLS=core` limits personal tools. `all` still requires
  `AGENTMEMORY_SLOTS=true` to list slot tools. Slot reflection additionally
  needs `AGENTMEMORY_REFLECT=true`. Reconnect MCP to refresh the inventory.
- REST, viewer and internal engine ports default to `3111`, `3113` and `49134`.
  Use `--port <N>` or `--instance <N>` to select a different runtime.

## Anti-patterns

WRONG: Enable paid providers and import transcripts to test a connection.

RIGHT: Start with a read-only check. Obtain permission for imports, test writes
and sending content to a provider.

## Checklist

- The chosen connection and its advertised tools match the requested store.
- The host and daemon have the intended settings after restart.

## See also

- agentmemory-rest-api for how the secret is used.
- agentmemory-architecture for the runtime architecture.

## Reference

[Environment and CLI reference](REFERENCE.md) and [connection recovery](TROUBLESHOOTING.md).
