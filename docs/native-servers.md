# Run AgentMemory in Rust or Blood

The default Node.js server includes automatic setup. Rust and Blood are experimental alternatives. Either binary serves REST and MCP through iii without running the Node.js worker. The build tools, CLI, stdio bridge and capture hooks still use Node.js.

Both native servers support personal memory, sessions and [workspaces](../native/servers/README.md#workspaces). They have **partial feature parity**. [Capture](../native/servers/README.md#capture-and-replay) defaults to metadata only. In shared mode, timers run in the background. Pattern and threshold sentinels require an explicit check. See [What works](../native/servers/README.md#what-works) before switching.

This guide uses local keyword search. For [GPU embeddings on Linux](../native/servers/README.md#gpu-embeddings-on-linux), add the CUDA encoder to the same namespace. Ranking still runs on the CPU.

## Workspace limits

Native `workspace_search` ranks passages with BM25 and expands linked passages by default. Set `groupBy: "session"` to combine passage and session rankings. For `ranking: "hybrid"`, register a trusted [workspace embedding worker](../native/servers/README.md#workspaces) in the same iii namespace. Each hybrid search recomputes embeddings for its candidates. The personal CUDA encoder serves a separate function.

[Migration](../native/servers/README.md#migrate-a-stopped-backup) preserves workspace records, scheduled jobs, access and decay timestamps, and four eviction limits. Provision [`workspaces.json`](../native/servers/README.md#workspaces) separately and keep the original project, team and principal IDs to reach the same data. Review [graph maintenance and retention](../native/servers/README.md#graph-maintenance-and-retention) before running an eviction or reset.

## Build one server

Use Linux or macOS with Node.js 20+, npm and [iii](https://github.com/iii-hq/iii/releases) on your path. In a [source checkout](https://github.com/rohitg00/agentmemory), run these commands from the repository root. Check that the two version lines match. The first build and iii startup download dependencies.

```sh
node -p "require('./package.json').dependencies['iii-sdk']"
iii --version
npm install --legacy-peer-deps
npm run build
```

For **Rust**, install [Rust with Cargo](https://rustup.rs/) and build the server.

```sh
cargo build --locked --release --manifest-path native/servers/rust/Cargo.toml
```

For **Blood**, fetch dependencies and build with [Blood 0.0.23](https://github.com/anomalyco/blood/releases/tag/v0.0.23).

```sh
(cd native/servers/blood && blood pkg fetch && blood build --release -o worker)
```

## Start a private server

For existing data, follow [migration](../native/servers/README.md#migrate-a-stopped-backup) first. For a fresh instance, run this once in terminal 1. It creates a private directory outside the checkout.

```sh
node native/servers/compose.mjs "$HOME/.agentmemory-native-test"
```

Keep the printed `namespace`, `engine` and `restPort`. Replace the uppercase placeholders below with those values. Keep all listeners on loopback.

In **terminal 1**, start iii and leave it running.

```sh
iii compose --namespace "NAMESPACE" --up --file "$HOME/.agentmemory-native-test/worker-compose.yaml"
```

In **terminal 2**, load a new, strong `AGENTMEMORY_SECRET` from your secret manager. This grants access to all personal projects by default. Set the worker's environment in the same shell.

```sh
export III_NAMESPACE="NAMESPACE"
export III_ENGINE_URL="ENGINE"
export AGENTMEMORY_DATA_DIR="$HOME/.agentmemory-native-test"
```

For the optional [browser viewer](../native/servers/README.md#viewer) in shared mode, run this from the repository root in terminal 2 before starting the worker.

```sh
export AGENTMEMORY_NATIVE_VIEWER_HTML="$PWD/src/viewer/index.html"
```

Run **one** worker from the repository root. Only one writer can use this namespace at a time.

| Server | Start command |
| --- | --- |
| Rust | `native/servers/rust/target/release/agentmemory-server` |
| Blood | `native/servers/blood/worker` |

If you enabled the viewer, open `http://127.0.0.1:REST_PORT/agentmemory/viewer` using the printed `restPort`. Enter the value of `AGENTMEMORY_SECRET` in the unlock prompt. Keep it out of the URL. The viewer uses the same port as REST. Without the HTML file, the authenticated viewer shows counts only.

## Verify the connection

In **terminal 3**, load the matching `AGENTMEMORY_SECRET` from your secret manager. Set the HTTP origin using `restPort`. The engine URL is private to workers.

```sh
export AGENTMEMORY_URL="http://127.0.0.1:REST_PORT"
export AGENTMEMORY_CREDENTIAL_MODE=explicit
export AGENTMEMORY_FORCE_PROXY=1
node dist/cli.mjs status
```

Check for `Connected` and the intended origin. For a read-only check, stop here. To test persistence, create one random note with a one-day expiry in the `agentmemory-setup` project. Copy the returned `receipt` into the second command. Retries use only `--verify`.

```sh
node dist/cli.mjs connect setup --create-check
node dist/cli.mjs connect setup --verify RECEIPT
```

Both commands should report `"verified":true` and the same `id`. To test after a restart, stop the worker first. Wait at least one `save_interval_ms` from `worker-compose.yaml` for iii to save the database, then stop iii. Repeat the two startup commands with the same configuration and secret. Run `--verify` with the original receipt.

## Connect your agent

Use one personal MCP connection per client.

- **Streamable HTTP**. Use `http://127.0.0.1:REST_PORT/agentmemory/mcp`. Supply the personal secret as a bearer token through the client's secure settings. Like the Node.js worker, the native MCP endpoint accepts POST only. The viewer event stream is separate.
- **Stdio**. Run `node` with the absolute path to `dist/cli.mjs` and the argument `mcp`. Give the client the same environment as terminal 3, including the secret. Forced proxy mode prevents fallback to a separate local store.

Read `agentmemory://status` from the client. If that resource is unavailable, as on the stdio bridge, call `memory_diagnose` with `categories: "facets"`.

If you created the note, call `memory_smart_search` with its `marker` as the query, `project: "agentmemory-setup"` and `targetLayer: "memory"`. Look for the marker and the original `id` as `obsId` in the same hit. A successful CLI check alone verifies only the server.
