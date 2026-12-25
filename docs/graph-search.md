# Graph search limits and freshness

Hybrid search uses maintained, generation-scoped graph indexes, not full graph scans. Entity search, vector-result expansion and query reformulations share a request-scoped reader with bounded point reads, decoded bytes, concurrency and traversal work. Setting `AGENTMEMORY_GRAPH_WEIGHT=0` skips graph enrichment.

With this fork's external backends enabled, keyword candidates come from Tantivy (`AGENTMEMORY_LEXICAL_BACKEND=tantivy`), vectors from Qdrant (`AGENTMEMORY_VECTOR_BACKEND=qdrant`), graph nodes and edges from Neo4j (`AGENTMEMORY_GRAPH_BACKEND=neo4j`), and stored records from PostgreSQL (`AGENTMEMORY_METADATA_BACKEND=postgres`). The bounded reader, generation and index revision checks, and enrichment timer described here and in [graph enrichment budgets](reliability/graph-search-budget.md) still apply. Set `AGENTMEMORY_QUERY_EMBEDDING_CACHE=true` to cache query embeddings for five minutes (up to 256 entries) and avoid a roughly 400 ms remote Gemini embedding call on repeated queries; it is off by default to preserve upstream behavior.

Normal recall and smart search can use graph evidence when embeddings are disabled or the vector index is empty. Graph-only observation hits resolve their owning session through the keyword index, preserving record loading and project, agent and layer filters.

A new request reads the active generation and index revision. If a write is pending or the generation, build or revision changes during the request, graph evidence from that view is discarded. This is not a transactional snapshot.

Graph and temporal lookups can return partial results when their budgets or projection limits are reached. See [graph enrichment budgets](reliability/graph-search-budget.md) for timeout and partial-result behavior and [legacy migration](reliability/graph-index-migration.md) to build indexes for existing graphs, using `POST /agentmemory/graph/index/migrate` with `{"allowLegacyScan": true}`. Full legacy scans are explicit maintenance operations, not part of normal search. `Neo4jGraphKVBackend.scanPage` lets the migration page key discovery over Neo4j graph scopes.

The upstream scale benchmark uses an in-memory state mock, deterministic embeddings and no graph stream. Its timings measure local retrieval work, not the latency of a REST request with an embedding service and engine transport, and not this fork's external backend setup. See [README.md](../README.md) for this fork's measured search latency and recall tradeoffs.
