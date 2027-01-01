# Independent AgentMemory servers

[Build one server and verify it with your agent](../../docs/native-servers.md)

These experimental Rust and Blood executables serve personal and workspace AgentMemory APIs.
Each registers its own functions and HTTP routes with iii. The bundled TypeScript
worker stays off. The two executables can take turns serving the same native state.

Use a fresh, private namespace with **one writer**. Both workers cache indexes in
memory and store records under `mem:native:`. To bring over personal or workspace records,
[migrate a stopped backup](#migrate-a-stopped-backup) into a new directory.
Keep the engine and HTTP listener on loopback. In the
default shared mode, the personal bearer secret grants access to every personal
project. Project and agent filters narrow queries. Workspace requests use
separate credentials and grants.

## Build and test

From the repository root with the project's Node dependencies installed, use
Rust with Cargo or Blood 0.0.23. The first build and first iii start need network
access to fetch the dependencies and pinned HTTP and state workers.

```sh
npm run build
(cd native/servers/rust && cargo test --locked && cargo build --locked --release)
(cd native/servers/blood && blood pkg fetch && blood test && blood build --release -o worker)
export AGENTMEMORY_GATE_ENGINE="$(command -v iii)"
rust=native/servers/rust/target/release/agentmemory-server
blood=native/servers/blood/worker
node native/servers/check.mjs "$rust" "$blood"
node native/servers/check.mjs "$blood" "$rust"
node native/servers/mcp-client.mjs "$rust" "$blood"
node native/servers/scope.mjs "$rust" "$blood"
node native/servers/reference.mjs "$rust" "$blood"
node native/servers/check-history.mjs "$rust" "$blood"
node native/servers/check-migrate.mjs "$rust" "$blood"
node native/servers/check-workspace-migrate.mjs "$rust" "$blood"
# Requires redis-server and redis-cli on PATH. Uses a disposable local database.
node native/servers/check-redis-migrate.mjs "$rust" "$blood"
```

The harness checks the iii engine version against the repository's pinned SDK.
Each `check.mjs` invocation creates a temporary namespace, makes HTTP requests, switches
to the second executable, then restarts the first. Omit the second executable to
check a single implementation. The harness also restarts iii after its file-backed
state checkpoint, exercises interrupted writes in both directions and performs
authenticated push and pull between two isolated peers. Temporary data is
removed on exit.

The compiled Node hooks and CLI run against the native HTTP listener. Tests
exercise every hook, demo search, imports, doctor, connection setup, status,
MCP, console and maintenance commands. In a temporary home, the CLI refuses
to stop a live server it does not own, clears stale state, confirms removal
with `--keep-data` and declines the upgrade installer. These checks never
terminate an installed daemon or upgrade host software. Hooks and the CLI
still require Node.

`mcp-client.mjs` connects the installed MCP client to each server over HTTP,
checks advertised tool schemas, reads a template, saves and recalls a scoped
memory, then deletes it over REST and confirms it disappeared from recall.

`node native/servers/inventory.mjs` reads OpenAPI, the MCP registries, hook types
and CLI declarations. Each check reports the exercised and unverified entries.
An authentication challenge alone earns no coverage. A successful request tests
the stated scenario. Other arguments or error paths may differ. A missing
entry fails the check. `reference.mjs` compares the built Node worker with
both executables over HTTP and MCP. It checks errors, scopes, recall budgets,
citations, version history, Unicode, lessons, sessions, actions and deletion.
`check-migrate.mjs` creates a disposable Node database, migrates it with each
worker and opens the result with the other. `check-history.mjs` exercises
replay order, observation filters and pending capture receipts after restart.

## Migrate a stopped backup

Stop the Node writers and keep an untouched backup for rollback. For file
storage, copy the entire `state_store.db` directory, including the hidden
`.workspace-recovery` directory. A recovery image can hold a newer deletion
or job lease than the last checkpoint. For [Redis](#redis-backups), use an
isolated restore instead.
The commands run from the checkout with the dependencies and pinned iii
binary above. Either native executable can do the conversion.

```sh
source_db="$HOME/backup/state_store.db"
node native/servers/migrate.mjs "$rust" "$source_db" --dry-run
```

Review the counts first. The dry run imports into a disposable private instance,
restarts the engine and worker, and checks the identifiers and contents of
every transferred row. It leaves the source untouched. Allow temporary space
for a copy of the selected scopes and the rebuilt state.

- The migration preserves personal text memories, their versions and expiry,
  sessions and observations. Abandoned sessions become completed sessions.
  File paths and safe capture directories stay available to file history.
  Raw turns, tool inputs and outputs, and image data stay behind.
  Uncompressed observations and conversations retain metadata only.
  `metadataOnly` counts observations without a transferred narrative.
  Already expired memories are skipped and counted under `expired`.
- Compatible manual lessons, deletion markers, commit links and facets move
  with their owners. Check `skipped` for incompatible or dangling entries.
  Conflicting observation ownership stops migration.
- `workspaceRecords` includes private and team workspace notes and deletion
  markers. Message timestamps must be integer Unix milliseconds in the
  range `-9223372036854` to `9223372036854`. Conversion stops if a timestamp
  cannot be represented in both workers.
- `workspaceJobs` includes scheduled jobs, leases, checkpoints and
  terminal states. Workers can retry existing events. Active lease receipts
  are stored as hashes. The client must keep the original receipt.
- `otherSourceScopes` counts unselected state groups. Legacy team shares,
  actions, slots, summaries, graph data, credentials, audit history, queues
  and old indexes stay behind. Older single-file stores are unsupported.

To keep the verified result, choose a directory that does not exist.

```sh
node native/servers/migrate.mjs "$rust" "$source_db" --apply "$HOME/.agentmemory-native-test"
```

The command refuses an existing destination and creates the launch configuration
last. Use the printed instance settings in the two shells below. Skip the
empty-instance command. Check a known record and its project and agent filters
before directing clients to the new server. To roll back, stop the native
instance and restart the original server. Writes made after cutover remain
in the native directory.

For workspace data, provision a new [workspace policy](#workspaces) before
testing. Use the same principal IDs, team IDs and project names. The database
stores hashed scopes and cannot reconstruct grants or tokens. Keep the
`mem:native:workspace:migrated` marker with the converted database. Never mix
it with an existing native store.

### Redis backups

Restore the Node Redis backup into a dedicated Redis instance on loopback.
Keep Redis running and all writers stopped. Load `AGENTMEMORY_REDIS_URL`
from your secret manager, using a `redis://` URL with the correct database
number in its path. Use read-only access to the `state:*` keys. The
[test fixture](check-redis-migrate.mjs) shows the reader ACL. Remote hosts,
`rediss://`, query parameters and fragments are unsupported.

```sh
node native/servers/migrate.mjs "$blood" --redis --dry-run
# After checking the counts, choose a new destination.
node native/servers/migrate.mjs "$blood" --redis --apply "$HOME/.agentmemory-native-test"
unset AGENTMEMORY_REDIS_URL
```

The command reads selected scopes twice, checks the staged copy after
restart and runs the same conversion as a file backup. Allow space for both
copies. The new native instance uses files. It does not sync with Redis.

## Run a private instance

Generate an isolated configuration once. The command refuses an existing directory
and prints the filename, namespace, engine URL and HTTP port. Use a directory
outside the checkout. Protect the generated database as private data.

```sh
node native/servers/compose.mjs "$HOME/.agentmemory-native-test"
```

Set `III_NAMESPACE` and `III_ENGINE_URL` to the printed namespace and engine URL
in both shells. In the first shell, start iii 0.25.1.

```sh
iii compose --namespace "$III_NAMESPACE" --up --file "$HOME/.agentmemory-native-test/worker-compose.yaml"
```

In the second shell, supply a strong, unique `AGENTMEMORY_SECRET` from your
secret manager. Set the data directory so the worker reads only this
instance's workspace policy. Run either `"$rust"` or `"$blood"`.

```sh
export AGENTMEMORY_DATA_DIR="$HOME/.agentmemory-native-test"
"$rust"
```

Once configured, only iii and the chosen executable run. Check the printed HTTP
port at `GET /agentmemory/livez`. Other requests require a bearer token.

### Pin a personal worker to one agent

Set `AGENTMEMORY_AGENT_SCOPE=isolated` and a nonempty `AGENT_ID` when
starting the worker. It rejects wildcard or conflicting identities and
advertises a reduced set of personal tools and resources. Global operations
are unavailable. Ranking statistics can still reflect other records in the
namespace. Use separate private namespaces and credentials for separate
trust boundaries. `scope.mjs` checks visibility when the owner changes
between cold restarts.

## GPU embeddings on Linux

Follow the [MiniLM setup](../vector/README.md) to prepare the model and Python
environment on the GPU host. Use the private engine URL and namespace printed
by `compose.mjs` for the encoder. Set `EMBEDDING_PROVIDER=cuda` on the server.

In Rust and Blood the first search embeds eligible records and caches
their vectors until deletion or restart. A cold scope can take longer
to search. A two-second timeout or encoder failure leaves keyword search
available. Check `index.cudaEmbeddedRows` and `index.vectorDocuments`
in the authenticated status response. Native ranking runs on the CPU.

To test both native binaries from a source checkout, keep the exported
Python and model paths and use the build variables above. The harness
starts its own encoder, tests semantic recall across restarts, then
stops the encoder and checks keyword fallback.

```sh
node native/servers/check-cuda.mjs "$rust" "$blood"
```

To test the bundled Node worker from the same checkout, run the following
after `npm run build`. This separate check embeds 1,025 records, verifies
that the GPU scores them and disconnects the encoder to test fallback.
It then writes a record offline, restarts the daemon and checks that
backfill resumes when the encoder reconnects.

```sh
npm run build:vector -- cuda
node native/servers/check-node-cuda.mjs
```

## What works

- Save, list, retrieve, search, expand and delete memories. Search uses keywords
  and optional GPU embeddings. Recall defaults to full results. Full, compact
  and narrative formats accept `token_budget`. Evidence returns complete quotes
  with UTF-16 offsets and a byte budget. Smart search rejects an explicit budget.
  History includes superseded versions. Use `latest=true` to list current ones.
- Start and end sessions, link commits and recover sessions by SHA. Capture tool
  names and file paths for completed or failed tool calls. The native capture
  path intentionally omits prompts and tool responses.
- Locate observations, retrieve timelines and file history, inspect project
  profiles and find repeated file changes and failures. Pattern review uses
  repeated tool failures and source IDs. It cannot infer corrections from
  discarded prompts. Compact all-layer smart searches include up to ten
  lesson previews by default. Set `includeLessons: false` to skip them.
  Agent and session filters always exclude lessons.
- Save, search, list, retrieve, strengthen and soft-delete manual lessons. A
  retry with known evidence must not reinforce or resurrect a deleted lesson.
  Atomic lesson replacement is unsupported.
- Coordinate actions with dependencies, frontier selection, leases and
  checkpoint decisions. Draft a plan as a sketch before promoting its actions.
  Sentinels handle approvals, custom events, manual triggers and timers.
  Timers update when checked. There is no background scheduler or webhook listener.
- Read recent activity, query derived graph links, tag records with facets
  and send signals. Request graph sources by kind and ID. Continue with
  the returned cursor while the selected evidence is unchanged. Imported
  structure without source records has no evidence to page through. Set `AGENTMEMORY_SLOTS=true` to enable editable slots.
  Set `TEAM_ID` and `USER_ID` to enable team sharing. Shared copies are independent
  of the original memory, including after its deletion.
- Check enabled options at `GET /config/flags` and totals at `GET /counts`.
  Run read-only diagnostics for facets, sessions or memories. Use
  `POST /verify` with a memory or observation ID to inspect its sources.
- Call MCP tools, prompts and resources over HTTP. Personal and workspace
  MCP accept POST. They return 405 for GET and DELETE. The transport does
  not provide persistent event streams.
- Evolve a memory, follow its version history and recover interrupted edits.
  The migration endpoint supports `infer-memory-projects`. Only distinct
  sessions owned by the same agent can vote for a project.
- Work with routines, workflow summaries, relations and derived graph data.
  Inspect the count viewer, follow up on search and clean up expired records.
  Branch information comes from recorded sessions and commits.
  The viewer exposes snapshots and reconnecting updates.

## Workspaces

Workspace search ranks passages by keyword matches. Personal CUDA embeddings
do not enable workspace hybrid ranking. Hybrid requests return HTTP 503.
Linked expansion and session-level reciprocal rank fusion are unavailable.

Create `workspaces.json` in `AGENTMEMORY_DATA_DIR` (default
`$HOME/.agentmemory`) with owner-only permissions. Use a separate random
bearer token of at least 32 characters for each principal. Store its lowercase
SHA-256 digest in `tokenSha256`. Set each grant's `team` and a list of
permissions from `read`, `write`, `export`, `forget`, `schedule`, `steer`,
`run` and `cancel`. See [the policy fixture](workspace.mjs) for the file
shape. The optional `expiresAt` is in Unix milliseconds.

Use that token for `POST /agentmemory/workspace` or
`POST /agentmemory/workspace/mcp`. Update the policy file atomically to
revoke access. Each worker rechecks authorization before returning results.
Revocation can suppress a response after a mutation has already committed.
Exports require a successful audit. Mutation auditing is best effort.

## Optional features

Configure these on the server before startup. Keep backing files private.

- `AGENTMEMORY_NATIVE_CAPTURE_INBOX=true` journals sanitized hook metadata
  before delivery. The capture and compression retry APIs replay pending
  records. This path does not run an LLM or store prompts for later processing.
- `CONSOLIDATION_ENABLED=true` enables deterministic consolidation.
  Slot reflection needs both `AGENTMEMORY_SLOTS=true` and `AGENTMEMORY_REFLECT=true`.
- `SNAPSHOT_ENABLED=true` enables native search corpus snapshots. Restore
  merges records. Keep an independent backup of the full namespace.
- For replay, set `AGENTMEMORY_REPLAY_FILE` and `AGENTMEMORY_REPLAY_SHA256`
  to one local JSONL file and its digest. For file integrations, set
  `AGENTMEMORY_NATIVE_FILES` to an operator-owned directory and
  `AGENTMEMORY_NATIVE_PROJECT` to its project. Pin `NOTES.md` with
  `AGENTMEMORY_NATIVE_MARKDOWN_SHA256` for compression or `graph.json` with
  `AGENTMEMORY_NATIVE_GRAPH_SHA256` for Graphify import. Compression keeps a
  backup. The Claude bridge creates `MEMORY.md` and Obsidian export writes
  under `vault/`. Open the returned `indexPath`. A changed export creates
  a new index alongside the original `MOC.md`. Existing files stay intact.
  See [the file tests](archive-files.mjs).
- For mesh sync, set `AGENTMEMORY_NATIVE_MESH_PROJECT` and
  `AGENTMEMORY_NATIVE_MESH_ORIGIN` to one project and one trusted HTTPS
  origin. Tests use HTTP on `127.0.0.1` with an explicit port. For outbound
  transfers, run `node native/servers/mesh-exchange.mjs` with those settings,
  `III_ENGINE_URL`, `III_NAMESPACE` and the peer's secret in
  `AGENTMEMORY_NATIVE_MESH_TOKEN` on the adapter only. Sync copies eligible
  memories and actions. Deleting a memory records a local ID digest to
  prevent stale peer imports. Deletion does not remove copies on other peers.
- For image search, set `AGENTMEMORY_IMAGE_EMBEDDINGS=true` and use the
  [CLIP worker](embed_clip.py). Supply a local model in `AGENTMEMORY_CLIP_DIR`
  and set `AGENTMEMORY_III_URL` and `AGENTMEMORY_III_NAMESPACE` to the same
  private engine. Register an image with `python3 native/servers/embed_clip.py
  --register PATH` under the server's user and home directory. Start a second
  invocation for inference. Use `--require-cuda` to prevent CPU fallback.
  See [CLIP setup and verification](CLIP.md).

Use the bundled server for production. These ports require a separate
native namespace. They cover the public route inventory
with specific scenarios. Ranking, passage selection, optional tokenizers,
graph maintenance, retention and diagnostics can differ from the bundled worker.
The native health resource has no historical health log. The optional
scorers in `native/vector` run inside the bundled server.

## Measure Linux worker cost

After `npm run build`, run the following on an idle Linux host in a dedicated
environment. The Node reference must be selected explicitly. No provider
credentials are passed to the workers.

```sh
node native/servers/measure.mjs node-reference "$rust" "$blood"
```

On a shared Linux host, test whether keeping iii and its worker on the same
group of CPUs improves tail latency. Use `taskset -pc $$` and
`lscpu -e=CPU,NODE,CORE` to choose available cores on one NUMA node. Replace
`CPU_LIST` with a list allocated to you. The benchmark applies this setting
only to the server processes and records it as `serverCpus`. Leave the
variable unset to measure the system default.

```sh
AGENTMEMORY_BENCH_SERVER_CPUS="CPU_LIST" node native/servers/measure.mjs --mixed "$rust" "$blood"
```

To use the same placement outside the benchmark, prefix **both** the
`iii compose` command and your chosen worker command with
`taskset -c "CPU_LIST"` in their respective terminals. Test concurrent
traffic before limiting a busy server. The setting lasts only for the
launched processes and their children.

Each worker stores 256 distinct synthetic records. After 50 warmups the client
checks the first hit on 500 serial exact-keyword queries. Latency includes
loopback HTTP. Put `--extended` before the first binary to use 1,024 records
and 2,000 queries. For native workers, `--mixed` writes 4,096 records and
alternates unique terms, 256-way ties and combined queries. It verifies the
five IDs at each tied cutoff. CPU and resident memory come from the application process in
procfs and exclude the separate client, engine and state processes. CPU is
sampled in clock ticks. The final RSS includes file-backed pages such as
executable code. The report also gives anonymous RSS separately. Repeat in
different orders.
The native workers do less work than the production server. This measures a
shared operation and cannot establish retrieval quality or full-service parity.
