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
  const values = new Float32Array(
    buf.buffer,
    buf.byteOffset,
    buf.byteLength / Float32Array.BYTES_PER_ELEMENT,
  );
  // A surviving row must not pin the whole Buffer pool after neighboring rows are removed.
  return values.byteLength === values.buffer.byteLength ? values : values.slice();
}

function vectorNorm(values: Float32Array): number {
  let sum = 0;
  let i = 0;
  for (; i <= values.length - 4; i += 4) {
    sum += values[i] * values[i];
    sum += values[i + 1] * values[i + 1];
    sum += values[i + 2] * values[i + 2];
    sum += values[i + 3] * values[i + 3];
  }
  for (; i < values.length; i++) sum += values[i] * values[i];
  return Math.sqrt(sum);
}

// Untagged checkpoints predate Gemini model selection. Only the original Gemini
// model (or a provider without model tags) can safely use those rows as before.
export function matchesEmbeddingModel(saved?: string, active?: string): boolean {
  return saved === active || (saved === undefined && active === "gemini-embedding-001");
}

type IndexedVector = Readonly<VectorEntry & { norm: number; model?: string }>;

type HeapEntry = {
  obsId: string;
  sessionId: string;
  score: number;
  rank: number;
};

function heapBefore(a: HeapEntry, b: HeapEntry): boolean {
  if (a.score < b.score) return true;
  if (a.score > b.score) return false;
  if (a.score === b.score) return a.rank < b.rank;
  const aNaN = Number.isNaN(a.score);
  const bNaN = Number.isNaN(b.score);
  if (aNaN && bNaN) return a.rank < b.rank;
  return aNaN;
}

function siftDown(heap: HeapEntry[], index: number, size: number): void {
  const entry = heap[index];
  const half = size >>> 1;
  while (index < half) {
    let child = (index << 1) + 1;
    const right = child + 1;
    if (right < size && heapBefore(heap[right], heap[child])) {
      child = right;
    }
    if (!heapBefore(heap[child], entry)) break;
    heap[index] = heap[child];
    index = child;
  }
  heap[index] = entry;
}

// Embeddings belong to the index. Updates replace the whole entry, including the norm.
function vectorEntry(sessionId: string, embedding: Float32Array, model?: string): IndexedVector {
  return { sessionId, embedding, norm: vectorNorm(embedding), model };
}

function snapshot({ embedding, sessionId }: VectorEntry): VectorEntry {
  return { embedding: new Float32Array(embedding), sessionId };
}

export type VectorEntry = { embedding: Float32Array; sessionId: string };

export type VectorChangeListener = (obsId: string | null, entry: VectorEntry | null) => void;

export class VectorIndex {
  captureVectors?: CaptureVectors;
  private vectors: Map<string, IndexedVector> = new Map();
  private generation = 0;
  private changes: Map<string, boolean> = new Map();
  private listener: ((id: string | null, entry: VectorEntry | null, sourceText?: string) => void) | null = null;

  setChangeListener(listener: VectorChangeListener | null): void {
    this.listener = listener && ((id, entry) => listener(id, entry && snapshot(entry)));
  }

  setChangeSignal(listener: (id: string | null, present: boolean, sourceText?: string) => void): void {
    this.listener = (id, entry, sourceText) => listener(id, entry !== null, sourceText);
  }

  add(obsId: string, sessionId: string, embedding: Float32Array, sourceText?: string): void {
    this.put(obsId, sessionId, new Float32Array(embedding), sourceText);
  }

  // Consumes an exclusive embedding. Slices and shared storage must remain usable
  // by other owners, and the index must never retain a mutable alias.
  addTransferred(obsId: string, sessionId: string, embedding: Float32Array, sourceText?: string): void {
    const { buffer } = embedding;
    if (!isArrayBuffer(buffer) || embedding.byteLength !== buffer.byteLength) {
      return this.add(obsId, sessionId, embedding, sourceText);
    }
    let owned: ArrayBuffer;
    try {
      const proto = ArrayBuffer.prototype;
      owned = "transfer" in proto && typeof proto.transfer === "function"
        ? proto.transfer.call(buffer)
        : structuredClone(buffer, { transfer: [buffer] });
    } catch {
      // Some native and pooled buffers cannot be transferred.
      return this.add(obsId, sessionId, embedding, sourceText);
    }
    this.put(obsId, sessionId, new Float32Array(owned), sourceText);
  }

  private put(obsId: string, sessionId: string, embedding: Float32Array, sourceText?: string): void {
    if (this.captureVectors && this.vectors.has(obsId)) this.captureVectors.remove(obsId);
    const entry = vectorEntry(sessionId, embedding);
    this.vectors.set(obsId, entry);
    this.changes.set(obsId, true);
    this.listener?.(obsId, entry, sourceText);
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
    const maxResults = Math.floor(limit);
    if (!(maxResults > 0)) return [];

    const heap: HeapEntry[] = [];
    let minScore = -Infinity;
    let replacementRank = 0;
    // A caller-provided predicate can mutate the query between candidates.
    if (accepts || resolveLayer) query = new Float32Array(query);
    const queryNorm = vectorNorm(query);

    const consider = (obsId: string, entry: IndexedVector, score: number) => {
      if (heap.length < maxResults) {
        heap.push({ obsId, sessionId: entry.sessionId, score, rank: heap.length });
        if (heap.length === maxResults) {
          const size = heap.length;
          for (let i = (size >>> 1) - 1; i >= 0; i--) {
            siftDown(heap, i, size);
          }
          minScore = heap[0].score;
        }
      } else if (score > minScore || (Number.isNaN(minScore) && !Number.isNaN(score))) {
        const evicted = heap[0];
        evicted.obsId = obsId;
        evicted.sessionId = entry.sessionId;
        evicted.score = score;
        evicted.rank = --replacementRank;
        siftDown(heap, 0, heap.length);
        minScore = heap[0].score;
      }
    };

    const ids: string[] = [];
    const rows: IndexedVector[] = [];
    let count = 0;
    const flush = () => {
      for (let j = 0; j < count; j++) {
        const row = rows[j];
        let dot = 0;
        for (let i = 0; i < query.length; i++) dot += query[i] * row.embedding[i];
        consider(ids[j], row, dot / (queryNorm * row.norm));
      }
      count = 0;
    };

    for (const [obsId, entry] of this.vectors) {
      if (accepts && !accepts(obsId)) continue;
      if (!matchesSearchLayer(obsId, entry.sessionId, targetLayer, resolveLayer?.(obsId, entry.sessionId))) continue;
      if (entry.embedding.length !== query.length || queryNorm * entry.norm === 0) {
        flush();
        consider(obsId, entry, 0);
        continue;
      }

      ids[count] = obsId;
      rows[count++] = entry;
      if (count < 6) continue;
      // Interleave independent rows without changing addition order within
      // any dot product or the order in which tied scores reach the heap.
      const a = rows[0].embedding, b = rows[1].embedding;
      const c = rows[2].embedding, d = rows[3].embedding;
      const e = rows[4].embedding, f = rows[5].embedding;
      let dotA = 0, dotB = 0, dotC = 0, dotD = 0, dotE = 0, dotF = 0;
      for (let i = 0; i < query.length; i++) {
        const q = query[i];
        dotA += q * a[i];
        dotB += q * b[i];
        dotC += q * c[i];
        dotD += q * d[i];
        dotE += q * e[i];
        dotF += q * f[i];
      }
      consider(ids[0], rows[0], dotA / (queryNorm * rows[0].norm));
      consider(ids[1], rows[1], dotB / (queryNorm * rows[1].norm));
      consider(ids[2], rows[2], dotC / (queryNorm * rows[2].norm));
      consider(ids[3], rows[3], dotD / (queryNorm * rows[3].norm));
      consider(ids[4], rows[4], dotE / (queryNorm * rows[4].norm));
      consider(ids[5], rows[5], dotF / (queryNorm * rows[5].norm));
      count = 0;
    }
    flush();

    heap.sort((a, b) => {
      if (a.score === b.score) return a.rank - b.rank;
      const aNaN = Number.isNaN(a.score);
      const bNaN = Number.isNaN(b.score);
      if (aNaN && bNaN) return a.rank - b.rank;
      if (aNaN) return 1;
      if (bNaN) return -1;
      return b.score - a.score;
    });
    return heap.map(({ obsId, sessionId, score }) => ({ obsId, sessionId, score }));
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
