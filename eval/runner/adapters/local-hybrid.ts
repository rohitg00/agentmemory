import { LOCAL_EMBEDDING_DTYPE, LOCAL_EMBEDDING_MODEL, LocalEmbeddingProvider } from "../../../src/providers/embedding/local.js";
import { HybridSearch } from "../../../src/state/hybrid-search.js";
import type { StateKV } from "../../../src/state/kv.js";
import { KV } from "../../../src/state/schema.js";
import { VectorIndex } from "../../../src/state/vector-index.js";
import type { EmbeddingProvider } from "../../../src/types.js";
import type { Adapter } from "../types.js";
import { bm25Adapter, sessionObservation } from "./bm25.js";

export const localHybridModel = {
  model: LOCAL_EMBEDDING_MODEL,
  revision: "751bff37182d3f1213fa05d7196b954e230abad9",
  dtype: LOCAL_EMBEDDING_DTYPE,
};

const ranking = { bm25: 0.4, vector: 0.6, graph: 0, rerank: false };

export const localHybridProvenance = { embedding: localHybridModel, ranking };

export function localHybridAdapter(offline: boolean, embedding: EmbeddingProvider = new LocalEmbeddingProvider({
  revision: localHybridModel.revision,
  local_files_only: offline,
})): Adapter<HybridSearch> {
  return {
    name: "agentmemory-local-hybrid",
    async init(sessions) {
      const { index } = await bm25Adapter.init(sessions);
      const observations = new Map(sessions.map((session) => [session.id, sessionObservation(session)]));
      const vector = new VectorIndex();
      const batchSize = 32;
      for (let start = 0; start < sessions.length; start += batchSize) {
        const ids = sessions.slice(start, start + batchSize).map((session) => session.id);
        const vectors = await embedding.embedBatch(ids.map((id) => observations.get(id)!.narrative));
        if (vectors.length !== ids.length || vectors.some((v) => v.length !== embedding.dimensions || !v.every(Number.isFinite))) {
          throw new Error("Invalid local document embeddings");
        }
        for (const [i, id] of ids.entries()) vector.add(id, id, vectors[i]);
      }
      const kv = {
        async get<T>(scope: string, key: string): Promise<T | null> {
          return scope === KV.observations(key) ? (observations.get(key) as T | undefined) ?? null : null;
        },
      } satisfies Pick<StateKV, "get">;
      return new HybridSearch(index, vector, embedding, kv as StateKV, ranking.bm25, ranking.vector, ranking.graph, ranking.rerank);
    },
    async query(query, hybrid, k) {
      const vector = await embedding.embed(query);
      if (vector.length !== embedding.dimensions || !vector.every(Number.isFinite)) throw new Error("Invalid local query embedding");
      const results = await hybrid.search(query, k, "all", undefined, { embedding: { query, value: Promise.resolve(vector) } });
      return results.map((r) => ({ sessionId: r.sessionId, score: r.combinedScore, content: r.observation.narrative }));
    },
  };
}
