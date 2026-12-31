---
name: agentmemory-config
description: Set up and diagnose local agentmemory, including MCP, environment variables, ports, and feature flags. Use when getting started, drafting an unsaved brief from this chat, checking a connection, enabling a feature, configuring auth, or explaining why a feature is off by default.
user-invocable: false
---

## Quick start

For a portable brief, use only this chat. Ask for missing context. Return the goal,
decision and next step under **Unsaved draft**. Omit secrets. Skip tools and file writes.
For persistent memory, verify the connection first. Ask before saving a decision.
Confirm the returned ID and suggest recalling it in a new session in the same project.
Hooks and bridges can have different environments from the daemon. Restart affected
processes after changing their environment or `~/.agentmemory/.env`.

## Workflow

1. Identify the intended store. A workspace client uses its own token with
   `/agentmemory/workspace/mcp` or the standalone process environment
   (`AGENTMEMORY_URL` and `AGENTMEMORY_WORKSPACE_TOKEN`). In the latter, even
   an empty token variable selects workspace mode. Check the intended
   `workspace_search` scope before attempting personal diagnostics.
2. For personal tools, check the host's agentmemory MCP connection. If available, read the
   `agentmemory://status` resource; otherwise call `memory_sessions` without
   creating data. A successful handshake alone does not prove the daemon is up.
3. Check Node.js 20+ and `agentmemory status`. If the CLI is missing, offer
   `npm install -g @agentmemory/agentmemory`. For a built checkout use `node dist/cli.mjs`.
   If the daemon is down, start `agentmemory` in one terminal and leave it running.
4. The skills-only Codex package needs a separate MCP connection. Keep an existing one.
   If missing, offer `agentmemory connect codex` in a second terminal. Restart Codex
   and repeat the read-only check. The full repository plugin already supplies MCP.
   Ask before installing software or changing configuration.
5. Personal MCP clients check Claude Code's `agentmemory_url` option, then
   the host's `AGENTMEMORY_URL`, then a loopback URL in `~/.agentmemory/.env`
   (or `AGENTMEMORY_ENV_FILE`). The default is `http://localhost:3111`.
   Remove stale port overrides from older MCP entries and restart the server.
   For a custom loopback URL, pair the secret in the same file. The active
   managed daemon at `http://127.0.0.1:<port>` can use its generated secret.
   To use a host credential, set the matching URL in the host.
   Finish sessions before switching stores. OpenCode keeps writing to the
   original daemon until the session ends. Leave Claude options empty for
   discovery or use `AGENTMEMORY_CREDENTIAL_MODE=explicit` to disable it.
   For remote MCP, set the HTTPS URL and secret in the host or use Claude's
   `agentmemory_url` and secure `agentmemory_secret` options.
6. Check `agentmemory capture` for queued events. Codex's bundled bridge requires the daemon and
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
- Preview approved files or Entire checkpoints privately with `agentmemory import <source> <file> --dry-run` or `agentmemory import entire --dry-run`.
  Without a global install, replace `agentmemory` with `npx -y @agentmemory/agentmemory@latest`.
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
