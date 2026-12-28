# Native integration tests

Build and install the candidate from the repository root after [installing dependencies](../CONTRIBUTING.md#before-you-open-a-pr). Use fresh output directories and isolated host installations. Keep personal daemons and profiles out of the fixtures. Only the optional [live conversations](#live-model-conversations) require an external model account.

```bash
npm run build
npm run skills:check
npm run docs:check
npm test
candidate="$(mktemp -d)"
version="$(node -p 'require("./package.json").version')"
npm pack --pack-destination "$candidate"
npm pack ./packages/mcp --pack-destination "$candidate"
npm install --prefix "$candidate/runtime" --no-package-lock --legacy-peer-deps \
  "$candidate/agentmemory-agentmemory-$version.tgz" \
  "$candidate/agentmemory-mcp-$version.tgz"
packages="$candidate/runtime/node_modules/@agentmemory"
```

Keep this terminal open for the following commands. Replace the paths to external tools with your local paths. The root tarball includes `integrations/hermes`, `integrations/openclaw` and `plugin/skills`. `npm pack` prepares the bundled OpenClaw skills and supporting files. `npm run plugin:pack:openclaw` creates the standalone plugin archive for native installation. Check for stray Python cache files. Install both tarballs together so the MCP shim resolves the candidate package. The standard release gate can cache the pinned iii engine.

## Skills and HTTP/MCP contracts

Use an installed `skills` CLI supporting the `hermes-agent` and `openclaw` targets. The gate invokes its actual copy installer into separate homes, checks every skill's supporting files, executes the REST skill's quick start with an isolated port, and exercises the installed MCP shim.

```bash
npm run test:skills:packaged -- \
  --package-root "$packages/agentmemory" \
  --mcp-cli "$packages/mcp/bin.mjs" \
  --skills-cli /path/to/skills/bin/cli.mjs \
  --engine /path/to/iii \
  --out "$candidate/skills-gate"
```

The wire checks cover generated-secret authentication, advertised tool arguments, durable save/recall, agent and project filtering, actual deletion counts, and session pagination through REST, daemon MCP and stdio MCP. They compare returned IDs and cursor pages, not just successful exit codes.

Test the workspace connection separately using `node --import tsx eval/runner/workspace-mcp.ts` from a built checkout. It exercises authenticated HTTP and stdio tools with disposable credentials. A successful personal tool call does not verify team permissions.

## Hermes

Use a real Hermes checkout with its Python dependencies installed. Run once for each supported host version:

```bash
python3 test/hermes-native-e2e.py \
  --package "$packages/agentmemory" \
  --host /path/to/hermes-agent \
  --python /path/to/hermes-venv/bin/python \
  --engine /path/to/iii \
  --out "$candidate/hermes-gate"
```

The harness runs the packaged `connect hermes` command with dry-run and repeat-install checks, loads its installed provider through Hermes, invokes native memory tools and lifecycle dispatch, runs its actual CLI against a deterministic model, and verifies full recalled content in model requests and captured records in the daemon. It also checks skills and the optional `--with-mcp` connection, missing and incorrect credentials, rotation and endpoint changes, session switching, compression, replacement and restart. Gateway tests isolate two authors within one session and reject anonymous writes. Use `--python-path` if the host needs an additional isolated dependency directory.

Replacement requires the host's authoritative previous-content notification and the provider's owned ID. Older hosts without that notification must report the limitation and retain the old record. The gate measures this using the native memory tool's actual result rather than inventing metadata.

## OpenClaw

The native gate uses POSIX process groups for cleanup and runs on macOS, Linux, or WSL2. Native Windows is rejected before setup. Use a Node runtime supported by the installed host. Repeat `--openclaw-cli` to exercise multiple versions:

```bash
npm run test:openclaw:packaged -- \
  --package-root "$packages/agentmemory" \
  --node /path/to/node \
  --openclaw-cli /path/to/openclaw/openclaw.mjs \
  --engine /path/to/iii \
  --out "$candidate/openclaw-gate"
```

The gate uses the native connector, config validation, plugin loader, agent runner and model wire. Checks include scoped full-content recall, conversation capture, skills, disabled recall, budget limits, conversation-access denial, authentication failures and recovery, and daemon restart. Native hook unit tests additionally exercise duplicate callbacks, key-only sessions, in-flight capture completion and malformed message content.

## Live model conversations

These opt-in gates make real model requests and consume the connected account's usage. They require an existing compatible Codex OAuth login, a model supported by that account, and the native host's OpenAI provider. Pass the credential file explicitly. The gates copy only the current access credential into isolated profiles, never refresh it, remove their credential copies, and verify that the original credential file is unchanged. Do not run them with a token near expiry.

```bash
python3 test/hermes-live-model.py \
  --package "$packages/agentmemory" \
  --host /path/to/hermes-agent \
  --python /path/to/hermes-venv/bin/python \
  --engine /path/to/iii \
  --codex-auth /path/to/codex/auth.json \
  --model gpt-6-luna \
  --out "$candidate/hermes-live"

node scripts/release-gate/openclaw-live.mjs \
  --package-root "$packages/agentmemory" \
  --node /path/to/node \
  --openclaw-cli /path/to/openclaw/openclaw.mjs \
  --engine /path/to/iii \
  --codex-auth /path/to/codex/auth.json \
  --model openai/gpt-6-luna \
  --out "$candidate/openclaw-live"
```

Both gates generate random synthetic facts, verify automatic capture in the daemon, then ask for the withheld facts in fresh sessions before and after restarting the daemon. Model input and stored observation IDs establish that recall came from AgentMemory rather than prior chat history. The foreign-profile check uses the same OS home, workspace and backend with a different native profile directory. That profile must exclude the captured fact; returning to the original profile must recover it. Foreign project or agent facts must also stay out of recalled context. Hermes additionally exercises the remember skill, native save metadata and returned memory ID. Host responses come from the real provider without response substitution.

Use fresh output directories. Logs contain synthetic conversations and model inputs, so keep them private. Inspect the summary's success, unchanged-package, credential-cleanup and closed-port checks. These gates cover native local conversations; they do not send messages through Telegram, Discord or other channels.

## Interpreting results

Each gate writes a JSON summary and logs to its output directory. Check success flags, unchanged package hashes and process cleanup. The network-free Hermes contracts also run through `test/hermes-plugin.test.ts` during `npm test`.

Deterministic responses verify host discovery, tool dispatch, lifecycle wiring and serialization. They do not measure external model answer quality, chat-channel delivery, backend authorization between untrusted tenants, crash-durable native capture or exhaustive host-version compatibility. A native provider, MCP connection and skill installation are distinct surfaces; each must be tested separately.

Native profile filters apply to automatic native recall/capture. The optional full MCP connection exposes shared backend tools and deliberately does not impose those filters. Test both paths without equating native profile partitioning with an authorization boundary.
