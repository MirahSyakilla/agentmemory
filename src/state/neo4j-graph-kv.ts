import neo4j, { type Driver } from "neo4j-driver";
import type { GraphEdge, GraphNode } from "../types.js";
import type { StateKVScanPage } from "./backend-kv.js";
import { logger } from "../logger.js";
import {
  applyJsonUpdate,
  baseGraphScope,
  isGraphScope,
  LEGACY_KV_GRAPH_OBSERVATION_INDEX,
  type StateKVBackend,
  type StateKVGraphNeighborhood,
  type StateKVGraphNodePage,
  type StateKVGraphObservationIndexEntry,
  type StateKVGraphQueryOptions,
} from "./backend-kv.js";
import { KV } from "./schema.js";

export interface Neo4jConfig {
  url: string;
  user?: string;
  password?: string;
  database?: string;
}

const GRAPH_OBSERVATION_INDEX_MERGE_MAX_ENTRIES = 1_000;
const GRAPH_OBSERVATION_INDEX_MERGE_MAX_NODE_IDS = 5_000;

interface Neo4jRecordLike {
  get(key: string): unknown;
}

function parseValue<T>(value: unknown): T | null {
  if (typeof value !== "string") return null;
  return JSON.parse(value) as T;
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    return null;
  }
  return value;
}

function parseStringList(value: unknown): string[] | null {
  const direct = stringList(value);
  if (direct) return direct;
  try {
    return stringList(parseValue<unknown>(value));
  } catch {
    return null;
  }
}

function escapeFullTextQuery(value: string): string {
  return value.replace(/[+\-=&|><!(){}[\]^"~*?:\\/]/g, "\\$&");
}

function neo4jLimit(value: number): ReturnType<typeof neo4j.int> {
  return neo4j.int(Math.max(1, Math.floor(value)));
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("Neo4j graph query aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

function awaitUntilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(abortError(signal)));

    work.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class Neo4jGraphKVBackend implements StateKVBackend {
  readonly name = "neo4j";
  private driver: Driver;
  private ready: Promise<void> | null = null;

  constructor(private config: Neo4jConfig) {
    const auth =
      config.user && config.password
        ? neo4j.auth.basic(config.user, config.password)
        : ({ scheme: "none" } as ReturnType<typeof neo4j.auth.basic>);
    this.driver = neo4j.driver(config.url, auth);
  }

  handles(scope: string): boolean {
    return isGraphScope(scope);
  }

  async ensureReady(): Promise<void> {
    if (!this.ready) this.ready = this.createConstraints();
    await this.ready;
  }

  async get<T = unknown>(scope: string, key: string): Promise<T | null> {
    await this.ensureReady();
    const baseScope = baseGraphScope(scope);
    const session = this.session();
    try {
      if (baseScope === KV.graphNodes) {
        const res = await session.run(
          "match (n:AgentMemoryGraphNode {id: $key}) return n.value as value limit 1",
          { key },
        );
        return parseValue<T>(res.records[0]?.get("value"));
      }
      if (baseScope === KV.graphEdges) {
        const res = await session.run(
          "match ()-[r:AGENTMEMORY_GRAPH_EDGE {id: $key}]->() return r.value as value limit 1",
          { key },
        );
        return parseValue<T>(res.records[0]?.get("value"));
      }
      if (baseScope === LEGACY_KV_GRAPH_OBSERVATION_INDEX) {
        const res = await session.run(
          `match (n:AgentMemoryGraphKV {scope: $scope, key: $key})
           return n.nodeIds as nodeIds, n.value as value limit 1`,
          { scope, key },
        );
        const record = res.records[0];
        const nodeIds = parseStringList(record?.get("nodeIds"));
        return nodeIds ? (nodeIds as T) : parseValue<T>(record?.get("value"));
      }
      const res = await session.run(
        `match (n:AgentMemoryGraphKV {scope: $scope, key: $key})
         return n.value as value limit 1`,
        { scope, key },
      );
      return parseValue<T>(res.records[0]?.get("value"));
    } finally {
      await session.close();
    }
  }

  async set<T = unknown>(scope: string, key: string, value: T): Promise<T> {
    await this.ensureReady();
    const baseScope = baseGraphScope(scope);
    const session = this.session();
    try {
      if (baseScope === KV.graphNodes) {
        await this.setGraphNode(session, key, value as GraphNode);
      } else if (baseScope === KV.graphEdges) {
        await this.setGraphEdge(session, key, value as GraphEdge);
      } else if (baseScope === LEGACY_KV_GRAPH_OBSERVATION_INDEX && stringList(value)) {
        const nodeIds = stringList(value)!;
        await session.run(
          `merge (n:AgentMemoryGraphKV {scope: $scope, key: $key})
           set n.value = $value,
               n.nodeIds = $nodeIds,
               n.updatedAt = datetime()`,
          { scope, key, value: JSON.stringify(nodeIds), nodeIds },
        );
      } else {
        await session.run(
          `merge (n:AgentMemoryGraphKV {scope: $scope, key: $key})
           set n.value = $value, n.updatedAt = datetime()`,
          { scope, key, value: JSON.stringify(value) },
        );
      }
      return value;
    } finally {
      await session.close();
    }
  }

  async batchGet<T = unknown>(entries: Array<{ scope: string; key: string }>): Promise<Array<T | null>> {
    if (!entries.length) return [];
    await this.ensureReady();
    const out = new Array<T | null>(entries.length).fill(null);
    const indexByKey = new Map<string, number[]>();
    const generic: Array<{ scope: string; key: string }> = [];
    const nodes: Array<{ key: string; indexes: number[] }> = [];
    const edges: Array<{ key: string; indexes: number[] }> = [];
    const nodeByKey = new Map<string, number[]>();
    const edgeByKey = new Map<string, number[]>();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const baseScope = baseGraphScope(entry.scope);
      if (baseScope === KV.graphNodes) {
        const existing = nodeByKey.get(entry.key);
        if (existing) existing.push(i);
        else {
          const indexes = [i];
          nodeByKey.set(entry.key, indexes);
          nodes.push({ key: entry.key, indexes });
        }
        continue;
      }
      if (baseScope === KV.graphEdges) {
        const existing = edgeByKey.get(entry.key);
        if (existing) existing.push(i);
        else {
          const indexes = [i];
          edgeByKey.set(entry.key, indexes);
          edges.push({ key: entry.key, indexes });
        }
        continue;
      }
      if (baseScope === LEGACY_KV_GRAPH_OBSERVATION_INDEX) {
        out[i] = await this.get<T>(entry.scope, entry.key);
        continue;
      }
      const lookup = `${entry.scope}\u0000${entry.key}`;
      const existing = indexByKey.get(lookup);
      if (existing) existing.push(i);
      else {
        indexByKey.set(lookup, [i]);
        generic.push({ scope: entry.scope, key: entry.key });
      }
    }
    const session = this.session();
    try {
      for (let start = 0; start < generic.length; start += 500) {
        const chunk = generic.slice(start, start + 500);
        const res = await session.run(
          `UNWIND $entries AS entry
           MATCH (n:AgentMemoryGraphKV {scope: entry.scope, key: entry.key})
           RETURN entry.scope AS scope, entry.key AS key, n.value AS value`,
          { entries: chunk },
        );
        for (const record of res.records) {
          const scope = record.get("scope");
          const key = record.get("key");
          if (typeof scope !== "string" || typeof key !== "string") continue;
          const indexes = indexByKey.get(`${scope}\u0000${key}`);
          if (!indexes) continue;
          const value = parseValue<T>(record.get("value"));
          for (const index of indexes) out[index] = value;
        }
      }
      for (let start = 0; start < nodes.length; start += 500) {
        const chunk = nodes.slice(start, start + 500);
        const res = await session.run(
          `UNWIND $ids AS id
           MATCH (n:AgentMemoryGraphNode {id: id})
           RETURN n.id AS id, n.value AS value`,
          { ids: chunk.map((entry) => entry.key) },
        );
        const byId = new Map(chunk.map((entry) => [entry.key, entry.indexes]));
        for (const record of res.records) {
          const id = record.get("id");
          if (typeof id !== "string") continue;
          const indexes = byId.get(id);
          if (!indexes) continue;
          const value = parseValue<T>(record.get("value"));
          for (const index of indexes) out[index] = value;
        }
      }
      for (let start = 0; start < edges.length; start += 500) {
        const chunk = edges.slice(start, start + 500);
        const res = await session.run(
          `UNWIND $ids AS id
           MATCH ()-[r:AGENTMEMORY_GRAPH_EDGE {id: id}]->()
           RETURN r.id AS id, r.value AS value`,
          { ids: chunk.map((entry) => entry.key) },
        );
        const byId = new Map(chunk.map((entry) => [entry.key, entry.indexes]));
        for (const record of res.records) {
          const id = record.get("id");
          if (typeof id !== "string") continue;
          const indexes = byId.get(id);
          if (!indexes) continue;
          const value = parseValue<T>(record.get("value"));
          for (const index of indexes) out[index] = value;
        }
      }
    } finally {
      await session.close();
    }
    return out;
  }

  async batchApply(writes: Array<{ scope: string; key: string; value: unknown | null }>): Promise<void> {
    if (!writes.length) return;
    await this.ensureReady();
    const upserts: Array<{ scope: string; key: string; value: string }> = [];
    const deletes: Array<{ scope: string; key: string }> = [];
    const special: Array<{ scope: string; key: string; value: unknown | null }> = [];
    for (const write of writes) {
      const baseScope = baseGraphScope(write.scope);
      if (baseScope === KV.graphNodes || baseScope === KV.graphEdges || baseScope === LEGACY_KV_GRAPH_OBSERVATION_INDEX) {
        special.push(write);
        continue;
      }
      if (write.value === null) deletes.push({ scope: write.scope, key: write.key });
      else upserts.push({ scope: write.scope, key: write.key, value: JSON.stringify(write.value) });
    }
    for (const write of special) {
      if (write.value === null) await this.delete(write.scope, write.key);
      else await this.set(write.scope, write.key, write.value);
    }
    if (!upserts.length && !deletes.length) return;
    const session = this.session();
    try {
      await session.executeWrite(async (tx) => {
        for (let start = 0; start < upserts.length; start += 500) {
          await tx.run(
            `UNWIND $rows AS row
             MERGE (n:AgentMemoryGraphKV {scope: row.scope, key: row.key})
             SET n.value = row.value, n.updatedAt = datetime()`,
            { rows: upserts.slice(start, start + 500) },
          );
        }
        for (let start = 0; start < deletes.length; start += 500) {
          await tx.run(
            `UNWIND $rows AS row
             MATCH (n:AgentMemoryGraphKV {scope: row.scope, key: row.key})
             DELETE n`,
            { rows: deletes.slice(start, start + 500) },
          );
        }
      });
    } finally {
      await session.close();
    }
  }

  async update<T = unknown>(
    scope: string,
    key: string,
    ops: Array<{ type: string; path: string; value?: unknown }>,
  ): Promise<T> {
    const current = await this.get<T>(scope, key);
    const next = applyJsonUpdate(current, ops);
    await this.set(scope, key, next);
    return next;
  }

  async delete(scope: string, key: string): Promise<void> {
    await this.ensureReady();
    const baseScope = baseGraphScope(scope);
    const session = this.session();
    try {
      if (baseScope === KV.graphNodes) {
        await session.run(
          "match (n:AgentMemoryGraphNode {id: $key}) detach delete n",
          { key },
        );
      } else if (baseScope === KV.graphEdges) {
        await session.run(
          "match ()-[r:AGENTMEMORY_GRAPH_EDGE {id: $key}]->() delete r",
          { key },
        );
      } else {
        await session.run(
          "match (n:AgentMemoryGraphKV {scope: $scope, key: $key}) delete n",
          { scope, key },
        );
      }
    } finally {
      await session.close();
    }
  }

  async list<T = unknown>(scope: string): Promise<T[]> {
    return this.listInternal<T>(scope);
  }

  async scanPage<T = unknown>(
    scope: string,
    afterKey: string,
    limit: number,
  ): Promise<StateKVScanPage<T>> {
    await this.ensureReady();
    const take = Math.max(1, Math.floor(limit));
    const baseScope = baseGraphScope(scope);
    const session = this.session();
    try {
      let query: string;
      let params: Record<string, unknown>;
      const cypherTake = neo4jLimit(take + 1);
      if (baseScope === KV.graphNodes) {
        query = `match (n:AgentMemoryGraphNode) where n.id > $after return n.id as key, n.value as value order by n.id limit $take`;
        params = { after: afterKey, take: cypherTake };
      } else if (baseScope === KV.graphEdges) {
        query = `match ()-[r:AGENTMEMORY_GRAPH_EDGE]->() where r.id > $after return r.id as key, r.value as value order by r.id limit $take`;
        params = { after: afterKey, take: cypherTake };
      } else if (baseScope === LEGACY_KV_GRAPH_OBSERVATION_INDEX) {
        query = `match (n:AgentMemoryGraphKV {scope: $scope}) where n.key > $after return n.key as key, n.nodeIds as nodeIds, n.value as value order by n.key limit $take`;
        params = { scope, after: afterKey, take: cypherTake };
      } else {
        query = `match (n:AgentMemoryGraphKV {scope: $scope}) where n.key > $after return n.key as key, n.value as value order by n.key limit $take`;
        params = { scope, after: afterKey, take: cypherTake };
      }
      const res = await session.run(query, params);
      const rows = res.records.slice(0, take).map((record: Neo4jRecordLike) => {
        const value = baseScope === LEGACY_KV_GRAPH_OBSERVATION_INDEX
          ? (parseStringList(record.get("nodeIds")) ?? parseValue<T>(record.get("value")))
          : parseValue<T>(record.get("value"));
        return { key: String(record.get("key")), value: value as T };
      });
      const hasMore = res.records.length > take;
      return {
        entries: rows,
        nextCursor: hasMore && rows.length ? rows[rows.length - 1]!.key : null,
        hasMore,
      };
    } finally {
      await session.close();
    }
  }

  async listWithTimeout<T = unknown>(
    scope: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T[]> {
    const controller = new AbortController();
    const boundedTimeoutMs = Math.max(1, Math.floor(timeoutMs));
    const onAbort = () => controller.abort(signal?.reason);
    const timer = setTimeout(() => {
      const error = new Error(
        `Neo4j graph query timed out after ${boundedTimeoutMs}ms`,
      );
      error.name = "TimeoutError";
      controller.abort(error);
    }, boundedTimeoutMs);

    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    const work = this.listInternal<T>(scope, boundedTimeoutMs, controller.signal);
    try {
      return await awaitUntilAborted(work, controller.signal);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private async listInternal<T = unknown>(
    scope: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T[]> {
    throwIfAborted(signal);
    await this.ensureReady();
    throwIfAborted(signal);
    const session = this.session();
    let sessionClosed = false;
    const closeSession = () => {
      if (sessionClosed) return;
      sessionClosed = true;
      // Closing a Neo4j session cancels pending result streams. Do not await
      // here: the caller's wall-clock deadline must win over cleanup latency.
      void session.close().catch(() => {});
    };
    signal?.addEventListener("abort", closeSession, { once: true });
    const transactionConfig = timeoutMs ? { timeout: timeoutMs } : undefined;
    const baseScope = baseGraphScope(scope);
    try {
      if (baseScope === KV.graphNodes) {
        const res = await session.run(
          "match (n:AgentMemoryGraphNode) return n.value as value order by n.updatedAt",
          undefined,
          transactionConfig,
        );
        throwIfAborted(signal);
        return res.records
          .map((record: Neo4jRecordLike) => parseValue<T>(record.get("value")))
          .filter((value: T | null): value is T => value !== null);
      }
      if (baseScope === KV.graphEdges) {
        const res = await session.run(
          "match ()-[r:AGENTMEMORY_GRAPH_EDGE]->() return r.value as value order by r.updatedAt",
          undefined,
          transactionConfig,
        );
        throwIfAborted(signal);
        return res.records
          .map((record: Neo4jRecordLike) => parseValue<T>(record.get("value")))
          .filter((value: T | null): value is T => value !== null);
      }
      if (baseScope === LEGACY_KV_GRAPH_OBSERVATION_INDEX) {
        const res = await session.run(
          `match (n:AgentMemoryGraphKV {scope: $scope})
           return n.nodeIds as nodeIds, n.value as value order by n.updatedAt`,
          { scope },
          transactionConfig,
        );
        throwIfAborted(signal);
        return res.records
          .map((record: Neo4jRecordLike) => {
            const nodeIds = parseStringList(record.get("nodeIds"));
            return nodeIds ? (nodeIds as T) : parseValue<T>(record.get("value"));
          })
          .filter((value: T | null): value is T => value !== null);
      }
      const res = await session.run(
        `match (n:AgentMemoryGraphKV {scope: $scope})
         return n.value as value order by n.updatedAt`,
        { scope },
        transactionConfig,
      );
      throwIfAborted(signal);
      return res.records
        .map((record: Neo4jRecordLike) => parseValue<T>(record.get("value")))
        .filter((value: T | null): value is T => value !== null);
    } finally {
      signal?.removeEventListener("abort", closeSession);
      if (!sessionClosed) await session.close();
    }
  }

  async findGraphNodesByNames(
    names: string[],
    limit: number,
    options: StateKVGraphQueryOptions = {},
  ): Promise<GraphNode[]> {
    const searchNames = [
      ...new Set(
        names
          .map((name) => name.trim().normalize("NFKC").toLowerCase())
          .filter(Boolean),
      ),
    ];
    if (searchNames.length === 0) return [];
    return this.withGraphSession(options, async (session, transactionConfig) => {
      const safeQuery = searchNames
        .map((name) => `${escapeFullTextQuery(name)}*`)
        .join(" OR ");
      const res = await session.run(
        `call db.index.fulltext.queryNodes(
           $indexName, $query
         ) yield node, score
         where coalesce(node.stale, false) = false
         return node.value as value order by score desc limit $limit`,
        {
          indexName: "agentmemory_graph_node_name_fulltext",
          query: safeQuery,
          limit: neo4jLimit(Math.min(100, limit)),
        },
        transactionConfig,
      );
      return res.records
        .map((record: Neo4jRecordLike) => parseValue<GraphNode>(record.get("value")))
        .filter((value: GraphNode | null): value is GraphNode => value !== null);
    });
  }

  async findGraphNodesByObservationIds(
    observationIds: string[],
    limit: number,
    options: StateKVGraphQueryOptions = {},
  ): Promise<GraphNode[]> {
    const ids = [...new Set(observationIds.filter(Boolean))];
    if (ids.length === 0) return [];
    return this.withGraphSession(options, async (session, transactionConfig) => {
      const indexResult = await session.run(
        `match (i:AgentMemoryGraphKV {scope: $scope})
         where i.key in $observationIds
         return i.nodeIds as nodeIds, i.value as value`,
        { scope: LEGACY_KV_GRAPH_OBSERVATION_INDEX, observationIds: ids },
        transactionConfig,
      );
      const nodeIds = [
        ...new Set(
          indexResult.records.flatMap((record: Neo4jRecordLike) => {
            return (
              parseStringList(record.get("nodeIds")) ??
              parseStringList(record.get("value")) ??
              []
            );
          }),
        ),
      ];
      if (nodeIds.length === 0) return [];

      const nodesResult = await session.run(
        `match (n:AgentMemoryGraphNode)
         where n.id in $nodeIds and coalesce(n.stale, false) = false
         return n.value as value order by n.updatedAt desc limit $limit`,
        {
          nodeIds,
          limit: neo4jLimit(Math.min(100, limit)),
        },
        transactionConfig,
      );
      return nodesResult.records
        .map((record: Neo4jRecordLike) => parseValue<GraphNode>(record.get("value")))
        .filter((value: GraphNode | null): value is GraphNode => value !== null);
    });
  }

  async getGraphNeighborhood(
    nodeIds: string[],
    maxDepth: number,
    maxNodes: number,
    options: StateKVGraphQueryOptions = {},
  ): Promise<StateKVGraphNeighborhood> {
    const starts = [...new Set(nodeIds.filter(Boolean))];
    if (starts.length === 0) return { nodes: [], edges: [] };
    const depth = Math.max(0, Math.min(3, Math.floor(maxDepth)));
    const nodeLimit = Math.max(1, Math.min(500, Math.floor(maxNodes)));

    return this.withGraphSession<StateKVGraphNeighborhood>(
      options,
      async (session, transactionConfig): Promise<StateKVGraphNeighborhood> => {
      const nodeResult = await session.run(
        `match (n:AgentMemoryGraphNode)
         where n.id in $nodeIds and coalesce(n.stale, false) = false
         return n.value as value limit $limit`,
        { nodeIds: starts, limit: neo4jLimit(nodeLimit) },
        transactionConfig,
      );
      const nodes = nodeResult.records
        .map((record: Neo4jRecordLike) => parseValue<GraphNode>(record.get("value")))
        .filter((value: GraphNode | null): value is GraphNode => value !== null);
      if (nodes.length === 0 || depth === 0) return { nodes, edges: [] };

      const nodeById = new Map<string, GraphNode>(
        nodes.map((node: GraphNode): [string, GraphNode] => [node.id, node]),
      );
      const edgesById = new Map<string, GraphEdge>();
      let frontierIds = nodes.map((node: GraphNode) => node.id);
      const edgeLimit = Math.min(2000, Math.max(10, nodeLimit * 8));

      for (let level = 0; level < depth && frontierIds.length > 0; level++) {
        const edgeResult = await session.run(
          `match (source:AgentMemoryGraphNode)-[r:AGENTMEMORY_GRAPH_EDGE]-(target:AgentMemoryGraphNode)
           where source.id in $frontierIds
             and coalesce(source.stale, false) = false
             and coalesce(target.stale, false) = false
             and coalesce(r.stale, false) = false
           with target, r order by coalesce(r.weight, 0) desc limit $limit
           return target.value as targetValue, r.value as edgeValue
          `,
          {
            frontierIds,
            limit: neo4jLimit(edgeLimit),
          },
          transactionConfig,
        );
        const nextFrontier: string[] = [];
        for (const record of edgeResult.records) {
          const edge = parseValue<GraphEdge>(record.get("edgeValue"));
          const target = parseValue<GraphNode>(record.get("targetValue"));
          if (edge) edgesById.set(edge.id, edge);
          if (target && !nodeById.has(target.id) && nodeById.size < nodeLimit) {
            nodeById.set(target.id, target);
            nextFrontier.push(target.id);
          }
        }
        frontierIds = nextFrontier;
      }

      const neighborhoodIds = [...nodeById.keys()];
      const edges = [...edgesById.values()].filter(
        (edge) =>
          neighborhoodIds.includes(edge.sourceNodeId) &&
          neighborhoodIds.includes(edge.targetNodeId),
      );
      return { nodes: [...nodeById.values()], edges };
      },
    );
  }

  async pageGraphNodes(
    afterId: string,
    limit: number,
    options: StateKVGraphQueryOptions = {},
  ): Promise<StateKVGraphNodePage> {
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    return this.withGraphSession(options, async (session, transactionConfig) => {
      const result = await session.run(
        `match (n:AgentMemoryGraphNode)
         where n.id > $afterId and coalesce(n.stale, false) = false
         return n.id as id, n.value as value
         order by id asc
         limit $limit`,
        {
          afterId,
          limit: neo4jLimit(boundedLimit + 1),
        },
        transactionConfig,
      );
      const records = result.records.slice(0, boundedLimit);
      const lastRecord = records[records.length - 1];
      return {
        nodes: records
          .map((record: Neo4jRecordLike) => {
            const node = parseValue<GraphNode>(record.get("value"));
            const id = record.get("id");
            return node && typeof id === "string" ? { ...node, id } : null;
          })
          .filter((node: GraphNode | null): node is GraphNode => node !== null),
        nextCursor:
          typeof lastRecord?.get("id") === "string"
            ? lastRecord.get("id")
            : null,
        hasMore: result.records.length > boundedLimit,
      };
    });
  }

  async mergeGraphObservationIndex(
    entries: StateKVGraphObservationIndexEntry[],
    options: StateKVGraphQueryOptions = {},
  ): Promise<void> {
    const normalized = entries
      .map((entry) => ({
        observationId: entry.observationId.trim(),
        nodeIds: [...new Set(entry.nodeIds.filter(Boolean))],
      }))
      .filter((entry) => entry.observationId && entry.nodeIds.length > 0);
    if (normalized.length === 0) return;

    const batches: StateKVGraphObservationIndexEntry[][] = [];
    let batch: StateKVGraphObservationIndexEntry[] = [];
    let nodeIdCount = 0;
    for (const entry of normalized) {
      if (
        batch.length > 0 &&
        (batch.length >= GRAPH_OBSERVATION_INDEX_MERGE_MAX_ENTRIES ||
          nodeIdCount + entry.nodeIds.length >
            GRAPH_OBSERVATION_INDEX_MERGE_MAX_NODE_IDS)
      ) {
        batches.push(batch);
        batch = [];
        nodeIdCount = 0;
      }
      batch.push(entry);
      nodeIdCount += entry.nodeIds.length;
    }
    if (batch.length > 0) batches.push(batch);

    await this.withGraphSession(options, async (session, transactionConfig) => {
      for (const batchEntries of batches) {
        await session.run(
          `unwind $entries as entry
           merge (i:AgentMemoryGraphKV {
             scope: $scope,
             key: entry.observationId
           })
           on create set i.value = $emptyValue, i.nodeIds = []
           with i, entry, coalesce(i.nodeIds, []) as existingNodeIds
           with i, existingNodeIds,
             [nodeId in entry.nodeIds where not nodeId in existingNodeIds] as additions
           set i.nodeIds = existingNodeIds + additions,
               i.updatedAt = datetime()`,
          {
            scope: LEGACY_KV_GRAPH_OBSERVATION_INDEX,
            entries: batchEntries,
            emptyValue: JSON.stringify([]),
          },
          transactionConfig,
        );
      }
    });
  }

  private async withGraphSession<T>(
    options: StateKVGraphQueryOptions,
    work: (
      session: ReturnType<Driver["session"]>,
      transactionConfig: { timeout: number } | undefined,
    ) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const timeoutMs =
      typeof options.timeoutMs === "number"
        ? Math.max(1, Math.floor(options.timeoutMs))
        : undefined;
    const onAbort = () => controller.abort(options.signal?.reason);
    const timer = timeoutMs
      ? setTimeout(() => {
          const error = new Error(
            `Neo4j graph query timed out after ${timeoutMs}ms`,
          );
          error.name = "TimeoutError";
          controller.abort(error);
        }, timeoutMs)
      : undefined;
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    const workPromise = this.withGraphSessionInternal(
      controller.signal,
      timeoutMs,
      work,
    );
    try {
      return await awaitUntilAborted(workPromise, controller.signal);
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async withGraphSessionInternal<T>(
    signal: AbortSignal,
    timeoutMs: number | undefined,
    work: (
      session: ReturnType<Driver["session"]>,
      transactionConfig: { timeout: number } | undefined,
    ) => Promise<T>,
  ): Promise<T> {
    throwIfAborted(signal);
    await this.ensureReady();
    throwIfAborted(signal);
    const session = this.session();
    let sessionClosed = false;
    const closeSession = () => {
      if (sessionClosed) return;
      sessionClosed = true;
      void session.close().catch(() => {});
    };
    signal.addEventListener("abort", closeSession, { once: true });
    try {
      return await work(
        session,
        timeoutMs ? { timeout: timeoutMs } : undefined,
      );
    } finally {
      signal.removeEventListener("abort", closeSession);
      if (!sessionClosed) await session.close();
    }
  }

  async close(): Promise<void> {
    await this.driver.close();
  }

  private session() {
    return this.config.database
      ? this.driver.session({ database: this.config.database })
      : this.driver.session();
  }

  private async createConstraints(): Promise<void> {
    await this.driver.verifyConnectivity();
    const session = this.session();
    try {
      await session.run(
        "create constraint agentmemory_graph_node_id if not exists for (n:AgentMemoryGraphNode) require n.id is unique",
      );
      for (const statement of [
        "create index agentmemory_graph_kv_scope_key if not exists for (n:AgentMemoryGraphKV) on (n.scope, n.key)",
        "create index agentmemory_graph_node_name_normalized if not exists for (n:AgentMemoryGraphNode) on (n.nameNormalized)",
        "create fulltext index agentmemory_graph_node_name_fulltext if not exists for (n:AgentMemoryGraphNode) on each [n.name]",
      ]) {
        try {
          await session.run(statement);
        } catch (error) {
          logger.warn("Neo4j graph search index creation failed", {
            statement,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      await session.close();
    }
  }

  private async setGraphNode(
    session: ReturnType<Driver["session"]>,
    key: string,
    value: GraphNode,
  ): Promise<void> {
    await session.run(
      `merge (n:AgentMemoryGraphNode {id: $key})
       set n.value = $value,
            n.type = $type,
            n.name = $name,
            n.nameNormalized = $nameNormalized,
            n.sourceObservationIds = $sourceObservationIds,
            n.sourceSessionIds = $sourceSessionIds,
            n.stale = $stale,
           n.updatedAt = datetime()`,
      {
        key,
        value: JSON.stringify(value),
        type: value.type,
        name: value.name,
        nameNormalized: value.name.normalize("NFKC").toLowerCase(),
        sourceObservationIds: value.sourceObservationIds,
        sourceSessionIds: (value as GraphNode & { sourceSessionIds?: string[] })
          .sourceSessionIds ?? [],
        stale: value.stale === true,
      },
    );
  }

  private async setGraphEdge(
    session: ReturnType<Driver["session"]>,
    key: string,
    value: GraphEdge,
  ): Promise<void> {
    await session.run(
      `merge (s:AgentMemoryGraphNode {id: $sourceNodeId})
       on create set s.value = $emptyNode, s.name = $sourceNodeId, s.type = "unknown", s.stale = true, s.updatedAt = datetime()
       merge (t:AgentMemoryGraphNode {id: $targetNodeId})
       on create set t.value = $emptyTargetNode, t.name = $targetNodeId, t.type = "unknown", t.stale = true, t.updatedAt = datetime()
       merge (s)-[r:AGENTMEMORY_GRAPH_EDGE {id: $key}]->(t)
       set r.value = $value,
           r.edgeType = $edgeType,
           r.weight = $weight,
           r.stale = $stale,
           r.updatedAt = datetime()`,
      {
        key,
        sourceNodeId: value.sourceNodeId,
        targetNodeId: value.targetNodeId,
        edgeType: value.type,
        weight: value.weight,
        stale: value.stale === true,
        value: JSON.stringify(value),
        emptyNode: JSON.stringify({
          id: value.sourceNodeId,
          type: "concept",
          name: value.sourceNodeId,
          properties: {},
          sourceObservationIds: [],
          createdAt: new Date().toISOString(),
          stale: true,
        } satisfies GraphNode),
        emptyTargetNode: JSON.stringify({
          id: value.targetNodeId,
          type: "concept",
          name: value.targetNodeId,
          properties: {},
          sourceObservationIds: [],
          createdAt: new Date().toISOString(),
          stale: true,
        } satisfies GraphNode),
      },
    );
  }
}
