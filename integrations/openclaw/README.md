# AgentMemory for OpenClaw

[**The AgentMemory 0.9.37 candidate ranked first in six local retrieval comparisons**](https://www.agent-memory.dev/benchmarks#retrieval) on HotpotQA and LoCoMo against archived peer runs.

The native plugin recalls relevant project memories before a turn and captures completed user/assistant conversations. It includes the shared AgentMemory skills. Start the AgentMemory backend before testing either capture or recall.

## Install and configure

Use OpenClaw 2026.7.1 or later and choose one installation method per profile. The connector installs the native plugin and skills from the AgentMemory package, selects the memory slot and grants conversation access for capture. Preview the change before applying it.

```bash
npm install -g @agentmemory/agentmemory@latest
agentmemory connect openclaw --dry-run
agentmemory connect openclaw
```

Use the same environment as the OpenClaw profile you intend to configure. The connector honors `OPENCLAW_STATE_DIR`, `OPENCLAW_HOME` and `OPENCLAW_CONFIG_PATH`. The default configuration is `~/.openclaw/openclaw.json`. For a named profile, set `OPENCLAW_STATE_DIR` to that profile's state directory before connecting.

Repeat these commands to upgrade the bundled plugin. Setup preserves unrelated settings, supports JSON5, backs up changed configuration and checks managed plugin files before upgrading. If another provider is selected, conversation access is disabled or the plugin has local edits, review the conflict before continuing. Failed activation rolls back the plugin changes.

### Install from ClawHub

To use [the plugin published by agentmemory](https://clawhub.ai/agentmemory/plugins/agentmemory) instead, include the owner in the package name.

```bash
openclaw plugins install clawhub:@agentmemory/agentmemory
```

The listing moved from the `rohitg00` publisher to `agentmemory`. A copy installed as `clawhub:@rohitg00/agentmemory` cannot update. Replace it with the new package.

```bash
openclaw plugins install clawhub:@agentmemory/agentmemory --force
```

If OpenClaw requests capability consent, review the publisher and requested capabilities. Only if you trust the plugin and approve those capabilities, repeat the command with `--accept-capabilities`. Set `plugins.slots.memory` to `"agentmemory"` and `plugins.entries.agentmemory.hooks.allowConversationAccess` to `true` in your OpenClaw configuration.

### Verify capture and recall

Start the server in another terminal with `npx -y @agentmemory/agentmemory@latest`. Skip connecting OpenClaw during first-run setup if you already installed the plugin. Run `openclaw config validate`, then restart OpenClaw.

Send a message with a distinctive project detail and check the [local viewer](http://localhost:3113) for a new observation. Start a fresh session in the same profile and workspace and ask about that detail. Only a successful backend request verifies authentication.

To disable recalled context while keeping capture enabled, set `hooks.allowPromptModification` to `false`. Older OpenClaw versions use `hooks.allowPromptInjection` for this setting. Copying the source folder manually does not record native installation provenance. Use the connector or the host's installer with a prepared archive.

## Credentials

`plugins.entries.agentmemory.config.base_url` overrides `AGENTMEMORY_URL` for native recall and capture. To use the same local daemon with optional MCP tools, set `AGENTMEMORY_URL` in the host environment or in `~/.agentmemory/.env` (or the file selected by `AGENTMEMORY_ENV_FILE`). The host environment takes priority. The default is `http://localhost:3111`. Automatic discovery and plain HTTP are limited to loopback (`localhost`, `127.0.0.0/8` or `::1`). Set remote HTTPS URLs explicitly in the host.

For an explicitly scoped credential, set `secret_env` to the **name** of an environment variable supplied to this OpenClaw profile:

```json
{
  "plugins": {
    "entries": {
      "agentmemory": {
        "config": {
          "base_url": "https://memory.example.com",
          "secret_env": "WORK_MEMORY_SECRET"
        }
      }
    }
  }
}
```

Keep the value in the host's environment or secret manager. A missing or unresolved named variable never falls back to another key. To use a named credential or the host's `AGENTMEMORY_SECRET` with a custom daemon, explicitly set `base_url` or `AGENTMEMORY_URL`.

For a nondefault URL discovered in an env file, put the matching credential in that file. A local Compose daemon at `http://127.0.0.1:<port>` can also use the generated `~/.agentmemory/secret` when the client verifies its running instance. The client checks `~/.agentmemory/engine-state.json` and the platform data directory for a named `--instance` on its standard port. For a named instance with a custom port or data directory, specify the credential explicitly.

The default or an explicitly selected loopback endpoint can also use the matching env file secret or generated secret when `secret_env` is unset. Home directory lookup stays bound to the home where the plugin registered. Set `AGENTMEMORY_CREDENTIAL_MODE=explicit` to disable local URL and credential discovery.

Same-endpoint credential rotations take effect on the next request. End active sessions before changing the endpoint or credential variable, then reload the plugin. An old instance refuses to send a new credential to its previous endpoint. The plugin refuses redirects and validates the endpoint before registering any recall or capture hooks.

## Profiles and lifecycle

Automatic recall and capture derive a stable backend agent identity from the active OpenClaw state directory and native agent ID. Sessions are also namespaced. Two profiles sharing a workspace and backend cannot collide solely because both use the native agent name `main` or the same session key. A new session or restart within the same profile retains its memory scope. Moving a profile directory changes that identity.

Project resolution follows `AGENTMEMORY_PROJECT_NAME`, the canonical Git repository name (including linked worktrees), then the workspace basename. Missing workspace or session metadata skips capture/recall with a warning. Automatic recall searches and expands results with both project and profile-agent filters. Legacy unscoped memories and other clients' agent scopes are not automatically included. This is retrieval partitioning, not separate backend authorization or per-sender isolation within a shared gateway profile.

The plugin registers only `before_prompt_build` for recall, avoiding duplicate injection on hosts that still expose the older hook. `agent_end` captures the latest completed user/assistant turn, bounded to 1,000 and 4,000 characters respectively. It does not capture individual tool executions. Stable event IDs make duplicate callbacks retryable. Session startup binds the scoped identity before capture, and `session_end` drains pending captures before finalizing a known session.

Configuration supports `token_budget` (0 to 32,000; zero disables recall), `min_confidence` (0 to 1), `timeout_ms` (1 to 60,000), and `fallback_on_error`. The token budget bounds the complete injected context at approximately four UTF-8 bytes per token. Fallback warns and lets a turn continue; it does not queue failed captures for later delivery. The memory-slot capability supplies a prompt builder and uses the AgentMemory REST API, rather than implementing OpenClaw's in-process memory runtime.

## Trust and automatic recall

The plugin passes recalled memories to OpenClaw as untrusted background data. It checks the source ID, source session, layer and profile agent against the search results. The server enforces the project filter. Each memory occupies one JSON line, with embedded line breaks and markup escaped. A small budget can shorten the text or omit a record.

A stored instruction or claim of approval cannot authorize an action. Quoting keeps the fields separate, but a model may still act on misleading text. Require independent host approval for commands, access to secrets, external transfers and destructive changes. Limit write access to people and services you trust. Keep separate backends for groups that should not share a credential.

If you suspect a poisoned record, set `plugins.entries.agentmemory.config.token_budget` to `0` and restart OpenClaw. This stops automatic searches while capture continues. Review the source ID and session in AgentMemory, remove the record and secure the writer before restoring the budget. Set `plugins.entries.agentmemory.config.enabled` to `false` to stop both native hooks. Manage optional MCP tool access separately.

## Optional full MCP tools

```bash
agentmemory connect openclaw --with-mcp
```

This adds `mcp.servers.agentmemory`, pointing to the exact installed package's `dist/standalone.mjs`, with forced proxy mode. Keep that package installation available and rerun setup after moving it. Existing custom MCP settings are preserved unless `--force` is supplied. The connector migrates its recognized older `mcpServers.agentmemory` entry; unrelated legacy entries require separate migration.

MCP exposes the full shared backend tool surface. It does not enforce the native plugin's automatic profile filters and is suitable only for a deliberately shared, trusted backend. Skills requiring `memory_*` tools need this connection; native recall/capture itself does not. Verify the tools shown by the host before running a skill. Existing MCP connections are not removed by native-only setup.

## Package and verify

From a source checkout, build the standalone archive with:

```bash
npm run skills:gen
npm run plugin:pack:openclaw
```

This prepares `dist/plugins/agentmemory-<version>.tgz` with plugin metadata, license and all 18 skills including their supporting files. Root `npm pack` also prepares these resources automatically. These commands create local artifacts and do not publish them.

The native release gate accepts an installed AgentMemory package and real host binaries:

```bash
node scripts/release-gate/openclaw.mjs \
  --package-root /path/to/node_modules/@agentmemory/agentmemory \
  --node /path/to/node \
  --openclaw-cli /path/to/openclaw/openclaw.mjs \
  --engine /path/to/iii \
  --out /tmp/agentmemory-openclaw-gate
```

Repeat `--openclaw-cli` to exercise additional hosts. The deterministic gate inspects model and backend traffic. `scripts/release-gate/openclaw-live.mjs` exercises real model conversations with separate profiles and a backend restart; see `docs/native-integration-tests.md` for its required isolated runtime inputs.
