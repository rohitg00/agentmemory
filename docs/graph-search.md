# Graph search limits and freshness

Hybrid search uses maintained, generation-scoped graph indexes, not full graph scans. Entity search, vector-result expansion and query reformulations share a request-scoped reader with bounded point reads, decoded bytes, concurrency and traversal work. Setting `AGENTMEMORY_GRAPH_WEIGHT=0` skips graph enrichment.

Normal recall and smart search can use graph evidence when embeddings are disabled or the vector index is empty. Graph-only observation hits resolve their owning session through the keyword index, preserving record loading and project, agent and layer filters.

A new request reads the active generation and index revision. If a write is pending or the generation, build or revision changes during the request, graph evidence from that view is discarded. This is not a transactional snapshot.

Graph and temporal lookups can return partial results when their budgets or projection limits are reached. See [graph enrichment budgets](reliability/graph-search-budget.md) for timeout and partial-result behavior and [legacy migration](reliability/graph-index-migration.md) to build indexes for existing graphs. Full legacy scans are explicit maintenance operations, not part of normal search.

The scale benchmark uses an in-memory state mock, deterministic embeddings and no graph stream. Its timings measure local retrieval work, not the latency of a REST request with an embedding service and engine transport.

## Refreshing the graph overview

Send an authenticated `POST /agentmemory/graph/snapshot-rebuild` with `{}` to refresh the top 500 nodes, links between them and graph totals. If there is no previous snapshot, send `{"force":true}`. Add `"repairIndexes":true` only to repopulate name, degree and edge lookup keys from live records. This does not migrate the retrieval index.

Run this during a quiet period. Graph writes wait while the rebuild reads node records once and edge records twice in batches of 64. The engine still returns each scope's key list in one response.

If the links between ranked nodes exceed the overview's 4 MiB read budget, the response includes `sampleIncomplete: true` and omits the partial edge sample. The viewer can fall back to the retrieval index only when it is `ready`. Check with `agentmemory graph-index status --json`. If the store needs migration, follow the [legacy migration guide](reliability/graph-index-migration.md).

If an older snapshot already exceeds 4 MiB, the viewer discards it and allows up to 512 KiB of index reads for a partial overview. It does not load the graph tables. Rebuilding restores the ranking only when the new sample fits. If it is still incomplete, the viewer continues to use the indexed overview.

Large Graphify imports use batches of up to 512 records. AgentMemory splits a batch further if its recovery journal would exceed 8 MiB. Completed batches survive a later failure. Run the same import again to resume. A single record that cannot fit in a journal still needs to be reduced.

The importer checks a 90-second budget between records, including name lookups, link checks and endpoint recovery. Slow endpoint lookups shorten the next batch. A write already in progress can run past this budget. If it pauses, the result has `success: false` and `paused: true`. Submit the unchanged file again. The imported counts include the committed prefix. The new record counts cover only this request.

The importer saves one resume position per store. It skips the committed prefix when the file, limits, graph generation, snapshot and retrieval index still match. A change to any of those, or pausing another file, can cause a fresh pass. Each batch checks names and links to avoid duplicates. Finish one import at a time on a quiet store. No background job continues after a pause.
