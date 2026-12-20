<p align="center">
  <a href="https://www.agent-memory.dev/">
    <img src="assets/banner.png" alt="agentmemory" width="100%" />
  </a>
</p>

<p align="center">
  <strong>Persistent, local-first memory for coding agents.</strong><br/>
  Save a decision in Claude Code. Recall it in Codex when you pick up the same project tomorrow.
</p>

<p align="center">
  <a href="https://www.agent-memory.dev/docs/quickstart"><img src="https://img.shields.io/npm/v/@agentmemory/agentmemory?label=npm&amp;color=e26a0f" alt="npm version" /></a>
  <a href="https://github.com/rohitg00/agentmemory/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/rohitg00/agentmemory/ci.yml?label=tests" alt="Tests" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache_2.0-474743" alt="Apache 2.0" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#connect-your-agent">Agents</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="https://www.agent-memory.dev/docs">Documentation</a>
</p>

<a id="install"></a>

## Quick start

Install [Node.js 20+](https://nodejs.org/en/download) if needed, then run this in a terminal.

```bash
npx -y @agentmemory/agentmemory@latest
```

Choose your agent and **keyless mode**. Setup starts the server. Follow any [client-specific steps](#connect-your-agent), then reopen your agent in the project. Keyword search works without a model API key.

**1. Ask your agent to save a decision.**

> Use `memory_save` to remember that checkout retries require an idempotency key because the first payment may already have succeeded.

**2. Ask in a fresh session** in the same project. You can switch agents if both use the same server and scope.

> Use `memory_recall` to find our rule for checkout retries. Why did we choose it?

Look for the idempotency key **and** the reason for it. Open `http://localhost:3113` and check **Memories** to see the saved record.

<a id="windows"></a>
<a id="from-source"></a>
<a id="docker-sandboxes"></a>

<details>
<summary><strong>Windows, Docker, source builds and agent-assisted setup</strong></summary>

- **macOS and Linux** need `curl`, a POSIX shell and `tar` for runtime setup.
- **Windows** supports native setup and WSL2. See the [Windows guide](https://www.agent-memory.dev/docs/guides/windows).
- **Containers** can run the [self-hosted image](deploy/README.md#prebuilt-image) or an isolated [Docker Sandbox](https://www.agent-memory.dev/docs/guides/sandboxes).
- **From source**, follow the [build instructions](docs/getting-started.md#from-source) to try changes ahead of npm.
- **Installing through an agent?** Give it the [installation runbook](INSTALL_FOR_AGENTS.md).

</details>

<a id="try-a-sample-session"></a>
<a id="validate-a-fresh-install-and-restart-persistence"></a>
<a id="everyday-commands"></a>

<details>
<summary><strong>Try sample data or troubleshoot an empty result</strong></summary>

In a test store, run `npx -y @agentmemory/agentmemory@latest demo` to add three persistent sample sessions and run searches. The semantic example can return no results until you enable embeddings.

Use the following commands if you installed the global CLI. Otherwise replace `agentmemory` with `npx -y @agentmemory/agentmemory@latest`.

```bash
agentmemory status    # Check the server, providers and storage
agentmemory capture   # Inspect queued events
agentmemory doctor    # Review diagnostics and suggested fixes
```

If the record is missing, check that both clients use the same server, project and agent scope. For a direct test, [save and recall over HTTP](https://www.agent-memory.dev/docs/guides/save-and-recall) or [verify persistence across a restart](docs/getting-started.md#validate-a-fresh-install-and-restart-persistence).

</details>

<a id="works-with-every-agent"></a>
<a id="integrations"></a>
<a id="other-agents"></a>
<a id="plugin"></a>
<a id="claude-code-one-block-paste-it"></a>
<a id="codex-cli-codex-plugin-platform"></a>
<a id="github-copilot-cli"></a>
<a id="hermes-agent-hermes-plugin-catalog"></a>
<a id="openclaw-clawhub"></a>

## Connect your agent

Choose a setup guide. **MCP** lets an agent save and search on request. For **automatic capture**, enable the hooks or native plugin your client supports.

<table>
<tr>
  <td width="285" align="center"><a href="https://www.agent-memory.dev/docs/integrations/claude-code"><img src="assets/agents/claude.svg" width="30" height="30" alt="" /><br/>Claude Code</a></td>
  <td width="285" align="center"><a href="https://www.agent-memory.dev/docs/integrations/codex"><img src="assets/agents/openai.svg" width="30" height="30" alt="" /><br/>Codex</a></td>
  <td width="285" align="center"><a href="https://www.agent-memory.dev/docs/integrations/opencode"><img src="assets/agents/opencode.svg" width="30" height="30" alt="" /><br/>OpenCode</a></td>
</tr>
<tr>
  <td width="285" align="center"><a href="https://www.agent-memory.dev/docs/integrations/copilot-cli"><img src="assets/agents/copilot.svg" width="30" height="30" alt="" /><br/>Copilot CLI</a></td>
  <td width="285" align="center"><a href="https://www.agent-memory.dev/docs/integrations/openclaw"><img src="assets/agents/openclaw.svg" width="30" height="30" alt="" /><br/>OpenClaw</a></td>
  <td width="285" align="center"><a href="https://www.agent-memory.dev/docs/integrations/hermes"><img src="assets/agents/hermes.svg" width="30" height="30" alt="" /><br/>Hermes</a></td>
</tr>
</table>

[Cursor](https://www.agent-memory.dev/docs/integrations/cursor) · [Pi](https://www.agent-memory.dev/docs/integrations/pi) · [Gemini CLI](https://www.agent-memory.dev/docs/integrations/gemini-cli) · [All connectors](https://www.agent-memory.dev/docs/connectors)

<a id="cursor"></a>
<a id="orca-plugin"></a>
<a id="rex-terminal-plugin"></a>
<a id="antigravity-cli-and-ide"></a>
<a id="grok-build-desktop-cursor"></a>
<a id="pi-oh-my-pi-and-deepseek-harness"></a>
<a id="codex-hook-trust-and-compatibility"></a>
<a id="claude-code-without-the-plugin-install-mcp-standalone-path"></a>

<details>
<summary><strong>More clients, automatic capture and connector commands</strong></summary>

Preview the config changes before connecting a second agent. This example uses OpenCode.

```bash
agentmemory connect opencode --dry-run
agentmemory connect opencode
```

The connector sets up MCP. Install the [OpenCode capture plugin](plugin/opencode/README.md) separately to record supported events. Start a new session and check **Sessions** in the viewer.

- [Grok Build](https://www.agent-memory.dev/docs/integrations/grok-build), [Antigravity](https://www.agent-memory.dev/docs/integrations/antigravity), [Devin](https://www.agent-memory.dev/docs/integrations/devin) and [Kimi Code](https://www.agent-memory.dev/docs/integrations/kimi-code)
- [Oh My Pi](https://www.agent-memory.dev/docs/integrations/omp), [DeepSeek Harness](docs/dsh.md), [Orca](https://www.agent-memory.dev/docs/integrations/orca) and [Rex](https://www.agent-memory.dev/docs/integrations/rex)
- [Compare capture modes](https://www.agent-memory.dev/docs/guides/capture-modes) · [Plugin commands and config paths](docs/agent-setup.md) · [Terminal plugins](docs/plugins/terminal.md)

</details>

<a id="54-tools"></a>
<a id="6-resources--3-prompts--18-skills"></a>
<a id="mcp-server"></a>
<a id="skills-over-mcp"></a>
<a id="standard-mcp-block"></a>
<a id="standalone-mcp"></a>
<a id="mcp-over-streamable-http"></a>
<a id="native-skills-via-npx-skills-add"></a>
<a id="memory-slots"></a>

<details>
<summary><strong>Set up MCP, discover skills and enable optional tools</strong></summary>

Start the server first. For a client with an `mcpServers` object, merge the `agentmemory` entry into its existing configuration.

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

The personal registry includes **54 MCP tools**. The daemon advertises 48 by default. To include the optional [memory slots](docs/mcp.md#memory-slots), set `AGENTMEMORY_TOOLS=all` and `AGENTMEMORY_SLOTS=true` on the server and restart.

With slots enabled, the full catalog has 54 tools, 6 resources, 3 prompts and 18 skills. A client's transport and permissions determine what it can discover. Supporting clients can load skills through `skills/list` and `skills/get`.

The standalone shim can use a separate fallback store when the server is unreachable. Set `AGENTMEMORY_FORCE_PROXY=1` in the client environment to require the daemon.

[Stdio and Streamable HTTP](docs/mcp.md) · [Tool arguments](plugin/skills/agentmemory-mcp-tools/REFERENCE.md) · [Skills](https://www.agent-memory.dev/docs/skills)

</details>

<a id="workspaces"></a>
<a id="teams-cloud-agents-and-scheduled-bots"></a>

<details>
<summary><strong>Connect a team, cloud agent or scheduled job</strong></summary>

A cloud agent's `localhost` points to its own machine. Give each remote client a scoped workspace token and an HTTPS endpoint. Keep the personal server secret private. Project filters narrow searches and do not enforce access permissions.

[Set up sharing](https://www.agent-memory.dev/docs/sharing) · [Provision workspace clients](docs/workspaces.md#provision-a-client)

</details>

<a id="real-time-viewer"></a>
<a id="why-agentmemory"></a>
<a id="memories"></a>
<a id="lessons"></a>
<a id="actions"></a>
<a id="crystals"></a>
<a id="viewer-access"></a>

## See what your agent remembers

Search a decision, inspect its source and compare revisions in the [viewer](https://www.agent-memory.dev/docs/viewer). You can edit, export or forget records there.

<p align="center">
  <a href="https://www.agent-memory.dev/demo.mp4">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="website/public/demo-poster.jpg" />
      <source media="(prefers-color-scheme: light)" srcset="assets/demo-light.gif" />
      <img src="assets/demo.gif" alt="Search memories, inspect crystals and explore the knowledge graph in the AgentMemory viewer" width="960" />
    </picture>
  </a>
</p>

<a id="import-history"></a>
<a id="entire-checkpoints"></a>
<a id="session-replay"></a>

<details>
<summary><strong>Import previous work or replay a session</strong></summary>

Connecting an agent leaves older history where it is. Choose what to bring over.

| Goal | Guide |
| --- | --- |
| Preview notes, conversation files or provider exports | [Import project memories](docs/import.md) |
| Recover a change's rationale from Git | [Entire checkpoints](integrations/entire/) |
| Revisit prompts and tool calls | [Session replay](docs/viewer.md#session-replay) |
| Track corrections and follow-up work | [Lessons, actions and crystals](docs/viewer.md#lessons) |
| Move an existing store to another machine | [Backups and migration](docs/reliability/state-storage.md) |

</details>

<a id="how-it-works"></a>
<a id="memory-pipeline"></a>
<a id="key-capabilities"></a>
<a id="what-gets-captured"></a>
<a id="consolidation"></a>
<a id="4-tier-memory-consolidation"></a>
<a id="search"></a>
<a id="knowledge-graph"></a>

## Architecture

<img src="assets/diagrams/architecture.svg" alt="Hooks, MCP and REST connect coding agents to one local server with a live viewer and file storage." width="100%" />

**Capture.** Hooks send supported events through a privacy filter. You can also save a decision explicitly, even when your agent has no hooks.

**Store.** The server keeps versioned memories in a local data directory. It needs no separate database by default.

**Recall.** Agents can request a passage within a [token budget](docs/recall.md#budgeted-recall) and follow it back to the source. Search combines keyword matches with graph results when available. Embeddings are optional.

[How memory works](docs/architecture.md) · [Capture events](docs/architecture.md#what-gets-captured) · [Knowledge graph](docs/architecture.md#knowledge-graph)

<a id="cost-aware-model-selection"></a>
<a id="multi-agent-memory-agent_id--agentmemory_agent_scope"></a>
<a id="storage-backend-file-default-vs-redis"></a>
<a id="configuration"></a>
<a id="data-storage"></a>
<a id="environment-variables"></a>
<a id="config-file"></a>
<a id="ports"></a>
<a id="llm-providers"></a>
<a id="local-models-ollama--lm-studio--vllm"></a>
<a id="embedding-providers"></a>
<a id="deploy"></a>
<a id="upgrade--maintenance"></a>

<details>
<summary><strong>Storage, privacy, local models and self-hosting</strong></summary>

By default, AgentMemory binds to loopback. It stores memories [outside the repository](docs/architecture.md#data-storage) and reads settings from `~/.agentmemory/.env`. Your coding agent's own model and privacy settings still apply.

For on-device semantic search, add this setting and restart the server.

```dotenv
EMBEDDING_PROVIDER=local
```

The first request downloads the model. Subsequent embedding inference runs locally. Choosing a cloud provider can send memory text to that provider.

[Configuration](docs/configuration.md) · [Model providers](https://www.agent-memory.dev/docs/models) · [Deployment](https://www.agent-memory.dev/docs/deployment) · [Upgrades](https://www.agent-memory.dev/docs/upgrade)

</details>

<a id="programmatic-access"></a>
<a id="api"></a>

<details>
<summary><strong>REST API, authentication and common endpoints</strong></summary>

The API listens on `http://localhost:3111` by default. Protected personal requests use a bearer secret. See the [authenticated example](docs/api.md#authentication-and-request-rules) before making a request.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/agentmemory/livez` | Public liveness probe (does not check storage or providers) |
| `GET` | `/agentmemory/health` | Authenticated health status and function metrics |
| `GET` | `/agentmemory/status` | Authenticated diagnostics and fixes (HTML for browsers, JSON otherwise) |
| `GET` | `/agentmemory/viewer/snapshot` | Everything the viewer shows, in one response |
| `POST` | `/agentmemory/session/start` | Start session + get context |
| `POST` | `/agentmemory/session/end` | End session; `final: false` (per-turn hooks) defers completion until the session is idle |
| `POST` | `/agentmemory/observe` | Capture observation (see capture delivery below) |
| `GET` | `/agentmemory/capture` | Capture inbox, dead letters and offline spool |
| `POST` | `/agentmemory/capture/retry` | Retry dead-letter captures |
| `POST` | `/agentmemory/capture/drain` | Send the local offline spool now |
| `POST` | `/agentmemory/smart-search` | Hybrid search |
| `POST` | `/agentmemory/context` | Generate context |
| `POST` | `/agentmemory/remember` | Save to long-term memory |
| `POST` | `/agentmemory/search` | Search saved memories and captured activity within a token budget |
| `POST` | `/agentmemory/workspace` | Private or team memory and jobs with a workspace bearer token |
| `POST` | `/agentmemory/workspace/mcp` | Workspace MCP using the same token and grants |
| `POST` | `/agentmemory/forget` | Delete observations |
| `POST` | `/agentmemory/enrich` | File context + memories + bugs |
| `GET` | `/agentmemory/profile` | Project profile |
| `GET` | `/agentmemory/export` | Export selected personal collections with paging for large stores |
| `POST` | `/agentmemory/import` | Import a versioned AgentMemory JSON export |
| `POST` | `/agentmemory/graph/query` | Knowledge graph query |
| `POST` | `/agentmemory/graph/reset` | Start an empty graph generation; retain observations and memories |
| `POST` | `/agentmemory/graph/compact` | Trim oversized graph provenance |
| `POST` | `/agentmemory/team/share` | Share with team |
| `GET` | `/agentmemory/audit` | Audit trail |

See the [generated REST reference](plugin/skills/agentmemory-rest-api/REFERENCE.md) for all endpoints, [budgeted recall](docs/recall.md) for search filters and [storage and backup](docs/reliability/state-storage.md) for paged exports.

[Capture delivery and retries](docs/api.md#capture-delivery) · [REST operations](docs/api.md) · [OpenAPI](website/public/openapi.json) · [Python examples](examples/python/) · [Python, Go and Rust workers](examples/workers/)

</details>

<a id="hotpotqa-with-200-tokens-of-evidence"></a>
<a id="smaller-readers-and-api-costs"></a>
<a id="earlier-longmemeval-s-comparison-with-grep"></a>
<a id="vs-built-in-agent-memory"></a>
<a id="vs-competitors"></a>
<a id="which-agent-memory-tools-retrieved-the-most-evidence"></a>

## Benchmarks

How often did the retrieved text include **every required piece of evidence**? These local runs measured retrieval before an answer model saw the results.

| 400 tokens | AgentMemory | Mem0 |
| --- | ---: | ---: |
| HotpotQA | **87.5%** | 72.5% |
| LoCoMo | **63.88%** | 59.7% |

We tested the AgentMemory 0.9.37 candidate on December 15, 2026 and compared it with archived Mem0 runs from December 12. These samples informed development. [Compare all systems, cutoffs and limitations](docs/retrieval-results.md).

<a id="whats-new-in-0938"></a>
<a id="development"></a>

## Documentation and community

[Documentation](https://www.agent-memory.dev/docs) · [Development](docs/getting-started.md#development) · [Troubleshooting](https://www.agent-memory.dev/docs/troubleshooting) · [Changelog](CHANGELOG.md) · [Report an issue](https://github.com/rohitg00/agentmemory/issues) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

<details>
<summary>Read in another language</summary>

<p align="center">
  <a href="README.md">English</a> •
  <a href="READMEs/README.zh-CN.md">简体中文</a> •
  <a href="READMEs/README.zh-TW.md">繁體中文</a> •
  <a href="READMEs/README.ja-JP.md">日本語</a> •
  <a href="READMEs/README.ko-KR.md">한국어</a> •
  <a href="READMEs/README.pt-PT.md">Português</a> •
  <a href="READMEs/README.pt-BR.md">Português (Brasil)</a> •
  <a href="READMEs/README.es-ES.md">Español</a> •
  <a href="READMEs/README.de-DE.md">Deutsch</a> •
  <a href="READMEs/README.fr-FR.md">Français</a> •
  <a href="READMEs/README.it-IT.md">Italiano</a> •
  <a href="READMEs/README.nl-NL.md">Nederlands</a> •
  <a href="READMEs/README.pl-PL.md">Polski</a> •
  <a href="READMEs/README.cs-CZ.md">Čeština</a> •
  <a href="READMEs/README.ro-RO.md">Română</a> •
  <a href="READMEs/README.hu-HU.md">Magyar</a> •
  <a href="READMEs/README.el-GR.md">Ελληνικά</a> •
  <a href="READMEs/README.sv-SE.md">Svenska</a> •
  <a href="READMEs/README.da-DK.md">Dansk</a> •
  <a href="READMEs/README.nb-NO.md">Norsk</a> •
  <a href="READMEs/README.fi-FI.md">Suomi</a> •
  <a href="READMEs/README.ru-RU.md">Русский</a> •
  <a href="READMEs/README.uk-UA.md">Українська</a> •
  <a href="READMEs/README.tr-TR.md">Türkçe</a> •
  <a href="READMEs/README.he-IL.md">עברית</a> •
  <a href="READMEs/README.ar-SA.md">العربية</a> •
  <a href="READMEs/README.hi-IN.md">हिन्दी</a> •
  <a href="READMEs/README.bn-BD.md">বাংলা</a> •
  <a href="READMEs/README.ur-PK.md">اردو</a> •
  <a href="READMEs/README.th-TH.md">ไทย</a> •
  <a href="READMEs/README.vi-VN.md">Tiếng Việt</a> •
  <a href="READMEs/README.id-ID.md">Bahasa Indonesia</a> •
  <a href="READMEs/README.tl-PH.md">Tagalog</a>
</p>

</details>

## License

[Apache 2.0](LICENSE)
