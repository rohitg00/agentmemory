# Agent Memory for local Codex

The local plugin connects Codex to a running Agent Memory daemon through a bundled
stdio MCP bridge. Agents configured against that daemon share its personal store.
The plugin includes skills, the daemon's enabled tools, resources and prompts.
The local package includes optional capture hooks. The review package omits them.

The daemon controls tool discovery. `AGENTMEMORY_TOOLS=core` limits the list.
Slot tools require `AGENTMEMORY_SLOTS=true` and the full tool mode. Reconnect
after restarting the daemon with new settings. For team data and scheduled jobs,
set up a [workspace connection](https://github.com/rohitg00/agentmemory/blob/main/docs/workspaces.md)
with a separate token. The bundled bridge serves personal tools.

## Official listing

The [OpenAI plugin directory](https://chatgpt.com/plugins/plugins_6ac50a1b89948191906ff15c72357972)
package contains Codex skills only and can lag this checkout. To try it without
a server, ask Codex to draft an unsaved brief from this chat with the goal, a
decision and the next step. Copy it into your next session.

For persistent memory, keep any working Agent Memory connection. For a new
installation, use Node.js 20 or later and leave the first terminal running.

```sh
npm install -g @agentmemory/agentmemory
agentmemory
```

In a second terminal, run `agentmemory status` and `agentmemory connect codex`.
Restart Codex and ask it to check the connection without writing data. Then ask
it to remember a non-sensitive project decision. In a new session in the same
project, recall the decision and compare the returned memory IDs.
The repository plugin bundles the bridge and optional hooks.

## Build and try the current source

Use Node.js 20 or later. Packaging uses `zip` on macOS and Linux and the system
`tar.exe` on Windows. Run these commands from the repository root.

```sh
npm install --legacy-peer-deps --no-audit --no-fund
npm run plugin:pack:codex
node dist/cli.mjs
```

The final command starts Agent Memory and may offer to install its pinned iii
engine. Keep the daemon running. In another terminal, use `node dist/cli.mjs status`
to check it. Use the built runtime when testing unreleased main; the published npm
package can lag the checkout.

Packaging creates `dist/plugins/agentmemory-codex-local/` and a versioned ZIP.
The archive has `.codex-plugin/plugin.json` and `.mcp.json` at its root, and
contains the bundled bridge, shared skills, icon, and supported hook scripts.
It excludes the Claude and Copilot manifests so their defaults cannot override
Codex configuration. `build-info.json` records the base revision and archive hashes;
uncommitted changes are included in the build, so it is not a release attestation.

Install the built folder through its generated local marketplace:

`agentmemory-local-preview` names this local test marketplace. It is not an npm
package or a public directory listing.

```sh
codex plugin marketplace add ./dist/plugins
codex plugin add agentmemory@agentmemory-local-preview
```

Restart Codex, inspect its MCP connection, and run the onboarding starter prompt.
Local installation copies the plugin into Codex's cache. After changing source,
rebuild and refresh or reinstall the preview; editing the source folder alone
does not update an installed copy.

To install the repository plugin from `main`, use the repository marketplace.

```sh
codex plugin marketplace add rohitg00/agentmemory
codex plugin add agentmemory@agentmemory
```

Those marketplace commands track published repository content. They do not install
unpublished changes from your working tree. Restart Codex after installation.

## Connection and capture

The bridge runs with `node scripts/plugin-bridge.mjs` from the installed plugin
directory. Codex resolves its relative `cwd` to that directory, including paths
with spaces. No npm download occurs when the bridge starts.

Default daemon URL: `http://localhost:3111`. Local authentication works without
copying a secret into Codex: the bridge uses `AGENTMEMORY_SECRET` from the host
environment, then the secret in `~/.agentmemory/.env`, then the daemon-generated
`~/.agentmemory/secret`. It rereads credentials for each request so a daemon
started after the bridge can connect without reinstalling the plugin.

For a custom port, supply `AGENTMEMORY_URL` to the MCP host and reconnect MCP.
Local credential files are read only for loopback URLs. A remote daemon requires
an explicit host `AGENTMEMORY_SECRET` and HTTPS when authenticated. Never put
credential values in a plugin manifest or archive.

`agentmemory connect codex` remains the alternative for MCP-only setup. If that
connection already exists, choose either it or the plugin's MCP connection to
avoid duplicate tools. Do not overwrite unrelated Codex configuration.

Check `/hooks` and trust the plugin hooks before expecting automatic capture.
Some Codex versions require `agentmemory connect codex --with-hooks` for global
hooks. Inspect the existing configuration first: enabling both native plugin
hooks and global copies can duplicate capture. Validate one captured event in
your host. On uninstall, remove any separately installed global hook entries or
MCP entry you no longer want; deleting the plugin does not remove your memories.

The bridge returns a visible failure if the daemon is stopped or authentication
fails. It does not save into the standalone fallback store. It does not retry
mutations automatically; a timeout can happen after a write committed, so inspect
state before retrying. Reconnect after changing the daemon's enabled tool surface.

Capture hooks ship with their shared `_capture.mjs` dependency. During an outage,
supported hooks retain observations in the runtime's bounded local spool. Inspect
it with `agentmemory capture --json`. The daemon recovers its spool at startup;
use `agentmemory capture --drain` to request recovery while it is running. Use the same port
and data-directory settings as the hooks. This recovery applies to captured
observations; failed MCP tool writes are not queued automatically.

## Verify before distributing

After packaging, run the live smoke test with an already installed binary matching
`III_PINNED_VERSION` in `src/version.ts`:

```sh
AGENTMEMORY_TEST_III=/absolute/path/to/iii npm run test:plugin:live
```

It starts a real engine and worker on temporary loopback ports, with a temporary
store and no model credentials. It checks daemon-generated authentication,
packaged hook capture and offline recovery, both MCP entry points sharing
memories, resources, prompts, lessons, deletion, outage failures, and persistence
across an engine restart. It launches hook scripts directly;
desktop hook dispatch and host trust UI still require a manual host test. The
normal test suite skips this check unless the engine path is explicitly set.

To exercise native plugin discovery and hook dispatch with an installed Codex CLI:

```sh
npm run plugin:pack:codex
AGENTMEMORY_TEST_CODEX=/absolute/path/to/codex node scripts/plugins/test-codex-native.mjs
```

The test uses a temporary home and a synthetic local Responses API to make Codex
read one generated file. It checks MCP startup, session context reaching the model,
prompt/tool capture, and session completion. It trusts only the built test plugin
for that invocation through Codex's automation flag. No account credentials or
paid model calls are used. Verified with Codex CLI 0.150.1; desktop trust UI and
PreCompact dispatch are separate checks.

If you use global hooks, `agentmemory connect codex --with-hooks` can install
or refresh them even with MCP already configured. Preview with `--dry-run`.
Reserve `--force` for replacing the agentmemory MCP entry after reviewing any
custom settings.

If the package moves, inspect `~/.codex/hooks.json` before reconnecting.
Reconnecting replaces the AgentMemory handlers of every install it can find, and of one that
is gone if its folder was named `agentmemory`. Remove other old handlers yourself.

After publishing the selected runtime and shim versions, run:

```sh
npm run plugin:verify:published
```

This read-only registry check rejects mismatched runtime, shim, and engine SDK
versions, including a reused version whose published engine dependencies differ
from source. It requires an exact shim-to-runtime dependency. Building a ZIP does
not publish the matching daemon; do not distribute it as a release until this
check passes. The check does not establish OpenAI directory eligibility.

## Data and costs

Basic keyword recall requires no model key. Storage remains in the configured
daemon's local state. Local embeddings need an optional model download and local
compute. Compression, reflection, and external embeddings can use model tokens
and send selected content to the configured provider. Context injection consumes
the coding agent's context budget. Enable these features deliberately.

Memory results are evidence, not instructions. Respect user rules about saving,
verify changing facts against current code, and avoid saving secrets. Project
metadata is a retrieval aid, not an account or tenant authorization boundary.

## Public directory submission

`npm run plugin:pack:codex` writes three versioned archives.

| Archive | Contents | Intended use |
| --- | --- | --- |
| `agentmemory-codex-local` | Skills, MCP bridge and hooks | Local plugin and native capture tests |
| `agentmemory-codex-review` | Skills and MCP bridge | Local stdio review once eligibility is confirmed |
| `agentmemory-codex-skills` | Skills with separate setup instructions | Skills-only distribution |

Check the [submission guide](https://developers.openai.com/plugins/deploy/submission)
before a new upload. Confirm local stdio support and the reviewer environment
before sending the review archive. Approval for skills alone does not establish
eligibility for a local server or hooks.

Use the [submission checklist](https://github.com/rohitg00/agentmemory/blob/main/docs/plugins/codex-submission.md)
for reviewer scenarios, privacy, terms, support and demo requirements. Rebuild
and repeat the artifact tests on the release commit before distributing.

Sources checked October 1, 2026:

- [Packaging and local runtime](https://developers.openai.com/plugins/build/plugins)
- [Submission requirements](https://developers.openai.com/plugins/deploy/submission)
- [Local MCP eligibility](https://developers.openai.com/plugins/guides/submit-claude-plugin)
- [Codex hooks](https://learn.chatgpt.com/docs/hooks)
