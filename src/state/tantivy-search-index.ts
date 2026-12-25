import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  Document,
  Index,
  Query,
  SchemaBuilder,
  type SearchHit,
} from "@oxdev03/node-tantivy-binding";

// Runtime numeric values of the binding's ambient `const enum Occur`
// (isolatedModules forbids importing ambient const enum members).
const Occur = { Must: 0, Should: 1, MustNot: 2 } as const;
import type { CompressedObservation } from "../types.js";
import { SearchIndex } from "./search-index.js";
import {
  getSearchResultLayer,
  matchesSearchLayer,
  type SearchLayer,
  type SearchResultLayer,
} from "./search-layer.js";
import type { SearchScope } from "./vector-store.js";

interface TantivyEntry {
  sessionId: string;
  project?: string;
  agentId?: string;
}

export interface TantivyConfig {
  path: string;
  heapSizeBytes: number;
  numThreads: number;
  maxEntries?: number;
}

type TantivySearchIndexOptions = TantivyConfig;

function buildSchema() {
  return new SchemaBuilder()
    .addTextField("obsId", { stored: true, tokenizerName: "raw" })
    .addTextField("sessionId", { stored: true, tokenizerName: "raw" })
    .addTextField("title", { stored: true })
    .addTextField("subtitle", { stored: true })
    .addTextField("narrative", { stored: true })
    .addTextField("facts", { stored: false })
    .addTextField("concepts", { stored: false })
    .addTextField("files", { stored: false })
    .addTextField("type", { stored: true, tokenizerName: "raw" })
    .addTextField("body", { stored: false })
    .addUnsignedField("importance", { stored: true, indexed: true, fast: true })
    .build();
}

function docText(obs: CompressedObservation): string {
  return [
    obs.title,
    obs.subtitle ?? "",
    obs.narrative,
    ...obs.facts,
    ...obs.concepts,
    ...obs.files,
    obs.type,
  ].join(" ");
}

function scopeMarker(kind: "project" | "agent", value: string): string {
  // Keep the token below Tantivy's default tokenizer length limit.
  const digest = createHash("sha256").update(value).digest("hex").slice(0, 16);
  return `agentmemoryscope${kind}${digest}`;
}

function firstString(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const first = value[0];
    return typeof first === "string" ? first : undefined;
  }
  return typeof value === "string" ? value : undefined;
}

export class TantivySearchIndex extends SearchIndex {
  readonly backend = "tantivy";
  private index: Index;
  private writer: ReturnType<Index["writer"]>;
  private tantivyEntries = new Map<string, TantivyEntry>();
  private readonly tantivyMaxEntries: number;
  private bulkDepth = 0;
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  // Optional debounce for large durable indexes: committing on every single
  // observation can cost ~1s once the index holds ~1M docs. Default 0 keeps
  // upstream's immediate-commit semantics.
  private readonly flushDelayMs = Math.max(
    0,
    Number.parseInt(process.env.AGENTMEMORY_TANTIVY_FLUSH_MS || "0", 10) || 0,
  );
  private closed = false;

  constructor(options: TantivySearchIndexOptions) {
    super();
    mkdirSync(options.path, { recursive: true });
    this.tantivyMaxEntries =
      Number.isFinite(options.maxEntries) && (options.maxEntries ?? 0) > 0
        ? Math.floor(options.maxEntries!)
        : Number.POSITIVE_INFINITY;
    this.index = new Index(buildSchema(), options.path, true);
    this.writer = this.index.writer(options.heapSizeBytes, options.numThreads);
    this.hydrateEntries();
  }

  override add(
    obs: CompressedObservation,
    _layer: SearchResultLayer = "observation",
    project?: string,
  ): void {
    const obsProject =
      project ?? (obs as CompressedObservation & { project?: string }).project;
    this.writer.deleteDocumentsByTerm("obsId", obs.id);

    const doc = new Document();
    doc.addText("obsId", obs.id);
    doc.addText("sessionId", obs.sessionId);
    doc.addText("title", obs.title);
    if (obs.subtitle) doc.addText("subtitle", obs.subtitle);
    doc.addText("narrative", obs.narrative);
    doc.addText("facts", obs.facts.join(" "));
    doc.addText("concepts", obs.concepts.join(" "));
    doc.addText("files", obs.files.join(" "));
    doc.addText("type", obs.type);
    const scopeText = [
      obsProject ? scopeMarker("project", obsProject) : "",
      obs.agentId ? scopeMarker("agent", obs.agentId) : "",
    ]
      .filter(Boolean)
      .join(" ");
    doc.addText("body", `${docText(obs)} ${scopeText}`);
    doc.addUnsigned("importance", Math.max(0, Math.floor(obs.importance ?? 0)));
    this.writer.addDocument(doc);
    this.tantivyEntries.delete(obs.id);
    this.tantivyEntries.set(obs.id, {
      sessionId: obs.sessionId,
      ...(obsProject ? { project: obsProject } : {}),
      ...(obs.agentId ? { agentId: obs.agentId } : {}),
    });

    while (this.tantivyEntries.size > this.tantivyMaxEntries) {
      const oldest = this.tantivyEntries.keys().next().value;
      if (!oldest) break;
      this.remove(oldest);
    }

    this.markDirty();
  }

  override has(id: string): boolean {
    return this.tantivyEntries.has(id);
  }

  override remove(id: string): void {
    this.tantivyEntries.delete(id);
    this.writer.deleteDocumentsByTerm("obsId", id);
    this.markDirty();
  }

  override search(
    query: string,
    limit = 20,
    targetLayerOrScope: SearchLayer | SearchScope = "all",
    acceptsOrScope?: ((obsId: string) => boolean) | SearchScope,
    scopeArg?: SearchScope,
  ): Array<{ obsId: string; sessionId: string; score: number }> {
    const isScope = (value: unknown): value is SearchScope =>
      typeof value === "object" && value !== null;
    const targetLayer: SearchLayer =
      typeof targetLayerOrScope === "string" ? targetLayerOrScope : "all";
    const accepts =
      typeof acceptsOrScope === "function" ? acceptsOrScope : undefined;
    const scope = isScope(targetLayerOrScope)
      ? targetLayerOrScope
      : isScope(acceptsOrScope)
        ? acceptsOrScope
        : scopeArg;
    if (!query.trim()) return [];
    this.flush();
    const searcher = this.index.searcher();
    const [parsed] = this.index.parseQueryLenient(query, [
      "title",
      "subtitle",
      "narrative",
      "facts",
      "concepts",
      "files",
      "body",
    ]);
    const clauses: Array<{ occur: number; query: Query }> = [
      { occur: Occur.Must, query: parsed },
    ];
    if (scope?.project) {
      clauses.push({
        occur: Occur.Must,
        query: Query.termQuery(
          this.index.schema,
          "body",
          scopeMarker("project", scope.project),
        ),
      });
    }
    if (scope?.agentId) {
      clauses.push({
        occur: Occur.Must,
        query: Query.termQuery(
          this.index.schema,
          "body",
          scopeMarker("agent", scope.agentId),
        ),
      });
    }
    const scopedQuery = clauses.length === 1
      ? parsed
      : Query.booleanQuery(clauses);
    const results = searcher.search(scopedQuery, limit, true);
    return results.hits
      .map((hit: SearchHit) => {
        const doc = searcher.doc(hit.docAddress).toDict();
        const obsId = firstString((doc as Record<string, unknown>).obsId);
        const sessionId =
          firstString((doc as Record<string, unknown>).sessionId) ??
          (obsId ? this.tantivyEntries.get(obsId)?.sessionId : undefined);
        if (!obsId || !sessionId) return null;
        if (!matchesSearchLayer(targetLayer, getSearchResultLayer(obsId, sessionId))) {
          return null;
        }
        if (accepts && !accepts(obsId)) return null;
        return {
          obsId,
          sessionId,
          score: hit.score ?? 0,
        };
      })
      .filter(
        (
          hit: { obsId: string; sessionId: string; score: number } | null,
        ): hit is { obsId: string; sessionId: string; score: number } =>
          hit !== null,
      );
  }

  override get size(): number {
    return this.tantivyEntries.size;
  }

  get capacity(): number {
    return this.tantivyMaxEntries;
  }

  override clear(): void {
    this.tantivyEntries.clear();
    this.writer.deleteAllDocuments();
    this.markDirty();
  }

  override restoreFrom(other: SearchIndex): void {
    this.clear();
    const srcEntries = (other as unknown as { entries?: Map<string, unknown> })
      .entries;
    if (!srcEntries) return;
    for (const [obsId, raw] of srcEntries) {
      const sessionId = (raw as { sessionId?: unknown })?.sessionId;
      if (typeof obsId === "string" && typeof sessionId === "string") {
        this.tantivyEntries.set(obsId, { sessionId });
      }
    }
    this.flush();
  }

  override serialize(): string {
    return JSON.stringify({
      v: 1,
      backend: "tantivy",
      entries: Array.from(this.tantivyEntries.entries()),
    });
  }

  beginBulk(): void {
    this.bulkDepth++;
  }

  endBulk(): void {
    this.bulkDepth = Math.max(0, this.bulkDepth - 1);
    if (this.bulkDepth === 0) this.flush();
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.dirty) return;
    this.writer.commit();
    this.index.reload();
    this.dirty = false;
  }

  close(): void {
    if (this.closed) return;
    this.flushTimer = null;
    this.flush();
    this.writer.waitMergingThreads();
    this.closed = true;
  }

  private hydrateEntries(): void {
    const searcher = this.index.searcher();
    const total = Math.min(searcher.numDocs, this.tantivyMaxEntries);
    const pageSize = 500;
    for (let offset = 0; offset < total; offset += pageSize) {
      const results = searcher.search(
        Query.allQuery(),
        Math.min(pageSize, total - offset),
        false,
        undefined,
        offset,
      );
      for (const hit of results.hits) {
        const doc = searcher.doc(hit.docAddress).toDict() as Record<string, unknown>;
        const obsId = firstString(doc.obsId);
        const sessionId = firstString(doc.sessionId);
        if (!obsId || !sessionId) continue;
        this.tantivyEntries.set(obsId, { sessionId });
      }
    }
  }

  private markDirty(): void {
    this.dirty = true;
    if (this.bulkDepth !== 0) return;
    if (this.flushDelayMs > 0) {
      if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null;
          try { this.flush(); } catch { /* retried on next flush */ }
        }, this.flushDelayMs);
        this.flushTimer.unref?.();
      }
      return;
    }
    this.flush();
  }
}
