import { SearchIndex } from "./search-index.js";
import type { SearchLayer } from "./search-layer.js";
import { VectorIndex } from "./vector-index.js";
import type {
  EmbeddingProvider,
  HybridSearchResult,
  CompressedObservation,
  Memory,
  QueryExpansion,
} from "../types.js";
import { memoryToObservation } from "./memory-utils.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import {
  GraphRetrieval,
  type GraphRetrievalResult,
  type GraphQuery,
  type GraphObservationAuthorization,
} from "../functions/graph-retrieval.js";
import { extractEntitiesFromQuery } from "../functions/query-expansion.js";
import { rerank, rerankReturnReserveMs, rerankSearchBudgetMs } from "./reranker.js";
import { getEnvVar } from "../config.js";
import { logger } from "../logger.js";

const RRF_K = 60;
export const GRAPH_BUDGET_MS = 500;
const MIN_GRAPH_BUDGET_MS = 100;
const MAX_GRAPH_BUDGET_MS = 10_000;

export function graphBudgetMs(): number {
  const raw = process.env.AGENTMEMORY_GRAPH_BUDGET_MS?.trim() ?? "";
  const n = /^\d+$/.test(raw) ? Number(raw) : 0;
  return n >= MIN_GRAPH_BUDGET_MS && n <= MAX_GRAPH_BUDGET_MS ? n : GRAPH_BUDGET_MS;
}
const MIN_FUSION_POOL = 40;

async function withinAuthorizationDeadline(
  work: Promise<boolean[]>,
  deadline: number | undefined,
  hardDeadline: boolean,
  count: number,
): Promise<boolean[]> {
  if (deadline === undefined) return work;
  const remainingBudget = Math.max(0, deadline - Date.now());
  const reserve = rerankReturnReserveMs(deadline, hardDeadline);
  const remaining = remainingBudget - reserve;
  if (remaining <= 0) return Array(count).fill(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<boolean[]>((resolve) => {
      timer = setTimeout(() => resolve(Array(count).fill(false)), remaining);
    }),
  ]).finally(() => clearTimeout(timer));
}

export interface HybridSearchRequest {
  embedding?: { query: string; value: Promise<Float32Array> };
  literalFallback?: boolean | "bm25";
  accepts?: (obsId: string) => boolean;
  candidateCount?: number;
  candidateWindow?: number;
  graphSkipped?: boolean;
  graphSpentMs?: number;
  rerankDeadline?: number;
  rerankDeadlineIsHard?: boolean;
  authorizeExternalRerank?: (result: HybridSearchResult) => Promise<boolean>;
}

export class HybridSearch {
  private graphRetrieval: GraphRetrieval;
  private lastGraphTimeoutWarningAt = -Infinity;
  private readonly memorySnapshots = new WeakMap<HybridSearchResult, Memory>();

  private async authorizeExternalSnapshot(
    result: HybridSearchResult,
    authorizeGraph: GraphObservationAuthorization,
  ): Promise<boolean> {
    try {
      const record = result.layer === "memory" ? this.memorySnapshots.get(result) : result.observation;
      if (!record || record.id !== result.observation.id || record.title !== result.observation.title ||
          ("content" in record ? record.content : record.narrative) !== result.observation.narrative) return false;
      return await authorizeGraph(record, result.sessionId, <T>(scope: string, id: string) => this.kv.get<T>(scope, id));
    } catch {
      return false;
    }
  }

  constructor(
    private bm25: SearchIndex,
    private vector: VectorIndex | null,
    private embeddingProvider: EmbeddingProvider | null,
    private kv: StateKV,
    private bm25Weight = 0.4,
    private vectorWeight = 0.6,
    private graphWeight = 0.3,
    private rerankEnabled = process.env.RERANK_ENABLED === "true",
  ) {
    this.graphRetrieval = new GraphRetrieval(kv, (id) => this.bm25.layerOf(id), (id) => this.bm25.sessionOf(id));
  }

  async search(query: string, limit = 20, targetLayer: SearchLayer = "all", authorizeGraph?: GraphObservationAuthorization, request?: HybridSearchRequest): Promise<HybridSearchResult[]> {
    const rerankRequest = request ?? (this.rerankEnabled ? { rerankDeadline: Date.now() + rerankSearchBudgetMs() } : undefined);
    if (rerankRequest && this.rerankEnabled) rerankRequest.rerankDeadline ??= Date.now() + rerankSearchBudgetMs();
    if (rerankRequest && authorizeGraph && getEnvVar("RERANK_BASE_URL")?.trim() && !rerankRequest.authorizeExternalRerank) {
      rerankRequest.authorizeExternalRerank = (result) => this.authorizeExternalSnapshot(result, authorizeGraph);
    }
    return this.tripleStreamSearch(query, limit, targetLayer, this.graphRetrieval.createQuery(authorizeGraph), undefined, true, rerankRequest);
  }

  async searchWithExpansion(
    query: string,
    limit: number,
    expansion: QueryExpansion,
    targetLayer: SearchLayer = "all",
    authorizeGraph?: GraphObservationAuthorization,
    request?: HybridSearchRequest,
  ): Promise<HybridSearchResult[]> {
    const allQueries = [
      query,
      ...expansion.reformulations,
      ...expansion.temporalConcretizations,
    ];

    const allEntities = [
      ...expansion.entityExtractions,
      ...extractEntitiesFromQuery(query),
    ];

    const graphQuery = this.graphRetrieval.createQuery(authorizeGraph);
    const retrievalLimit = this.rerankEnabled ? Math.max(limit, 20) : limit;
    const rerankRequest = request ?? (this.rerankEnabled
      ? { rerankDeadline: Date.now() + rerankSearchBudgetMs() }
      : {});
    if (authorizeGraph && getEnvVar("RERANK_BASE_URL")?.trim() && !rerankRequest.authorizeExternalRerank) {
      rerankRequest.authorizeExternalRerank = (result) => this.authorizeExternalSnapshot(result, authorizeGraph);
    }
    const resultSets = await Promise.all(
      allQueries.map((q) => this.tripleStreamSearch(q, retrievalLimit, targetLayer, graphQuery, allEntities, false, rerankRequest)),
    );

    const merged = new Map<string, HybridSearchResult>();
    for (const results of resultSets) {
      for (const r of results) {
        const existing = merged.get(r.observation.id);
        if (!existing || r.combinedScore > existing.combinedScore) {
          merged.set(r.observation.id, r);
        }
      }
    }

    const combined = Array.from(merged.values())
      .sort(
        (a, b) =>
          b.combinedScore - a.combinedScore ||
          (a.observation.id < b.observation.id ? -1 : a.observation.id > b.observation.id ? 1 : 0),
      );
    return this.rerankResults(query, combined, limit, rerankRequest);
  }

  private async tripleStreamSearch(
    query: string,
    limit: number,
    targetLayer: SearchLayer,
    graphQuery: GraphQuery,
    entityHints?: string[],
    applyReranking = true,
    request?: HybridSearchRequest,
  ): Promise<HybridSearchResult[]> {
    const retrievalLimit = this.rerankEnabled ? Math.max(limit, 20) : limit;
    const poolLimit = Math.max(retrievalLimit * 2, MIN_FUSION_POOL);
    if (request?.literalFallback === "bm25") {
      const hits = this.bm25.searchLiteralFallback(query, limit, targetLayer, request.accepts);
      request.candidateCount = hits.length;
      return this.enrichResults(hits.map(({ obsId, sessionId, score }) => ({
        obsId, sessionId, bm25Score: score, vectorScore: 0, graphScore: 0, combinedScore: score,
      })), limit);
    }
    const bm25Results = request?.literalFallback
      ? this.bm25.searchLiteralFallback(query, poolLimit, targetLayer, request.accepts)
      : this.bm25.search(query, poolLimit, targetLayer, request?.accepts);

    let vectorResults: Array<{
      obsId: string;
      sessionId: string;
      score: number;
    }> = [];
    let queryEmbedding: Float32Array | null = null;

    if (this.vector && this.embeddingProvider && this.vector.size > 0) {
      try {
        if (request) {
          if (!request.embedding || request.embedding.query !== query) {
            request.embedding = { query, value: this.embeddingProvider.embed(query) };
          }
          const embedding = request.embedding;
          try {
            queryEmbedding = await embedding.value;
          } catch (error) {
            if (request.embedding === embedding) request.embedding = undefined;
            throw error;
          }
        } else {
          queryEmbedding = await this.embeddingProvider.embed(query);
        }
        vectorResults = this.vector.search(
          queryEmbedding, poolLimit, targetLayer, (id) => this.bm25.layerOf(id), request?.accepts,
        );
      } catch {
        // fall through to BM25-only
      }
    }

    const entities =
      entityHints && entityHints.length > 0
        ? entityHints
        : extractEntitiesFromQuery(query);
    const topVectorObs = vectorResults.slice(0, 5).map((r) => r.obsId);
    const graphResults = this.graphWeight > 0
      ? await this.graphResults(graphQuery, entities, topVectorObs, retrievalLimit, targetLayer, request)
      : [];

    const scores = new Map<
      string,
      {
        bm25Rank: number;
        vectorRank: number;
        graphRank: number;
        sessionId: string;
        bm25Score: number;
        vectorScore: number;
        graphScore: number;
        graphContext?: string;
      }
    >();

    bm25Results.forEach((r, i) => {
      scores.set(r.obsId, {
        bm25Rank: i + 1,
        vectorRank: Infinity,
        graphRank: Infinity,
        sessionId: r.sessionId,
        bm25Score: r.score,
        vectorScore: 0,
        graphScore: 0,
      });
    });

    vectorResults.forEach((r, i) => {
      const existing = scores.get(r.obsId);
      if (existing) {
        existing.vectorRank = i + 1;
        existing.vectorScore = r.score;
      } else {
        scores.set(r.obsId, {
          bm25Rank: Infinity,
          vectorRank: i + 1,
          graphRank: Infinity,
          sessionId: r.sessionId,
          bm25Score: 0,
          vectorScore: r.score,
          graphScore: 0,
        });
      }
    });

    graphResults.forEach((r, i) => {
      const existing = scores.get(r.obsId);
      if (existing) {
        existing.graphRank = Math.min(existing.graphRank, i + 1);
        existing.graphScore = Math.max(existing.graphScore, r.score);
        if (r.graphContext && !existing.graphContext) {
          existing.graphContext = r.graphContext;
        }
      } else {
        scores.set(r.obsId, {
          bm25Rank: Infinity,
          vectorRank: Infinity,
          graphRank: i + 1,
          sessionId: r.sessionId || this.bm25.sessionOf(r.obsId) || "",
          bm25Score: 0,
          vectorScore: 0,
          graphScore: r.score,
          graphContext: r.graphContext,
        });
      }
    });

    // Normalize once per query by the best attainable weighted score over
    // the streams that produced results, so configured stream weights
    // survive for single-stream hits and a silent stream carries no penalty.
    const AGREEMENT_BONUS = 0.05;
    const activeWeight =
      (bm25Results.length > 0 ? this.bm25Weight : 0) +
      (vectorResults.length > 0 ? this.vectorWeight : 0) +
      (graphResults.length > 0 ? this.graphWeight : 0);
    const maxAttainable = activeWeight * (1 / (RRF_K + 1));
    const ranked = Array.from(scores.entries()).map(([obsId, s]) => {
      const wB = Number.isFinite(s.bm25Rank) ? this.bm25Weight : 0;
      const wV = Number.isFinite(s.vectorRank) ? this.vectorWeight : 0;
      const wG = Number.isFinite(s.graphRank) ? this.graphWeight : 0;
      const matchedStreams =
        (wB > 0 ? 1 : 0) + (wV > 0 ? 1 : 0) + (wG > 0 ? 1 : 0);
      const weighted =
        wB * (1 / (RRF_K + s.bm25Rank)) +
        wV * (1 / (RRF_K + s.vectorRank)) +
        wG * (1 / (RRF_K + s.graphRank));
      const rrf = maxAttainable > 0 ? weighted / maxAttainable : 0;
      return {
        obsId,
        s,
        combinedScore: rrf * (1 + AGREEMENT_BONUS * (matchedStreams - 1)),
        minRank: Math.min(s.bm25Rank, s.vectorRank, s.graphRank),
      };
    });

    ranked.sort(
      (a, b) =>
        b.combinedScore - a.combinedScore ||
        a.minRank - b.minRank ||
        (a.obsId < b.obsId ? -1 : a.obsId > b.obsId ? 1 : 0),
    );
    const combined = ranked.map(({ obsId, s, combinedScore }) => ({
      obsId,
      sessionId: s.sessionId,
      bm25Score: s.bm25Score,
      vectorScore: s.vectorScore,
      graphScore: s.graphScore,
      graphContext: s.graphContext,
      combinedScore,
    }));

    if (request) request.candidateCount = combined.length;
    const retrievalDepth = Math.max(limit, 20);
    const diversified = this.diversifyBySession(combined, combined.length);
    const enriched = await this.enrichResults(diversified, retrievalDepth);

    // Linked recall can inspect the already enriched tail without widening graph search or fusion.
    const outputLimit = Math.max(limit, request?.candidateWindow ?? 0);
    return applyReranking ? this.rerankResults(query, enriched, outputLimit, request) : enriched.slice(0, limit);
  }

  private async graphResults(
    query: GraphQuery,
    entities: string[],
    observations: string[],
    limit: number,
    layer: SearchLayer,
    request?: HybridSearchRequest,
  ): Promise<GraphRetrievalResult[]> {
    if (!entities.length && !observations.length) return [];
    if (request?.graphSkipped) return [];
    const budgetMs = graphBudgetMs() - (request?.graphSpentMs ?? 0);
    if (budgetMs <= 0) {
      if (request) request.graphSkipped = true;
      return [];
    }
    const started = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const work = Promise.all([
        entities.length ? query.searchByEntities(entities, 2, limit, layer).catch(() => []) : [],
        observations.length ? query.expandFromChunks(observations, 1, 5, layer).catch(() => []) : [],
      ]).then((results) => results.flat());
      const results = await Promise.race([
        work,
        new Promise<GraphRetrievalResult[]>((resolve) => {
          timer = setTimeout(() => {
            query.cancel();
            if (request) request.graphSkipped = true;
            if (Date.now() - this.lastGraphTimeoutWarningAt >= 60_000) {
              this.lastGraphTimeoutWarningAt = Date.now();
              logger.warn("Graph enrichment exceeded its budget; returning keyword and vector results. Raise AGENTMEMORY_GRAPH_BUDGET_MS on a slow machine or a large graph", { budgetMs });
            }
            resolve([]);
          }, budgetMs);
        }),
      ]);
      const diagnostic = query.diagnostics();
      if ((diagnostic.status !== "ready" || diagnostic.truncated) && Date.now() - this.lastGraphTimeoutWarningAt >= 60_000) {
        this.lastGraphTimeoutWarningAt = Date.now();
        logger.warn("Graph enrichment is unavailable or partial", diagnostic);
      }
      return results;
    } finally {
      if (request) request.graphSpentMs = (request.graphSpentMs ?? 0) + Math.max(0, performance.now() - started);
      clearTimeout(timer);
    }
  }

  private async rerankResults(
    query: string,
    results: HybridSearchResult[],
    limit: number,
    request?: HybridSearchRequest,
  ): Promise<HybridSearchResult[]> {
    if (this.rerankEnabled && results.length > 1) {
      try {
        if (request && this.rerankEnabled) request.rerankDeadline ??= Date.now() + rerankSearchBudgetMs();
        const authorize = getEnvVar("RERANK_BASE_URL")?.trim() && request?.authorizeExternalRerank ? request.authorizeExternalRerank : undefined;
        let externalAllowed = results;
        if (authorize) {
          const candidates = results.slice(0, 20);
          const authorization = Promise.all(candidates.map(async (result) => {
            try {
              return await authorize(result);
            } catch {
              return false;
            }
          }));
          const decisions = await withinAuthorizationDeadline(
            authorization,
            request?.rerankDeadline,
            request?.rerankDeadlineIsHard === true,
            candidates.length,
          );
          externalAllowed = candidates.filter((_, index) => decisions[index]);
        }
        const ranked = await rerank(
          query,
          results,
          20,
          request?.rerankDeadline,
          this.rerankEnabled,
          externalAllowed,
          request?.rerankDeadlineIsHard === true,
        );
        return ranked.slice(0, limit);
      } catch {
        return results.slice(0, limit);
      }
    }
    return results.slice(0, limit);
  }

  private diversifyBySession(
    results: Array<{
      obsId: string;
      sessionId: string;
      bm25Score: number;
      vectorScore: number;
      graphScore: number;
      combinedScore: number;
      graphContext?: string;
    }>,
    limit: number,
    maxPerSession = 3,
  ): typeof results {
    const selected: typeof results = [];
    const sessionCounts = new Map<string, number>();

    for (const r of results) {
      if (r.obsId.startsWith("mem_")) {
        selected.push(r);
        if (selected.length >= limit) break;
        continue;
      }
      const count = sessionCounts.get(r.sessionId) || 0;
      if (count >= maxPerSession) continue;
      selected.push(r);
      sessionCounts.set(r.sessionId, count + 1);
      if (selected.length >= limit) break;
    }

    if (selected.length < limit) {
      const picked = new Set(selected.map((s) => s.obsId));
      for (const r of results) {
        if (selected.length >= limit) break;
        if (!picked.has(r.obsId)) {
          selected.push(r);
        }
      }
    }

    return selected;
  }

  private async enrichResults(
    results: Array<{
      obsId: string;
      sessionId: string;
      bm25Score: number;
      vectorScore: number;
      graphScore: number;
      combinedScore: number;
      graphContext?: string;
    }>,
    limit: number,
  ): Promise<HybridSearchResult[]> {
    const enriched: HybridSearchResult[] = [];
    let next = 0;
    while (next < results.length && enriched.length < limit) {
      const batch = results.slice(next, next + limit);
      next += batch.length;
      enriched.push(...(await this.enrichBatch(batch)));
    }
    return enriched.slice(0, limit);
  }

  private async enrichBatch(
    sliced: Array<{
      obsId: string;
      sessionId: string;
      bm25Score: number;
      vectorScore: number;
      graphScore: number;
      combinedScore: number;
      graphContext?: string;
    }>,
  ): Promise<HybridSearchResult[]> {
    const observations = await Promise.all(
      sliced.map(async (r) => {
        const obs = await this.kv
          .get<CompressedObservation>(KV.observations(r.sessionId), r.obsId)
          .catch(() => null);
        if (obs) return { observation: obs, layer: "observation" as const, memory: undefined };
        // Fallback: indexed entry may originate from mem::remember, which
        // writes to KV.memories with a synthetic sessionId ("memory" or the
        // memory's first associated session). Coerce the Memory record into
        // a CompressedObservation so search/recall surface saved memories.
        const mem = await this.kv
          .get<Memory>(KV.memories, r.obsId)
          .catch(() => null);
        if (!mem || mem.isLatest === false) return null;
        const memory = { ...mem };
        return { observation: memoryToObservation(memory), layer: "memory" as const, memory };
      }),
    );
    const enriched: HybridSearchResult[] = [];
    for (let i = 0; i < sliced.length; i++) {
      const resolved = observations[i];
      if (resolved) {
        const result: HybridSearchResult = {
          observation: resolved.observation,
          layer: resolved.layer,
          bm25Score: sliced[i].bm25Score,
          vectorScore: sliced[i].vectorScore,
          graphScore: sliced[i].graphScore,
          combinedScore: sliced[i].combinedScore,
          sessionId: sliced[i].sessionId,
          graphContext: sliced[i].graphContext,
        };
        if (resolved.memory) this.memorySnapshots.set(result, resolved.memory);
        enriched.push(result);
      }
    }
    return enriched;
  }
}
