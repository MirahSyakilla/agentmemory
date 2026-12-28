# Operating this fork

This guide covers backups, compression and consolidation, graph migration, the viewer numbers, and common problems. It assumes the setup from [fork-install.md](fork-install.md).

## Health and status

```bash
SEC=$(grep '^AGENTMEMORY_SECRET=' ~/.agentmemory/.env | cut -d= -f2)
curl -H "Authorization: Bearer $SEC" http://127.0.0.1:3111/agentmemory/health
curl -H "Authorization: Bearer $SEC" http://127.0.0.1:3111/agentmemory/status
```

`health` should report `connected` and a closed circuit breaker with no notes. `status.index` shows the real sizes of the external stores when they are active (Tantivy document count and Qdrant vector count) instead of the in memory index size.

The viewer polls health through SSE. If the host is busy, the header can briefly show `live · health quiet`; the staleness threshold is 5 minutes and API calls abort after 90 seconds so a slow store does not hang the page forever.

## Restarting the worker

Compose mode exits after launching its workers, so start it detached rather than under a process supervisor that expects a foreground process:

```bash
cd /path/to/agentmemory
set -a; source ~/.agentmemory/.env; set +a
pkill -f "[a]gentmemory-3111" 2>/dev/null || true
sleep 3
rm -f ~/.agentmemory/engine-state.json ~/.agentmemory/iii.pid ~/.agentmemory/worker.pid
setsid nohup node dist/cli.mjs --tools all > agentmemory.log 2>&1 < /dev/null &
```

Then poll `/agentmemory/health` until it returns 200. If startup fails, check `agentmemory.log` and `~/.agentmemory/compose-3111.log`. Common causes are a stopped database, a wrong password in `.env`, or stale `engine-state.json` from an unclean shutdown.

## Backups

Your durable state lives in four places, so back up all four:

| Store | What to back up |
| --- | --- |
| PostgreSQL | `pg_dump -U agentmemory -d agentmemory` |
| Qdrant | collection snapshots via `POST /collections/agentmemory_vectors/snapshots` |
| Neo4j | `neo4j-admin database dump neo4j` (requires stopping the database in Community edition) |
| Tantivy and blobs | the `AGENTMEMORY_TANTIVY_PATH` and `AGENTMEMORY_BLOB_ROOT` directories |
| Config | `~/.agentmemory/.env` and the worker config |

A simple local backup script:

```bash
#!/bin/bash
set -euo pipefail
SEC=$(grep '^AGENTMEMORY_SECRET=' ~/.agentmemory/.env | cut -d= -f2)
DEST=~/backups/agentmemory/$(date +%Y%m%d_%H%M%S)
mkdir -p "$DEST"

PGPASSWORD=CHANGE_PG_PASSWORD pg_dump -h 127.0.0.1 -U agentmemory -d agentmemory \
  | zstd -19 -q -o "$DEST/pg.sql.zst"

curl -s -X POST -H "api-key: CHANGE_QDRANT_KEY" \
  http://127.0.0.1:6333/collections/agentmemory_vectors/snapshots

docker compose exec -T neo4j neo4j-admin database dump neo4j --to-stdout \
  | zstd -19 -q -o "$DEST/neo4j.dump.zst"

tar -C ~/.agentmemory -cf - tantivy blobs .env \
  | zstd -19 -q -o "$DEST/files.tar.zst"

find ~/backups/agentmemory -maxdepth 1 -type d -mtime +7 -exec rm -rf {} +
```

Adjust paths and credentials to your setup, and copy the archive off the host. If you use Neo4j Community, stop and restart it around the dump.

## Compression, summarization and consolidation

| Stage | Setting | Behavior |
| --- | --- | --- |
| Capture | always | `buildSyntheticCompression` writes a searchable record using local string rules and records `rawTokens` measured from the raw payload. No LLM is called |
| Auto compression | `AGENTMEMORY_AUTO_COMPRESS=true`, concurrency 2 | One LLM call per observation, bounded by `AGENTMEMORY_AUTO_COMPRESS_CONCURRENCY`, XML validated and scored, replaces the synthetic record |
| Summarization | on session stop | Chunks sessions (400 observations per chunk by default) and stores a `SessionSummary` |
| Consolidation | enabled by the LLM provider | `mem::consolidate-pipeline` every 2 hours, merges summaries into semantic facts and procedural memories, decays strength after 30 days |
| Graph extraction | `GRAPH_EXTRACTION_ENABLED=true` | Extracts files, concepts and relations into Neo4j, with optional LLM typed relations |

"No LLM" does not mean a local model runs on your CPU. It means `NoopProvider` returns empty strings: summarization returns `no_provider`, auto consolidation is not scheduled, and auto compression fails XML parsing and keeps the synthetic record. The only local model in upstream 0.9.40 is the optional `EMBEDDING_PROVIDER=local` sentence embedder (Xenova/all-MiniLM-L6-v2 via ONNX), which is separate from chat compression.

## Graph index migration

The Graph tab needs `GRAPH_EXTRACTION_ENABLED=true` and a ready graph index. On a store created by an older version, upstream 0.9.40 requires an explicit migration:

```bash
SEC=$(grep '^AGENTMEMORY_SECRET=' ~/.agentmemory/.env | cut -d= -f2)

curl -H "Authorization: Bearer $SEC" http://127.0.0.1:3111/agentmemory/graph/index
curl -X POST -H "Authorization: Bearer $SEC" -H "Content-Type: application/json" \
  -d '{"allowLegacyScan": true}' \
  http://127.0.0.1:3111/agentmemory/graph/index/migrate
```

Run it during an idle window, since discovery reads complete legacy graph scopes. While it runs, the viewer polls `/agentmemory/graph/index` every 10 seconds and shows the stage ("Discovering records…" or "Building graph index…"), a progress bar, processed versus total records, node and edge counts, and an ETA. If interrupted, resume with `POST /agentmemory/graph/index/resume` and `{"allowLegacyScan": true}`. Once `ready` is true, check `GET /agentmemory/graph/stats`.

This fork added `Neo4jGraphKVBackend.scanPage` so discovery can page over Neo4j graph nodes, edges and history keys, plus a short TTL graph generation cache for external backends to reduce Neo4j round trips.

The graph index migration also batches page chunks into atomic Neo4j transactions instead of one round trip chain per record. Graph retrieval batches record reads and keeps a shared cache keyed by index build and revision, so hybrid search can use the full graph index with `AGENTMEMORY_GRAPH_WEIGHT=0.3` without hitting the 500 ms graph budget on warm queries.

For historical corpora, set `MAX_OBS_PER_SESSION=0` so new capture into a session with more than 500 observations does not evict older observations. The upstream default of 500 is safe for small installs, but a restored corpus can have sessions far above it. This fork's own backups use database dumps, so the upstream export/import ceiling warning does not apply.

## Understanding the Overview numbers

**Memories vs Observations**

`Memory` rows are long term notes written by `mem::remember` or distilled by consolidation, with version chains (latest plus older versions). Observation rows are raw capture events compressed per tool use or prompt. It is normal for long term memories to be far fewer than observations.

**Context saved**

`GET /agentmemory/context-estimate` computes over all sessions and all observations. Average tokens per observation is measured from `rawTokens`, recorded at capture time from the raw payload before source truncation and compression (characters divided by 4), with stored JSON size as fallback for older records. It applies a 2,000 token injection budget per session, reports `full - injected`, caps at 99.9 percent and shows one decimal. Because it assumes replaying the entire historical corpus in one prompt, it is a **whole corpus upper bound**, not a measured single conversation saving or an actual API bill.

**Cost saved**

Multiplies the same saved tokens by input price per million tokens (`model pricing*token per million`): GPT 6.3 Astra $8, Google 4 Carbon $4, Claude Opus 5.6 $4, DeepSeek v4.1 Flash Latest $0.15 (off peak). Excludes cached input discounts and long context surcharges.

**Memory activity**

A multi line chart (orange = Memories saved, cyan = Sessions started) computed over the whole corpus by `GET /agentmemory/activity-series?range=0|7|30`. All Time spans the entire history by month (year for spans over four years, daily for short spans). `7D` and `30D` always show exactly 7 or 30 zero filled days. Top projects follows the selected range.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Viewer says "Graph index is unavailable" | Run graph index migrate with `allowLegacyScan: true` as above, and make sure `GRAPH_EXTRACTION_ENABLED=true` |
| Viewer says "knowledge graph extraction is not enabled" | `GRAPH_EXTRACTION_ENABLED` is missing or false in `.env`; restart the worker |
| Health reports "Persisted vector checkpoint is unavailable" | An in memory `VectorIndex` is still wired to `IndexPersistence` while an external vector store is active; use this fork's worker code, which passes `null` when `AGENTMEMORY_VECTOR_BACKEND=qdrant` |
| Health reports stored observations missing from search index | An external lexical store (Tantivy) is active, so the in memory index scan does not apply; use this fork's status reporter, which skips that scan when `AGENTMEMORY_LEXICAL_BACKEND=tantivy` |
| Search p50 jumps to ~450 ms | The query embedding cache is off or cold, or the embedding API is slow. Check `AGENTMEMORY_QUERY_EMBEDDING_CACHE=true` |
| Observe latency spikes | Usually remote LLM compression latency, not local storage. Check the circuit breaker on `/agentmemory/health` |
| `npm test` fails `cli-console` | Pause any local daemon on 3111 during tests so `discoverViewerPort` does not read a live viewer port |
