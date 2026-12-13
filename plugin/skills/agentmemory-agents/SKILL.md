---
name: agentmemory-agents
description: How agentmemory wires into host coding agents via the connect command. Use when installing agentmemory into a specific agent, when asked which agents are supported, or when a connect adapter writes the wrong config path.
user-invocable: false
---

## Quick start

For an installed CLI, check the daemon and preview a connection using the
adapter name for the intended host. For example, to preview a Codex connection,

```bash
agentmemory status
agentmemory connect codex --dry-run
```

## Why

A skill teaches the host a workflow. MCP provides callable tools. Native
plugins or hooks capture events. Verify each part the user requested.

## Workflow

1. Detect the calling agent. If unknown, ask which host to configure before changing files.
2. Look up the adapter in [REFERENCE.md](REFERENCE.md). Inspect existing MCP
   servers and plugins. If the host already bundles the same connection,
   avoid installing it twice.
3. Preview with `agentmemory connect <name> --dry-run`. Once authorized, run
   the command without `--dry-run`. Follow any manual steps it prints.
4. Restart or reload the configured host. Inspect the advertised tool schemas.
   Check `agentmemory status` and use a read-only call such as `memory_sessions`.
   Verify capture separately with a real turn and a recorded observation.

### Choose the installation

- For a separate skill installation run `npx skills add rohitg00/agentmemory`
  and choose the intended host and skills. Verify an installed skill opens its
  local support files. This does not start the server or grant tool access.
- Hermes and OpenClaw bundle skills and native memory. The optional MCP
  connection bypasses native profile filters and can reach other profiles'
  records on the backend. Add `--with-mcp` only with the user's approval
  for a trusted, intentionally shared backend.
- After moving the installation, reconnect the native plugin. Hermes and
  OpenClaw preserve existing MCP entries on reconnect. If the entry still
  points to the old path, review its settings and any local customizations.
  Preview `agentmemory connect <name> --with-mcp --force --dry-run` and get
  approval before dropping `--dry-run` to replace the entry.
- Pi and Oh My Pi bundle skills and native memory. Add `--with-mcp` for
  additional tools. Reload Pi with `/reload` or restart OMP, then run
  `/agentmemory-status`.
- For capture, check the specific host's supported hooks. For example,
  `agentmemory connect dsh --with-hooks` activates the bundled DSH plugin
  after restart. Cursor's lifecycle hooks come from its enabled plugin,
  separate from `connect cursor`. Avoid duplicate global hooks.
- On native Windows, run the connector in Windows. Run it inside WSL only
  for hosts installed there. Check for manual hook steps when paths contain spaces.
- A host without a listed connector can use MCP over stdio or Streamable HTTP.
  Personal HTTP uses `/agentmemory/mcp` with the server credential. Give a
  cloud worker its own workspace token and `/agentmemory/workspace/mcp` on a
  reachable HTTPS server. Its loopback address points to the worker itself.

## Anti-patterns

WRONG: Install a second MCP bridge to fix missing automatic capture.

RIGHT: Verify native hook support, host trust and stored observations first.

## Checklist

- Only the requested host and profile changed.
- The intended daemon, tool list and capture behavior were checked separately.
- Credentials stayed in the host's secret store or environment.

## See also

- agentmemory-mcp-tools, agentmemory-workspaces, agentmemory-rest-api, agentmemory-hooks.

## Reference

[Adapter list](REFERENCE.md) and [connection recovery](TROUBLESHOOTING.md).
