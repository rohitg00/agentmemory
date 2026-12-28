# Terminal plugins for AgentMemory

Use these plugins to save a project decision in one agent and retrieve it in another. They expose tools for explicit memory operations. Installing them does not turn on background capture.

Start the server once with `npx -y @agentmemory/agentmemory@latest` on a machine with Node.js 20 or newer. Keep it running. If your client already has an AgentMemory MCP entry, keep that connection or remove it before adding a plugin.

Review the source and permissions first. The commands below track the repository's main branch. For a reviewed checkout, use the local path in each section instead. Use a clean checkout without credentials, dependencies or local data because clients can copy the entire directory.

Use the [file importer](../import.md) to bring over existing decisions. For example, `npx -y @agentmemory/agentmemory@latest import markdown MEMORY.md --project shop --dry-run` previews a notes file offline. Review the filtered text before saving.

To preview [Entire checkpoints](../../integrations/entire/), run `npx -y @agentmemory/agentmemory@latest import entire --dry-run` in the repository with Git and the Entire CLI on your `PATH`. The preview works with AgentMemory stopped. Entire may fetch from its remote.

## Grok Build TUI

Review the [terminal plugin](../../integrations/grok/) before using `--trust`. The plugin adds a project-memory skill and launches `@agentmemory/mcp` through npx. It requires the running server and does not switch to a separate fallback store.

```sh
grok plugin install rohitg00/agentmemory#integrations/grok --trust
grok plugin details agentmemory
grok mcp doctor --json
```

From a checkout, run `grok plugin validate ./integrations/grok` and then `grok plugin install ./integrations/grok --trust`. Check the handshake in the doctor output. A plugin server can be absent from `grok mcp list` even when it is connected. Start a new session. For the desktop client, use the [desktop plugin](../../integrations/cursor/) instead.

## Kimi Code CLI

Run these commands **inside Kimi**. The [repository plugin](../../.kimi-plugin/plugin.json) includes the shared skills and launches the bundled MCP bridge.

```text
/plugins install https://github.com/rohitg00/agentmemory/tree/main
/reload
/plugins info agentmemory
```

From a clean checkout, use `/plugins install .` in Kimi. Confirm that the agentmemory MCP server is enabled. If you only want MCP, merge the [standard MCP entry](../../README.md#standard-mcp-block) into `~/.kimi-code/mcp.json` instead.

## MiniMax Code

MiniMax Code (`mcode`) loads local plugins from the `plugins` directory under its data directory: `MINIMAX_DATA_DIR`, then `MAVIS_DATA_DIR`, otherwise `~/.minimax`. The [MiniMax plugin](../../plugin/.minimax-plugin/plugin.json) includes the shared skills and launches the bundled MCP bridge, without hooks.

```sh
tmp=$(mktemp -d)
git clone --depth 1 --filter=blob:none --sparse https://github.com/rohitg00/agentmemory "$tmp/agentmemory"
git -C "$tmp/agentmemory" sparse-checkout set plugin
plugins="${MINIMAX_DATA_DIR:-${MAVIS_DATA_DIR:-$HOME/.minimax}}/plugins"
mkdir -p "$plugins"
cp -R "$tmp/agentmemory/plugin" "$plugins/agentmemory"
mcode plugin list
```

From a clean checkout, copy `plugin/` to the same location instead. `mcode plugin list` should show `agentmemory@local` enabled. Start a new session. To update, replace the `agentmemory` directory with a fresh copy. If you only want MCP, merge the [standard MCP entry](../../README.md#standard-mcp-block) into `mcp.json` in the data directory instead.

## Qwen Code

```sh
qwen extensions install https://github.com/rohitg00/agentmemory --ref main
qwen extensions list
qwen mcp list
```

Select agentmemory if prompted. From a checkout, run `qwen extensions install .`. The [extension](../../qwen-extension.json) loads the bundled bridge and [project memory instructions](../../integrations/project-memory.md). Restart the client. For MCP alone, use `agentmemory connect qwen` instead.

## Legacy Gemini CLI

Use the [Antigravity guide](antigravity.md) if your command is `agy`. The older `gemini` client reads its own [extension manifest](../../gemini-extension.json).

```sh
gemini extensions install https://github.com/rohitg00/agentmemory --ref main
gemini extensions list
gemini mcp list
```

From a checkout, run `gemini extensions install .`. Restart the client and check the MCP server in `/mcp`.

## Verify a handoff

1. Pick a disposable project, a fresh marker such as `orchid7f23` and a harmless command. Ask the client to call `memory_save` with your `project` ID, type `workflow` and content such as `orchid7f23 Project test command is pytest -q`. Substitute your marker and command. Omit `ttlDays` for a permanent memory. Record the returned ID.
2. Open a fresh session, optionally in another client. Ask it to call `memory_recall` with the same `project` ID, your marker as the `query` and `targetLayer` set to `memory`. Withhold the command and memory ID. Check that the tool returns both.
3. If the agent cannot retrieve the record, check tool permissions, project scope and `npx -y @agentmemory/agentmemory@latest status`. A client can finish successfully even when tool access was denied. Keep the server secret out of chat.

For [cloud and team agents](../workspaces.md), configure a separate workspace connection with a scoped token. The plugins above use personal memory.
