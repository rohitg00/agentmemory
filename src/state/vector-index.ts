import { isArrayBuffer } from "node:util/types";
import type { CaptureVectors } from "../capture/vector-receipts.js";
import { matchesSearchLayer, type SearchLayer, type SearchLayerResolver } from "./search-layer.js";

export function float32ToBase64(arr: Float32Array): string {
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString(
    "base64",
  );
}

export function base64ToFloat32(b64: string): Float32Array {
  const buf = Buffer.from(b64, "base64");
  return new Float32Array(
    buf.buffer,
    buf.byteOffset,
    buf.byteLength / Float32Array.BYTES_PER_ELEMENT,
  );
}

function vectorNorm(values: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i] * values[i];
  return Math.sqrt(sum);
}

// Untagged checkpoints predate Gemini model selection. Only the original Gemini
// model (or a provider without model tags) can safely use those rows as before.
export function matchesEmbeddingModel(saved?: string, active?: string): boolean {
  return saved === active || (saved === undefined && active === "gemini-embedding-001");
}

type IndexedVector = Readonly<VectorEntry & { norm: number; model?: string }>;

// Embeddings belong to the index. Updates replace the whole entry, including the norm.
function vectorEntry(sessionId: string, embedding: Float32Array, model?: string): IndexedVector {
  return { sessionId, embedding, norm: vectorNorm(embedding), model };
}

function snapshot({ embedding, sessionId }: VectorEntry): VectorEntry {
  return { embedding: new Float32Array(embedding), sessionId };
}

function cosineSimilarity(query: Float32Array, queryNorm: number, entry: IndexedVector): number {
  const values = entry.embedding;
  const n = query.length;
  if (n !== values.length) return 0;
  const denom = queryNorm * entry.norm;
  if (denom === 0) return 0;
  let dot = 0;
  // Use one accumulator so ties and near-ties retain their original scores.
  let i = 0;
  for (; i <= n - 8; i += 8) {
    dot += query[i] * values[i];
    dot += query[i + 1] * values[i + 1];
    dot += query[i + 2] * values[i + 2];
    dot += query[i + 3] * values[i + 3];
    dot += query[i + 4] * values[i + 4];
    dot += query[i + 5] * values[i + 5];
    dot += query[i + 6] * values[i + 6];
    dot += query[i + 7] * values[i + 7];
  }
  for (; i < n; i++) dot += query[i] * values[i];
  return dot / denom;
}

export type VectorEntry = { embedding: Float32Array; sessionId: string };

export type VectorChangeListener = (obsId: string | null, entry: VectorEntry | null) => void;

export class VectorIndex {
  captureVectors?: CaptureVectors;
  private vectors: Map<string, IndexedVector> = new Map();
  private generation = 0;
  private changes: Map<string, boolean> = new Map();
  private listener: VectorChangeListener | null = null;

  setChangeListener(listener: VectorChangeListener | null): void {
    this.listener = listener && ((id, entry) => listener(id, entry && snapshot(entry)));
  }

  setChangeSignal(listener: (id: string | null, present: boolean) => void): void {
    this.listener = (id, entry) => listener(id, entry !== null);
  }

  add(obsId: string, sessionId: string, embedding: Float32Array): void {
    this.put(obsId, sessionId, new Float32Array(embedding));
  }

  // Consumes an exclusive embedding. Slices and shared storage must remain usable
  // by other owners, and the index must never retain a mutable alias.
  addTransferred(obsId: string, sessionId: string, embedding: Float32Array): void {
    const { buffer } = embedding;
    if (!isArrayBuffer(buffer) || embedding.byteLength !== buffer.byteLength) {
      return this.add(obsId, sessionId, embedding);
    }
    let owned: ArrayBuffer;
    try {
      const proto = ArrayBuffer.prototype;
      owned = "transfer" in proto && typeof proto.transfer === "function"
        ? proto.transfer.call(buffer)
        : structuredClone(buffer, { transfer: [buffer] });
    } catch {
      // Some native and pooled buffers cannot be transferred.
      return this.add(obsId, sessionId, embedding);
    }
    this.put(obsId, sessionId, new Float32Array(owned));
  }

  private put(obsId: string, sessionId: string, embedding: Float32Array): void {
    if (this.captureVectors && this.vectors.has(obsId)) this.captureVectors.remove(obsId);
    const entry = vectorEntry(sessionId, embedding);
    this.vectors.set(obsId, entry);
    this.changes.set(obsId, true);
    this.listener?.(obsId, entry);
  }

  remove(obsId: string): void {
    this.captureVectors?.remove(obsId);
    if (this.vectors.delete(obsId)) {
      this.changes.set(obsId, false);
      this.listener?.(obsId, null);
    }
  }

  has(obsId: string): boolean {
    return this.vectors.has(obsId);
  }

  get(obsId: string): VectorEntry | undefined {
    const entry = this.vectors.get(obsId);
    return entry && snapshot(entry);
  }

  // A restore can reuse the same entry, and a missing ID can stay absent across a reset.
  watchEntry(obsId: string): () => boolean {
    const generation = this.generation;
    const entry = this.vectors.get(obsId);
    return () => this.generation === generation && this.vectors.get(obsId) === entry;
  }

  keys(): IterableIterator<string> {
    return this.vectors.keys();
  }

  *entries(): IterableIterator<[string, VectorEntry]> {
    for (const [id, entry] of this.vectors) yield [id, snapshot(entry)];
  }

  loadPersisted(obsId: string, sessionId: string, embedding: Float32Array | string, model?: string): void {
    const owned = typeof embedding === "string" ? base64ToFloat32(embedding) : new Float32Array(embedding);
    this.vectors.set(obsId, vectorEntry(sessionId, owned, model));
  }

  get pendingChanges(): number {
    return this.changes.size;
  }

  takeChanges(): Map<string, boolean> {
    const taken = this.changes;
    this.changes = new Map();
    return taken;
  }

  returnChanges(changes: Map<string, boolean>): void {
    for (const [obsId, present] of changes) {
      if (!this.changes.has(obsId)) this.changes.set(obsId, present);
    }
  }

  markRemoved(obsId: string): void {
    if (!this.vectors.has(obsId)) this.changes.set(obsId, false);
  }

  markAllChanged(): void {
    for (const obsId of this.vectors.keys()) this.changes.set(obsId, true);
  }

  search(
    query: Float32Array,
    limit = 20,
    targetLayer: SearchLayer = "all",
    resolveLayer?: SearchLayerResolver,
    accepts?: (obsId: string) => boolean,
  ): Array<{ obsId: string; sessionId: string; score: number }> {
    const results: Array<{
      obsId: string;
      sessionId: string;
      score: number;
    }> = [];
    let minScore = -Infinity;
    // A caller-provided predicate can mutate the query between candidates.
    if (accepts || resolveLayer) query = new Float32Array(query);
    const queryNorm = vectorNorm(query);

    for (const [obsId, entry] of this.vectors) {
      if (accepts && !accepts(obsId)) continue;
      if (!matchesSearchLayer(obsId, entry.sessionId, targetLayer, resolveLayer?.(obsId, entry.sessionId))) continue;
      const score = cosineSimilarity(query, queryNorm, entry);
      if (results.length < limit) {
        results.push({ obsId, sessionId: entry.sessionId, score });
        if (results.length === limit) {
          results.sort((a, b) => a.score - b.score);
          minScore = results[0].score;
        }
      } else if (score > minScore) {
        results[0] = { obsId, sessionId: entry.sessionId, score };
        results.sort((a, b) => a.score - b.score);
        minScore = results[0].score;
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results;
  }

  get size(): number {
    return this.vectors.size;
  }

  // Check each row: a crash during a model change can leave a mixed checkpoint
  // even when every stored vector has exactly the requested width.
  validateDimensions(
    expected: number,
    model?: string,
  ): { mismatches: Array<{ obsId: string; dim: number }>; seenDimensions: Set<number> } {
    const mismatches: Array<{ obsId: string; dim: number }> = [];
    const seenDimensions = new Set<number>();
    for (const [obsId, entry] of this.vectors) {
      const dim = entry.embedding.length;
      seenDimensions.add(dim);
      if (dim !== expected || !matchesEmbeddingModel(entry.model, model)) {
        mismatches.push({ obsId, dim });
      }
    }
    return { mismatches, seenDimensions };
  }

  clear(): void {
    this.captureVectors?.clear();
    this.generation++;
    const hadVectors = this.vectors.size > 0;
    for (const obsId of this.vectors.keys()) this.changes.set(obsId, false);
    this.vectors.clear();
    if (hadVectors) this.listener?.(null, null);
  }

  restoreFrom(other: VectorIndex): void {
    this.generation++;
    this.vectors = new Map(other.vectors);
    this.changes = new Map(other.changes);
  }

  encodedEntry(obsId: string): { embedding: string; sessionId: string } | undefined {
    const entry = this.vectors.get(obsId);
    return entry && { embedding: float32ToBase64(entry.embedding), sessionId: entry.sessionId };
  }

  serialize(): string {
    return JSON.stringify(Array.from(this.vectors.keys(), id => [id, this.encodedEntry(id)]));
  }

  static deserialize(json: string): VectorIndex {
    const idx = new VectorIndex();
    let data: unknown;
    try {
      data = JSON.parse(json);
    } catch {
      return idx;
    }
    if (!Array.isArray(data)) return idx;
    for (const row of data) {
      try {
        if (!Array.isArray(row) || row.length < 2) continue;
        const [obsId, entry] = row;
        if (
          typeof obsId !== "string" ||
          typeof entry?.embedding !== "string" ||
          typeof entry?.sessionId !== "string"
        )
          continue;
        idx.loadPersisted(obsId, entry.sessionId, entry.embedding);
      } catch {
        continue;
      }
    }
    return idx;
  }
}
