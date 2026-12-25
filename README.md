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

Stock 0.9.40 defaults to a file based state store. On a corpus of about 900k observations, 1,700 sessions and 370k legacy graph records, that default was far too slow for search and stress. Wiring the external databases into 0.9.40 restores the speed of the older external backend setup while keeping the 0.9.40 feature set.

Same host, same 25 queries repeated 4 times, 100 sequential observes, 10 thread mixed 12 second stress run, idle host:

| Build | Search p50 | Search p95 | recall@5 | Stress throughput | Backend |
| --- | ---: | ---: | ---: | ---: | --- |
| Stock 0.9.40 (default file state, BM25 only) | 651 ms | 3,423 ms | 0.96 | 6.0 ops/s | file |
| 0.9.29 (old external backend setup) | 52.0 ms | 501 ms | 0.64 | 11.6 ops/s | PG + Qdrant + Neo4j + Tantivy |
| **This fork, 0.9.40 + external backends** | **56.6 ms** | 2,065 ms | 0.64 | **9.2 to 18.1 ops/s** | **PG + Qdrant + Neo4j + Tantivy** |

This fork is about **11.5x faster on search p50** and **1.5x to 3x faster under stress** than stock 0.9.40, with the same recall as the old setup. Observe latency depends on remote LLM compression and varies by time of day, so it is not a fair storage comparison.

Verification: `npm run typecheck` clean, `npm run build` clean, `npm test` passes 7,582 tests (18 skipped, tunnel paused if one is running).

## Architecture

```mermaid
flowchart LR
  subgraph Client["Client machine"]
    App["OpenCode or any MCP client"]
    Plugin["V2 capture plugin"]
    MCP["Standalone MCP"]
    Tunnel["Optional SSH tunnel"]
  end
  subgraph Server["AgentMemory host (localhost only)"]
    Worker["agentmemory 0.9.40 worker\nREST 3111 / viewer 4113 / engine 49134"]
    PG["PostgreSQL\nKV and sessions"]
    QD["Qdrant\n3072 dim vectors"]
    Neo["Neo4j\ngraph nodes and edges"]
    Tan["Tantivy\nlexical index"]
  end
  App --> Plugin --> Tunnel --> Worker
  App --> MCP --> Tunnel
  Worker --> PG
  Worker --> QD
  Worker --> Neo
  Worker --> Tan
```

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
