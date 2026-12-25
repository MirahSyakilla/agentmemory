# Operating this fork

This guide covers daily checks, backups, graph migration, the viewer numbers, and rollback. It assumes the deployment described in [fork-install.md](fork-install.md).

## Daily checks

On the local machine:

```bash
pm2 list
cat ~/backups/gargee/last-success
curl -H "Authorization: Bearer $(grep '^AGENTMEMORY_SECRET=' ~/proxmox-stuff/.env_creds | cut -d= -f2)" \
  http://127.0.0.1:3111/agentmemory/health
```

On the server:

```bash
ssh -i ~/.ssh/id_ed25519 meow@137.23.44.237 '
  export NVM_DIR=/home/meow/.nvm; . /home/meow/.nvm/nvm.sh; nvm use default >/dev/null
  pm2 list
  cat /proc/loadavg
  df -h /home/meow/secure
'
```

Keep at least 15 GB free on `/home/meow/secure`. The earlier disk full incidents were fixed by growing the LUKS volume from 20 GB to 59 GB. To grow it, pipe the local key over SSH into `cryptsetup resize --key-file -` and then resize the filesystem. Never store the key on the server.

## Backups

`~/backup-gargee.sh` runs daily from local pm2 (`backup-gargee`). It calls `~/services/backup-db.sh` on the server, which stages:

* PostgreSQL dump (`pg_dump`, zstd compressed)
* Qdrant snapshots for each collection
* Neo4j dump (`neo4j-admin database dump`, requires stopping Neo4j briefly, restarted via a trap)
* Configs, including `/home/meow/.agentmemory/.env`

Then the local script rsyncs the staging directory plus `/home/meow/secure/agentmemory-home/` (Tantivy and blobs) into `/home/meow/backups/gargee/<timestamp>/` and keeps 7 days of snapshots.

Run it manually after any config or schema change:

```bash
bash ~/backup-gargee.sh
```

A successful run prints `REMOTE_BACKUP_OK`, the snapshot size, and `LOCAL_BACKUP_OK`, and updates `last-success`.

## Compression, summarization and consolidation

Here is what actually runs with the current env:

| Stage | Setting | Behavior |
| --- | --- | --- |
| Capture | always | `buildSyntheticCompression` writes a searchable record using local string rules, no LLM |
| Auto compression | `AGENTMEMORY_AUTO_COMPRESS=true`, concurrency 2 | One LLM call per observation via `opencode-go/beam-contributor#max`, XML validated, replaces the synthetic record |
| Summarization | on session stop | Chunks sessions at 400 observations, calls Gemini or OpenCode Go, stores a `SessionSummary` |
| Consolidation | enabled by the LLM provider | `mem::consolidate-pipeline` every 2 hours, merges summaries into semantic facts and procedural memories, decays strength after 30 days |
| Graph extraction | `GRAPH_EXTRACTION_ENABLED=true` | Files, concepts and relations extracted into Neo4j, with optional LLM typed relations |

If you disable `AGENTMEMORY_AUTO_COMPRESS`, capture gets much faster and cheaper, but search quality drops because records stay synthetic with empty facts and concepts. With `AGENTMEMORY_AUTO_COMPRESS=true` and no LLM provider, each pending compression calls `NoopProvider`, gets an empty string, fails XML parsing, and keeps the synthetic record. There is no local LLM fallback.

`AGENTMEMORY_AUTO_COMPRESS_CONCURRENCY` is a fork alias that takes precedence over `AGENTMEMORY_COMPRESS_CONCURRENCY`. Set it to 2 to keep background compression from saturating the remote inference endpoint.

## Graph index and the Graph tab

The Graph tab needs two conditions:

1. `GRAPH_EXTRACTION_ENABLED=true` in `/home/meow/.agentmemory/.env`.
2. A graph index in `ready` state, reported by `GET /agentmemory/graph/index`.

Upstream 0.9.40 requires an explicit migration for stores created by older versions. If the viewer says "Graph index is unavailable" or the status endpoint returns `state: "needs-migration"`, run migration during an idle window:

```bash
SEC=$(grep '^AGENTMEMORY_SECRET=' ~/.agentmemory/.env | cut -d= -f2)

curl -s -H "Authorization: Bearer $SEC" http://127.0.0.1:3111/agentmemory/graph/index
curl -s -X POST -H "Authorization: Bearer $SEC" \
  -H "Content-Type: application/json" \
  -d '{"allowLegacyScan": true}' \
  http://127.0.0.1:3111/agentmemory/graph/index/migrate
```

Check status again until `ready` is true. Legacy graph scope discovery reads complete graph scopes, so run it only when the host is idle. If it stops partway, `POST /agentmemory/graph/index/resume` with `{"allowLegacyScan": true}` continues the job.

While migration is active, the fork viewer polls `/agentmemory/graph/index` every 10 seconds and displays the stage ("Discovering records…" or "Building graph index…"), a progress bar with processed versus total records, node and edge counts, and an ETA derived from recent progress. It does not block the rest of the viewer.

This fork added `Neo4jGraphKVBackend.scanPage` so discovery can page over Neo4j graph nodes, edges and history keys. Without that method, `StateKV.rawListKeys` would query the empty file state worker and find no graph records.

## Understanding the Overview numbers

**Memories 1,581 (1,611 incl. older versions) vs Observations 903,762**

These are different kinds of records. `Memory` rows are long term notes written by `mem::remember` or distilled by consolidation, with version chains (latest plus older versions). Observation rows are raw capture events compressed per tool use or prompt. 1,581 long term memories distilled from 903,762 observations across 1,703 sessions is normal for this corpus, especially because consolidation only started producing rows after the LLM provider was enabled. There is no missing data just because the memory count is smaller than the observation count.

**Context saved 99.8 percent (~1.353 billion tokens)**

The viewer calls `GET /agentmemory/context-estimate`, which computes over **all sessions and all observations** in the store. Stored observations are compressed or synthetic, so the endpoint samples 2,000 stored observations to report the stored size (~221 tokens each), then uses a conservative pre-compression token factor (`AGENTMEMORY_RAW_TOKEN_ESTIMATE`, default 1500 tokens per observation) to account for the raw prompts and tool outputs processed before summarization and compression. With a 2,000 token injection budget per session it reports `full - injected` as saved. It is a whole corpus upper bound (99.75 percent, displayed as 99.8), not a measured single conversation saving or your actual API bill. Real requests replay the active session context rather than the entire historical corpus, and often use prompt caching. The tooltip says the same.

**Cost saved**

The cell to the right of Context saved multiplies the same whole corpus saved tokens by input price per million tokens: GPT 6.3 Astra $8, Google 4 Carbon $4, Claude Opus 5.6 $4, DeepSeek v4.1 Flash Latest $0.15 (off peak). At 1.353 billion saved tokens that is about $10,820.25, $5,410.12, $5,410.12 and $202.88. It ignores cached input discounts and Astra's long context surcharge above 272k tokens.

**Memory activity**

A multi line chart (orange for Memories saved, cyan for Sessions started) that defaults to All Time. It fetches `GET /agentmemory/activity-series?range=0|7|30` computed over all sessions and all memories on the server, zero filling every bucket. All Time spans the whole corpus by month (or year for spans over four years, daily for short spans), and 7D or 30D always show exactly 7 or 30 daily points including zero days. Top projects uses the same whole corpus range.

The Health page Search index card shows the real sizes of the external stores (Tantivy documents and Qdrant vectors) when they are active. Because Qdrant holds its own durable vectors, the in memory vector checkpoint is disabled on this fork, so a fresh boot does not show a "Persisted vector checkpoint is unavailable" error, and the unindexed observation scan against the empty in memory index is skipped so no false "observations are not in the search index" warning appears. Viewer health staleness is 5 minutes and API calls time out after 25 seconds.

## Restarting the server side service

Always unlock and mount `/home/meow/secure` first after a reboot. Then:

```bash
ssh -i ~/.ssh/id_ed25519 meow@137.23.44.237 'bash /home/meow/services/start-agentmemory.sh'
```

Do not run the 0.9.40 worker under pm2. Compose mode exits after spawning workers, so pm2 would mark it errored and could kill the child processes. The start script uses `setsid nohup` and waits for `/agentmemory/health` to return 200.

If the worker fails to become ready, inspect `/home/meow/ext0940/ext0940.log` and `~/.agentmemory/compose-3111.log`. Common causes:

* Wrong or missing database password in `.env`.
* Database service stopped (`pm2 list` on the server).
* Startup under heavy load exceeded the ready timeout. `AGENTMEMORY_READY_TIMEOUT_MS=900000` is set for this reason.
* Stale `engine-state.json` from a previous run. The start script removes it before launching.

## Rollback to 0.9.29

The old 0.9.29 databases were never modified during the 0.9.40 cutover, and the imported 0.9.40 file state at `/home/meow/secure/agentmemory0940` is kept as a standby. To roll back:

```bash
ssh -i ~/.ssh/id_ed25519 meow@137.23.44.237 '
  cd /home/meow/ext0940
  timeout 60 /home/meow/.nvm/versions/node/v26.13.0/bin/node dist/cli.mjs stop || true
  pkill -f "[a]gentmemory-3111" || true
  sleep 3
  cp ~/services/.09429.env ~/.agentmemory/.env
  chmod 600 ~/.agentmemory/.env
  rm -f ~/.agentmemory/engine-state.json ~/.agentmemory/iii.pid ~/.agentmemory/worker.pid
'
ssh -i ~/.ssh/id_ed25519 meow@137.23.44.237 '
  export NVM_DIR=/home/meow/.nvm; . /home/meow/.nvm/nvm.sh; nvm use default >/dev/null
  pm2 start agentmemory
'
```

On the local machine, restore the custom capture plugin from `~/.config/opencode/plugins/agentmemory/index.ts.custom.bak` and restart the OpenCode service.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Viewer says "Graph index is unavailable" | Run graph index migrate with `allowLegacyScan: true` as above, and make sure `GRAPH_EXTRACTION_ENABLED=true` |
| Viewer says "knowledge graph extraction is not enabled" | `GRAPH_EXTRACTION_ENABLED` is missing or false in `.env`, restart the worker |
| Search p50 jumps from ~55 ms to ~450 ms | The query embedding cache is off or cold, or Gemini embedding latency spiked. Check `AGENTMEMORY_QUERY_EMBEDDING_CACHE=true` and time a Gemini embed call |
| Observe latency spikes to ~1 s | Usually remote LLM compression latency, not local storage. Check the circuit breaker on `/agentmemory/health` |
| Neo4j auth fails after restart | Community re-applies `auth.ini`. Run `neo4j-admin dbms set-initial-password` while stopped and update `.env` |
| Disk full on `/home/meow/secure` | Grow the LUKS volume and filesystem using the local key, then check Tantivy segment merges |
| `npm test` fails `cli-console` | Pause `tunnel-gargee` during tests so `discoverViewerPort` does not read the live viewer port |
| `git push origin main` asks for a username | GitHub auth is not configured locally. Run `gh auth login` or set up a credential helper |
