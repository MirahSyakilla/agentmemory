# AgentMemory (my gargee fork, 0.9.40)

[![License: Apache 2.0](https://img.shields.io/github/license/rohitg00/agentmemory?color=525960&label=license)](LICENSE)

Memory that can be easily recalled and saved on almost anything that asks for it. I made agentmemory much overkill.

This is my private fork of AgentMemory 0.9.40. It runs on `gargee` with PostgreSQL, Qdrant, Neo4j and Tantivy instead of the default file state store. All services stay on localhost behind a key based SSH tunnel, with no public ports. Data lives on an encrypted LUKS volume whose key never leaves my local machine.

Detailed guides:

* [Install from scratch](docs/fork-install.md)
* [Daily use, backups and rollback](docs/fork-operations.md)

## Why I made it overkill

Stock 0.9.40 defaults to a file based state store. On my real corpus (903k observations, 1,716 sessions, 370k legacy graph records) it was far too slow for search and stress. Wiring the external databases into 0.9.40 gives back the speed of the old 0.9.29 setup while keeping the 0.9.40 feature set.

Same host, same 25 queries repeated 4 times, 100 sequential observes, 10 thread mixed 12 second stress run, idle host:

| Build | Search p50 | Search p95 | recall@5 | Stress throughput | Backend |
| --- | ---: | ---: | ---: | ---: | --- |
| Stock 0.9.40 (default file state, BM25 only) | 651 ms | 3,423 ms | 0.96 | 6.0 ops/s | file |
| 0.9.29 (old setup) | 52.0 ms | 501 ms | 0.64 | 11.6 ops/s | PG + Qdrant + Neo4j + Tantivy |
| **My 0.9.40 fork** | **56.6 ms** | 2,065 ms | 0.64 | **9.2 to 18.1 ops/s** | **PG + Qdrant + Neo4j + Tantivy** |

My fork is about **11.5x faster on search p50** and **1.5x to 3x faster under stress** than stock 0.9.40, with the same recall as the old setup. Observe latency is dominated by remote LLM compression and varies by time of day, so it is not a fair storage comparison.

Verification: `npm run typecheck` clean, `npm run build` clean, `npm test` passes 7,582 tests (18 skipped, tunnel paused).

## How it is wired

```mermaid
flowchart LR
  subgraph Local["Local machine"]
    OC["OpenCode desktop"]
    Plugin["V2 capture plugin"]
    MCP["Standalone MCP"]
    Tunnel["pm2: tunnel-gargee"]
    Backup["pm2: backup-gargee"]
    Key["LUKS key (600, local only)"]
  end
  subgraph Server["gargee (localhost only)"]
    Worker["agentmemory 0.9.40 worker\n3111 REST / 4113 viewer / 49134 engine"]
    PG["PostgreSQL 18\nagentmemory_kv"]
    QD["Qdrant\nagentmemory_vectors (3072)"]
    Neo["Neo4j\ngraph nodes and edges"]
    Tan["Tantivy\nlexical index"]
    LUKS["/home/meow/secure (LUKS)"]
  end
  OC --> Plugin --> Tunnel --> Worker
  OC --> MCP --> Tunnel
  Worker --> PG & QD & Neo & Tan --> LUKS
  Backup --> Tunnel
  Key -.-> LUKS
```

## Run it here

Server side service (compose mode, detached, not pm2):

```bash
ssh -i ~/.ssh/id_ed25519 meow@137.23.44.237 'bash /home/meow/services/start-agentmemory.sh'
```

Local services: `pm2 list` should show `tunnel-gargee`, `watchdog-gargee` and `backup-gargee` online. Viewer is at `http://localhost:4113`, REST at `http://localhost:3111`.

Health check:

```bash
curl -H "Authorization: Bearer $(grep '^AGENTMEMORY_SECRET=' ~/proxmox-stuff/.env_creds | cut -d= -f2)" \
  http://127.0.0.1:3111/agentmemory/health
```

Daily backup (7 day local retention): `bash ~/backup-gargee.sh`.

MCP surface stays the same as upstream: 54 tools, 6 resources and 3 prompts, or 54 MCP tools in total, plus 18 skills when `AGENTMEMORY_TOOLS=all`.

## Main settings

Server env lives at `/home/meow/.agentmemory/.env` (mode 600). Full template is in [docs/fork-install.md](docs/fork-install.md).

| Setting | Value |
| --- | --- |
| `AGENTMEMORY_METADATA_BACKEND` | `postgres` |
| `AGENTMEMORY_GRAPH_BACKEND` | `neo4j` |
| `AGENTMEMORY_LEXICAL_BACKEND` | `tantivy` |
| `AGENTMEMORY_VECTOR_BACKEND` | `qdrant` |
| `AGENTMEMORY_BLOB_BACKEND` | `filesystem` |
| `AGENTMEMORY_LLM_PROVIDER` | `opencode-go`, `OPENCODE_GO_MODEL="beam-contributor#max"` (quotes required) |
| `FALLBACK_PROVIDERS` | `gemini` (`gemini-3.8-flash`, then `3.7`, `3.6`) |
| `EMBEDDING_PROVIDER` | `gemini`, `models/gemini-embedding-2` fallback `001`, 3072 dims |
| `BM25_WEIGHT` / `VECTOR_WEIGHT` | `0.4` / `0.6` |
| `AGENTMEMORY_AUTO_COMPRESS` | `true`, `AGENTMEMORY_AUTO_COMPRESS_CONCURRENCY=2` |
| `GRAPH_EXTRACTION_ENABLED` | `true` |

Gemini keys rotate through `GEMINI_API_KEY`, `_2` and `_3`.

## Viewer

Five Overview cards: Memories (long term notes, distinct from observations), Observations, Sessions, Context saved and Cost saved.

* Memory activity is a multi line chart (orange saves, cyan starts) defaulting to **All Time**, backed by `GET /agentmemory/activity-series` computed over the whole corpus. `7D` and `30D` always show exactly 7 or 30 zero filled days.
* Context saved and Cost saved call `GET /agentmemory/context-estimate`. Average tokens per observation is measured from raw payloads at capture time (`rawTokens`), with stored JSON size as fallback for older records. It is a whole corpus **upper bound** (near 100 percent), not your real API bill, because it assumes replaying the whole history in one prompt. Cost saved uses `model pricing*token per million` for GPT 6.3 Astra, Google 4 Carbon, Claude Opus 5.6 and DeepSeek v4.1 Flash Latest.
* Graph tab polls `/agentmemory/graph/index` during migration and shows stage, progress bar, counts and ETA. Migration runs with `POST /agentmemory/graph/index/migrate` and `{"allowLegacyScan": true}`.

## Local checkout

Active branch: `upgrade/0.9.40-external-backends-wired` in `/home/meow/ext0940` (worktree of `/home/meow/agentmemory`). Old 0.9.29 databases and the imported 0.9.40 file state standby are untouched for rollback. Pushing to GitHub needs `gh auth login` first, and rewritten commits need a force push.

## License

Apache 2.0, kept from the upstream project. Credit for the base code goes to Rohit Ghumare and the upstream contributors.
