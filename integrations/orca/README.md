# agentmemory for Orca

Shared memory for every agent you run in [Orca](https://orca.dev). What one agent saves, the next one can find, in the same project or another.

![A Claude chat in Orca answering from agentmemory, beside the agentmemory panel](images/chat.png)

The plugin adds two things:

- **Memory tools for your agents.** Every agent Orca launches gets [agentmemory](https://github.com/rohitg00/agentmemory)'s MCP server, so it can save and search memories without any setup of its own.
- **A sidebar panel for you.** Browse, search and save the open project's memories, and send one to an agent.

## Install

```bash
orca plugin install https://github.com/rohitg00/agentmemory/tree/main/integrations/orca
```

On Linux the command is `orca-ide`. Orca shows what the plugin may do and asks you to approve it. The panel then appears in the right sidebar.

agentmemory runs on your machine. If it isn't running yet, open a local workspace and press **Start agentmemory** in the panel. Orca opens a terminal that runs `npx -y @agentmemory/agentmemory@latest`, and the first run asks a few setup questions there. The button shows only when the Server URL is `http://localhost:3111` or `http://127.0.0.1:3111`. For any other URL, start that server yourself, then press **Try again**.

Start the server before you ask an agent to save anything. While it is offline, agents save to a separate file, `~/.agentmemory/standalone.json`. The server never reads that file, so those memories don't show in the panel or in searches once it is running.

Needs Orca 1.4.276 or later and Node.js 20 or later.

## Memory tools for agents

Orca lists the server as `agentmemory` in Settings → MCP servers, under **From plugins**. It is on for every agent and workspace. Turn it off there for the ones that shouldn't have it. Agents that are already running keep the servers they started with, so start a new one after you install the plugin.

With this server, the memories an agent saves go to the project of the workspace it runs in, unless the agent names another one. An agent running in your home folder or at the filesystem root saves without a project.

Already ran `agentmemory connect` for an agent? Nothing is doubled: Orca sees that the agent's own settings have an `agentmemory` server and uses that one, unchanged. That server doesn't fill in the project, so ask the agent to name it when you want a memory to show under the project. The Claude Code plugin for agentmemory names its server differently, so if you use it, turn this one off for Claude.

## The panel

![The agentmemory panel with one memory open](images/memory.png)

- See whether the server is running, and how many memories the project and all projects hold.
- Read the latest memories, or search memories and captured activity.
- Open a memory, then open the files it mentions in Orca's editor.
- Send a memory to an agent running in a terminal. It is typed into the prompt, and you press Enter.
- Save a memory to the open project.
- Open the agentmemory viewer in an Orca browser tab.

The status bar shows the project's memory count. Click it to open the viewer. The command palette has `agentmemory: Open viewer` and `agentmemory: Refresh status`.

## Automatic capture

The MCP tools let agents save and search. To also record what agents do, connect each one once with agentmemory's own hooks. They run from the installed package, so install it globally first:

```bash
npm install -g @agentmemory/agentmemory
agentmemory connect claude-code --with-hooks
agentmemory connect codex --with-hooks
```

For an agent without hooks, turn on **Capture agent tool calls** in the plugin's settings. The plugin then sends each tool call an agent makes in Orca to agentmemory, with the output cut at 8,000 characters. Keep it off for connected agents, or each call is recorded twice. While the server is down, up to 200 calls wait in memory. They are lost if Orca quits first.

## Settings

| Setting | Default | Purpose |
|---|---|---|
| Server URL | `http://localhost:3111` | The agentmemory server the panel uses |
| Viewer URL | `http://localhost:3113` | Opened in an Orca browser tab |
| Capture agent tool calls | off | Send tool calls of agents in Orca to agentmemory |

The Server URL is for the panel. Agents use the local server at port 3111.

## What the plugin can access

It uses the `trusted-worker` profile: its worker is a Node.js process with your user account's access, because panels have no network access and something has to call the agentmemory server. The TypeScript in `src/` is what runs. Nothing is bundled or minified.

**Network.** Only the Server URL you set. There is no telemetry. Remote servers need HTTPS.

**Files.** It reads agentmemory's own secret, from `AGENTMEMORY_SECRET`, `~/.agentmemory/.env` or `~/.agentmemory/secret`, and sends it only to the Server URL. The files are read only when that URL is on this machine. `AGENTMEMORY_CREDENTIAL_MODE=explicit` turns the file lookup off. It writes no files.

**Programs.** Each is started without a shell:

- `git rev-parse` in the workspace, to name the project.
- `orca tab create --url <Viewer URL>`, when you open the viewer.

**In terminals, only when you press a button.** `npx -y @agentmemory/agentmemory@latest` in a new terminal, from Start agentmemory, and the text of a memory, from Send to agent.

**Started by Orca for your agents.** `npx -y @agentmemory/mcp`, the MCP server.

| Capability | Why |
|---|---|
| `settings:own` | Read the settings above |
| `workspace:read` | Find the focused workspace and its project |
| `workspace:write` | Open a memory's files and bring the server's terminal to the front |
| `agent:read` | List agents to send a memory to, and refresh when one finishes |
| `terminal:send` | Type a memory into an agent's prompt, and open the terminal that starts the server |
| `notifications:show` | Report an error from a palette command |

Files open only when they are inside the focused workspace.

## Projects

A project is named after its Git repository, so all worktrees of a repository share one. A folder without Git uses the folder's name. Workspaces on SSH hosts have no local folder, so the panel shows all projects for them and capture skips them.

## Uninstall

Remove the plugin in Settings → Plugins. Orca removes the MCP server with it. Your memories stay in `~/.agentmemory`. To stop the server, run `npx -y @agentmemory/agentmemory@latest stop`.

## Develop

```bash
cd integrations/orca
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin dev watch .
```

After a change, raise `version` in `orca-plugin.json`, commit, and update the release in the repository's `orca-catalog.json` with the output of `orca plugin release-entry .`. `test/orca-catalog.test.ts` fails until they match.
