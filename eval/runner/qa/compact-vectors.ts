import { bm25Adapter } from "../adapters/bm25.js";
import { checkedEmbeddings, dot } from "../adapters/evidence-local.js";
import { encodeEvidence, evidenceModel, evidenceTokenCounter, prepareEvidenceModel } from "../adapters/evidence-model.js";
import type { Turn } from "../types.js";
import type { QaItem } from "./pipeline.js";

export type Vectors = ReadonlyMap<string, Float32Array>;
export const speakerLine = (turn: Turn) => turn.role + ": " + turn.content;

// Actual token lengths limit attention padding across languages and formats.
// Texts in the last bucket all truncate at the encoder's input limit.
function batchOrder(texts: Set<string>, size: (text: string) => number) {
  const buckets = Array.from({ length: evidenceModel.maxTokens + 1 }, () => [] as string[]);
  for (const text of texts) buckets[Math.min(size(text), evidenceModel.maxTokens)].push(text);
  return buckets.flat();
}

export async function prepareReaderVectors(items: Pick<QaItem, "question" | "haystack">[], download: boolean,
  source: "locomo" | "longmemeval-s") {
  const start = performance.now();
  const cpu = process.cpuUsage();
  await prepareEvidenceModel(download);
  const texts = new Set<string>();
  const seen = new Set<QaItem["haystack"]>();
  for (const item of items) {
    texts.add(item.question);
    if (seen.has(item.haystack)) continue;
    seen.add(item.haystack);
    for (const { turns } of item.haystack) for (const turn of turns ?? []) {
      if (source === "locomo") texts.add(speakerLine(turn));
      else if (turn.role === "user") texts.add(turn.content);
    }
  }
  const queue = batchOrder(texts, await evidenceTokenCounter());
  const vectors = new Map<string, Float32Array>();
  // Run the widest padded batches first so the encoder can reuse its workspace.
  const batchSize = 32;
  for (let i = Math.floor((queue.length - 1) / batchSize) * batchSize; i >= 0; i -= batchSize) {
    const batch = queue.slice(i, i + batchSize);
    const rows = await checkedEmbeddings(encodeEvidence, batch);
    batch.forEach((text, j) => vectors.set(text, rows[j]));
  }
  const { user, system } = process.cpuUsage(cpu);
  return { vectors, receipt: { model: evidenceModel, texts: vectors.size,
    latencyMs: performance.now() - start, cpuMs: (user + system) / 1000 } };
}

export function similarity(vectors: Vectors, question: string) {
  const query = vectors.get(question);
  if (!query) throw new Error("Missing question embedding");
  return (text: string) => {
    const vector = vectors.get(text);
    if (!vector) throw new Error("Missing turn embedding");
    return dot(query, vector);
  };
}

// Reserve two thirds of the session limit for BM25. A semantic hit that
// duplicates a lexical hit keeps its lexical position and uses one slot.
export function semanticAdapter(vectors: Vectors): typeof bm25Adapter {
  return {
    ...bm25Adapter,
    name: "agentmemory-bm25-bge",
    async query(question, state, k) {
      const extra = Math.floor(k / 3);
      const hits = await bm25Adapter.query(question, state, k - extra);
      if (hits.length === k) return hits;
      const score = similarity(vectors, question);
      const related = [];
      for (const session of state.sessions.values()) {
        let best = -Infinity;
        for (const turn of session.turns ?? []) {
          if (turn.role === "user") best = Math.max(best, score(turn.content));
        }
        if (Number.isFinite(best)) related.push({ sessionId: session.id, score: best });
      }
      const seen = new Set(hits.map(hit => hit.sessionId));
      // Avoid swamping a narrow lexical match with distant neighbors.
      const count = hits.length ? Math.min(extra, hits.length) : k;
      for (const row of related.sort((a, b) => b.score - a.score).slice(0, count)) {
        if (!seen.has(row.sessionId)) hits.push(row);
      }
      return hits;
    },
  };
}
