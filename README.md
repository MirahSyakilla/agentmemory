<p align="center">
  <img src="assets/banner.png" alt="agentmemory" width="100%" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-525960" alt="License" /></a>
</p>

<p align="center">
  <strong>Memory that can be easily recalled and saved on almost anything that asks for it. I made agentmemory much overkill.</strong>
</p>

This is a personal fork of AgentMemory 0.9.40. It keeps the upstream features and replaces the default file state store with PostgreSQL, Qdrant, Neo4j and Tantivy so search and stress throughput stay fast on large histories. Everything runs on localhost, optionally behind a key based SSH tunnel and an encrypted disk.

Guides:

* [Installation guide](docs/fork-install.md): set this up from scratch on your own machine
* [Operations guide](docs/fork-operations.md): backups, graph migration, compression and troubleshooting

## Why the overkill

Stock 0.9.40 defaults to a file based state store. On a corpus of about 900k observations, 1,700 sessions and 3.4M graph records (665,762 nodes and 2,766,935 edges), that default was far too slow for search and stress. Wiring the external databases into 0.9.40 restores the speed of the older external backend setup while keeping the 0.9.40 feature set.

Same benchmark harness, corpus and 25 curated queries repeated 4 times (100 searches), 100 sequential observes, 10 thread mixed 12 second stress run. The stock 0.9.40 and 0.9.29 rows are saved baseline runs on this corpus; the fork rows were rerun after the graph index migration, graph retrieval batching and caching, and database memory tuning, with `AGENTMEMORY_GRAPH_WEIGHT=0.3`, 24 GB Neo4j page cache, and the full graph index enabled. Every fork run had zero errors.

### Full corpus search latency

| Build | p50 | p95 | p99 | mean | Backend |
| --- | ---: | ---: | ---: | ---: | --- |
| **This fork (graph enrichment enabled, warm query cache)** | **34.3 ms** | **109.0 ms** | **143.7 ms** | **43.1 ms** | PG + Qdrant + Neo4j + Tantivy |
| 0.9.29 (old external backend setup) | 52.0 ms | 501.1 ms | 3,449.7 ms | 187.3 ms | PG + Qdrant + Neo4j + Tantivy |
| Stock 0.9.40 (default file state, BM25 only) | 651.2 ms | 3,422.7 ms | 4,432.5 ms | 909.9 ms | file state |

On an idle server with the query embedding cache warm, every search in the 100 query run stayed under 144 ms while graph enrichment was active. Graph index reads are batched, posting pages are cached by index build and revision, and shared across searches, so the full graph stays on the search path without the earlier timeout stalls.

### Stress and capture throughput

| Build | Observe x100 p50 | Observe x100 total | Stress throughput | Stress p50 | Stress p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| **This fork (external backends)** | 429.6 ms | 53.5 s | **18.9 ops/s** | 415.8 ms | 1,291.2 ms |
| 0.9.29 (external backends) | 133.9 ms | **19.8 s** | 11.6 ops/s | 666.9 ms | 2,495.5 ms |
| Stock 0.9.40 (file state) | 62.4 ms | 55.5 s | 6.0 ops/s | 1,614.6 ms | 3,969.8 ms |

Observe latency is dominated by remote LLM compression and varies with provider quota, so it is not a fair storage comparison. The stress run mixes observes and searches on 10 threads; search-only p50 inside the stress run was 65.8 ms, and search-only stress without observes reached 46.7 ops/s.

### Recall quality

| Build | recall@5 | MRR | Why |
| --- | ---: | ---: | --- |
| Stock 0.9.40 (file state) | **0.96** | **0.86** | In memory BM25 reads the full corpus |
| 0.9.29 (external backends) | 0.64 | 0.54 | Tantivy holds 20,000 docs, Qdrant 39,794 vectors |
| **This fork (external backends)** | 0.64 | 0.475 | Same external indexes as 0.9.29 |

The file state build wins exact query recall because it indexes every observation in memory. The tradeoff is roughly 19x slower search p50 and about a third of the stress throughput on the full corpus.

### Smaller scale and operational costs (102k observation staging run)

Measured on a 102,160 observation import on the same host, before the full corpus rollout:

| Metric | Stock 0.9.40 file state | 0.9.29 live external backends |
| --- | ---: | ---: |
| Search p50 / p95 | **52.7 ms** / 394.0 ms | 449.7 ms / 482.9 ms |
| Observe x100 p50 / p95 | **10.1 ms** / 13.4 ms | 1,291.1 ms / 3,015.8 ms |
| Stress 10 threads | **24.0 ops/s** | 0.9 ops/s |
| Worker RSS | **151 MB** | ~19 GB |
| Backup size / time | **8.32 MiB / 14 s** | ~1.6 GB for external DBs |
| Restore / crash recovery | **0.3 s / 4 s** | slower, per database |
| Import 102k observations | 82.3 s | not comparable |
| Observation ID parity after backup and restore | 15,623 / 15,623 matched | not comparable |

This is why the choice changed with scale: file state wins at 102k observations, external backends win once the corpus reaches around a million observations.

### Other agent memory systems

These tables collect published results from other projects alongside this fork's measured retrieval and ingest row. They are **not** comparable across rows: different datasets, answer models, judges, token budgets and harnesses. Our row reports only the columns we measured on the full corpus above; cells marked not run were not measured on those datasets.

Vendor self-reported headline scores, sorted by LoCoMo where published:

| System | LoCoMo | LongMemEval-S | Tokens/query | Retrieval latency | Ingest | Models / judge |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Zep / Graphiti | 94.7% | 90.2% | 5,760 / 4,408 | 87 / 104 ms p50, 155 / 162 ms p95 | 3.65s / turn (third party) | GPT-5.4 / GPT-5.4 |
| Supermemory | 93.0% | 94.0% | 4,760 / 5,012 | 193 / 488 ms p50, 269 / 669 ms p95 | not published | Claude Sonnet 5.5 / GPT-4o |
| Mem0 Platform v3 | 92.5% | 94.4% | 6,956 / 6,787 | 0.88s / 1.09s p50 | ~1.0s p50 | GPT-5 / GPT-5 |
| Hindsight (AMB) | 92.0% | 94.6% | 36,235 / 43,625 | 964 / 675 ms mean | 1.21 / 2.66s per doc | Gemini 3.1 Pro / Gemini 2.5 Flash-Lite |
| MemMachine | 91.69% | 93.0% | ~5,160 / 19,580 | not published | not published | GPT-4.1-mini / GPT-4o-mini |
| Cognee | 91.3% (1,762 Q) | not published | 32,532 (shared harness) | ~674 ms mean (leaderboard) | 15.25s / doc (leaderboard) | GPT-5-mini / GPT-5.1 |
| Honcho | 89.9% | 90.4% | 16,204 (LME-S) | not published | ~30.3s / conversation | Haiku 4.5 / GPT-4o |
| **This fork (ours)** | not run | not run | 2,000 budget / ~3,362 search | **34.3 ms p50, 109.0 ms p95** | 0.43 s p50 | no reader/judge; Gemini embeddings, hybrid retrieval |

Shared harness, OmniMemEval (LongMemEval-S, 500 questions, `gpt-4.1-mini` answers, `gpt-4o-mini` judge; run by MemTensor, maker of MemOS), sorted by LME-S overall:

| Backend | LME-S overall | Context tokens (LME-S) | LoCoMo | BEAM 100K | BEAM 10M |
| --- | ---: | ---: | ---: | ---: | ---: |
| Maasv (self hosted) | 91.20 | 3,999 | 87.73 | 76.38 | 65.09 |
| MemOS (cloud, harness owner) | 89.20 | 4,151 | 90.65 | 66.87 | 56.75 |
| Zep / Graphiti (self hosted) | 79.80 | 117,106 | 63.83 | 68.70 | 56.11 |
| Letta (cloud) | 77.67 | 49,431 | 77.12 | 69.22 | 52.30 |
| Hindsight (self hosted) | 72.20 | 29,755 | 81.99 | 70.22 | 59.75 |
| Mem0 (cloud) | 56.00 | 856 | 77.68 | 70.41 | 43.33 |
| Cognee (self hosted) | 51.80 | 10,305 | 83.48 | 59.30 | 56.02 |
| **This fork (ours)** | not run | 2,000 budget | not run | not run | not run |

Independent head-to-head, Hamza Shabbir 2026 (one LoCoMo conversation, 419 turns, 92 answerable + 28 adversarial probes, top-10 chunks, shared `gpt-4o-mini` T=0), sorted by search p50:

| System | Recall (judge) | Recall (strict) | Search p50 | Memory tokens | Ingest / turn |
| --- | ---: | ---: | ---: | ---: | ---: |
| **This fork (ours)** | not run | not run | **34.3 ms** | 2,000 budget | 0.43 s |
| Mem0 2.1.0 | 50.0% | 46.7% | 38 ms | 353 | 1.52 s |
| LangMem 0.0.30 | 45.7% | 43.5% | 68 ms | 884 | 4.15 s |
| Zep / Graphiti 0.30.2 | 37.0% | 32.6% | 163 ms | 212 | 3.65 s |
| Letta 0.11.7 | 52.2% | 47.8% | 318 ms | 503 | 0.37 s |
| GoodMem (vendor config) | 57.6% | 54.3% | 754 ms | 504 | 0.28 s |

Read these with care. Vendor claims cluster around 89 to 95 percent, the shared harness spreads them from 52 to 91 percent, and the fixed-answerer head-to-head puts them at 37 to 58 percent. A [Counterparts audit](https://counterparts.ai/benchmarks/locomo/) found 99 of 1,540 LoCoMo gold answers wrong (6.4 percent) plus 57 citation-only errors, and the original scorer crashes on 444 of 446 category-5 adversarial items, so many published scores exclude them. Answer model, judge prompt, token budget and dataset filter dominate the differences. Sources: [Mem0 research](https://mem0.ai/research), [Zep benchmarks](https://www.getzep.com/research/memory-benchmarks), [Supermemory research](https://supermemory.ai/research/longmembench), [agentmemorybenchmark.ai](https://agentmemorybenchmark.ai/), [OmniMemEval results](https://github.com/MemTensor/OmniMemEval/blob/main/docs/user_memory/results.md), [Shabbir 2026](https://hamzashabbir.dev/article/agent-memory-mem0-vs-letta-vs-zep-vs-langmem-benchmark-2026), [Counterparts audit](https://counterparts.ai/benchmarks/locomo/).

### Our current numbers next to published competitor results

Side by side view after graph retrieval optimization and database memory tuning. Our rows are measured on the full corpus with the benchmark above; the other rows are published by their authors or by the third-party harnesses above. Different datasets and models, so this is a landscape rather than a controlled test.

Search latency:

| System | p50 | p95 | Source |
| --- | ---: | ---: | --- |
| **This fork (graph enrichment enabled)** | **34.3 ms** | **109.0 ms** | ours, full corpus 100 queries |
| Mem0 2.1.0 | 38 ms | not published | Shabbir 2026, LoCoMo |
| LangMem 0.0.30 | 68 ms | not published | Shabbir 2026 |
| Zep vendor (multi scope) | 87 to 104 ms | 155 to 162 ms | Zep, LoCoMo / LongMemEval-S |
| Zep / Graphiti 0.30.2 | 163 ms | not published | Shabbir 2026 |
| Supermemory | 193 to 488 ms | 269 to 669 ms | Supermemory, LoCoMo / LongMemEval-S |
| Letta 0.11.7 | 318 ms | not published | Shabbir 2026 |
| Stock 0.9.40 file state | 651.2 ms | 3,422.7 ms | ours, full corpus |
| GoodMem (vendor config) | 754 ms | not published | Shabbir 2026 |

Context injected per query:

| System | Tokens per query | Source |
| --- | ---: | --- |
| Zep / Graphiti (Shabbir) | 212 | Shabbir 2026 |
| Mem0 2.1.0 (Shabbir) | 353 | Shabbir 2026 |
| Letta 0.11.7 (Shabbir) | 503 | Shabbir 2026 |
| GoodMem (Shabbir) | 504 | Shabbir 2026 |
| LangMem (Shabbir) | 884 | Shabbir 2026 |
| **This fork (injection budget)** | **2,000** | ours, `tokenBudget` per session |
| Zep vendor | 4,408 to 5,760 | Zep |
| Supermemory | 4,760 to 5,012 | Supermemory |
| Mem0 Platform v3 | 6,787 to 6,956 | Mem0 research |
| Hindsight (AMB) | 36,235 to 43,625 | agentmemorybenchmark.ai |

Capture and ingest cost:

| System | Ingest per turn | Source |
| --- | --- | --- |
| GoodMem | 0.28 s | Shabbir 2026 |
| Letta 0.11.7 | 0.37 s | Shabbir 2026 |
| **This fork (observe x100 p50)** | **0.43 s** | ours, clean run, LLM auto compression |
| Hindsight (AMB) | 1.21 to 2.66 s per doc | agentmemorybenchmark.ai |
| Mem0 2.1.0 | 1.52 s | Shabbir 2026 |
| Zep / Graphiti 0.30.2 | 3.65 s | Shabbir 2026 |
| LangMem 0.0.30 | 4.15 s | Shabbir 2026 |

Recall and accuracy (different datasets and metrics, grouped for reference only):

| System | Score | Dataset / metric |
| --- | --- | --- |
| **Stock 0.9.40 file state** | **96% recall@5, 86% MRR** | ours, 25 curated full corpus queries |
| Zep / Graphiti (vendor) | 94.7% LoCoMo, 90.2% LongMemEval-S | vendor, GPT-5.4 reader and judge |
| Mem0 Platform v3 (vendor) | 92.5% LoCoMo, 94.4% LongMemEval-S | vendor, GPT-5 reader and judge |
| **This fork (external backends)** | 64% recall@5, 47.5% MRR | ours, 25 curated full corpus queries |
| Letta 0.11.7 | 52.2% judge recall | Shabbir 2026, LoCoMo |
| Mem0 2.1.0 | 50.0% judge recall | Shabbir 2026, LoCoMo |
| Zep / Graphiti 0.30.2 | 37.0% judge recall | Shabbir 2026, LoCoMo |

Verification: `npm run typecheck` clean, `npm run build` clean, `npm test` passes 7,582 tests (18 skipped, tunnel paused if one is running).

## Architecture

Split type (client machine plus a separate server, our setup). The client reaches the server only through a key based SSH tunnel, and server ports stay on localhost.

```mermaid
flowchart LR
  subgraph Client["Client machine"]
    App["OpenCode or any MCP client"]
    Plugin["V2 capture plugin"]
    MCP["Standalone MCP"]
    Tunnel["SSH tunnel (key based)"]
    Key["Optional disk encryption key"]
  end
  subgraph Server["Server host (localhost only)"]
    Worker["agentmemory 0.9.40 worker\nREST 3111 / viewer 4113 / engine 49134"]
    PG["PostgreSQL\nKV and sessions"]
    QD["Qdrant\n3072 dim vectors"]
    Neo["Neo4j\ngraph nodes and edges"]
    Tan["Tantivy\nlexical index"]
    LUKS["Encrypted volume"]
  end
  App --> Plugin --> Tunnel --> Worker
  App --> MCP --> Tunnel
  Worker --> PG
  Worker --> QD
  Worker --> Neo
  Worker --> Tan
  PG & QD & Neo & Tan --> LUKS
  Key -.-> LUKS
```

Standalone local type (everything on one machine). No tunnel, no remote host, no encrypted volume required unless you want one. All services bind to localhost and the MCP client talks directly to port 3111.

```mermaid
flowchart LR
  subgraph Machine["Single local machine (localhost only)"]
    App["OpenCode or any MCP client"]
    Plugin["V2 capture plugin"]
    MCP["Standalone MCP"]
    Worker["agentmemory 0.9.40 worker\nREST 3111 / viewer 4113 / engine 49134"]
    PG["PostgreSQL\nKV and sessions"]
    QD["Qdrant\n3072 dim vectors"]
    Neo["Neo4j\ngraph nodes and edges"]
    Tan["Tantivy\nlexical index"]
  end
  App --> Plugin --> Worker
  App --> MCP --> Worker
  Worker --> PG
  Worker --> QD
  Worker --> Neo
  Worker --> Tan
```

Both types use the same `.env` switches and the same worker build. See [docs/fork-install.md](docs/fork-install.md) for the full setup, including a localhost database compose file that works for either type.

## What you need

* Node 24 or 26, npm
* PostgreSQL, Qdrant and Neo4j listening on localhost
* An LLM provider key for auto compression and summaries, plus an embedding provider (Gemini with 3072 dimensions works out of the box)
* About 10 GB free disk for the databases and Tantivy index

See [docs/fork-install.md](docs/fork-install.md) for the full step by step setup, including a local database compose file, the `.env` template, starting the worker, and wiring a client.

## Settings that turn on the external backends

These switches are opt in. Leave them unset to get upstream 0.9.40 file state behavior.

| Setting | Value |
| --- | --- |
| `AGENTMEMORY_METADATA_BACKEND` | `postgres` |
| `AGENTMEMORY_GRAPH_BACKEND` | `neo4j` |
| `AGENTMEMORY_LEXICAL_BACKEND` | `tantivy` |
| `AGENTMEMORY_VECTOR_BACKEND` | `qdrant` |
| `AGENTMEMORY_BLOB_BACKEND` | `filesystem` |
| `GRAPH_EXTRACTION_ENABLED` | `true` |

LLM and embedding settings, key rotation, compression concurrency and viewer behavior are covered in the installation and operations guides.

The MCP surface matches upstream: 54 tools, 6 resources and 3 prompts, or 54 MCP tools in total, plus 18 skills when `AGENTMEMORY_TOOLS=all`.

## Viewer highlights

* Five Overview cards: Memories (long term notes, distinct from observations), Observations, Sessions, Context saved and Cost saved.
* Memory activity is a multi line chart defaulting to **All Time**, computed over the whole corpus by `GET /agentmemory/activity-series`. `7D` and `30D` always show exactly 7 or 30 zero filled days.
* Context saved and Cost saved call `GET /agentmemory/context-estimate`. Tokens per observation are measured from raw payloads at capture time (`rawTokens`), with stored JSON size as fallback for older records. The percentage is a whole corpus upper bound, not an actual API bill. Cost saved uses `model pricing*token per million` for GPT 6.3 Astra, Google 4 Carbon, Claude Opus 5.6 and DeepSeek v4.1 Flash Latest.
* The Graph tab polls `/agentmemory/graph/index` during migration and shows stage, progress bar, counts and ETA.

## License

Apache 2.0, kept from the upstream project. Credit for the base code goes to Rohit Ghumare and the upstream contributors.
