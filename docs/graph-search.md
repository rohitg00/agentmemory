# Graph search limits and freshness

Hybrid search uses maintained, generation-scoped graph indexes, not full graph scans. Entity search, vector-result expansion and query reformulations share a request-scoped reader with bounded point reads, decoded bytes, concurrency and traversal work. Setting `AGENTMEMORY_GRAPH_WEIGHT=0` skips graph enrichment.

Normal recall and smart search can use graph evidence when embeddings are disabled or the vector index is empty. Graph-only observation hits resolve their owning session through the keyword index, preserving record loading and project, agent and layer filters.

A new request reads the active generation and index revision. If a write is pending or the generation, build or revision changes during the request, graph evidence from that view is discarded. This is not a transactional snapshot.

Graph and temporal lookups can return partial results when their budgets or projection limits are reached. See [graph enrichment budgets](reliability/graph-search-budget.md) for timeout and partial-result behavior and [legacy migration](reliability/graph-index-migration.md) to build indexes for existing graphs. Full legacy scans are explicit maintenance operations, not part of normal search.

The scale benchmark uses an in-memory state mock, deterministic embeddings and no graph stream. Its timings measure local retrieval work, not the latency of a REST request with an embedding service and engine transport.
