# Advanced AgentMemory settings

Hooks and bridges can have different environments from the daemon. Restart affected
processes after changing their environment or `~/.agentmemory/.env`.

## Choose the store

- Identify the intended store. A workspace client uses its own token with
  `/agentmemory/workspace/mcp` or the standalone process environment
  (`AGENTMEMORY_URL` and `AGENTMEMORY_WORKSPACE_TOKEN`). In the latter, even
  an empty token variable selects workspace mode. Check the intended
  `workspace_search` scope before attempting personal diagnostics.
- Personal MCP clients check Claude Code's `agentmemory_url` option, then
  the host's `AGENTMEMORY_URL`, then a loopback URL in `~/.agentmemory/.env`
  (or `AGENTMEMORY_ENV_FILE`). The default is `http://localhost:3111`.
  With approval, remove stale port overrides from older MCP entries and restart the server.
  For a custom loopback URL, pair the secret in the same file. The active
  managed daemon at `http://127.0.0.1:<port>` can use its generated secret.
  To use a host credential, set the matching URL in the host.
  Finish sessions before switching stores. OpenCode keeps writing to the
  original daemon until the session ends. Leave Claude options empty for
  discovery or use `AGENTMEMORY_CREDENTIAL_MODE=explicit` to disable it.
  For remote MCP, set the HTTPS URL and secret in the host or use Claude's
  `agentmemory_url` and secure `agentmemory_secret` options.
- Check `agentmemory capture` for queued events. Codex's bundled bridge requires the daemon and
  never silently saves into a fallback store. Other hosts using the standalone
  shim may expose only seven basic tools when the daemon is unavailable.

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

## See also

- agentmemory-rest-api for how the secret is used.
- agentmemory-architecture for the runtime architecture.

## Reference

[Environment and CLI reference](REFERENCE.md) and [connection recovery](TROUBLESHOOTING.md).
