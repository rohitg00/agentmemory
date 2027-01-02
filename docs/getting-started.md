# Installation and first run

[AgentMemory](../README.md) · [Documentation](https://www.agent-memory.dev/docs)

Paste this prompt into a coding agent that can run terminal commands.

> Use https://raw.githubusercontent.com/rohitg00/agentmemory/main/INSTALL_FOR_AGENTS.md to set up AgentMemory for my coding agents on this machine and any others I approve. Use one server and verify that each agent recalls the same memory by ID.

For one machine, keep the server local. To share memory across Windows and macOS, pick one server all your machines can reach privately. If your agent cannot access a machine, paste its continuation prompt there.

Enter credentials through each client's secret store and keep them out of chat. Approve automatic capture separately.

To install by hand, follow the [interactive setup](https://www.agent-memory.dev/docs/quickstart) or the steps below.

These steps start the Node.js server. To use a native worker, follow [Run AgentMemory in Rust or Blood](native-servers.md) for the build, client setup and feature differences.

## Install

Requirements:

- Node.js 20 or newer with npm and npx (`node -v`, `npm -v`, and `npx -v`).
- macOS/Linux also need `curl`, a POSIX `sh`, and `tar` for automatic runtime setup.
- Windows users can use WSL2 or follow the [native Windows setup](#windows).

Start setup:

```bash
npx -y @agentmemory/agentmemory@latest
```

Choose your agents and either a provider or keyless mode. Setup writes the configuration, starts the memory server, and offers a global install for the `agentmemory` command. `-y` accepts the npm package prompt; `@latest` selects the current release. LLM-written observation compression is opt-in with a provider and `AGENTMEMORY_AUTO_COMPRESS=true`.

Without an embedding provider, `memory_recall` and `memory_smart_search` use BM25 and can also use matches from an existing graph index. For free on-device semantic recall, set `EMBEDDING_PROVIDER=local` in `~/.agentmemory/.env` and restart. The first embedding request downloads `Xenova/all-MiniLM-L6-v2`; inference runs locally after that initial model download.

The API is at `http://localhost:3111` and the live viewer at `http://localhost:3113`. Both bind to loopback by default. Configuration lives in `~/.agentmemory/.env`; see [data storage](architecture.md#data-storage) for memory locations and separate instances.

Run the demo against a test store if you want sample history. Use the second command only if your host gets no skills from a plugin or [Skills over MCP](mcp.md#skills-over-mcp).

```bash
npx -y @agentmemory/agentmemory@latest demo  # seed sample sessions + exercise recall
npx skills add rohitg00/agentmemory
```

The keyword searches should hit in default keyless mode through BM25. The demo's `database performance optimization` query is intentionally semantic and can return zero until an embedding provider is configured.

Use `agentmemory connect <agent> --dry-run` to preview changes for [your host](agent-setup.md). Run it again without `--dry-run` to apply them. If you skipped the global install, replace `agentmemory` with `npx -y @agentmemory/agentmemory@latest` in [everyday commands](#everyday-commands).

For a cloud agent, scheduled job or teammate with separate permissions, use [workspace credentials](mcp.md#workspaces). A cloud process cannot reach your laptop through its own `localhost`.

<details>
<summary><strong>Global install / EACCES</strong></summary>

```bash
npm install -g @agentmemory/agentmemory@latest
```

The npx command above remains the canonical fresh-install path and avoids global-prefix permission issues.

</details>

<details>
<summary><strong>npx serves an old version</strong></summary>

Compare `npx -y @agentmemory/agentmemory@latest --version` with `agentmemory --version`. They may refer to different installations. To try a feature before its npm release, [build from source](#from-source).

</details>

## Docker Sandboxes

If you use [Docker Sandboxes](https://docs.docker.com/sandboxes/), launch Claude Code or Codex from your project directory in a new, named sandbox with the experimental v3 kit [`sbx/agentmemory`](https://hub.docker.com/r/sbx/agentmemory):

```bash
sbx run claude --name agentmemory-claude --kit docker.io/sbx/agentmemory:latest .
sbx run codex --name agentmemory-codex --kit docker.io/sbx/agentmemory:latest .
```

Use an unused name when adding the kit: [existing sandboxes keep the kits they were created with](https://docs.docker.com/sandboxes-cli/use-kits/#reuse-a-sandbox). To reattach later, run `sbx run --name agentmemory-claude` or `sbx run --name agentmemory-codex` without `--kit`.

The kit registers the `agentmemory-sbx` MCP server for keyword search and explicit memory storage without a model provider API key. Memory stays inside the sandbox, survives stop/start once written to disk, and is deleted when the sandbox is removed. The REST API and viewer listen only on loopback inside the sandbox; no ports are published.

This kit is not a standalone `docker run` image. For that, use the [self-hosting image](../deploy/README.md#prebuilt-image).

## Try a sample session

```bash
# Terminal 1: start the server
npx -y @agentmemory/agentmemory@latest

# Terminal 2: seed sample data and see recall in action
npx -y @agentmemory/agentmemory@latest demo
```

Use a test store for this example. `demo` writes 3 persistent sessions (JWT auth, N+1 query fix, rate limiting) and runs searches against them. Keyless installs disable vectors, so the `mem::search` keyword queries should hit through BM25 while `database performance optimization` can return zero. `smart-search` may additionally return structural graph matches when graph data exists. To make the semantic query find the N+1 fix through vectors, set `EMBEDDING_PROVIDER=local`, restart, and allow the first model download to finish.

Open `http://localhost:3113` to watch the memory build live.

## Validate a fresh install and restart persistence

With the server running, check health, the viewer and status:

```bash
curl -fsS http://localhost:3111/agentmemory/livez
curl -fsS -o /dev/null http://localhost:3113/
npx -y @agentmemory/agentmemory@latest status
```

`status` reports server health, provider and embedding mode, capture delivery, and recovery state. Save a probe and confirm it is searchable. Protected REST requests require the daemon secret. If you configured `AGENTMEMORY_SECRET`, use that value in this terminal; otherwise load the generated local secret:

```bash
if [ -z "${AGENTMEMORY_SECRET:-}" ]; then
  read -r AGENTMEMORY_SECRET < "$HOME/.agentmemory/secret"
fi
```

```bash
curl -fsS -X POST http://localhost:3111/agentmemory/remember \
  -H "Authorization: Bearer $AGENTMEMORY_SECRET" \
  -H 'Content-Type: application/json' \
  -d '{"content":"agentmemory restart persistence probe","concepts":["install-check"]}'

curl -fsS -X POST http://localhost:3111/agentmemory/smart-search \
  -H "Authorization: Bearer $AGENTMEMORY_SECRET" \
  -H 'Content-Type: application/json' \
  -d '{"query":"restart persistence probe","limit":5}'
```

On a fresh test instance, run `npx -y @agentmemory/agentmemory@latest stop`. Start the server again in Terminal 1, wait for `/agentmemory/livez`, then repeat the search. Compare the result’s `obsId` with the original saved memory ID. Reuse the same `--instance`, `--port` and `--data-dir` settings.

## Everyday commands

Use these commands after [setup](#install).

```bash
agentmemory                    # start the server
agentmemory stop               # stop it cleanly
agentmemory status             # health, providers and recovery state
agentmemory capture            # inspect capture inbox and offline spool
agentmemory capture --drain    # replay queued observations
agentmemory compression --session <id>  # inspect pending or failed compression
agentmemory graph-index status           # check graph index readiness
agentmemory connect <agent>    # connect another agent
agentmemory doctor             # interactive diagnostics + fix prompts
agentmemory remove --keep-data # review the uninstall plan after stopping the server
```

## Import history

Switching agents? Bring over the decisions you still want to use. Connecting an agent leaves your existing history where it is.

Preview a local file before saving. If you skipped the global install, substitute `npx -y @agentmemory/agentmemory@latest` for `agentmemory`.

```sh
agentmemory import json memories.json --project shop --dry-run --json
agentmemory import codex rollout.jsonl --project shop --limit 5 --dry-run
agentmemory import markdown MEMORY.md --project shop --dry-run
```

| What you want to bring over | Command |
| --- | --- |
| Notes and rules | `import markdown`, `import text` or any connected agent name with a `.md`, `.mdc` or `.txt` file |
| Memory provider exports | `import json`, `import jsonl` or `import csv` with [supported memory fields](import.md#provider-exports) |
| Your messages from an agent or chat | `import codex`, `import claude-code`, `import gemini`, `import chatgpt` or [another conversation source](import.md#conversation-files) |
| Current memory text from a backup | `import agentmemory backup.json` with the destination project |
| [Entire checkpoints](#entire-checkpoints) | `import entire --dry-run` in the repository |
| [Claude Code session playback](viewer.md#session-replay) | `import-jsonl` to populate Replay |
| [Full AgentMemory restore](reliability/state-storage.md#moving-between-backends) | Send the versioned export to authenticated `POST /agentmemory/import` |

File previews run offline. Review the filtered text privately. To prevent a changing file from adding unreviewed memories, pass `--expect-preview ID` when saving, using the `previewId` from the JSON preview. Start a trusted local server from the same build, check `agentmemory status` and remove `--dry-run` to save. A configured cloud embedding provider can receive filtered text. Add `--require-on-device` for local indexing during import.

Repeated file imports skip identical filtered text in the same project and agent scope, even across formats. For isolated servers, set a matching `AGENT_ID` before previewing. Conversation imports save user messages as memories. Check old questions before saving them. See the [import guide](import.md) for supported files, selection and retries.

## Entire checkpoints

Save the reasoning behind a change so your next agent can pick it up. Each imported checkpoint becomes one project memory with the summary, changed file paths and matching Git commit when available. Raw transcripts, prompts and tool calls stay out of the import.

Run this from your repository with Git and the Entire CLI on your `PATH`. The preview reads up to 10 recent checkpoints without contacting AgentMemory. Entire may fetch data from its remote.

```bash
agentmemory import entire --dry-run --json
```

Start a local AgentMemory server and check `agentmemory status` before saving. Imports require a loopback address. If you enabled cloud embeddings on that server, it can send filtered checkpoint text to the provider for indexing. To require keyword search or local embeddings during import, run the server from the same build and add `--require-on-device` to the save command.

Replace the example ID with a full ID from the preview, or use `--limit 5` instead of `--checkpoint` to import a batch.

```bash
agentmemory import entire --checkpoint a1b2c3d4e5f6
```

Open **Memories** and filter by project to confirm storage. Check search separately. Repeating the import skips IDs already saved in that project. See the [Entire guide](../integrations/entire/) for `entire agentmemory`, local credentials and indexing checks.

## Upgrade / Maintenance

Use the maintenance command when you intentionally want to update your local runtime:

```bash
npx -y @agentmemory/agentmemory@latest upgrade
```

The command offers to reinstall the engine. It refreshes JavaScript dependencies only when the current `package.json` identifies AgentMemory, depends on `@agentmemory/agentmemory`, or declares both `iii-sdk` and `@iii-dev/helpers`. To replace a global CLI, follow the [upgrade guide](upgrades/iii-0.25.md). Back up your data first.

## From source

```bash
git clone https://github.com/rohitg00/agentmemory.git && cd agentmemory
npm install --legacy-peer-deps && npm run build && npm start
```

`npm start` launches the same local server as the installed CLI. Dependencies for automatic setup are listed under [Install](#install); the API and viewer bind to `127.0.0.1`.

## Windows

AgentMemory runs on Windows 10/11. WSL2 follows the Linux setup. On native Windows the CLI downloads the runtime ZIP, verifies its SHA-256 and extracts `iii.exe` into `%USERPROFILE%\.agentmemory\bin`. If that fails, download the [matching Windows archive](https://github.com/iii-hq/iii/releases/tag/iii%2Fv0.25.1), verify its checksum, and extract `iii.exe` into the same directory.

`agentmemory connect <agent>` works on native Windows. It writes the MCP server as `cmd /c npx -y @agentmemory/mcp`, because Windows cannot start `npx` without a shell, and it writes hook script paths as absolute paths with forward slashes, either quoted or passed as a separate argument, so a home folder with spaces is safe. Antigravity hooks cannot use quoted paths. When the install path has spaces, `connect antigravity --with-hooks` uses the Windows short (8.3) path. If the short path is not available, it prints the hook JSON to paste by hand, and the MCP wiring still applies. Run `connect` inside WSL only when the target agent is installed in that same WSL environment.

**Standalone MCP only (no engine).** If you only need MCP tools and do not need the REST API, viewer, or runtime services:

```powershell
npx -y @agentmemory/agentmemory@latest mcp
# or
npx -y @agentmemory/mcp
```

**Diagnostics:** Run `agentmemory doctor` or restart with `--verbose`. Use `--port <N>` or `--instance <N>` if the default ports are occupied. See the [upgrade guide](upgrades/iii-0.25.md) for runtime compatibility and recovery.

## Deployment

Self-host with Docker Compose or the platform templates below. Persistent memory and credentials live on the `/data` volume. Back up and reuse that volume when upgrading. See the [deployment guide](../deploy/README.md) for authentication, network access, backups and migration.

Render's one-click deploy button requires `render.yaml` at the repository root, which we deliberately keep clean. Use the Render Blueprint flow documented in [`deploy/render/`](../deploy/render/README.md) to point at the in-repo blueprint manually.

Full setup details (bearer authentication, viewer access, rotation and backups)
live in [`deploy/`](../deploy/README.md):

- [`deploy/fly`](../deploy/fly/README.md): single machine with
  `auto_stop_machines = "stop"` and a persistent volume.
- [`deploy/railway`](../deploy/railway/README.md): REST service with
  a volume attached in the dashboard.
- [`deploy/render`](../deploy/render/README.md): Blueprint flow with
  a persistent disk.
- [`deploy/coolify`](../deploy/coolify/README.md): self-hosted on your
  own VPS via [Coolify](https://coolify.io/self-hosted); same Docker
  Compose stack, you own the host and the data.

REST uses port `3111`; the viewer uses `3113`. Keep both private or protect them with authentication and TLS. Platform-specific exposure settings and [legacy Docker migration](../deploy/README.md#migrating-from-the-legacy-cli-docker-mode) are covered in the deployment guide.

## Development

```bash
npm run dev               # Run the worker from TypeScript
npm run build             # Production build
npm run skills:gen        # Refresh skill references
npm run docs:sync         # Update derived documentation
npm run skills:check      # Validate skills and generated content
npm run docs:check        # Check documentation for drift
npm test                  # Build and run the local test suite
npm run test:integration  # API tests (requires running services)
npm run eval:workers      # Live handoff (requires uv, Go, Rust and the pinned runtime)
```

**Prerequisites:** see [Install](#install). Contribution rules and release checks are in [CONTRIBUTING.md](../CONTRIBUTING.md).
