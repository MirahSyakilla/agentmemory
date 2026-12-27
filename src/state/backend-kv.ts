import type { GraphEdge, GraphNode } from "../types.js";
import { decodeCursor, encodeCursor } from "./list-query.js";
import { KV } from "./schema.js";

/** Legacy observation-index scopes removed from 0.9.40's KV schema. */
export const LEGACY_KV_GRAPH_OBSERVATION_INDEX = "mem:graph:observation-index";
export const LEGACY_KV_GRAPH_OBSERVATION_INDEX_BACKFILL =
  "mem:graph:observation-index-backfill";

const BASE_GRAPH_SCOPES = new Set<string>([
  KV.graphNodes,
  KV.graphControl,
  KV.graphEdges,
  KV.graphSnapshot,
  KV.graphNameIndex,
  KV.graphEdgeKey,
  KV.graphNodeDegree,
  KV.graphMembership,
  KV.graphCoverage,
  KV.graphRetrievalControl,
  KV.graphRetrievalData,
  KV.graphIndexMigration,
  KV.graphIndexManifest,
  KV.graphEdgeHistory,
  LEGACY_KV_GRAPH_OBSERVATION_INDEX,
  LEGACY_KV_GRAPH_OBSERVATION_INDEX_BACKFILL,
]);

const GENERATION_SUFFIX = ":generation:";
const DATA_SHARD_PREFIX = `${KV.graphRetrievalData}:shard:`;

/** Strip 0.9.40 generation rotation suffixes to identify the logical scope. */
export function baseGraphScope(scope: string): string {
  const index = scope.indexOf(GENERATION_SUFFIX);
  return index >= 0 ? scope.slice(0, index) : scope;
}

export function isGraphScope(scope: string): boolean {
  const base = baseGraphScope(scope);
  if (BASE_GRAPH_SCOPES.has(base)) return true;
  return (
    base.startsWith(DATA_SHARD_PREFIX) &&
    /^[0-9a-f]{2}$/.test(base.slice(DATA_SHARD_PREFIX.length))
  );
}

export function decodeKeyCursor(cursor?: string): string | undefined {
  return decodeCursor(cursor)?.key;
}

export function encodeKeyCursor(key: string): string {
  return encodeCursor({ key });
}

export type StateKVJsonPrimitive = string | number | boolean | null;

export type StateKVJsonFilter =
  | { field: string; operator: "exists" }
  | {
      field: string;
      operator: "equals" | "not_equals" | "equals_or_missing";
      value: StateKVJsonPrimitive;
    };

export interface StateKVJsonAggregateRequest {
  scopes: string[];
  filters?: StateKVJsonFilter[];
  collectStringFields?: string[];
}

export interface StateKVJsonAggregateResult {
  count: number;
  serializedChars: number;
  stringValues: Record<string, string[]>;
}

export interface StateKVGraphQueryOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface StateKVGraphNeighborhood {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface StateKVGraphNodePage {
  nodes: GraphNode[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface StateKVGraphObservationIndexEntry {
  observationId: string;
  nodeIds: string[];
}

export interface StateKVClaimResult<T = unknown> {
  claimed: boolean;
  value: T | null;
}

export interface StateKVListPageOptions {
  limit: number;
  cursor?: string;
  order?: "asc" | "desc";
}

export interface StateKVPage<T = unknown> {
  items: T[];
  nextCursor?: string;
  total: number;
}

export interface StateKVScanPage<T = unknown> {
  entries: Array<{ key: string; value: T }>;
  nextCursor: string | null;
  hasMore: boolean;
}

export interface StateKVBackend {
  readonly name: string;
  handles(scope: string): boolean;
  get<T = unknown>(scope: string, key: string): Promise<T | null>;
  set<T = unknown>(scope: string, key: string, value: T): Promise<T>;
  /** Optional batched generic KV reads/writes for bulk graph index maintenance. */
  batchGet?<T = unknown>(entries: Array<{ scope: string; key: string }>): Promise<Array<T | null>>;
  batchApply?(writes: Array<{ scope: string; key: string; value: unknown | null }>): Promise<void>;
  claim?<T = unknown>(
    scope: string,
    key: string,
    value: T,
  ): Promise<StateKVClaimResult<T>>;
  update<T = unknown>(
    scope: string,
    key: string,
    ops: Array<{ type: string; path: string; value?: unknown }>,
  ): Promise<T>;
  delete(scope: string, key: string): Promise<void>;
  list<T = unknown>(scope: string): Promise<T[]>;
  listPage?<T = unknown>(
    scope: string,
    opts: StateKVListPageOptions,
  ): Promise<StateKVPage<T>>;
  scanPage?<T = unknown>(
    scope: string,
    afterKey: string,
    limit: number,
  ): Promise<StateKVScanPage<T>>;
  /** Optional bounded list used by latency-sensitive graph retrieval. */
  listWithTimeout?<T = unknown>(
    scope: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T[]>;
  findGraphNodesByNames?(
    names: string[],
    limit: number,
    options?: StateKVGraphQueryOptions,
  ): Promise<GraphNode[]>;
  findGraphNodesByObservationIds?(
    observationIds: string[],
    limit: number,
    options?: StateKVGraphQueryOptions,
  ): Promise<GraphNode[]>;
  getGraphNeighborhood?(
    nodeIds: string[],
    maxDepth: number,
    maxNodes: number,
    options?: StateKVGraphQueryOptions,
  ): Promise<StateKVGraphNeighborhood>;
  pageGraphNodes?(
    afterId: string,
    limit: number,
    options?: StateKVGraphQueryOptions,
  ): Promise<StateKVGraphNodePage>;
  mergeGraphObservationIndex?(
    entries: StateKVGraphObservationIndexEntry[],
    options?: StateKVGraphQueryOptions,
  ): Promise<void>;
  aggregateJson?(
    request: StateKVJsonAggregateRequest,
  ): Promise<StateKVJsonAggregateResult>;
  listGroups?(): Promise<string[]>;
}

export function applyJsonUpdate<T>(
  current: T | null,
  ops: Array<{ type: string; path: string; value?: unknown }>,
): T {
  const root: unknown =
    current && typeof current === "object"
      ? Array.isArray(current)
        ? [...current]
        : { ...(current as Record<string, unknown>) }
      : {};
  for (const op of ops) {
    if (op.type !== "set") continue;
    const parts = op.path
      .replace(/^\//, "")
      .split(/[/.]/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length === 0) continue;
    let cursor = root as Record<string, unknown>;
    for (const part of parts.slice(0, -1)) {
      const next = cursor[part];
      if (!next || typeof next !== "object" || Array.isArray(next)) {
        cursor[part] = {};
      }
      cursor = cursor[part] as Record<string, unknown>;
    }
    cursor[parts[parts.length - 1]] = op.value;
  }
  return root as T;
}
