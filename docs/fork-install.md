# Installing this fork from scratch

This guide describes the private `gargee` deployment. It assumes a Linux server with a dedicated user `meow`, and a local machine that connects over SSH with a key. All secrets stay in local files or in `~/.agentmemory/.env` (mode 600) on the server. Never commit secrets to git.

For normal upstream usage on a laptop, follow the upstream install instructions instead. This fork needs the external backends to get the speed measured on the full corpus.

## Install order

```mermaid
flowchart TD
  A["1. Create LUKS volume on server\nkey kept only locally"] --> B["2. Install Postgres, Qdrant, Neo4j\nall bound to 127.0.0.1"]
  B --> C["3. UID firewall\nmeow + root only"]
  C --> D["4. Build fork locally\nnpm ci, npm run build, npm test"]
  D --> E["5. Copy source and node_modules\nto /home/meow/ext0940"]
  E --> F["6. Write ~/.agentmemory/.env\nmode 600"]
  F --> G["7. Start detached with\nservices/start-agentmemory.sh"]
  G --> H["8. Start local tunnel, watchdog\nand backup pm2 services"]
  H --> I["9. Install OpenCode V2 plugin\nand MCP client entry"]
  I --> J["10. Verify health, counts,\ngraph index and backup"]
```

## 1. Encrypted storage

The server stores data under `/home/meow/secure`. The LUKS key is created and kept only at `/home/meow/proxmox-stuff/keys/gargee-luks.key` on the local machine (mode 600). It is piped over SSH when unlocking and is never written to the server.

```bash
# On the local machine, unlock after a reboot:
ssh -i ~/.ssh/id_ed25519 meow@137.23.44.237 'sudo cryptsetup open /dev/<disk> secure' < ~/proxmox-stuff/keys/gargee-luks.key
ssh -i ~/.ssh/id_ed25519 meow@137.23.44.237 'sudo mount /dev/mapper/secure /home/meow/secure'
```

Directories used inside the encrypted volume:

| Path | Content |
| --- | --- |
| `/home/meow/secure/pg-data` | PostgreSQL 18 data |
| `/home/meow/secure/neo4j-data` | Neo4j data and `data/dbms/auth.ini` |
| `/home/meow/secure/qdrant-data` | Qdrant storage and snapshots |
| `/home/meow/secure/agentmemory-home/tantivy` | Tantivy durable lexical index |
| `/home/meow/secure/agentmemory-home/blobs` | Managed image blobs |
| `/home/meow/secure/agentmemory0940` | Imported 0.9.40 file state standby, kept for rollback |

Keep at least 15 GB free on the LUKS volume. Tantivy segment merges and Neo4j graph migration both need temporary space.

## 2. Database services

All three databases must bind to `127.0.0.1` only. On this host they run under pm2 (`postgres`, `neo4j`, `qdrant`) so they restart automatically.

* PostgreSQL 18: database `agentmemory`, user `agentmemory`, table `agentmemory_kv (scope, key, value, updated_at)` with a primary key on `(scope, key)`.
* Qdrant: collection `agentmemory_vectors`, vector size 3072, cosine distance, API key set in `.env`.
* Neo4j Community: database `neo4j`, labels `AgentMemoryGraphNode`, `AgentMemoryGraphKV`, relationship `AGENTMEMORY_GRAPH_EDGE`, bolt on `127.0.0.1:7687`.

Neo4j Community re-applies `auth.ini` on every restart. If you rotate the Neo4j password, update the initial password with `neo4j-admin dbms set-initial-password` while the database is stopped AND update `AGENTMEMORY_NEO4J_PASSWORD` in `.env`.

Tantivy needs no daemon. Its path is set by `AGENTMEMORY_TANTIVY_PATH` and the native binding creates the index on first boot.

## 3. Network isolation

* Bind REST `3111`, viewer `4113`, engine `49134`, Postgres `5432`, Qdrant `6333`, Neo4j `7474` and `7687` to localhost.
* Restrict local ports with a uid based firewall rule that allows only `meow` and root.
* SSH accepts key authentication only (`PasswordAuthentication no`).
* Do not expose the viewer or REST API to the public internet.

## 4. Build the fork locally

The active branch is `upgrade/0.9.40-external-backends-wired` in `/home/meow/ext0940` (a git worktree of `/home/meow/agentmemory`).

```bash
cd /home/meow/ext0940
npm ci
npm run typecheck
npm run build
npm test
```

Pause the local tunnel while running `npm test`. The `cli-console` test calls `http://localhost:3111/agentmemory/livez`, and a live tunnel makes it discover the running server's viewer port instead of the test default.

The test suite has 7,582 passing tests and 18 skipped tests.

Copy the built tree without `node_modules` and `.git`:

```bash
cd /home/meow/ext0940
tar --exclude=node_modules --exclude=.git --exclude=test --exclude=eval \
    --exclude=benchmark --exclude=docs --exclude=website \
    -cf /tmp/ext0940-src.tar .
scp -i ~/.ssh/id_ed25519 /tmp/ext0940-src.tar meow@137.23.44.237:/tmp/
ssh -i ~/.ssh/id_ed25519 meow@137.23.44.237 'mkdir -p /home/meow/ext0940 && tar -xf /tmp/ext0940-src.tar -C /home/meow/ext0940'
```

On the server, combine the 0.9.40 base dependencies with the three external backend bindings:

```bash
rm -rf /home/meow/ext0940/node_modules
cp -a /home/meow/bench0940/node_modules /home/meow/ext0940/node_modules
for p in "@oxdev03/node-tantivy-binding" "neo4j-driver" "pg"; do
  rm -rf "/home/meow/ext0940/node_modules/$p"
  cp -a "/home/meow/agentmemory/node_modules/$p" "/home/meow/ext0940/node_modules/$p"
done
```

## 5. Server environment

Write `/home/meow/.agentmemory/.env` with mode 600. Replace the values marked `REPLACE` with your own secrets. Keep `OPENCODE_GO_MODEL` quoted, otherwise `#max` becomes a shell comment.

```text
AGENTMEMORY_DATA_DIR=/home/meow/ext0940/data
AGENTMEMORY_ENV_FILE=/home/meow/.agentmemory/.env
AGENTMEMORY_SECRET=REPLACE_RANDOM_HEX
III_REST_PORT=3111
III_VIEWER_PORT=4113
III_ENGINE_PORT=49134
AGENTMEMORY_READY_TIMEOUT_MS=900000

AGENTMEMORY_LLM_PROVIDER=opencode-go
OPENCODE_GO_API_KEY=REPLACE
OPENCODE_GO_MODEL="beam-contributor#max"
OPENCODE_GO_SESSION=agentmemory-main
FALLBACK_PROVIDERS=gemini
GEMINI_MODEL=gemini-3.8-flash
GEMINI_MODEL_FALLBACKS=gemini-3.7-flash,gemini-3.6-flash
GEMINI_API_KEY=REPLACE
GEMINI_API_KEY_2=REPLACE
GEMINI_API_KEY_3=REPLACE

EMBEDDING_PROVIDER=gemini
GEMINI_EMBEDDING_MODEL=models/gemini-embedding-2
GEMINI_EMBEDDING_FALLBACK=models/gemini-embedding-001
GEMINI_EMBEDDING_DIMENSIONS=3072
BM25_WEIGHT=0.4
VECTOR_WEIGHT=0.6
AGENTMEMORY_QUERY_EMBEDDING_CACHE=true

AGENTMEMORY_METADATA_BACKEND=postgres
AGENTMEMORY_GRAPH_BACKEND=neo4j
AGENTMEMORY_LEXICAL_BACKEND=tantivy
AGENTMEMORY_VECTOR_BACKEND=qdrant
AGENTMEMORY_BLOB_BACKEND=filesystem

AGENTMEMORY_PG_HOST=127.0.0.1
AGENTMEMORY_PG_DATABASE=agentmemory
AGENTMEMORY_PG_USER=agentmemory
AGENTMEMORY_PG_PASSWORD=REPLACE
AGENTMEMORY_NEO4J_URL=neo4j://127.0.0.1:7687
AGENTMEMORY_NEO4J_USER=neo4j
AGENTMEMORY_NEO4J_PASSWORD=REPLACE
AGENTMEMORY_QDRANT_URL=http://127.0.0.1:6333
AGENTMEMORY_QDRANT_COLLECTION=agentmemory_vectors
AGENTMEMORY_QDRANT_API_KEY=REPLACE
AGENTMEMORY_TANTIVY_PATH=/home/meow/secure/agentmemory-home/tantivy
AGENTMEMORY_BLOB_ROOT=/home/meow/secure/agentmemory-home/blobs

GRAPH_EXTRACTION_ENABLED=true
AGENTMEMORY_SMART_SEARCH_GRAPH=false
AGENTMEMORY_AUTO_COMPRESS=true
AGENTMEMORY_AUTO_COMPRESS_CONCURRENCY=2
AGENTMEMORY_COMPRESS_CONCURRENCY=2
AGENTMEMORY_GRAPH_COMPACT_ON_BOOT=true
```

Keep a copy of the old 0.9.29 env at `~/services/.09429.env` for rollback.

## 6. Start the service

The 0.9.40 CLI in compose mode starts the iii engine, state worker, http worker and agentmemory worker, then exits with status 0. Running it under pm2 would make pm2 report a crashed process, so it is launched detached with `setsid nohup`.

```bash
bash /home/meow/services/start-agentmemory.sh
```

The script clears stale pid files, starts `dist/cli.mjs --tools all` from `/home/meow/ext0940`, and polls `/agentmemory/health` until it returns 200. Boot on the full corpus takes about 20 to 60 seconds. If startup takes longer under load, `AGENTMEMORY_READY_TIMEOUT_MS=900000` prevents the CLI from tearing down compose too early.

## 7. Local tunnel, watchdog and backup

On the local machine, three pm2 services manage the connection and backups:

* `tunnel-gargee`: key based SSH port forwarding for 3111, 3112, 4113, 6333, 6334, 7474 and 7687.
* `watchdog-gargee`: checks server reachability and restarts the tunnel if needed.
* `backup-gargee`: daily dump and local copy with 7 day retention.

Start them with `pm2 start tunnel-gargee`, `pm2 start watchdog-gargee` and `pm2 start backup-gargee`, then save the process list with `pm2 save`.

## 8. OpenCode client setup

Install the upstream V2 plugin from this fork:

```bash
mkdir -p ~/.config/opencode/plugins/agentmemory
cp /home/meow/ext0940/plugin/opencode/agentmemory-capture.ts \
   ~/.config/opencode/plugins/agentmemory/index.ts
```

Add `/home/meow/.config/opencode/plugins/agentmemory` to the `plugins` array in `~/.config/opencode/opencode.json`. Point the MCP server entry at `/home/meow/ext0940/dist/standalone.mjs`, with `AGENTMEMORY_URL=http://localhost:3111` and `AGENTMEMORY_SECRET` read from `{file:/home/meow/.config/opencode/secrets/agentmemory_secret}`.

Restart the OpenCode service so it loads the plugin.

## 9. Verification checklist

```bash
# Through the tunnel, on the local machine:
curl -H "Authorization: Bearer $(grep '^AGENTMEMORY_SECRET=' ~/proxmox-stuff/.env_creds | cut -d= -f2)" \
  http://127.0.0.1:3111/agentmemory/health
curl -H "Authorization: Bearer $(grep '^AGENTMEMORY_SECRET=' ~/proxmox-stuff/.env_creds | cut -d= -f2)" \
  http://127.0.0.1:3111/agentmemory/counts
curl -H "Authorization: Bearer $(grep '^AGENTMEMORY_SECRET=' ~/proxmox-stuff/.env_creds | cut -d= -f2)" \
  http://127.0.0.1:3111/agentmemory/graph/index
```

* Health returns `connectionState: "connected"` and `circuitBreaker.state: "closed"`.
* Counts show observations, sessions and memories from PostgreSQL, not an empty file store.
* `/agentmemory/graph/index` shows `ready: true` after migration. If it says `needs-migration`, follow the operations guide.
* Open `http://localhost:4113` and confirm the five Overview cards and the All Time activity chart.
* Run `bash ~/backup-gargee.sh` once and check `~/backups/gargee/last-success`.
