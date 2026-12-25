# Raycast and Raycast Agents

## This fork's setup

This fork runs AgentMemory 0.9.40 with PostgreSQL, Qdrant, Neo4j and Tantivy on localhost. Follow [docs/fork-install.md](../fork-install.md) to build the checkout and start the daemon with `node dist/cli.mjs --tools all`; leaving the external backend switches unset restores upstream 0.9.40 file state. The example `.env` sets the REST API on 3111 and the viewer on 4113. For OpenCode clients, that guide wires the V2 capture plugin at `plugin/opencode/agentmemory-capture.ts` and the standalone MCP at `dist/standalone.mjs`.

Raycast has two places that can use AgentMemory:

- **Raycast AI** in the launcher: AI Chat, Quick AI and AI Commands.
- **Raycast Agents**, the separate Mac app that runs Claude Code and Codex.

Both add an MCP server through their own settings. Neither reads a config file that `agentmemory connect` could write, so there is no connector command. Start this fork's daemon first, then follow the section for your app.

The server entry is the same everywhere. Replace the absolute path with your checkout's `dist/standalone.mjs`, the standalone MCP bundled with this fork:

```json
{
  "mcpServers": {
    "agentmemory": {
      "command": "node",
      "args": ["/absolute/path/to/agentmemory/dist/standalone.mjs"],
      "env": {
        "AGENTMEMORY_URL": "http://localhost:3111"
      }
    }
  }
}
```

Add `AGENTMEMORY_SECRET` to the entry's environment when your daemon requires it, keeping the value in your local environment or credential store rather than in committed configuration. For a remote daemon, use an authenticated HTTPS URL through a tunnel or TLS proxy and set the matching secret. Upstream's `npx -y @agentmemory/mcp` entry still works with stock file state, but it does not start this fork's databases.

## Raycast AI

MCP servers in Raycast AI need Raycast Pro. See [Model Context Protocol](https://manual.raycast.com/ai/model-context-protocol) in the Raycast Manual.

1. Run the **Install MCP Server** command.
2. Set **Transport** to **Standard Input/Output**.
3. Enter `node` as the **Command** and `/absolute/path/to/agentmemory/dist/standalone.mjs` as the **Arguments**. Name the server `agentmemory`. Add `AGENTMEMORY_URL` (and `AGENTMEMORY_SECRET` if needed) in the entry's environment.
4. Press **Install MCP Server**. Raycast starts the bridge and loads its tools.

To import instead, save the JSON above to a file, run **Import MCP Servers** and choose the file. Raycast saves imported servers without starting them, so start `agentmemory` from **Manage MCP Servers**.

Then type `@agentmemory` in AI Chat or Quick AI:

```text
@agentmemory what did we decide about the billing retry limit?
```

If the server does not start, check that `node dist/standalone.mjs` runs in a terminal and that the daemon on port 3111 is healthy, then restart Raycast so it reads your current `PATH`.

## Raycast Agents

See [MCP Connectors](https://manual.raycast.com/agents/connectors) in the Raycast Manual.

1. Open **Settings**, then **MCP Connectors**.
2. Select **See All**, then **Add Custom Connector**.
3. Paste the JSON above into the form to fill it in. Or set **Transport** to **Standard Input/Output**, **Command** to `node` and **Arguments** to `/absolute/path/to/agentmemory/dist/standalone.mjs`, with `AGENTMEMORY_URL` in the environment.
4. Select **Add Connector**.

In a thread, type `@` and choose `agentmemory` under **MCP Connectors**, or ask for what you need and let the agent pick it.

### Skills

Raycast Agents loads skills from `~/.claude/skills`, `~/.agents/skills` and `~/.config/agents/skills`. Skills you installed for Claude Code or Codex are already there. For a new setup, copy the skills from this checkout's `plugin/skills/` into one of those directories, or install the upstream skills once:

```bash
npx skills add rohitg00/agentmemory
```

The upstream command only installs skills; it does not configure this fork's databases or standalone MCP.

Check **Settings**, then **Skills**, for `recall` and `remember`.

### One setup for both apps

If you added AgentMemory to Raycast AI, Raycast Agents can use that server through the **Raycast** connector. In Raycast, open **Settings**, then **MCP**, turn on **Raycast MCP Server**, and switch `agentmemory` on under **Shared Extensions**, **MCP Servers**. It is off by default.

## Limits

- Nothing is captured automatically through these steps. The agent saves when you ask it to, or when a skill tells it to.
- Raycast Agents runs Claude Code and Codex. Whether the capture hooks of the AgentMemory plugin for those agents also run inside Raycast Agents has not been tested.
- These steps follow the Raycast Manual as of December 2026. They were not run in the apps when this guide was written, so report what you find in an [issue](https://github.com/rohitg00/agentmemory/issues).
