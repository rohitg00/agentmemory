# Bounded graph indexes and legacy migration

Graph retrieval uses generation-scoped indexes maintained with canonical graph writes. Startup, graph search and graph-index status do not list legacy node, edge or history scopes. Any uninitialized store without an index, including a fresh installation, reports `needs-migration`; keyword search, vector search and capture remain available. Missing metadata cannot prove a store is empty without a scan, so the initialization command below is explicit for both fresh and existing stores.

Inspect the selected server without starting it or modifying graph data:

```sh
agentmemory graph-index status --json
```

To build indexes for existing graph data, schedule a maintenance window and explicitly authorize discovery:

```sh
agentmemory graph-index migrate --allow-legacy-scan --json
```

**Initial discovery is not bounded.** The pinned engine cannot paginate its state listings. Migration reads each complete legacy node, edge and history scope once, including full record values. Large stores can consume substantial memory and delay other requests during those reads. An HTTP timeout does not cancel an engine allocation already in progress. No ordinary search, status request or startup silently authorizes this scan.

The command returns a job ID after saving its intent. It runs in the background in an isolated index build within the current graph generation; canonical records are preserved. Capture, imports, mesh updates, temporal changes and snapshot restores maintain that build while migration runs. Status reports discovered and processed totals, readiness and partial coverage.

Discovery writes an ID manifest with at most 128 entries and 32 KiB per page, then seals it. The build rereads each current canonical record under the graph writer lock before updating its index, and saves progress after the index write. Replaying an interrupted cursor is idempotent. Writes made after discovery are also indexed, and records removed during migration are not resurrected.

After a restart, a sealed manifest resumes without listing a legacy scope or reading the old snapshot. If a pending legacy graph transaction needs snapshot recovery, the job pauses until you run an explicit resume. If that transaction has no recoverable journal, start a new `migrate --allow-legacy-scan` build. To resume immediately:

```sh
agentmemory graph-index resume --json
```

If discovery did not finish, startup does not resume it. After an unclean shutdown the saved state can still say `discovering`; the status action explains how to continue. Repeating discovery needs fresh, explicit consent:

```sh
agentmemory graph-index resume --allow-legacy-scan --json
```

A sealed build with a missing control cannot resume; it requires a new explicit migration so orphaned journals are never reused. A corrupt derived index control can be replaced by a new explicit `migrate --allow-legacy-scan` build. Storage failures do not authorize replacement. Missing or corrupt manifest pages stop the build before publication. Restore the saved manifest before resuming. A paused index caused by an unsupported canonical ID requires repairing the source record and starting `migrate --allow-legacy-scan` again. Graph reset or replacement supersedes an older migration; its late writes stay in the old generation. Reset deliberately clears the logical graph and is not a migration shortcut.

Progress and recovery journals use the configured state backend. An acknowledged state write is not a filesystem flush guarantee: the engine's persistence window still applies. Crash recovery tests wait for the sealed manifest to reach disk before terminating the worker and engine. They do not establish power-loss atomicity across separate state scopes.

Oversized source fields remain in canonical storage. Bounded projections record partial coverage when they cannot represent a field fully, and status exposes the affected record count. A ready index with partial coverage does not claim every graph fact is searchable. Search budgets and pagination can also truncate a request; callers should check its graph diagnostics.

Indexes add storage and write overhead. A replacement build isolates previous derived records by build ID; it does not reclaim their disk space. Repeated rebuilds and graph generations can therefore accumulate retained data. Bounded records and reads do not imply bounded total storage.

## Index data scopes and the 1 GiB save limit

The file-backed state worker saves each scope as one file and cannot save a scope larger than 1 GiB. A scope past that size stays in memory, but its file stops changing, and the worker retries the failed save on every save interval.

Indexes built by 0.9.34 or later store their data in 64 shard scopes named `mem:graph:retrieval-data:shard:00` to `mem:graph:retrieval-data:shard:3f`, so one save rewrites only the shards that changed. Indexes built by earlier releases keep all data in the single `mem:graph:retrieval-data` scope and continue to work there. One reported graph of about 68,000 nodes and 133,000 edges filled that scope.

`GET /agentmemory/status` and the viewer Health page report `graph-index-scope-limit` when the single data file passes 512 MiB, and report it as an error near 1 GiB. The `agentmemory status` command does not show this warning. `agentmemory graph-index status --json` shows the file size as `singleScopeBytes`. The check needs the file backend and a readable data directory. To move an older index to shard scopes, run this during a maintenance window:

```sh
agentmemory graph-index migrate --allow-legacy-scan --json
```

For an index built by an earlier release this starts a new build even when the index is ready. Graph retrieval is unavailable until the build finishes. `graph-index resume` and startup continue an existing build in its original layout and do not convert it.

The rebuild does not remove the old data file. After the new index is ready, stop AgentMemory and delete `mem%3Agraph%3Aretrieval-data.bin` from the `state_store.db` directory to reclaim its disk space and memory. After a graph reset the file name also ends with `%3Ageneration%3A` and the generation ID. Do not delete files whose names contain `%3Ashard%3A`. An older AgentMemory release rejects a shard-layout index and asks for a new migration.

## Index size and memory use

The file-backed state worker keeps every scope in memory as parsed data, so the index costs memory as well as disk. One report measured about 2.6 times the on-disk size in the worker. Check free memory before you migrate a large graph.

Indexes built by 0.9.34 store one linked entry for every posting, about 460 bytes each. One reported graph of about 150,000 nodes and 225,000 edges produced 13.6 million postings: 6.3 GB of index data on disk and a state worker footprint of about 23 GB.

Indexes built by later releases use a compact layout. A posting list of up to 16 records is stored inside its root, and digests are 22 characters instead of 64. On a synthetic graph where each record cites 32 observations, the index went from 20.2 KB to 6.7 KB per graph record. Lists longer than 16 records, mainly the per-character lists used for partial name search, still use linked entries.

`agentmemory graph-index status --json` shows the layout as `schema`: `3` for the 0.9.34 layout and `4` for the compact one. A `schema` 3 index keeps working and is maintained in its own layout. `graph-index migrate` does not convert a ready `schema` 3 index, because a new build in the same shard scopes would leave the old data in place. To convert it on the file backend, during a maintenance window:

1. Stop AgentMemory.
2. In the `state_store.db` directory, delete or move away every file whose name starts with `mem%3Agraph%3Aretrieval-data` or `mem%3Agraph%3Aretrieval-control`.
3. Start AgentMemory. `graph-index status` now reports `needs-migration`. Keyword search, vector search and capture keep working.
4. Run `agentmemory graph-index migrate --allow-legacy-scan --json`.

Canonical graph records are in other files and are not affected. To stop using the graph index instead, do steps 1 to 3 and skip step 4. Graph retrieval then reports `needs-migration` and the index uses no memory.

The CLI honors `AGENTMEMORY_URL`, local `--port` and `--instance` selection, and the existing credential resolution. Named instances sharing a home directory share its saved API credential by default. To use separate credentials, set a different `AGENTMEMORY_SECRET` for each instance and its clients, or use separate home directories. Equivalent authenticated endpoints are `GET /agentmemory/graph/index`, `POST /agentmemory/graph/index/migrate`, and `POST /agentmemory/graph/index/resume`. Mutation bodies accept only the boolean `allowLegacyScan` flag. Repeated start requests join the running job. Use one AgentMemory graph worker per state store; the writer lock coordinates operations within that worker.

The local packaged gate runs the installed CLI against the pinned native engine. It checks separate data directories for named instances sharing a home with explicit separate credentials, and generated credentials across separate homes:

```sh
npm run test:graph-index:packaged -- --tarball /path/to/agentmemory.tgz --engine /path/to/iii
```

It starts with 100 nodes and 300 edges. Use `--nodes 1000` for a larger run after checking the smaller run's timing and graph scope file sizes. `--dependencies /path/to/node_modules` explicitly reuses cached dependencies without modifying the archive or installed CLI. The report distinguishes that mode from a fresh dependency installation. It records native migration throughput, disk sizes, bounded read latency and wire requests, and tests sealed crash recovery, writer reconciliation, credential isolation and restart recall using synthetic memories with model calls disabled.
