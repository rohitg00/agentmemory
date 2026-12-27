# Raycast and Raycast Agents

Raycast has two places that can use AgentMemory:

- **Raycast AI** in the launcher: AI Chat, Quick AI and AI Commands.
- **Raycast Agents**, the separate Mac app that runs Claude Code and Codex.

Both add an MCP server through their own settings. Neither reads a config file that `agentmemory connect` could write, so there is no connector command. Start AgentMemory first (`npx -y @agentmemory/agentmemory@latest`), then follow the section for your app.

The server entry is the same everywhere:

```json
{
  "mcpServers": {
    "agentmemory": {
      "command": "npx",
      "args": ["-y", "@agentmemory/mcp"]
    }
  }
}
```

The bridge finds the local server and its secret by itself. For a remote server, add `AGENTMEMORY_URL` and `AGENTMEMORY_SECRET` to the entry's environment.

## Raycast AI

MCP servers in Raycast AI need Raycast Pro. See [Model Context Protocol](https://manual.raycast.com/ai/model-context-protocol) in the Raycast Manual.

1. Run the **Install MCP Server** command.
2. Set **Transport** to **Standard Input/Output**.
3. Enter `npx` as the **Command** and `-y @agentmemory/mcp` as the **Arguments**. Name the server `agentmemory`.
4. Press **Install MCP Server**. Raycast starts the bridge and loads its tools.

To import instead, save the JSON above to a file, run **Import MCP Servers** and choose the file. Raycast saves imported servers without starting them, so start `agentmemory` from **Manage MCP Servers**.

Then type `@agentmemory` in AI Chat or Quick AI:

```text
@agentmemory what did we decide about the billing retry limit?
```

If the server does not start, restart Raycast so that it reads your current `PATH`, and check that `npx` runs in a terminal.

## Raycast Agents

See [MCP Connectors](https://manual.raycast.com/agents/connectors) in the Raycast Manual.

1. Open **Settings**, then **MCP Connectors**.
2. Select **See All**, then **Add Custom Connector**.
3. Paste the JSON above into the form to fill it in. Or set **Transport** to **Standard Input/Output**, **Command** to `npx` and **Arguments** to `-y @agentmemory/mcp`.
4. Select **Add Connector**.

In a thread, type `@` and choose `agentmemory` under **MCP Connectors**, or ask for what you need and let the agent pick it.

### Skills

Raycast Agents loads skills from `~/.claude/skills`, `~/.agents/skills` and `~/.config/agents/skills`. Skills you installed for Claude Code or Codex are already there. For a new setup, install them once:

```bash
npx skills add rohitg00/agentmemory
```

Check **Settings**, then **Skills**, for `recall` and `remember`.

### One setup for both apps

If you added AgentMemory to Raycast AI, Raycast Agents can use that server through the **Raycast** connector. In Raycast, open **Settings**, then **MCP**, turn on **Raycast MCP Server**, and switch `agentmemory` on under **Shared Extensions**, **MCP Servers**. It is off by default.

## Limits

- Nothing is captured automatically through these steps. The agent saves when you ask it to, or when a skill tells it to.
- Raycast Agents runs Claude Code and Codex. Whether the capture hooks of the AgentMemory plugin for those agents also run inside Raycast Agents has not been tested.
- These steps follow the Raycast Manual as of December 2026. They were not run in the apps when this guide was written, so report what you find in an [issue](https://github.com/rohitg00/agentmemory/issues).
