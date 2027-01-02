# Connect a coding agent

[AgentMemory](../README.md) · [Documentation](https://www.agent-memory.dev/docs)

**Using Rust or Blood?** Follow the [native server guide](native-servers.md) to start one worker and [connect your agent](native-servers.md#connect-your-agent). Skip the Node.js startup commands below and use your instance's printed HTTP port.

Start [AgentMemory](getting-started.md#install) first. If you skipped the global install, replace `agentmemory` in the commands below with `npx -y @agentmemory/agentmemory@latest`. Choose one integration per client to avoid duplicate capture events. [Compare capture modes](https://www.agent-memory.dev/docs/guides/capture-modes) or jump to the [client configuration files](#client-configuration-files).

Browse [agent and client setup guides](https://www.agent-memory.dev/agents) or use the [JSON catalog](https://www.agent-memory.dev/agents.json) to find the right command and where to run it. The [connector reference](../plugin/skills/agentmemory-agents/REFERENCE.md) lists the names accepted by `agentmemory connect`. Other clients can use [MCP](mcp.md#personal-mcp-server) or [REST](api.md) directly.

For a terminal plugin, choose [Grok Build TUI](plugins/terminal.md#grok-build-tui), [Kimi Code CLI](plugins/terminal.md#kimi-code-cli), [MiniMax Code](plugins/terminal.md#minimax-code), [Qwen Code](plugins/terminal.md#qwen-code) or [legacy Gemini CLI](plugins/terminal.md#legacy-gemini-cli). Choose one setup per client to avoid registering the same server twice.

A successful MCP connection lets an agent call tools. Automatic capture needs a native integration or hooks. To verify capture separately, perform a supported action in a new session and look for it in the [viewer](viewer.md).

To bring in past work, [choose an import path for your history](getting-started.md#import-history).

## Claude Code

If you need the default [Node.js server](getting-started.md#install), start it in a separate terminal. Skip the standalone Claude Code connection during setup because the plugin includes its own MCP bridge. Paste this block into your shell.

```bash
claude plugin marketplace add rohitg00/agentmemory
claude plugin install agentmemory@agentmemory
claude plugin list
```

Check that `agentmemory@agentmemory` is enabled, then start a new Claude Code session or run `/reload-plugins`. The plugin registers 12 hooks, 18 skills and a bundled stdio MCP bridge that lists the running daemon's enabled tools. See the [plugin guide](../plugin/README.md) for updates and data handling.

For the default local server, leave both plugin settings empty and set `AGENTMEMORY_URL=http://localhost:3111` in the environment that starts Claude Code, or remove any remote URL from `~/.agentmemory/.env`. If only that file supplies a remote HTTPS URL, the MCP bridge rejects it but hooks can send events there without credentials. For remote access, run `/plugin configure agentmemory@agentmemory` and enter the HTTPS URL and secret.

### Claude Code without the plugin install (MCP-standalone path)

If you wire agentmemory's MCP server directly through the default `~/.claude.json` file instead of using `/plugin install`, Claude Code never resolves `${CLAUDE_PLUGIN_ROOT}` and you have to point hook scripts at absolute paths in the default `~/.claude/settings.json` file. Those paths can include a package version, so an upgrade can leave hooks pointing at a missing directory.

Workaround:

```bash
agentmemory connect claude-code --with-hooks
```

This command configures the MCP server and merges the bundled hooks into Claude Code’s user configuration. When `CLAUDE_CONFIG_DIR` is unset, empty, or whitespace-only, it uses `~/.claude.json` for MCP and `~/.claude/settings.json` for hooks. Other directory values are used exactly as provided, including leading and trailing whitespace. For a custom directory, set `CLAUDE_CONFIG_DIR` to the same non-empty value for this command and Claude Code; the files are then `$CLAUDE_CONFIG_DIR/.claude.json` and `$CLAUDE_CONFIG_DIR/settings.json`, respectively. Claude Code must receive this value in its launch environment, even if the connector reads it from AgentMemory’s `.env`. Create the custom directory before running this command; otherwise, the connector skips Claude Code as not detected. If the shell value is whitespace-only, unset `CLAUDE_CONFIG_DIR` before launching Claude Code so it also uses the default profile. Use an absolute path. Relative paths are resolved from the working directory, so both commands must run from the same directory.

Hook commands use absolute paths to the installed package’s bundled `plugin/` directory. Re-run the command after upgrading agentmemory to refresh those paths. User entries in the configuration files are preserved; only previous agentmemory entries are replaced. Using `/plugin install` remains the recommended approach.

For a remote server with `agentmemory connect claude-code`, set `AGENTMEMORY_URL` and `AGENTMEMORY_SECRET` in the environment that starts Claude Code.

## Codex CLI (Codex plugin platform)

Agent Memory is listed in the [OpenAI plugin directory](https://chatgpt.com/plugins/plugins_6ac50a1b89948191906ff15c72357972). That listing installs skills only and may trail the repository. Start the memory server and wire its MCP server with `agentmemory connect codex` so the skills can call the memory tools. For the MCP server, hooks and skills in one plugin, use the repository marketplace below.

```bash
# 1. start the memory server in a separate terminal
npx -y @agentmemory/agentmemory@latest

# 2. register the agentmemory marketplace and install the plugin
codex plugin marketplace add rohitg00/agentmemory
codex plugin add agentmemory@agentmemory
```

The Codex plugin ships from the same `plugin/` directory as the Claude Code plugin. It registers:

- A bundled stdio MCP bridge to the running daemon, with no npm download or fallback store. See the [local Codex guide](plugins/codex-local.md) to test an unreleased build.
- 6 lifecycle hooks: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PreCompact`, `Stop`
- [Action and reference skills](mcp.md#native-skills-via-npx-skills-add), including saved-memory recall and workspace guidance.

Codex's hook engine injects `CLAUDE_PLUGIN_ROOT` into hook subprocesses (per [`codex-rs/hooks/src/engine/discovery.rs`](https://github.com/openai/codex/blob/main/codex-rs/hooks/src/engine/discovery.rs)), so the same hook scripts work across both hosts without duplication. Subagent / SessionEnd / Notification / TaskCompleted / PostToolUseFailure events are Claude-Code-only and are not registered for Codex.

### Codex hook trust and compatibility

Native plugin hook dispatch is verified with Codex CLI 0.150.1. Trust the plugin hooks before expecting capture. Desktop behavior depends on its bundled runtime; check `/hooks` and confirm a captured event before enabling a workaround.

If your host requires global hooks, preview the change, then install them in `~/.codex/hooks.json`.

```bash
agentmemory connect codex --with-hooks --dry-run
agentmemory connect codex --with-hooks
```

The connector can refresh hooks even when MCP is already configured. Re-run it after upgrading to refresh script paths. Reserve `--force` for replacing the agentmemory MCP entry after reviewing any custom settings. Enable either native plugin hooks or global copies to avoid duplicate capture.

## GitHub Copilot CLI

For VS Code agent mode, use the [Copilot MCP and automatic-capture guide](plugins/copilot.md#vs-code-copilot-local-agent-sessions). The CLI connector does not configure VS Code.

```bash
# MCP-only wiring
agentmemory connect copilot-cli

# Alternatively, full hooks/skills plugin from the GitHub subdir
copilot plugin install rohitg00/agentmemory:plugin
```

`agentmemory connect copilot-cli` merges `mcpServers.agentmemory` into `~/.copilot/mcp-config.json` (or `$COPILOT_HOME/mcp-config.json` when `COPILOT_HOME` is set) and preserves existing servers. WSL `connect` is supported only when the target agent is installed in that same WSL environment. Copilot picks up the MCP server on next launch or after `/mcp`. Choose the plugin for hooks and skills, and avoid enabling a duplicate MCP connection.

<a id="cursor"></a>
## Grok Build desktop (Cursor)

The desktop integration keeps the `cursor` connector name and config path. For the terminal app, use the [Grok Build TUI plugin](plugins/terminal.md#grok-build-tui) or its own `~/.grok/config.toml`.

```bash
# Desktop MCP wiring
agentmemory connect cursor
```

Then add the native hooks: **Settings → Plugins → Add marketplace** → select an agentmemory checkout (the directory containing `.cursor-plugin/plugin.json`), enable the **agentmemory** plugin, and reload the window.

The plugin provides lifecycle capture, workspace-aware project attribution, skills and MCP. Enable either the plugin hooks or manual hooks in `~/.cursor/hooks.json` to avoid duplicate capture.

Full guide: [`integrations/cursor/`](../integrations/cursor/)

## Antigravity CLI and IDE

For `agy`, run `agentmemory connect antigravity-cli --with-hooks`. For the IDE, use `agentmemory connect antigravity --with-hooks`. Choose one because they [share MCP and hook settings](plugins/antigravity.md). The legacy `gemini-cli` connector targets a different settings file.

## Pi, Oh My Pi and DeepSeek Harness

```bash
agentmemory connect pi --with-mcp
agentmemory connect omp --with-mcp
agentmemory connect dsh --with-hooks
```

Choose the command for your host. Pi and OMP install native recall/capture, offline replay and 18 skills; `--with-mcp` adds the full toolset. Run `/reload` in Pi or restart OMP, then check `/agentmemory-status`. DSH installs MCP and the bundled capture plugin; restart DSH after connecting.

Pi also supports an installable `@agentmemory/pi` package. See the [Pi package guide](../integrations/pi/) for installation and migration instructions. Use one installation method per host.

Guides: [Pi](../integrations/pi/), [Oh My Pi](../integrations/omp/), [DSH](dsh.md).

## OpenClaw (ClawHub)

Use OpenClaw 2026.7.1 or later. Start the [memory server](getting-started.md#install) in a separate terminal. The connector installs the bundled plugin and skills, selects AgentMemory as the memory provider and grants conversation access for capture. Preview the change in your active OpenClaw profile before applying it.

```bash
agentmemory connect openclaw --dry-run
agentmemory connect openclaw
openclaw config validate
```

Restart OpenClaw and test recall in a new session. For the [ClawHub plugin](https://clawhub.ai/agentmemory/plugins/agentmemory), use the owner-qualified install command in the [OpenClaw guide](../integrations/openclaw/README.md#install-from-clawhub) instead.

## Hermes Agent (Hermes plugin catalog)

agentmemory is listed in the Hermes plugin catalog: [hermes-agent.nousresearch.com/marketplace/agentmemory](https://hermes-agent.nousresearch.com/marketplace/agentmemory).

```bash
# 1. start the memory server in a separate terminal
npx -y @agentmemory/agentmemory@latest

# 2. install the reviewed catalog entry, then select it as the memory provider
hermes plugins install agentmemory
hermes memory setup
hermes memory status
```

The native provider reads credentials from the active Hermes profile. It does not read `~/.agentmemory/secret` or `~/.agentmemory/.env`. Run `hermes memory setup`, choose AgentMemory and enter the server URL. Enter the server secret at the private prompt even if AgentMemory generated it.

Hermes Desktop can install it from the link `hermes://plugin/install?catalog=agentmemory`. The catalog installs the commit that Hermes reviewed, so it can lag the latest npm release.

`agentmemory connect hermes` installs the provider and the bundled skills from the installed package instead. Add `--with-mcp` for the full MCP tool set. Full guide: [`integrations/hermes/`](../integrations/hermes/).

## Orca (plugin)

The Orca plugin gives every agent Orca launches agentmemory's MCP tools, and adds a sidebar panel: server status and memory counts, the latest memories of the focused workspace, search, quick saves, Send to agent, and links that open a memory's files and the viewer inside Orca.

```bash
orca plugin install https://github.com/rohitg00/agentmemory/tree/main/integrations/orca
```

If the server isn't running, open a local workspace and press Start agentmemory in the panel, or run `npx -y @agentmemory/agentmemory@latest` yourself. The button needs the default Server URL. Automatic capture comes from each agent's own hooks, so run `agentmemory connect <agent> --with-hooks` for the agents you launch in Orca. For an agent without hooks, turn on the plugin's Capture agent tool calls setting. Full guide: [`integrations/orca/`](../integrations/orca/).

## Rex (terminal plugin)

The Rex plugin adds memory actions to the terminal's command palette: search the project's memories and paste one into the agent in front of you, save a decision, or continue one agent's session in another agent beside it.

```bash
npx -y @agentmemory/agentmemory@latest
agentmemory connect rex
rex config reload
```

Run `agentmemory connect <agent>` for each agent you use in Rex. The optional `rex-team` skill runs several agents in panes, with agentmemory tracking who has claimed what and what is finished. Full guide: [`integrations/rex/`](../integrations/rex/).

## Client configuration files

For clients that accept an `mcpServers` object, use the [standard MCP block](mcp.md#standard-mcp-block).

| Agent | Config file | Notes |
|---|---|---|
| **Grok Build desktop / Cursor (MCP only)** | `~/.cursor/mcp.json` | Merge into `mcpServers`, or `agentmemory connect cursor`. One-click deeplink also available on the website. |
| **Grok Build desktop / Cursor (full plugin)** | `.cursor-plugin/` | Cursor Marketplace listing or Settings → Plugins → local checkout. Registers lifecycle hooks via a thin adapter that delegates to the canonical `plugin/scripts/*.mjs`, plus skills and MCP. The adapter resolves the workspace Cursor does not reliably report. See [Cursor](#cursor). Works in the Cursor IDE and `cursor-agent` CLI. |
| **Claude Desktop** | `claude_desktop_config.json` (Application Support) | Merge into `mcpServers`. Restart Claude Desktop after editing. |
| **Cline / Roo Code** | MCP settings | Merge the `agentmemory` server entry. |
| **Kilo Code** | `kilo.json` | Add `"agentmemory": {"type":"local","command":["npx","-y","@agentmemory/mcp"]}` under `mcp`. |
| **Devin CLI (MCP + hooks)** | `~/.config/devin/config.json` | `agentmemory connect devin` merges the MCP entry; `--with-hooks` adds six native auto-capture hooks (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, SessionEnd) with Devin's lowercase tool matchers. Verify with `devin mcp list` and `/hooks` inside devin. |
| **Devin CLI (full plugin)** | `plugin/.devin-plugin/` | With the daemon running, use `devin plugins install ./plugin` from the repository root. The plugin includes the skills and runs its bundled MCP bridge with Node.js, even before the matching npm release. For full session capture, see the hook setup above. |
| **Devin (cloud)** | Settings → Connections → MCP servers | Run `npx -y @agentmemory/mcp@latest` with `AGENTMEMORY_URL` pointing at a reachable HTTPS [deployment](../deploy/). For scoped access set `AGENTMEMORY_WORKSPACE_TOKEN` via Devin Secrets and verify `workspace_search`. A trusted client with full personal access can instead use `AGENTMEMORY_SECRET` and `AGENTMEMORY_FORCE_PROXY=1` to require a live daemon. |
| **Grok Build TUI** | [Terminal plugin](plugins/terminal.md#grok-build-tui) | Review the plugin before running `grok plugin install rohitg00/agentmemory#integrations/grok --trust`. For MCP alone, use `grok mcp add agentmemory -- npx -y @agentmemory/mcp`. |
| **Kimi Code CLI** | [Kimi plugin](plugins/terminal.md#kimi-code-cli) | Run `/plugins install https://github.com/rohitg00/agentmemory/tree/main` inside Kimi, then `/reload`. |
| **MiniMax Code** | [MiniMax plugin](plugins/terminal.md#minimax-code) | Copy `plugin/` into the `plugins` directory under the MiniMax Code data directory (`~/.minimax` by default). |
| **Gemini CLI (legacy)** | `~/.gemini/settings.json` | `agentmemory connect gemini-cli`. For `agy` use `antigravity-cli`. |
| **GitHub Copilot CLI (MCP only)** | `~/.copilot/mcp-config.json` | `agentmemory connect copilot-cli` merges `mcpServers.agentmemory`; Copilot picks it up on next launch or `/mcp`. |
| **GitHub Copilot CLI (full plugin)** | Copilot plugin install | `copilot plugin install rohitg00/agentmemory:plugin` for the plugin from the GitHub subdir. |
| **OpenClaw** | `~/.openclaw/openclaw.json` | `agentmemory connect openclaw` installs the bundled plugin and skills, selects the memory slot and grants conversation access for capture. See the [OpenClaw guide](../integrations/openclaw/) for ClawHub installation and optional MCP tools. |
| **Codex CLI (MCP only)** | `~/.codex/config.toml` | TOML shape: `codex mcp add agentmemory -- npx -y @agentmemory/mcp`, or add `[mcp_servers.agentmemory]` manually. |
| **Codex CLI (skills, official listing)** | [OpenAI plugin directory](https://chatgpt.com/plugins/plugins_6ac50a1b89948191906ff15c72357972) | Skills only. Pair it with `agentmemory connect codex` for the MCP server. |
| **Codex CLI (full plugin)** | Codex plugin marketplace | `codex plugin marketplace add rohitg00/agentmemory` then `codex plugin add agentmemory@agentmemory`. Registers MCP + 6 lifecycle hooks + 18 skills. Trust hooks and verify capture in your host; see [Codex setup and validation](plugins/codex-local.md). |
| **OpenCode (MCP only)** | `opencode.json` | Run `opencode mcp add agentmemory -- npx -y @agentmemory/mcp`. OpenCode 2.6.5 stores the entry under `mcp.servers`. |
| **OpenCode (full plugin)** | `plugin/opencode/` | 22 auto-capture hooks covering session lifecycle, messages, tools, errors. Project attribution is per-session, so one OpenCode process spanning several repositories files each session under its own project. Two slash commands (`/recall`, `/remember`). Copy `plugin/opencode/` into your OpenCode workspace and add the plugin entry to `opencode.json`. See [`plugin/opencode/README.md`](../plugin/opencode/README.md) for the full hook table + gap analysis. |
| **pi** | Active Pi agent directory, default `~/.pi/agent` | `agentmemory connect pi --with-mcp` installs native recall/capture, offline replay, 18 skills and the full MCP toolset. Alternatively, install the extension with `pi install npm:@agentmemory/pi` or build `integrations/pi` and run `pi install ./integrations/pi`. Use one method and run `/reload`. See [setup and migration](../integrations/pi/). |
| **Oh My Pi (OMP)** | Active OMP agent directory, default `~/.omp/agent/config.yml` | `agentmemory connect omp --with-mcp` installs native recall/capture, offline replay, 18 skills and the full MCP toolset. Restart OMP and run `/agentmemory-status`. See [setup, profiles and commands](../integrations/omp/). |
| **Hermes Agent** | `$HERMES_HOME/config.yaml`, default `~/.hermes/config.yaml` | `hermes plugins install agentmemory` installs the [Hermes catalog entry](https://hermes-agent.nousresearch.com/marketplace/agentmemory) at its reviewed commit. `agentmemory connect hermes` installs the native provider and skills. Configure its scoped credentials with `hermes memory setup`. Add `--with-mcp` for the wider tool surface. See [setup and scope](../integrations/hermes/). |
| **Qwen Code** | `~/.qwen/settings.json` | `agentmemory connect qwen` writes the standard `mcpServers` block. Configure the host’s hooks separately for automatic capture. |
| **Antigravity IDE / 2.0** | `~/.gemini/config/mcp_config.json` | `agentmemory connect antigravity --with-hooks` installs MCP and capture hooks in the shared customization directory. See [Antigravity setup and limits](plugins/antigravity.md). |
| **Antigravity CLI** (`agy`) | `~/.gemini/config/mcp_config.json` | `agentmemory connect antigravity-cli --with-hooks` uses the same MCP and hook configuration as current IDE versions. Existing installations should refresh with `--force`; see the [upgrade notes](plugins/antigravity.md). |
| **Kiro** | `~/.kiro/settings/mcp.json` | `agentmemory connect kiro` writes the user-level config. Workspace overrides go in `.kiro/settings/mcp.json` next to your code. |
| **Warp** | `~/.warp/.mcp.json` | `agentmemory connect warp` writes the standard `mcpServers` block. Use `npx skills add rohitg00/agentmemory -a warp` for skills. |
| **Cline (CLI)** | `~/.cline/data/settings/cline_mcp_settings.json` | `agentmemory connect cline` writes the standard `mcpServers` block. Set `CLINE_MCP_SETTINGS_PATH` to use another settings file. VS Code extension users: paste the same block via Cline Settings → MCP Servers → Edit JSON. |
| **Continue.dev** | `~/.continue/config.yaml` (preferred) or `config.json` (legacy) | `agentmemory connect continue` creates `config.yaml` from scratch when neither exists, or modifies existing `config.json`. **If you already have `config.yaml`** the adapter prints the exact block to paste under `mcpServers:`; it won't silently rewrite your yaml so your existing comments and anchors are preserved. Continue uses array form (not object) for `mcpServers`. |
| **Zed** | `~/.config/zed/settings.json` | `agentmemory connect zed` writes under `context_servers` (Zed's key, NOT `mcpServers`). Remote MCP servers can be wired via `{"url": "..."}` instead. |
| **T3 Code** | `~/.t3/userdata/settings.json` (`T3CODE_HOME` moves it) | `agentmemory connect t3code` shares [MCP tools](https://t3.codes/docs/tools) with supported agents in new threads. It does not enable automatic capture. For [Claude Code](#claude-code) and [Codex](#codex-hook-trust-and-compatibility), use the agent’s plugin or pass `--with-hooks` to its own connector. [Grok Build desktop](#cursor) and [OpenCode](../plugin/opencode/README.md#3-install-the-plugin) need their capture plugins. Connect Pi and Muse Code directly with `agentmemory connect pi` and `agentmemory connect muse-code`. |
| **Droid (Factory.ai)** | `~/.factory/mcp.json` | `agentmemory connect droid` writes the standard `mcpServers` block. Project-scoped overrides go in `<repo>/.factory/mcp.json`. Pass `--with-hooks` for native auto-capture. |
| **DeepSeek Harness** | `$DSH_HOME/cordis.patch.yml` | `agentmemory connect dsh` enables MCP tools. Add `--with-hooks` to load the native capture plugin bundled with AgentMemory. No separate plugin package is needed. [DSH](dsh.md). |
| **Muse Code** | `~/.config/muse/settings.json` (`XDG_CONFIG_HOME` moves it) | `agentmemory connect muse-code` adds the server under `mcp_servers` as `optional`, so a stopped AgentMemory never aborts a run, and creates the file with the `schema_version` Muse Code requires. It also makes an existing bridge entry optional. Run `/mcp` in a new session. For a remote server, add `env` to the entry yourself. |
| **Lumo Code** | `~/.lumo/mcp.json` | `agentmemory connect lumo` adds the server under `mcpServers` and keeps a remote `agentmemory` server you added yourself, unless you pass `--force`. Run `lumo mcp` to check the connection. For a remote server, add `env` to the entry yourself. |
| **Raycast AI and Raycast Agents** | Settings in each app | Add a stdio server that runs `npx -y @agentmemory/mcp`: **Install MCP Server** in Raycast, **Add Custom Connector** in Raycast Agents. See [Raycast setup](plugins/raycast.md). |
| **Perplexity Computer and CLI** | Custom remote connector | Perplexity reaches only an HTTPS server. Add your hosted AgentMemory as a connector with a bearer token, then import the [Perplexity plugin](../integrations/perplexity/) for the `project-memory` skill. |
| **Goose** | Settings → Extensions | Add a custom stdio extension that runs `npx -y @agentmemory/mcp`. |
| **OpenHuman** | Manual REST integration | `connect openhuman` prints guidance. A host-side Memory implementation is required. |
| **Aider** | n/a | Use the [authenticated REST examples](getting-started.md#validate-a-fresh-install-and-restart-persistence) to save and search memory from scripts. |
| **Supported agents** | Skills only | `npx skills add rohitg00/agentmemory`; choose the skills and agents to install to. |

**Sandboxed MCP clients** (Flatpak / Snap / restrictive containers) that can't reach the host's `localhost`: also set `"AGENTMEMORY_FORCE_PROXY": "1"` in the `env` block, and point `AGENTMEMORY_URL` at a route the sandbox can actually reach (e.g. your LAN IP). All bundled clients require HTTPS for remote memory servers, even without a token. To reach a server that only supports HTTP, use an SSH tunnel to a loopback address such as `http://localhost:3111`. Clients refuse redirects.
