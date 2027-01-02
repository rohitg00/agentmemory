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
  <a href="https://hub.docker.com/r/ghumarerohit/agentmemory"><img src="https://img.shields.io/docker/pulls/ghumarerohit/agentmemory?label=Docker%20Hub%20pulls&amp;logo=docker&amp;color=086dd7" alt="Docker Hub pulls for the AgentMemory server" /></a>
  <a href="https://hub.docker.com/r/sbx/agentmemory"><img src="https://img.shields.io/docker/pulls/sbx/agentmemory?label=Docker%20SBX%20kit%20pulls&amp;logo=docker&amp;color=086dd7" alt="Docker SBX kit pulls" /></a>
  <a href="https://github.com/rohitg00/agentmemory/forks"><img src="https://img.shields.io/github/forks/rohitg00/agentmemory?style=flat&amp;label=forks&amp;color=474743" alt="GitHub forks" /></a>
  <a href="https://npm-stat.com/charts.html?package=%40agentmemory%2Fagentmemory"><img src="https://img.shields.io/npm/dm/@agentmemory/agentmemory?label=downloads&amp;color=e26a0f" alt="Monthly npm downloads" /></a>
  <a href="https://www.agent-memory.dev/docs/quickstart"><img src="https://img.shields.io/npm/v/@agentmemory/agentmemory?label=npm&amp;color=e26a0f" alt="npm version" /></a>
  <a href="https://skills.sh/rohitg00/agentmemory"><img src="https://skills.sh/b/rohitg00/agentmemory?style=flat" alt="Installs on skills.sh" /></a>
  <a href="https://github.com/rohitg00/agentmemory/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/rohitg00/agentmemory/ci.yml?label=tests" alt="Tests" /></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/25123"><img src="https://trendshift.io/api/badge/repositories/25123" alt="GitHub Trending recognition for AgentMemory from Trendshift" height="44" /></a>
  <a href="https://trendshift.io/repositories/25123"><img src="https://trendshift.io/api/badge/trendshift/repositories/25123/weekly?language=TypeScript" alt="Trendshift’s #1 TypeScript repository of the week" height="44" /></a>
  <picture><source media="(prefers-color-scheme: dark)" srcset="https://api.producthunt.com/widgets/embed-image/v1/top-post-badge.svg?post_id=1144164&amp;theme=dark&amp;period=daily" /><img src="https://api.producthunt.com/widgets/embed-image/v1/top-post-badge.svg?post_id=1144164&amp;theme=light&amp;period=daily" alt="Product Hunt’s #2 Product of the Day, May 16, 2026" height="44" /></picture>
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="#real-time-viewer">Viewer</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#research">Research</a> ·
  <a href="#connect-your-agent">Agents</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#build-with-agentmemory">Examples</a> ·
  <a href="https://www.agent-memory.dev/docs">Documentation</a>
</p>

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

<a id="install"></a>

## Quick start

Install [Node.js 20+](https://nodejs.org/en/download) if needed, then run this in a terminal.

```bash
npx -y @agentmemory/agentmemory@latest
```

Choose **keyless mode** for local keyword search. Setup starts the server. Connect your agent during setup or follow its [plugin instructions](#connect-your-agent), then reopen it in the project. Use one connection per client.

**Prefer Rust or Blood?** [Run either experimental server from source](docs/native-servers.md) and verify recall from your agent. The npm quick start runs the Node.js server.

<a id="real-time-viewer"></a><a id="why-agentmemory"></a><a id="memories"></a><a id="lessons"></a><a id="actions"></a><a id="crystals"></a><a id="viewer-access"></a>

## See what your agent remembers

Open `http://localhost:3113` on the machine running AgentMemory. Search for a decision, follow it back to the session that produced it, or compare revisions before editing or forgetting it.

<p align="center">
  <a href="https://www.agent-memory.dev/demo.mp4">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="website/public/demo-poster.jpg" />
      <source media="(prefers-color-scheme: light)" srcset="assets/demo-light.gif" />
      <img src="assets/demo.gif" alt="Search memories, inspect crystals and explore the knowledge graph in the AgentMemory viewer" width="960" />
    </picture>
  </a>
</p>

[Watch the demo](https://www.agent-memory.dev/demo.mp4) · [Viewer guide](https://www.agent-memory.dev/docs/viewer) · [Replay a session](docs/viewer.md#session-replay)

**1. Ask your agent to save a decision.**

> Use `memory_save` to remember that checkout retries require an idempotency key because the first payment may already have succeeded.

**2. Ask in a fresh session** in the same project. You can switch agents if both use the same server and scope.

> Use `memory_recall` to find our rule for checkout retries. Why did we choose it?

Check **Memories** in the viewer. The saved record should include the idempotency key **and** the reason for it.

<a id="windows"></a><a id="from-source"></a><a id="docker-sandboxes"></a>

<details>
<summary><strong>Windows, Docker, source builds and agent-assisted setup</strong></summary>

- **macOS and Linux** need `curl`, a POSIX shell and `tar` for runtime setup.
- **Windows** supports native setup and WSL2. See the [Windows guide](https://www.agent-memory.dev/docs/guides/windows).
- **Docker Hub** offers a [standalone server image](https://hub.docker.com/r/ghumarerohit/agentmemory). Follow the [self-hosting guide](deploy/README.md#prebuilt-image) to persist memories on a volume.
- **Docker Sandboxes** can run Claude Code or Codex with the [sbx/agentmemory kit](https://hub.docker.com/r/sbx/agentmemory). Use the [sandbox commands](docs/getting-started.md#docker-sandboxes) or the [sandbox guide](https://www.agent-memory.dev/docs/guides/sandboxes).
- **From source**, follow the [build instructions](docs/getting-started.md#from-source) to try changes ahead of npm.
- **Installing through an agent?** Give it the [installation runbook](INSTALL_FOR_AGENTS.md).

</details>

<a id="try-a-sample-session"></a><a id="validate-a-fresh-install-and-restart-persistence"></a><a id="everyday-commands"></a>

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

<a id="import-history"></a><a id="entire-checkpoints"></a><a id="session-replay"></a>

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

## Benchmarks

We ran LoCoMo and BEAM on our own hardware. Qwen 3.6 35B answered the questions and Gemma 4 E4B graded the answers. For LongMemEval-S, we used Claude Sonnet 5.5 to answer and GPT-4o to grade.

<!-- benchmark-results -->

| Benchmark | Metric | Result |
| --- | --- | --- |
| [LongMemEval-S](website/public/longmemeval-answers.json) | Answer accuracy | **92.6%** (463 of 500 correct) |
| [LoCoMo](website/public/benchmark-grades.json) | Answer accuracy | **89.5%** (1,379 of 1,540 correct) |
| [MemoryAgentBench · EventQA](website/public/benchmark-grades.json) | Full novels · exact choice | **93.8%** (469 of 500 correct) |
| [BEAM 100K](website/public/benchmark-grades.json) | Rubric coverage | **0.641** (391 of 400 questions scored) |
| [BEAM 500K](website/public/benchmark-grades.json) | Rubric coverage | **0.604** (680 of 700 questions scored) |
| [LongMemEval-S retrieval](website/public/benchmark-grades.json) | BM25 + BGE · All@5 | **96.6%** (454 of 470 with all sources) |

<!-- /benchmark-results -->

<a href="https://www.agent-memory.dev/benchmarks#all-benchmarks">
  <picture>
    <source media="(max-width: 640px)" srcset="assets/diagrams/answer-accuracy-mobile.svg" />
    <img src="assets/diagrams/answer-accuracy.svg" alt="LongMemEval-S and LoCoMo answer accuracy by question type. The table above links to each run." width="100%" />
  </picture>
</a>

<details>
<summary><strong>How to read the scores</strong></summary>

- **LongMemEval-S** includes questions the model should decline to answer. The separate retrieval test checks whether the top five results contained every required session for each answerable question.
- **LoCoMo** counts answers that reached the output limit as misses.
- **EventQA** measures how often AgentMemory chose the correct next event from a full novel.
- **BEAM** measures how much of the grading rubric each answer covered, on a scale from 0 to 1. We excluded questions with disputed rubrics and scored event coverage on ordering questions.

A stronger reader could improve answer accuracy. To measure that effect, we would need to keep the questions, retrieved evidence, input budget and judge fixed.

</details>

[All benchmarks](https://www.agent-memory.dev/benchmarks#all-benchmarks) · [Latency, CPU and memory](https://www.agent-memory.dev/benchmarks#search-performance) · [Run the evaluations](docs/benchmarks/README.md) · [Earlier comparisons](#earlier-comparisons)

## Research

**[What fits in 200 tokens of evidence?](https://www.agent-memory.dev/research/multi-hop-evidence)** We kept the same five passages per HotpotQA question and varied how much text reached Qwen3 1.7B. At 400 tokens, more prompts contained every supporting sentence, but the model matched fewer reference answers than at 200.

<a href="https://www.agent-memory.dev/research/multi-hop-evidence">
  <picture>
    <source media="(max-width: 640px)" srcset="assets/diagrams/evidence-budget-mobile.svg" />
    <img src="assets/diagrams/evidence-budget.svg" alt="HotpotQA questions with every supporting sentence in the prompt and answers matching the reference, using the short instruction at three evidence budgets." width="100%" />
  </picture>
</a>

[Study data](website/public/multi-hop-evidence.json) · [Reproduce the experiment](docs/benchmarks/2026-12-14-multi-hop-evidence.md) · [All research](https://www.agent-memory.dev/research)

- [Can an agent retry a job without doing it twice?](https://www.agent-memory.dev/research/retrying-agent-jobs) We removed the state snapshot and checked which jobs a worker resumed after restart.
- [What do 800 extra tokens buy?](https://www.agent-memory.dev/research/retrieval-budgets) We scored the same search results at different cutoffs to see which sources survived.
- [LLM Wiki v2](https://www.agent-memory.dev/research/llm-wiki-v2) follows a decision through updates and corrections. [Original design notes](https://gist.github.com/rohitg00/2067ab416f7bbe447c1977edaaa681e2).

<a id="works-with-every-agent"></a><a id="integrations"></a><a id="other-agents"></a><a id="plugin"></a><a id="claude-code-one-block-paste-it"></a><a id="codex-cli-codex-plugin-platform"></a><a id="github-copilot-cli"></a><a id="hermes-agent-hermes-plugin-catalog"></a><a id="openclaw-clawhub"></a>

## Connect your agent

**MCP** lets an agent save and search on request. For **automatic capture**, enable the hooks or native plugin your client supports.

<p align="center">
  <a href="https://claude.ai/customize/plugins/id/4eb40623-cdd6-4992-b676-e62f0a830327%40anthropic-plugin-directory?via=directory"><img src="https://img.shields.io/badge/Open%20in-Claude-b45332?style=flat" alt="Open Persistent AgentMemory in the Claude directory" /></a>
  <a href="https://chatgpt.com/plugins/plugins_6ac50a1b89948191906ff15c72357972"><img src="https://img.shields.io/badge/Open%20in-ChatGPT-0d876b?style=flat" alt="Open in ChatGPT to view the Codex skills" /></a>
  <a href="https://clawhub.ai/agentmemory/plugins/agentmemory"><img src="https://img.shields.io/badge/OpenClaw-ClawHub-c73c3c?style=flat" alt="OpenClaw plugin on ClawHub" /></a>
  <a href="https://hermes-agent.nousresearch.com/marketplace/agentmemory"><img src="https://img.shields.io/badge/Hermes-Marketplace-b87416?style=flat" alt="Hermes Marketplace listing" /></a>
  <a href="https://orca.dev/plugins/rohitg00/agentmemory"><img src="https://img.shields.io/badge/Open%20in-Orca-595cce?style=flat" alt="Open AgentMemory in the Orca plugin directory" /></a>
</p>

The Claude and ChatGPT listings install skills only. To save and recall memories, connect [Claude Code](https://www.agent-memory.dev/docs/integrations/claude-code) or [Codex](docs/plugins/codex-local.md#official-listing) to your AgentMemory server.

<table>
<tr>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/docs/integrations/claude-code"><img src="assets/agents/claude-code.svg" width="32" height="32" alt="" /><br/><strong>Claude Code</strong></a><br/>
    <sub>Plugin, hooks, MCP</sub>
  </td>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/docs/integrations/codex"><img src="assets/agents/codex.svg" width="32" height="32" alt="" /><br/><strong>Codex</strong></a><br/>
    <sub>Plugin, hooks, MCP</sub>
  </td>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/docs/integrations/opencode"><img src="assets/agents/opencode.png" width="32" height="32" alt="" /><br/><strong>OpenCode</strong></a><br/>
    <sub>Capture plugin, MCP</sub>
  </td>
</tr>
<tr>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/docs/integrations/copilot-cli"><img src="assets/agents/copilot.png" width="32" height="32" alt="" /><br/><strong>Copilot CLI</strong></a><br/>
    <sub>Plugin, skills, MCP</sub>
  </td>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/docs/integrations/openclaw"><img src="assets/agents/openclaw-foundation.png" width="32" height="32" alt="OpenClaw Foundation" /><br/><strong>OpenClaw</strong></a><br/>
    <sub>Native plugin, skills</sub>
  </td>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/docs/integrations/hermes"><img src="assets/agents/nous-research.png" width="32" height="32" alt="Nous Research" /><br/><strong>Hermes</strong></a><br/>
    <sub>Memory provider, skills</sub>
  </td>
</tr>
<tr>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/docs/integrations/cursor"><img src="assets/agents/cursor.png" width="32" height="32" alt="" /><br/><strong>Cursor</strong></a><br/>
    <sub>Plugin, hooks, MCP</sub>
  </td>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/docs/integrations/antigravity"><img src="assets/agents/antigravity.svg" width="32" height="32" alt="" /><br/><strong>Antigravity</strong></a><br/>
    <sub>CLI and IDE, hooks, MCP</sub>
  </td>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/docs/integrations/pi"><img src="assets/agents/pi.svg" width="32" height="32" alt="" /><br/><strong>Pi</strong></a><br/>
    <sub>Extension, skills</sub>
  </td>
</tr>
<tr>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/docs/integrations/devin"><img src="website/public/devin.png" width="32" height="32" alt="" /><br/><strong>Devin</strong></a><br/>
    <sub>Hooks, MCP</sub>
  </td>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/docs/integrations/orca"><img src="website/public/orca.png" width="32" height="32" alt="" /><br/><strong>Orca</strong></a><br/>
    <sub>Panel, MCP</sub>
  </td>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/docs/integrations/rex"><img src="website/public/rex.png" width="32" height="32" alt="" /><br/><strong>Rex</strong></a><br/>
    <sub>Terminal plugin</sub>
  </td>
</tr>
<tr>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/agents/qwen"><img src="assets/agents/qwen.png" width="32" height="32" alt="" /><br/><strong>Qwen Code</strong></a><br/>
    <sub>Extension, MCP</sub>
  </td>
  <td width="285" align="center">
    <a href="docs/dsh.md"><img src="assets/agents/deepseek.png" width="32" height="32" alt="" /><br/><strong>DeepSeek Harness</strong></a><br/>
    <sub>Hooks, MCP</sub>
  </td>
  <td width="285" align="center">
    <a href="https://www.agent-memory.dev/agents/kiro"><img src="assets/agents/kiro.svg" width="32" height="32" alt="" /><br/><strong>Kiro</strong></a><br/>
    <sub>MCP</sub>
  </td>
</tr>
</table>

[Browse all client guides](https://www.agent-memory.dev/agents) · [Compare capture modes](https://www.agent-memory.dev/docs/guides/capture-modes) · [Connector commands](https://www.agent-memory.dev/docs/connectors)

<a id="cursor"></a><a id="orca-plugin"></a><a id="rex-terminal-plugin"></a><a id="antigravity-cli-and-ide"></a><a id="grok-build-desktop-cursor"></a><a id="pi-oh-my-pi-and-deepseek-harness"></a><a id="codex-hook-trust-and-compatibility"></a><a id="claude-code-without-the-plugin-install-mcp-standalone-path"></a>

<details>
<summary><strong>More clients, automatic capture and connector commands</strong></summary>

Preview the config changes before connecting a second agent. This example uses OpenCode.

```bash
npx -y @agentmemory/agentmemory@latest connect opencode --dry-run
npx -y @agentmemory/agentmemory@latest connect opencode
```

The connector sets up MCP. Install the [OpenCode capture plugin](plugin/opencode/README.md) separately to record supported events. Start a new session and check **Sessions** in the viewer.

| Integration | Setup guides |
| --- | --- |
| Plugins and hooks | [Grok Build](https://www.agent-memory.dev/docs/integrations/grok-build), [Oh My Pi](https://www.agent-memory.dev/docs/integrations/omp), [Droid](https://www.agent-memory.dev/agents/droid) |
| Terminal extensions | [Kimi Code](https://www.agent-memory.dev/docs/integrations/kimi-code), [Grok Build TUI](docs/plugins/terminal.md#grok-build-tui), [MiniMax Code](docs/plugins/terminal.md#minimax-code) |
| Other clients | [T3 Code, Muse Code and Lumo Code](docs/agent-setup.md#client-configuration-files), [Raycast](docs/plugins/raycast.md), [Perplexity](integrations/perplexity/) |
| Desktop and terminal MCP | [Claude Desktop](https://www.agent-memory.dev/agents/claude-desktop), [Warp](https://www.agent-memory.dev/agents/warp), [Goose](https://www.agent-memory.dev/agents/goose), [Amazon Q Developer](https://www.agent-memory.dev/agents/amazon-q-developer) |
| Editor MCP | [VS Code](https://www.agent-memory.dev/agents/vs-code), [Zed](https://www.agent-memory.dev/agents/zed), [Cline](https://www.agent-memory.dev/agents/cline), [Continue](https://www.agent-memory.dev/agents/continue), [Roo Code](https://www.agent-memory.dev/agents/roo-code), [Kilo Code](https://www.agent-memory.dev/agents/kilo-code) |
| REST | [OpenHuman](https://www.agent-memory.dev/agents/openhuman), [Aider](https://www.agent-memory.dev/agents/aider), [Custom clients](docs/api.md) |

Use one setup per client to avoid duplicate events. Check [plugin commands and config paths](docs/agent-setup.md), [terminal plugins](docs/plugins/terminal.md) or the [machine-readable catalog](https://www.agent-memory.dev/agents.json).

</details>

<a id="54-tools"></a><a id="6-resources--3-prompts--18-skills"></a><a id="mcp-server"></a><a id="skills-over-mcp"></a><a id="standard-mcp-block"></a><a id="standalone-mcp"></a><a id="mcp-over-streamable-http"></a><a id="native-skills-via-npx-skills-add"></a><a id="memory-slots"></a>

<details>
<summary><strong>Set up MCP, discover skills and enable optional tools</strong></summary>

For Rust or Blood, use the [native MCP settings](docs/native-servers.md#connect-your-agent) to keep your agent on the intended store.

For the default Node.js setup, start the server first. If your client has an `mcpServers` object, merge the `agentmemory` entry into its existing configuration.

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

The personal registry includes **54 MCP tools**. The daemon advertises 48 tools by default. To include the optional [memory slots](docs/mcp.md#memory-slots), set `AGENTMEMORY_TOOLS=all` and `AGENTMEMORY_SLOTS=true` on the server and restart.

With slots enabled, the full catalog has 54 tools, 6 resources, 3 prompts and 18 skills. A client's transport and permissions determine what it can discover. Supporting clients can load skills through `skills/list` and `skills/get`.

The standalone shim can use a separate fallback store when the server is unreachable. Set `AGENTMEMORY_FORCE_PROXY=1` in the client environment to require the daemon.

[Stdio and Streamable HTTP](docs/mcp.md) · [Tool arguments](plugin/skills/agentmemory-mcp-tools/REFERENCE.md) · [Skills](https://www.agent-memory.dev/docs/skills)

</details>

<a id="workspaces"></a><a id="teams-cloud-agents-and-scheduled-bots"></a>

<details>
<summary><strong>Connect a team, cloud agent or scheduled job</strong></summary>

A cloud agent's `localhost` points to its own machine. Give each remote client a scoped workspace token and an HTTPS endpoint. Keep the personal server secret private. Project filters narrow searches and do not enforce access permissions.

[Set up sharing](https://www.agent-memory.dev/docs/sharing) · [Provision workspace clients](docs/workspaces.md#provision-a-client)

</details>

<a id="how-it-works"></a><a id="memory-pipeline"></a><a id="key-capabilities"></a><a id="what-gets-captured"></a><a id="consolidation"></a><a id="4-tier-memory-consolidation"></a><a id="search"></a><a id="knowledge-graph"></a>

## Architecture

<picture>
  <source media="(max-width: 640px)" srcset="assets/diagrams/architecture-mobile.svg" />
  <img src="assets/diagrams/architecture.svg" alt="Agents use hooks, MCP or REST to save decisions on one local server. Other sessions can recall them with sources. The viewer shows the saved records and session history." width="100%" />
</picture>

**Capture.** Hooks send supported events through a privacy filter. You can also save a decision explicitly, even when your agent has no hooks.

**Store.** The server keeps versioned memories in a local data directory. It needs no separate database by default.

**Recall.** Agents can request a passage within a [token budget](docs/recall.md#budgeted-recall) and follow it back to the source. Search combines keyword matches with graph results when available. Embeddings and [external reranking](docs/reranking.md) are opt-in.

[How memory works](docs/architecture.md) · [Capture events](docs/architecture.md#what-gets-captured) · [Knowledge graph](docs/architecture.md#knowledge-graph)

<a id="cost-aware-model-selection"></a><a id="multi-agent-memory-agent_id--agentmemory_agent_scope"></a><a id="storage-backend-file-default-vs-redis"></a><a id="configuration"></a><a id="data-storage"></a><a id="environment-variables"></a><a id="config-file"></a><a id="ports"></a><a id="llm-providers"></a><a id="local-models-ollama--lm-studio--vllm"></a><a id="embedding-providers"></a><a id="deploy"></a><a id="upgrade--maintenance"></a>

<details>
<summary><strong>Storage, privacy, local models and self-hosting</strong></summary>

By default, AgentMemory binds to loopback. It stores memories [outside the repository](docs/architecture.md#data-storage) and reads settings from `~/.agentmemory/.env`. Your coding agent's own model and privacy settings still apply.

For on-device semantic search, add this setting and restart the server.

```dotenv
EMBEDDING_PROVIDER=local
```

The first request downloads the model. Subsequent embedding inference runs locally. Choosing a cloud provider can send memory text to that provider.

If you use an LLM, you can [schedule background work and limit its token use](docs/maintenance.md). Capture and search stay available outside the window. Open **Health → Background maintenance** to check usage or retry failed jobs.

[Configuration](docs/configuration.md) · [Model providers](https://www.agent-memory.dev/docs/models) · [Deployment](https://www.agent-memory.dev/docs/deployment) · [Upgrades](https://www.agent-memory.dev/docs/upgrade)

</details>

<a id="programmatic-access"></a>

## Build with AgentMemory

[Run the cross-language example](examples/workers/). Python saves a decision, Go finds it after a restart, and Rust reads the full note. The workers share a project and pass only the memory ID between readers.

<p align="center">
  <a href="src/index.ts"><img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat&amp;logo=typescript&amp;logoColor=white" alt="TypeScript worker" /></a>
  <a href="examples/workers/python/record.py"><img src="https://img.shields.io/badge/Python-356b99?style=flat&amp;logo=python&amp;logoColor=ffda4d" alt="Python worker" /></a>
  <a href="examples/workers/go/main.go"><img src="https://img.shields.io/badge/Go-007d9c?style=flat&amp;logo=go&amp;logoColor=white" alt="Go worker" /></a>
  <a href="examples/workers/rust/src/main.rs"><img src="https://img.shields.io/badge/Rust-b24a24?style=flat&amp;logo=rust&amp;logoColor=white" alt="Rust worker" /></a>
</p>

For any other language, use [REST with JSON](docs/api.md) or an [MCP client](docs/mcp.md). Give remote workers [scoped workspace credentials](docs/workspaces.md#provision-a-client).

<a id="api"></a>

<details>
<summary><strong>REST API, authentication and common endpoints</strong></summary>

The API listens on `http://localhost:3111` by default. Protected personal requests use a bearer secret. See the [authenticated example](docs/api.md#authentication-and-request-rules) before making a request.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/agentmemory/livez` | Public liveness probe (does not check storage or providers) |
| `GET` | `/agentmemory/health` | Authenticated health status and function metrics |
| `GET` | `/agentmemory/status` | Authenticated diagnostics and fixes (HTML for browsers, JSON otherwise) |
| `GET` | `/agentmemory/maintenance` | Inspect background jobs, schedule and token usage |
| `POST` | `/agentmemory/maintenance` | Run a scheduled job now or retry failed jobs |
| `GET` | `/agentmemory/viewer/snapshot` | Everything the viewer shows, in one response |
| `POST` | `/agentmemory/session/start` | Start session + get context |
| `POST` | `/agentmemory/session/end` | End session; `final: false` (per-turn hooks) defers completion until the session is idle |
| `POST` | `/agentmemory/observe` | [Capture an observation](docs/api.md#capture-delivery) |
| `POST` | `/agentmemory/codex/observe` | [Capture Codex follow-up prompts and padded turn IDs](docs/api.md#codex-turn-capture) |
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

<a id="hotpotqa-with-200-tokens-of-evidence"></a><a id="smaller-readers-and-api-costs"></a><a id="earlier-longmemeval-s-comparison-with-grep"></a><a id="vs-built-in-agent-memory"></a><a id="vs-competitors"></a><a id="which-agent-memory-tools-retrieved-the-most-evidence"></a>

## Earlier comparisons

<details>
<summary><strong>Archived comparison: HotpotQA and LoCoMo retrieval, December 15, 2026</strong></summary>

**How often did a search return all the evidence needed to answer a question?** A hit required every supporting sentence on HotpotQA or every required conversation turn on LoCoMo.

At **400 tokens**, AgentMemory covered **175 of 200** HotpotQA questions and **978 of 1,531** LoCoMo questions. That’s 30 and 64 more than Mem0, respectively. At 1,200 tokens the HotpotQA gap narrowed to one question.

<table>
<thead>
  <tr>
    <th rowspan="2" align="left">System</th>
    <th colspan="2">400 tokens</th>
    <th colspan="2">Top 5 results</th>
    <th colspan="2">1,200 tokens</th>
  </tr>
  <tr>
    <th>HotpotQA</th><th>LoCoMo</th>
    <th>HotpotQA</th><th>LoCoMo</th>
    <th>HotpotQA</th><th>LoCoMo</th>
  </tr>
</thead>
<tbody>
  <tr>
    <td><strong>AgentMemory 0.9.37</strong></td>
    <td align="right"><strong>87.5%</strong></td><td align="right"><strong>63.88%</strong></td>
    <td align="right"><strong>94%</strong></td><td align="right"><strong>56.11%</strong></td>
    <td align="right"><strong>96.5%</strong></td><td align="right"><strong>74%</strong></td>
  </tr>
  <tr>
    <td>Mem0</td>
    <td align="right">72.5%</td><td align="right">59.7%</td>
    <td align="right">85%</td><td align="right">53.69%</td>
    <td align="right">96%</td><td align="right">70.61%</td>
  </tr>
  <tr>
    <td>Supermemory Local</td>
    <td align="right">66.5%</td><td align="right">55.52%</td>
    <td align="right">76%</td><td align="right">44.42%</td>
    <td align="right">91%</td><td align="right">67.6%</td>
  </tr>
  <tr>
    <td>LangGraph</td>
    <td align="right">69%</td><td align="right">54.41%</td>
    <td align="right">79%</td><td align="right">43.83%</td>
    <td align="right">94%</td><td align="right">68.91%</td>
  </tr>
  <tr>
    <td>Hindsight</td>
    <td align="right">39.5%</td><td align="right">36.25%</td>
    <td align="right">61%</td><td align="right">22.86%</td>
    <td align="right">91.5%</td><td align="right">62.18%</td>
  </tr>
  <tr>
    <td>SQLite FTS5</td>
    <td align="right">55.5%</td><td align="right">50.16%</td>
    <td align="right">73.5%</td><td align="right">42.78%</td>
    <td align="right">91.5%</td><td align="right">61.33%</td>
  </tr>
  <tr>
    <td>AgentMemory 0.9.36</td>
    <td align="right">59%</td><td align="right">57.54%</td>
    <td align="right">71.5%</td><td align="right">49.51%</td>
    <td align="right">90%</td><td align="right">69.63%</td>
  </tr>
</tbody>
</table>

We tested the 0.9.37 candidate and 0.9.36 locally on December 15, 2026 against archived local runs from December 12. These samples informed development. The scores measure retrieval before an answer model sees the text.

[Explore the interactive results](https://www.agent-memory.dev/benchmarks#retrieval) · [Download the counts](website/public/retrieval-0.9.37.json) · [Inspect the configurations](website/public/comparison-runs.json) · [Reproduce the comparison](docs/benchmarks/2026-12-15-retrieval.md#reproduce-the-comparison)

</details>

<details>
<summary><strong>Earlier studies: keyword search versus grep and smaller reader models</strong></summary>

In an earlier LongMemEval-S test, we searched the same session history with AgentMemory’s keyword index and a grep baseline. We scored the 470 answerable questions and allowed each search to return five sessions.

| LongMemEval-S | AgentMemory BM25 | grep |
| --- | ---: | ---: |
| All required sessions | **398/470** | 339/470 |
| At least one relevant session | **452/470** | 417/470 |

In a separate [450-question HotpotQA study](docs/retrieval-results.md#hotpotqa-with-200-tokens-of-evidence), 200 tokens held all supporting sentences for 369 questions. Both readers still missed 93 of those. This is why we report retrieval and answer accuracy separately.

[LongMemEval-S methodology](docs/benchmarks/2026-10-28-retrieval-evaluation.md) · [Smaller readers and API costs](docs/retrieval-results.md#smaller-readers-and-api-costs) · [Explore eight benchmark suites](https://www.agent-memory.dev/benchmarks#suites)

</details>

<details>
<summary><strong>How does AgentMemory fit alongside project instructions and other memory tools?</strong></summary>

Keep lasting project rules in `CLAUDE.md` or `AGENTS.md`. Use AgentMemory for decisions, failed attempts and session history you want to find again across agents.

| Task | Start with |
| --- | --- |
| Set a build command or coding convention for every session | A checked-in instructions file |
| Recall why a change was made and inspect the original session | [AgentMemory search and replay](docs/viewer.md#session-replay) |
| Compare memory APIs, graph stores and agent plugins | [Side-by-side comparison](docs/retrieval-results.md#choosing-a-memory-system) |

[Compare individual systems](https://www.agent-memory.dev/vs) · [Compare built-in agent memory](docs/retrieval-results.md#vs-built-in-agent-memory)

</details>

<a id="whats-new-in-0938"></a><a id="whats-new-in-0939"></a><a id="whats-new-in-0940"></a>

## What's new in 0.9.41

This checkout can be ahead of the [published release](https://github.com/rohitg00/agentmemory/releases/latest) installed by `@latest`. Check the [upgrade notes and changes](CHANGELOG.md#0941--2026-12-31) before using a new option with an older server.

- [Trace graph results to their sources](docs/architecture.md#knowledge-graph) or diagnose missing records with `agentmemory graph-index incomplete`.
- Exclude folders with `AGENTMEMORY_CAPTURE_DENY_PATHS`. [Codex turn capture and full-text retention](docs/reliability/state-storage.md#retained-codex-turns-and-older-workers) require separate opt-ins.
- [Import Claude Code transcripts](docs/viewer.md#session-replay) from the profile selected by `CLAUDE_CONFIG_DIR`.

## Development

<picture><source media="(prefers-color-scheme: dark)" srcset="assets/tags/light/stat-tests.svg"><img src="assets/tags/stat-tests.svg" alt="10,900+ tests" height="38" /></picture>

```bash
npm install --legacy-peer-deps
npm test                  # 10,900+ tests
npm run docs:check        # Check generated docs, benchmarks and diagrams
```

[Build from source](docs/getting-started.md#from-source) · [More checks](docs/getting-started.md#development) · [Contributing](CONTRIBUTING.md)

## Documentation and community

[Documentation](https://www.agent-memory.dev/docs) · [Troubleshooting](https://www.agent-memory.dev/docs/troubleshooting) · [Changelog](CHANGELOG.md) · [Report an issue](https://github.com/rohitg00/agentmemory/issues) · [Security](SECURITY.md)

## License

[Apache 2.0](LICENSE)
