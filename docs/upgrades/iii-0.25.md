# Upgrading the AgentMemory runtime to iii 0.25

## This fork's setup

This fork runs AgentMemory 0.9.40 with PostgreSQL, Qdrant, Neo4j and Tantivy on localhost. Use [docs/fork-install.md](../fork-install.md) to build and start it, and [docs/fork-operations.md](../fork-operations.md) for backups and troubleshooting. Leaving the external backend switches unset restores upstream 0.9.40 file state. For OpenCode clients, the installation guide wires the V2 capture plugin at `plugin/opencode/agentmemory-capture.ts` and the standalone MCP at `dist/standalone.mjs`.

AgentMemory currently pins the engine, `iii-sdk` and `@iii-dev/helpers` to 0.25.1. Worker Compose starts the existing `state@0.22.22` and `http@0.22.8` registry workers with AgentMemory. Their versions are independent of the engine version.

## Before upgrading

Stop the running instance before replacing the checkout, then rebuild from this fork as in [fork-install.md](../fork-install.md):

```sh
# Stop the current daemon, then from the updated checkout:
npm ci
npm run build
set -a; source ~/.agentmemory/.env; set +a
setsid nohup node dist/cli.mjs --tools all > agentmemory.log 2>&1 < /dev/null &
```

Upstream's `npm install -g @agentmemory/agentmemory@latest` installs the stock file state package and does not configure this fork's databases. Replace `agentmemory` CLI invocations below with `node dist/cli.mjs` from the checkout.

Leave the service running and open a second terminal. If you set `AGENTMEMORY_SECRET` only in the first terminal, export the same value in the second. Run `node dist/cli.mjs status` with the same `--instance`, `--port` and `--data-dir` flags you used at startup. If you started the service with `III_REST_PORT=3211`, set it again in the second terminal or run `node dist/cli.mjs status --port 3211`.

Preserve the data directory and `~/.agentmemory`, including its secret and `.env`. The CLI will not adopt a running engine with a different version or overwrite a user-managed global iii binary. It can install the verified engine under `~/.agentmemory/bin` on macOS, Linux and native Windows.

Upstream file state remains at `state_store.db`; this upgrade does not convert or delete it. In this fork, durable records live in PostgreSQL, Qdrant, Neo4j and Tantivy (plus local blobs) when the external backend switches in [fork-install.md](../fork-install.md) are set, so back up all of those stores before upgrading as described in [fork-operations.md](../fork-operations.md). Docker deployments keep their persistent `/data` volume and use the shared `deploy/Dockerfile`. `AGENTMEMORY_USE_DOCKER` is no longer a CLI startup mode. Stop a legacy Docker-managed runtime using the command printed by the CLI, then follow the [deployment guide](../../deploy/README.md). Keep `AGENTMEMORY_STATE_BACKEND=redis` and `AGENTMEMORY_REDIS_URL` together when using Redis.

## Capabilities and compatibility

- MCP tools, HTTP routes, capture, recall, search, export/import and the AgentMemory viewer keep their existing interfaces.
- The viewer remains on port 3113 by default upstream (this fork's example `.env` sets `III_VIEWER_PORT=4113`). Live updates use authenticated SSE at `/agentmemory/viewer/events` on the REST port. Port 3112 is no longer used.
- `/agentmemory/status` reports the configured engine pin as `service.enginePinnedVersion`, replacing the old `engineVersion` field. This is the supported version, not a probe of an arbitrary remote engine.
- `registerTrigger` and `registerTriggerType` remain supported by iii 0.25, with deprecation warnings. HTTP and state providers still use these APIs; their warnings do not mean route registration failed.
- iii 0.25 can dispatch calls to a worker's own functions locally. Engine-side spans differ for those calls; SDK tracing and state-worker persistence still apply.
- Local dispatch is on by default, so AgentMemory's internal calls to its own functions run in-process and produce only the SDK's execute span, not an engine call span. Set `AGENTMEMORY_LOCAL_DISPATCH=false` for full engine traces at the cost of a round trip per call.

## Retired engine console

iii 0.25 removes the bundled console. `agentmemory console` prints migration guidance and the selected viewer URL; it does not install or launch an engine console. `--console-port` and forwarded console flags no longer launch a service. The AgentMemory viewer and `agentmemory status` remain available. See the [upstream console guidance](https://github.com/iii-hq/iii/blob/iii/v0.25.0/docs/using-iii/console.mdx) for the separate ADE console. ADE also defaults to port 3113, so give it a different port if you add it to a custom deployment alongside the AgentMemory viewer.

Custom `iii-config.yaml` files and `AGENTMEMORY_III_CONFIG` are no longer used by the CLI. It generates an isolated Worker Compose project in the chosen data directory. The old `iii worker add` command is also gone. Declare extra workers under `containers` in a custom Compose manifest; changes to the CLI-generated manifest are overwritten on the next start. Keep custom deployments separate and consult the [iii 0.25 migration guide](https://github.com/iii-hq/iii/blob/iii/v0.25.0/docs/upgrading/from-0-24-x.mdx).
