# Bounded graph indexes and legacy migration

Graph retrieval uses generation-scoped indexes maintained with canonical graph writes. Graph search and graph-index status do not list legacy node, edge or history scopes. Startup lists them only to rebuild an index in an older layout; see [Index size and memory use](#index-size-and-memory-use). Any uninitialized store without an index, including a fresh installation, reports `needs-migration`; keyword search, vector search and capture remain available. Missing metadata cannot prove a store is empty without a scan, so the initialization command below is explicit for both fresh and existing stores.

Inspect the selected server without starting it or modifying graph data:

```sh
agentmemory graph-index status --json
```

To build indexes for existing graph data, schedule a maintenance window and explicitly authorize discovery:

```sh
agentmemory graph-index migrate --allow-legacy-scan --json
```

**Initial discovery is not bounded.** The pinned engine cannot paginate its state listings. Migration reads each complete legacy node, edge and history scope once, including full record values. Large stores can consume substantial memory and delay other requests during those reads. An HTTP timeout does not cancel an engine allocation already in progress. No ordinary search or status request authorizes this scan. Startup runs it in one case: when an index that was already built uses an older layout, startup rebuilds it in the current layout, and that rebuild discovers the graph IDs this way. If that discovery is interrupted, the next start runs it again from the beginning.

The command returns a job ID after saving its intent. It runs in the background in an isolated index build within the current graph generation; canonical records are preserved. Capture, imports, mesh updates, temporal changes and snapshot restores maintain that build while migration runs. Status reports discovered and processed totals, readiness and partial coverage.

Discovery writes an ID manifest with at most 128 entries and 32 KiB per page, then seals it. The build rereads each current canonical record under the graph writer lock before updating its index, and saves progress after the index write. Replaying an interrupted cursor is idempotent. Writes made after discovery are also indexed, and records removed during migration are not resurrected.

After a restart, a sealed manifest resumes without listing a legacy scope or reading the old snapshot. Startup also finishes an index write that a restart interrupted on a ready index, so graph retrieval does not wait for the next graph write. If a pending legacy graph transaction needs snapshot recovery, the job pauses until you run an explicit resume. If that transaction has no recoverable journal, start a new `migrate --allow-legacy-scan` build. To resume immediately:

```sh
agentmemory graph-index resume --json
```

If discovery did not finish, startup does not resume it, unless the job is the automatic layout upgrade described under [Index size and memory use](#index-size-and-memory-use). After an unclean shutdown the saved state can still say `discovering`; the status action explains how to continue. Repeating discovery needs fresh, explicit consent:

```sh
agentmemory graph-index resume --allow-legacy-scan --json
```

A sealed build with a missing control cannot resume; it requires a new explicit migration so orphaned journals are never reused. A corrupt derived index control can be replaced by a new explicit `migrate --allow-legacy-scan` build. Storage failures do not authorize replacement. Missing or corrupt manifest pages stop the build before publication. Restore the saved manifest before resuming. A paused index caused by an unsupported canonical ID requires repairing the source record and starting `migrate --allow-legacy-scan` again. Graph reset or replacement supersedes an older migration; its late writes stay in the old generation. Reset deliberately clears the logical graph and is not a migration shortcut.

If a Graphify import fails after an abrupt stop, check `agentmemory graph-index status --json`. A message such as `Missing graph posting head` means the index is inconsistent. Back up the store before maintenance. If status recommends `agentmemory graph-index resume`, try it once and recheck status. If recovery finds a damaged index and calls for a new build, run `agentmemory graph-index migrate --allow-legacy-scan` and wait for `ready`. Then import the same file again. A rebuilt index invalidates the saved cursor, so the importer checks the existing records again. An import failure alone never authorizes a full scan.

Progress and recovery journals use the configured state backend. An acknowledged state write is not a filesystem flush guarantee: the engine's persistence window still applies. Crash recovery tests wait for the sealed manifest to reach disk before terminating the worker and engine. They do not establish power-loss atomicity across separate state scopes.

Oversized source fields remain in canonical storage. Bounded projections record partial coverage when they cannot represent a field fully, and status exposes the affected record count. A ready index with partial coverage does not claim every graph fact is searchable. Search budgets and pagination can also truncate a request; callers should check its graph diagnostics.

## Find incomplete records

When a ready schema 5 index reports partial coverage, inspect it without rebuilding or changing the graph.

Use the same daemon and credentials as `graph-index status` from the first page onward. Repeat any `--port`, `--instance` and `--data-dir` options and keep the same environment for both commands below. If you set `AGENTMEMORY_URL` or `AGENTMEMORY_DATA_DIR` for a single command, repeat that setting on every page. The data directory can determine which credential the CLI uses.

```sh
agentmemory graph-index incomplete --limit 100 --json
agentmemory graph-index incomplete --cursor "$nextCursor" --json
```

The authenticated HTTP equivalent is `GET /agentmemory/graph/index/incomplete` with optional `limit` and `cursor` query parameters. The limit bounds the number of inventory entries examined per page (1 to 100, default 100). Follow `nextCursor` until it is null, including after an empty page. The cursor belongs to one graph generation, build and revision. A changed index or pending recovery returns HTTP 409. Wait for writes to finish and start over.

Every successful page, even an empty one, reads the full stored graph snapshot twice to check for pending recovery before and after inspection. These reads include any cached graph records and fall outside the page reader's 8 MiB budget. If either read fails, the server returns HTTP 503 with `storage-unavailable` and no continuation. Check the state store. A smaller limit cannot reduce these snapshot reads. For HTTP 503 with `read-budget-exceeded`, retry the same cursor with a smaller limit. If a single entry still exceeds the budget, inspect the original export.

Each result gives the record kind (`node`, `edge` or `history`), ID and reason codes. The command skips full scope listings and reads canonical values only for affected entries. It omits names, properties, aliases, context and source IDs from the response. Treat the record IDs themselves as private. Compare the number of results across all pages with `incompleteRecords`. A malformed record with no index projection can contribute to that count without joining an inventory. If the counts differ, check the original export before attempting repairs.

| Reason | What to inspect |
| --- | --- |
| `source-count`, `source-id` | More than 128 distinct sources, more than 512 input entries, or missing or invalid IDs. Check for duplicates first. Trimming provenance permanently removes older references. |
| `name`, `aliases`, `properties` | A missing or oversized name, over 16 aliases, long values, over 32 properties, long keys or unsupported property types. Shorten descriptive values at the source if appropriate. |
| `context`, `metadata`, `weight` | Unsupported context fields, long text or invalid metadata. Check the importer and original edge. |
| `record-bytes`, `postings` | The projected record or its search terms exceeded the index budget. Reduce unnecessary text or aliases. |
| `canonical-mismatch`, `invalid-record`, `endpoint` | The current canonical value is absent, inconsistent or invalid. Check for concurrent edits and verify the source data. |

Partial coverage can be acceptable. Keep a backup before changing data. Rebuilding unchanged records cannot remove a size limit. Source compaction cannot repair a long name, oversized property or missing endpoint.

## Graph overview and pagination

`POST /agentmemory/graph/query` with `{"limit":500}` returns a preview. When the current snapshot has a complete ranking that agrees with the active index, `fromSnapshot: true` identifies the most connected nodes. Without a usable ranking, the default query uses inventory order. The viewer requests `overview: true` for a standalone preview, allowing a bounded sample of connected endpoints when the ranking is unavailable.

Only edges with both endpoints in the response are drawn. A node's `degrees` entry includes live relations outside the preview. A missing entry means the global count could not be confirmed. It does not imply zero links.

On an unchanged graph, unfiltered pages start with up to 500 ranked nodes and continue in inventory order, skipping those already ranked. Omitting `offset` is equivalent to zero. For inventory order throughout, set `overview: false` on every page. Search, node type filters and neighborhood traversal always use the index.

## Index maintenance

Indexes add storage and write overhead. A replacement build isolates previous derived records by build ID. Before it discovers or indexes anything, it removes the build it replaces one record at a time: it walks the old build's node, edge and history inventory lists and deletes each record with its posting entries. Records that no inventory list reaches, such as stale nodes, are deleted later: while the build indexes each manifest ID, it also deletes that ID's old record if one is left. The walk never lists an index data scope, so each request stays far below the engine frame limit, and the old data shrinks before the migration indexes any record. Graph writes made while it runs are still indexed into the new build at once, so the new build can grow a little during the removal. A 0.9.34 or earlier index (`schema` 2 or 3) also kept empty posting roots that no record points to any more, and an explicit migration may replace a build whose half-done write could not be finished. For those builds, after the walk, the removal lists the keys of each of that build's data scopes once and deletes the old build's leftovers. At that point the scopes hold only those leftovers and the few keys that live graph writes have already added to the new build. If a listing fails, for example because it exceeds the frame limit, the leftovers in that scope stay, and `graph-index status` says how many scopes it could not list. The removal saves its progress with the job and resumes after a restart. Old graph generations are not removed. Bounded records and reads do not imply bounded total storage.

## Index data scopes and the 1 GiB save limit

The file-backed state worker saves each scope as one file and cannot save a scope larger than 1 GiB. A scope past that size stays in memory, but its file stops changing, and the worker retries the failed save on every save interval.

Indexes built by 0.9.34 or later store their data in 64 shard scopes named `mem:graph:retrieval-data:shard:00` to `mem:graph:retrieval-data:shard:3f`, so one save rewrites only the shards that changed. Indexes built by earlier releases keep all data in the single `mem:graph:retrieval-data` scope and continue to work there. One reported graph of about 68,000 nodes and 133,000 edges filled that scope.

`GET /agentmemory/status` and the viewer Health page report `graph-index-scope-limit` when the single data file passes 512 MiB, and report it as an error near 1 GiB. The `agentmemory status` command does not show this warning. `agentmemory graph-index status --json` shows the file size as `singleScopeBytes`. The check needs the file backend and a readable data directory.

AgentMemory moves an older index to the current layout by itself; see the next section. When its cleanup completes, the upgrade empties the single data scope, so its file shrinks to a few bytes at the next save. If `graph-index status` reports a scope it could not list, leftovers stay in that file. An older AgentMemory release rejects a shard-layout index and asks for a new migration.

## Index size and memory use

The file-backed state worker keeps every scope in memory as parsed data, so the index costs memory as well as disk. One report measured about 2.6 times the on-disk size in the worker. Check free memory before you migrate a large graph.

Indexes built by 0.9.34 store one linked entry for every posting, about 460 bytes each. One reported graph of about 150,000 nodes and 225,000 edges produced 13.6 million postings: 6.3 GB of index data on disk and a state worker footprint of about 23 GB.

Indexes built by 0.9.35 and later use a compact layout (`schema` 5):

- A posting list of up to 32 records (up to 4 KiB) is stored inside its root. Only longer lists write linked entries.
- Digests are 22 characters instead of 64.
- A record stores its projected row only. Its posting digests are derived from that row when they are needed, instead of being stored with it.
- Keys start with a 10-character build tag instead of the 36-character build ID.

On a synthetic graph of 1,500 nodes and 2,250 edges where each record cites 32 observations, the index takes 2.6 KB per graph record, against 19.1 KB in the 0.9.34 layout. Lists longer than 32 records, mainly the per-character lists used for partial name search, still use linked entries.

`agentmemory graph-index status --json` shows the layout as `schema`: `2` for a single-scope index, `3` for the 0.9.34 layout, `4` for an interim layout that only development builds wrote, and `5` for the current one. At startup, AgentMemory rebuilds a `schema` 2, 3 or 4 index that is ready or building in the current layout, without a command. `agentmemory graph-index migrate --allow-legacy-scan` starts the same rebuild at once. The rebuild:

1. finishes any index write that the old build left half done, so all of its entries can be found, then replaces the index control. At startup, a write that cannot be finished stops the upgrade until the next start. An explicit `migrate --allow-legacy-scan` goes on and removes that build's leftovers by listing its data scopes instead. Graph retrieval reports the build as in progress and is unavailable until it finishes. Keyword search, vector search and capture keep working, and canonical graph records are not touched;
2. removes the old index data as described above, so disk use and state worker memory go down before the migration indexes any record (graph writes made meanwhile still go into the new build);
3. discovers the canonical graph IDs and builds the new index. When it is ready, it runs again any `cascade-update` that was deferred because the index was unavailable, so graph facts of memories superseded during the rebuild are marked stale. Startup runs deferred cascades again too whenever the index is ready, so a replay that fails or is cut short is retried at the next start. This includes cascades deferred by earlier releases, which are matched to their memory by ID.

Each step saves its progress. If AgentMemory stops during the rebuild, the next start continues it. A paused index, or one with an unrecovered graph transaction, is not rebuilt automatically; it still needs `graph-index migrate --allow-legacy-scan`.

The CLI honors `AGENTMEMORY_URL`, local `--port` and `--instance` selection, and the existing credential resolution. Named instances sharing a home directory share its saved API credential by default. To use separate credentials, set a different `AGENTMEMORY_SECRET` for each instance and its clients, or use separate home directories. Equivalent authenticated endpoints are `GET /agentmemory/graph/index`, `POST /agentmemory/graph/index/migrate`, and `POST /agentmemory/graph/index/resume`. Mutation bodies accept only the boolean `allowLegacyScan` flag. Repeated start requests join the running job. Use one AgentMemory graph worker per state store; the writer lock coordinates operations within that worker.

The local packaged gate runs the installed CLI against the pinned native engine. It checks separate data directories for named instances sharing a home with explicit separate credentials, and generated credentials across separate homes:

```sh
npm run test:graph-index:packaged -- --tarball /path/to/agentmemory.tgz --engine /path/to/iii
```

It starts with 100 nodes and 300 edges. Use `--nodes 1000` for a larger run after checking the smaller run's timing and graph scope file sizes. `--dependencies /path/to/node_modules` explicitly reuses cached dependencies without modifying the archive or installed CLI. The report distinguishes that mode from a fresh dependency installation. It records native migration throughput, disk sizes, bounded read latency and wire requests, and tests sealed crash recovery, writer reconciliation, credential isolation and restart recall using synthetic memories with model calls disabled.
