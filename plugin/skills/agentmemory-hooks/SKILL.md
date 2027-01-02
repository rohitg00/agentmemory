---
name: agentmemory-hooks
description: The agentmemory plugin hooks that capture observations automatically across the agent session lifecycle. Use when explaining how memory gets captured without manual saves, when debugging missing observations, or when tuning what gets recorded.
user-invocable: false
---

## Quick start

Run `agentmemory capture` to inspect the queue and server. Match a real tool
call to its stored observation in the intended session before reporting that
automatic capture works.

## Why

A working MCP connection allows explicit calls. Lifecycle capture needs hooks or a native integration in the host that runs the session.

## Workflow

1. Check the host, profile and existing plugins. Install only the requested integration.
2. Verify the hook list or native status after restarting the host.
3. Check the intended session in the viewer. If a retryable observation is queued, verify the target before replaying it with `agentmemory capture --drain`.

### Host setup

In Claude Code, run these commands to install the plugin from its repository marketplace.

```text
/plugin marketplace add rohitg00/agentmemory
/plugin install agentmemory@agentmemory
```

The marketplace follows the default branch. To install a fixed release, add its tag to the source, as in `rohitg00/agentmemory#v<release>`.

In Codex, the repository plugin's `.codex-plugin/plugin.json` points to `hooks/hooks.codex.json`. It registers `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PreCompact` and `Stop`. Check `/hooks` for trusted hooks. In a new session, run a non-memory tool allowed by your capture filters and match the call to its observation in the viewer. The default filter excludes `memory_*` tools.

The skills-only package and an MCP-only connection (`agentmemory connect codex`) do not install hooks. If you need global hooks, check for existing plugin hooks before running `agentmemory connect codex --with-hooks` to avoid duplicate capture. If capture is unavailable and MCP is connected, use `memory_save` to save a decision explicitly.

For Devin CLI and Devin Desktop, install the plugin and start a new session:

```bash
devin plugins install rohitg00/agentmemory#plugin
```

Run `/hooks` inside Devin to confirm the agentmemory hooks are loaded. Plugin hooks run only in local Devin sessions, not in cloud sessions.

Pi and OMP install native recall and capture with `agentmemory connect pi --with-mcp` or `agentmemory connect omp --with-mcp`. Reload Pi or restart OMP, then inspect `/agentmemory-status`. DSH requires `agentmemory connect dsh --with-hooks` and a restart. Cursor lifecycle hooks come from its enabled plugin, separately from `connect cursor`'s MCP setup.

Hermes and OpenClaw use their native integrations and lifecycle contracts. Follow the matching integration setup instructions and verify a real turn creates an observation. Installing shared skills or connecting MCP alone does not enable automatic capture. Watch recorded observations in the viewer at `http://localhost:3113` when using the default port. A pending capture queue is not proof that the daemon stored the event.

## What the hooks record

The Claude Code plugin sends observations to the configured daemon.

- SessionStart and SessionEnd frame each unit of work and let `handoff` resume it. SessionEnd also reads the host transcript file to recover user prompts that a hook missed.
- UserPromptSubmit records each prompt you type.
- PostToolUse and PostToolUseFailure record the tool name, its input, and its output or error. This includes results returned by other connectors and MCP servers. Long output is truncated and `<private>` blocks and common secret formats are redacted before storage.
- PreToolUse does nothing by default. With `AGENTMEMORY_INJECT_CONTEXT=true` it sends the file paths and search patterns from a tool's input to look up related memory and prints what it finds.
- Stop and SubagentStop record the final assistant reply (up to 4,000 characters). SubagentStart, Notification and TaskCompleted record those events.
- PreCompact can request context before compaction. File synchronization is separately gated by `CLAUDE_MEMORY_BRIDGE=true`.

Retryable observation failures can enter the local capture spool. Its default limits are 5 MiB and 7 days. Expired, dropped or rejected events may be absent. Session registration and context lookups do not share this retry path.

The plugin does not register a git post-commit hook, so commits are linked to sessions only when another integration records them.

## Privacy and controls

- Observations go to the daemon that `AGENTMEMORY_URL` names. The default is `http://localhost:3111` on the same machine. Its state stays in the local data directory (`--data-dir` or `AGENTMEMORY_DATA_DIR`).
- To limit which tool results the hooks record, set `AGENTMEMORY_CAPTURE_ALLOW` to the only tool names or globs to capture, or add names to `AGENTMEMORY_CAPTURE_DENY`.
- To stop capture, disable or remove the plugin in the host.
- To delete stored records, use the forget skill. It deletes only the record IDs you confirm, and each deletion is written to the audit log.
- Records stay until you delete them or a governance sweep removes them. The hourly sweep deletes memories past their `forgetAfter` time and prunes low-value observations. `AUTO_FORGET_ENABLED=false` stops it.

## Important

- Capture works without an LLM. Check the daemon address, `AGENTMEMORY_LLM_PROVIDER`, `AGENTMEMORY_ALLOW_AGENT_SDK` and `EMBEDDING_PROVIDER` before describing where captured data goes. Per-observation LLM compression also needs `AGENTMEMORY_AUTO_COMPRESS=true`.
- Hook context injection is off by default. SessionStart, PreToolUse and PreCompact print stored memory into the conversation only with `AGENTMEMORY_INJECT_CONTEXT=true` in the hook process.
- Hooks send the server secret only to a loopback URL or an `https://` URL. Native integrations have their own recall/capture settings; inspect the host configuration instead of assuming these flags control every plugin.
- If observations are missing, confirm the plugin is enabled and the server is running. See [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## Anti-patterns

WRONG: Treat a pending observation as durably saved.

RIGHT: Check the active endpoint, queue and stored observation after replay.

## Checklist

- The intended host has one active capture integration.
- Observations reach the intended session. Injection is verified separately.

## See also

- agentmemory-config for the capture and injection flags.
- The handoff, recap, and session-history skills consume what these hooks record.

## Reference

[Registered plugin events](REFERENCE.md).
