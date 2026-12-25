# Installing this fork from scratch

This guide takes a clean Linux machine with Node installed and ends with a working AgentMemory 0.9.40 fork backed by PostgreSQL, Qdrant, Neo4j and Tantivy. It uses placeholders for secrets and generic paths you can change to suit your setup.

Nothing here assumes an existing server or existing data.

## Step 1: Install prerequisites

You need:

* Node.js 24 or 26 with npm
* Docker and Docker Compose (recommended for the three databases), or native installs of PostgreSQL 18, Qdrant and Neo4j Community
* An LLM API key for auto compression and summaries
* An embedding provider key (this guide uses Gemini with 3072 dimensions)

Create a working directory and clone this fork:

```bash
mkdir -p ~/agentmemory && cd ~/agentmemory
git clone <your-fork-url> .
npm ci
npm run build
```

Verify the build before touching any config:

```bash
npm run typecheck
npm test
```

Pause any existing AgentMemory daemon on port 3111 while running the test suite, because `test/cli-console.test.ts` probes `localhost:3111`.

## Step 2: Start the databases on localhost

Save this as `docker-compose.yml` in your working directory and run `docker compose up -d`. Every port is bound to `127.0.0.1` only. Replace the passwords with your own strong values.

```yaml
services:
  postgres:
    image: postgres:18
    environment:
      POSTGRES_USER: agentmemory
      POSTGRES_PASSWORD: CHANGE_PG_PASSWORD
      POSTGRES_DB: agentmemory
    ports:
      - "127.0.0.1:5432:5432"
    volumes:
      - pg-data:/var/lib/postgresql/data

  qdrant:
    image: qdrant/qdrant:latest
    environment:
      QDRANT__SERVICE__API_KEY: CHANGE_QDRANT_KEY
    ports:
      - "127.0.0.1:6333:6333"
    volumes:
      - qdrant-data:/qdrant/storage

  neo4j:
    image: neo4j:5-community
    environment:
      NEO4J_AUTH: neo4j/CHANGE_NEO4J_PASSWORD
    ports:
      - "127.0.0.1:7474:7474"
      - "127.0.0.1:7687:7687"
    volumes:
      - neo4j-data:/data

volumes:
  pg-data:
  qdrant-data:
  neo4j-data:
```

Create the KV table in PostgreSQL:

```bash
docker compose exec postgres psql -U agentmemory -d agentmemory -c "
CREATE TABLE IF NOT EXISTS agentmemory_kv (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);"
```

Create the Qdrant collection with 3072 dimensions:

```bash
curl -X PUT -H "api-key: CHANGE_QDRANT_KEY" -H "Content-Type: application/json" \
  http://127.0.0.1:6333/collections/agentmemory_vectors \
  -d '{"vectors": {"size": 3072, "distance": "Cosine"}}'
```

The worker creates the Neo4j constraints on first boot.

## Step 3: Write the worker environment

Create `~/.agentmemory/.env` with mode 600. Generate a secret with `openssl rand -hex 32`. Keep `OPENCODE_GO_MODEL` quoted so `#max` is not treated as a shell comment.

```text
AGENTMEMORY_DATA_DIR=~/.agentmemory
AGENTMEMORY_ENV_FILE=~/.agentmemory/.env
AGENTMEMORY_SECRET=REPLACE_RANDOM_HEX
III_REST_PORT=3111
III_VIEWER_PORT=4113
III_ENGINE_PORT=49134
AGENTMEMORY_READY_TIMEOUT_MS=900000

# LLM (OpenCode Go with Gemini fallback)
AGENTMEMORY_LLM_PROVIDER=opencode-go
OPENCODE_GO_API_KEY=REPLACE
OPENCODE_GO_MODEL="beam-contributor#max"
FALLBACK_PROVIDERS=gemini
GEMINI_MODEL=gemini-3.8-flash
GEMINI_MODEL_FALLBACKS=gemini-3.7-flash,gemini-3.6-flash
GEMINI_API_KEY=REPLACE
GEMINI_API_KEY_2=REPLACE
GEMINI_API_KEY_3=REPLACE

# Embeddings (3072 dims to match Qdrant)
EMBEDDING_PROVIDER=gemini
GEMINI_EMBEDDING_MODEL=models/gemini-embedding-2
GEMINI_EMBEDDING_FALLBACK=models/gemini-embedding-001
GEMINI_EMBEDDING_DIMENSIONS=3072
BM25_WEIGHT=0.4
VECTOR_WEIGHT=0.6
AGENTMEMORY_QUERY_EMBEDDING_CACHE=true

# External backends (opt in; unset for upstream file state)
AGENTMEMORY_METADATA_BACKEND=postgres
AGENTMEMORY_GRAPH_BACKEND=neo4j
AGENTMEMORY_LEXICAL_BACKEND=tantivy
AGENTMEMORY_VECTOR_BACKEND=qdrant
AGENTMEMORY_BLOB_BACKEND=filesystem

AGENTMEMORY_PG_HOST=127.0.0.1
AGENTMEMORY_PG_DATABASE=agentmemory
AGENTMEMORY_PG_USER=agentmemory
AGENTMEMORY_PG_PASSWORD=CHANGE_PG_PASSWORD
AGENTMEMORY_NEO4J_URL=neo4j://127.0.0.1:7687
AGENTMEMORY_NEO4J_USER=neo4j
AGENTMEMORY_NEO4J_PASSWORD=CHANGE_NEO4J_PASSWORD
AGENTMEMORY_QDRANT_URL=http://127.0.0.1:6333
AGENTMEMORY_QDRANT_COLLECTION=agentmemory_vectors
AGENTMEMORY_QDRANT_API_KEY=CHANGE_QDRANT_KEY
AGENTMEMORY_TANTIVY_PATH=~/.agentmemory/tantivy
AGENTMEMORY_BLOB_ROOT=~/.agentmemory/blobs

GRAPH_EXTRACTION_ENABLED=true
AGENTMEMORY_SMART_SEARCH_GRAPH=false
AGENTMEMORY_AUTO_COMPRESS=true
AGENTMEMORY_AUTO_COMPRESS_CONCURRENCY=2
AGENTMEMORY_COMPRESS_CONCURRENCY=2
```

If you use a different LLM or embedding provider, set `AGENTMEMORY_LLM_PROVIDER` and `EMBEDDING_PROVIDER` accordingly and match the Qdrant collection dimensions to the model output.

## Step 4: Start the worker

In 0.9.40 compose mode, `dist/cli.mjs` starts the iii engine, state worker, HTTP worker and agentmemory worker, then exits 0. Do not run it under pm2 or systemd as a normal long running foreground process, because the supervisor would report it as stopped or killed. Launch it detached:

```bash
cd ~/agentmemory
set -a; source ~/.agentmemory/.env; set +a
setsid nohup node dist/cli.mjs --tools all > agentmemory.log 2>&1 < /dev/null &
```

Wait for readiness:

```bash
SEC=$(grep '^AGENTMEMORY_SECRET=' ~/.agentmemory/.env | cut -d= -f2)
for i in $(seq 1 60); do
  curl -fsS -m 5 -o /dev/null -H "Authorization: Bearer $SEC" \
    http://127.0.0.1:3111/agentmemory/health && break
  sleep 3
done
```

On a fresh install this takes a few seconds. On a large migrated corpus it can take 20 to 60 seconds, which is why `AGENTMEMORY_READY_TIMEOUT_MS=900000` is set.

## Step 5: Wire an OpenCode client

Copy the V2 capture plugin into your OpenCode plugins directory:

```bash
mkdir -p ~/.config/opencode/plugins/agentmemory
cp plugin/opencode/agentmemory-capture.ts ~/.config/opencode/plugins/agentmemory/index.ts
```

Add the plugin path to `~/.config/opencode/opencode.json`:

```json
"plugins": [
  "~/.config/opencode/plugins/agentmemory"
]
```

Add an MCP server entry pointing at the standalone MCP bundled with this fork:

```json
"mcp": {
  "servers": {
    "agentmemory": {
      "type": "local",
      "command": ["node", "/absolute/path/to/agentmemory/dist/standalone.mjs"],
      "environment": {
        "AGENTMEMORY_URL": "http://localhost:3111",
        "AGENTMEMORY_TOOLS": "all",
        "AGENTMEMORY_SECRET": "{file:/path/to/your/secret/file}"
      },
      "disabled": false
    }
  }
}
```

Restart OpenCode so it loads the plugin. Any MCP capable client can use the same `AGENTMEMORY_URL` and `AGENTMEMORY_SECRET`.

## Step 6: Optional hardening

* Keep REST (3111), viewer (4113), engine (49134), Postgres (5432), Qdrant (6333) and Neo4j (7474, 7687) bound to localhost.
* Add a local firewall or uid based rule so only your user and root can reach those ports.
* For remote access, use a key based SSH tunnel instead of exposing ports publicly:

```bash
ssh -N \
  -L 3111:127.0.0.1:3111 \
  -L 4113:127.0.0.1:4113 \
  user@your-host
```

* If the host is shared or untrusted, put the database and index directories on an encrypted volume and keep the encryption key on your local machine only.

## Step 7: Verify everything

```bash
SEC=$(grep '^AGENTMEMORY_SECRET=' ~/.agentmemory/.env | cut -d= -f2)

# Health
curl -H "Authorization: Bearer $SEC" http://127.0.0.1:3111/agentmemory/health

# Counts (should show PG backed observations and sessions)
curl -H "Authorization: Bearer $SEC" http://127.0.0.1:3111/agentmemory/counts

# Graph index status (needs migration on a legacy store)
curl -H "Authorization: Bearer $SEC" http://127.0.0.1:3111/agentmemory/graph/index

# Search smoke test
curl -H "Authorization: Bearer $SEC" -H "Content-Type: application/json" \
  -d '{"query":"test recall","limit":3}' \
  http://127.0.0.1:3111/agentmemory/search
```

Open `http://localhost:4113` (or through your SSH tunnel) and check the five Overview cards and the All Time activity chart. See [docs/fork-operations.md](fork-operations.md) for graph index migration, backups and troubleshooting.
