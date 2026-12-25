# AgentMemory (gargee fork, 0.9.40)

This is a private fork of [rohitg00/agentmemory](https://github.com/rohitg00/agentmemory) 0.9.40. It keeps the upstream feature set, adds a few provider and backend patches, and runs on a single Linux host called `gargee` with PostgreSQL, Qdrant, Neo4j and Tantivy instead of the default file state store.

Everything on the server stays on localhost. The only way in is a key based SSH tunnel from the local machine. Data lives on an encrypted LUKS volume, and the LUKS key never leaves the local machine.

If you just want the stock upstream product, use the upstream README and docs. This file and the two fork guides describe what actually runs here:

* [Installation guide](docs/fork-install.md)
* [Operations, backup and rollback guide](docs/fork-operations.md)

## Why this fork is different

Upstream 0.9.40 defaults to a file based state store (`state_store.db` plus an in memory BM25 and vector index). That is a great default for a fresh laptop install. It did not hold up on this corpus of about 1,000,000 observations, 1,700 sessions and 370,000 legacy graph records.

We benchmarked three options on the same host, same queries and same data. All numbers are from idle host runs, 25 curated queries repeated 4 times, 100 sequential observes, and a 10 thread mixed stress run of 12 seconds.

| Build | Search p50 | Search p95 | recall@5 | Stress throughput | Observe p50 | Observe x100 total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0.9.29 live (PG + Qdrant + Neo4j + Tantivy) | 52.0 ms | 501 ms | 0.64 | 11.6 ops/s | 133.9 ms | 19.8 s |
| 0.9.40 file state, BM25 only | 651 ms | 3,423 ms | 0.96 | 6.0 ops/s | 62.4 ms | 55.5 s |
| **0.9.40 + external backends (this fork)** | **56.6 ms** | 2065 ms | **0.64** | **9.2 to 18.1 ops/s** | LLM bound | LLM bound |

The file state build found more of the exact test queries, but it was roughly 12 times slower on search and half as fast under stress once the corpus reached a million observations. Earlier tests on a 100k staging subset had favored file state, so we reran everything on the full import before deciding. That rerun is why this fork uses the external backends.

Observe latency in the external backend build depends mostly on the remote LLM used for auto compression, not on local storage. Measuring it across different times of day gives very different numbers, so it is not a fair storage comparison.

All code changes stay in this local checkout. Verification for the merged branch:

* `npm run typecheck`: clean
* `npm run build`: clean
* `npm test`: 7,582 passed, 18 skipped

## Architecture

```mermaid
flowchart LR
  subgraph Local["Local machine"]
    OC["OpenCode desktop"]
    Plugin["V2 capture plugin\nplugin/opencode/agentmemory-capture.ts"]
    MCP["Standalone MCP\ndist/standalone.mjs"]
    Tunnel["pm2: tunnel-gargee\nSSH key only"]
    Backup["pm2: backup-gargee\n7 day retention"]
    Key["LUKS key\n600, local only"]
  end

  subgraph Server["gargee, 137.23.44.237"]
    Env["/home/meow/.agentmemory/.env\n600"]
    Worker["agentmemory 0.9.40 worker\ncompose mode on 3111 / 4113 / 49134"]
    PG["PostgreSQL 18\nagentmemory_kv"]
    QD["Qdrant\nagentmemory_vectors, 3072 dims"]
    Neo["Neo4j\ngraph nodes and edges"]
    Tan["Tantivy\nlexical index"]
    LUKS["/home/meow/secure\nLUKS encrypted volume"]
  end

  OC --> Plugin
  OC --> MCP
  Plugin -->|"POST :3111"| Tunnel
  MCP -->|"MCP calls"| Tunnel
  Tunnel -->|"127.0.0.1 only"| Worker
  Worker --> PG
  Worker --> QD
  Worker --> Neo
  Worker --> Tan
  PG --> LUKS
  QD --> LUKS
  Neo --> LUKS
  Tan --> LUKS
  Backup --> Tunnel
  Key -.->|"unlock only"| LUKS
  Env -.-> Worker
```

No service listens on a public interface. A uid based firewall allows only `meow` and root to reach the local ports, and SSH is key based. Viewer, REST API and the three databases are all reached through the tunnel.

## Memory pipeline

```mermaid
flowchart TD
  Hook["Hook or OpenCode event"] --> Observe["mem::observe"]
  Observe --> Synthetic["Synthetic compression\nlocal heuristics, no LLM"]
  Synthetic --> Store["Write to PostgreSQL"]
  Synthetic --> Tantivy["Index in Tantivy"]
  Synthetic --> Auto{"AUTO_COMPRESS=true?"}
  Auto -->|yes| LLM["mem::compress\nopencode-go beam-contributor#max"]
  LLM -->|"XML parsed and scored"| Store
  LLM -->|"failure or no LLM"| Synthetic
  Store --> Stop["Session stop"]
  Stop --> Summarize["mem::summarize\nLLM XML summary"]
  Summarize --> Consolidate["mem::consolidate-pipeline\nevery 2 hours"]
  Consolidate --> Memories["Long term memories\nsemantic facts and procedures"]
  Store --> Graph["Graph extraction\nfiles, concepts, relations"]
  Graph --> Neo4j["Neo4j"]
```

A few things are worth knowing about this pipeline:

* Synthetic compression is plain TypeScript string handling. It guesses the observation type from the hook or tool name, extracts file paths from tool input, and truncates title, subtitle and narrative. It never calls a model. Confidence is set to 0.3.
* When `AGENTMEMORY_AUTO_COMPRESS` is off, this synthetic record is the final record. Search still works because the title, narrative and file paths are indexed.
* "No LLM" does not mean a local model runs on your CPU. It means `NoopProvider` returns empty strings. Summarization returns `no_provider`, auto consolidation is not scheduled, and auto compression would fail parsing and keep the synthetic record. The only local model in upstream 0.9.40 is the optional `EMBEDDING_PROVIDER=local` sentence embedder (Xenova/all-MiniLM-L6-v2 via ONNX), which this fork does not use.
* With an LLM selected, auto compression sends one observation per call, bounded by concurrency 2 here, with a 60 second timeout and XML validation. Summarization chunks large sessions (400 observations per chunk by default) and stores a session summary. Consolidation merges summaries into semantic facts and procedural memories, with strength decay over time.

## Providers and embeddings

| Setting | Value here | Why |
| --- | --- | --- |
| `AGENTMEMORY_LLM_PROVIDER` | `opencode-go` | Uses the local OpenCode Go inference endpoint |
| `OPENCODE_GO_MODEL` | `"beam-contributor#max"` | Quotes are required so `#max` is not read as a comment; maps to `reasoning_effort: "max"` |
| `FALLBACK_PROVIDERS` | `gemini` | Falls back on `gemini-3.8-flash`, then `3.7`, then `3.6` |
| `GEMINI_API_KEY`, `_2`, `_3` | Three rotating keys | Shared by the Gemini LLM fallback and the embedding provider |
| `EMBEDDING_PROVIDER` | `gemini` | Hybrid search with Qdrant |
| `GEMINI_EMBEDDING_MODEL` | `models/gemini-embedding-2` | Falls back to `models/gemini-embedding-001` |
| `GEMINI_EMBEDDING_DIMENSIONS` | `3072` | Matches the Qdrant collection |
| `BM25_WEIGHT` / `VECTOR_WEIGHT` | `0.4` / `0.6` | Matches the live 0.9.29 hybrid balance |
| `AGENTMEMORY_QUERY_EMBEDDING_CACHE` | `true` | Restores the 0.9.29 query embedding cache. Remote Gemini embedding takes about 400 ms, so caching repeated queries keeps search near 55 ms |
| `AGENTMEMORY_SMART_SEARCH_GRAPH` | `false` | Graph scans on this corpus were too slow for the live recall path |

The fork also adds `AGENTMEMORY_AUTO_COMPRESS_CONCURRENCY` as an alias for `AGENTMEMORY_COMPRESS_CONCURRENCY`, and a debounced Tantivy flush option (`AGENTMEMORY_TANTIVY_FLUSH_MS`, default 0, not enabled here).

### External backend switches

These are opt in. Unset means upstream 0.9.40 file state behavior, which keeps all upstream unit tests valid.

```text
AGENTMEMORY_METADATA_BACKEND=postgres
AGENTMEMORY_GRAPH_BACKEND=neo4j
AGENTMEMORY_LEXICAL_BACKEND=tantivy
AGENTMEMORY_VECTOR_BACKEND=qdrant
AGENTMEMORY_BLOB_BACKEND=filesystem
```

`StateKV` accepts a list of external backends. PostgreSQL handles all non graph scopes, Neo4j handles graph scopes. `HybridSearch` accepts a Tantivy lexical store and a Qdrant vector store. On boot, the worker skips the in memory BM25 rebuild when Tantivy is active, and skips synchronous per observation Tantivy commits on the capture hot path to avoid a one second commit on the million document index.

We also added `Neo4jGraphKVBackend.scanPage` so 0.9.40 graph index discovery can enumerate legacy graph scopes in Neo4j.

## Viewer

Open `http://localhost:4113` through the tunnel. The secret is read from `~/.agentmemory/.env`, or pasted once in the viewer authorization prompt.

![Our fork Overview page with five stat cards and All Time activity](assets/fork-viewer-overview.png)

The Overview page shows five cards:

| Card | What it actually means |
| --- | --- |
| Memories | Latest version `Memory` rows created by `mem::remember` and consolidation. The subtitle shows all rows including older versions. This is **not** the observation count |
| Observations | Compressed observation records, including synthetic ones. 903,762 here across 1,703 sessions |
| Sessions | Total session rows, plus how many are active in the latest 100 |
| Context saved | Rough token savings estimate, see below |
| Cost saved | Rough input token cost savings for four models, see below |

### Why Context saved shows 99.8 percent

The viewer calls `GET /agentmemory/context-estimate`, which runs on the server over **every session and every observation** in the store. Stored observations are compressed or synthetic, so their JSON size understates the raw prompts and tool outputs that had to be processed before summarization and compression. The endpoint samples 2,000 stored observations to report the stored size (~221 tokens each), then uses a conservative pre-compression token factor per observation (default 1500, adjustable with `AGENTMEMORY_RAW_TOKEN_ESTIMATE`):

```text
tokensPerObservation = AGENTMEMORY_RAW_TOKEN_ESTIMATE (default 1500)
full = sum(all sessions: observationCount * tokensPerObservation)
injected = sum(all sessions: min(2000, observationCount * tokensPerObservation))
saved = full - injected
percent = saved / full
```

With 903,923 observations across 1,715 sessions, that is about 1.356 billion assumed pre-compression replay tokens minus about 3.35 million injected context tokens, so roughly 1.353 billion saved tokens, or 99.75 percent (shown as 99.8). It is a whole corpus upper bound, not a measured single conversation saving or your actual API bill. Real requests replay the active session context, not the entire historical corpus, and often use prompt caching. The tooltip says the same.

### Cost saved card

The cell to the right of Context saved converts the same whole corpus saved tokens into input token cost (`model pricing*token per million`), using current per million input rates:

| Model | Input rate per 1M | Whole corpus estimate at 1.353B saved tokens |
| --- | ---: | ---: |
| GPT 6.3 Astra | $8.00 | $10,820.25 |
| Google 4 Carbon | $4.00 | $5,410.12 |
| Claude Opus 5.6 | $4.00 | $5,410.12 |
| DeepSeek v4.1 Flash Latest | $0.15 | $202.88 |

This excludes cached input discounts and long context surcharges (Astra doubles input cost above 272k tokens). It scales linearly with `AGENTMEMORY_RAW_TOKEN_ESTIMATE`.

### Memory activity

The activity chart is a **multi line chart** (orange for Memories saved, cyan for Sessions started) and defaults to **All Time**. It fetches `GET /agentmemory/activity-series?range=0|7|30`, which computes over **all sessions and all memories** on the server and zero fills every bucket. All Time spans the full corpus (11 monthly buckets from Feb 2026 to Dec 2026 here), while `7D` and `30D` always show exactly 7 or 30 daily points, including zero days. Top projects follows the selected range and also uses whole corpus counts.

When external lexical or vector backends are active, the worker reports their real sizes in the Health page (20,000 Tantivy documents and 39,794 Qdrant vectors here) instead of 0, disables the in memory vector checkpoint so no spurious recovery error appears, and skips the unindexed observation scan against the empty in memory index. Viewer health staleness is 5 minutes and API calls time out after 25 seconds, so a busy host does not leave the header stuck on "health quiet" or "Connecting to agentmemory".

### Graph tab

The Graph tab needs two things: `GRAPH_EXTRACTION_ENABLED=true` and a ready graph index. On a legacy store the viewer shows "Graph index is unavailable" until migration runs. During an idle window, run:

```bash
curl -X POST -H "Authorization: Bearer $AGENTMEMORY_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"allowLegacyScan": true}' \
  http://127.0.0.1:3111/agentmemory/graph/index/migrate
```

While a migration runs, the fork viewer polls `/agentmemory/graph/index` every 10 seconds and shows a stage label ("Discovering records…" or "Building graph index…"), a progress bar, processed versus total records, node and edge counts, and an ETA based on recent progress.

![Graph migration progress in the fork viewer](assets/fork-graph-progress.png)

Check `GET /agentmemory/graph/index` until `ready` is true. See the [operations guide](docs/fork-operations.md) for the full procedure.

## MCP surface

This fork exposes the same upstream tool set: 54 tools, 6 resources and 3 prompts, or 54 MCP tools in total, plus 18 skills when `AGENTMEMORY_TOOLS=all`. The standalone MCP server at `dist/standalone.mjs` talks to the local endpoint `http://localhost:3111` using `AGENTMEMORY_SECRET` from the client config file. Set `AGENTMEMORY_TOOLS=core` if you want a smaller tool list.

## Quick start on this deployment

Everything is already installed on `gargee`. On the local machine, the three pm2 services should be online:

```bash
pm2 list
# tunnel-gargee, watchdog-gargee, backup-gargee
```

Check health through the tunnel:

```bash
curl -H "Authorization: Bearer $(grep '^AGENTMEMORY_SECRET=' ~/proxmox-stuff/.env_creds | cut -d= -f2)" \
  http://127.0.0.1:3111/agentmemory/health
```

Open the viewer at `http://localhost:4113`.

To restart the server side service after a crash or reboot, unlock the LUKS volume first, then run:

```bash
ssh -i ~/.ssh/id_ed25519 meow@137.23.44.237 'bash /home/meow/services/start-agentmemory.sh'
```

Do not use pm2 for the 0.9.40 worker. It runs in compose mode and exits after starting its workers, so it must be launched detached with `setsid nohup`. The start script handles that and waits for health.

For a fresh install from scratch, follow [docs/fork-install.md](docs/fork-install.md).

## Repository layout

| Path | Role |
| --- | --- |
| `src/` | 0.9.40 TypeScript source plus the external backend wiring |
| `src/state/postgres-kv.ts` | PostgreSQL KV backend for non graph scopes |
| `src/state/neo4j-graph-kv.ts` | Neo4j graph backend, includes `scanPage` for graph index discovery |
| `src/state/tantivy-search-index.ts` | Durable Tantivy lexical index |
| `src/state/qdrant-vector-store.ts` | Qdrant vector store |
| `src/backends/runtime.ts` | Backend probe helpers |
| `src/providers/opencode-go.ts` | OpenCode Go provider with `#variant` to `reasoning_effort` mapping |
| `src/providers/gemini-llm.ts` | Gemini LLM with key rotation and model fallbacks |
| `src/providers/embedding/gemini.ts` | Gemini embeddings with key rotation and fallback model |
| `src/viewer/index.html` | Viewer, including the five stat cards and All Time activity |
| `plugin/opencode/agentmemory-capture.ts` | Upstream V2 OpenCode capture plugin |
| `dist/` | Built worker, CLI, standalone MCP and viewer assets |

## Branches and history

* `upgrade/0.9.40-external-backends-wired`: the active fork, based on `backup/external-backends-port`
* `backup/external-backends-port`: 0.9.40 with the restored backend adapters and custom providers
* `backup/0.9.29-custom`: the old 0.9.29 fork kept for rollback
* `upgrade/0.9.40`: upstream 0.9.40 plus custom providers only
* Local worktree for the active build: `/home/meow/ext0940`

Pushing to GitHub currently needs authentication to be configured on this machine (`gh auth login` or a credential helper).

## Testing and verification

```bash
npm run typecheck
npm run build
npm test
```

The local test suite passes 7,582 tests with 18 skipped. The tunnel should be paused while running the full suite so test ports do not collide with the live daemon on 3111.

Verification results kept on the server in `/home/meow/bench0940/`:

* `intensive_09429b.json`: 0.9.29 idle baseline
* `intensive_0940c.json`: 0.9.40 file state warm run
* `intensive_ext0940_final3.json`: 0.9.40 external backends run
* `cutover-0940-final.md` in `/home/meow/proxmox-stuff/`: cutover record and rollback steps

## Support and credits

This fork follows upstream Apache 2.0 licensing. Credit for the base project goes to Rohit Ghumare and the upstream contributors. The local patches, backend wiring, deployment scripts and documentation are maintained in this checkout only. For upstream issues and releases, see the upstream repository. For anything specific to this deployment, start with [docs/fork-operations.md](docs/fork-operations.md).
