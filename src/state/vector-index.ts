import { isArrayBuffer } from "node:util/types";
import { loadVectorKernel } from "./vector-kernel.js";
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

type IndexedVector = Readonly<VectorEntry & { norm: number; order: number }>;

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

function snapshot({ embedding, sessionId }: VectorEntry): VectorEntry {
  return { embedding: new Float32Array(embedding), sessionId };
}

export type VectorEntry = { embedding: Float32Array; sessionId: string };

export type VectorChangeListener = (obsId: string | null, entry: VectorEntry | null) => void;

export class VectorIndex {
  captureVectors?: CaptureVectors;
  private vectors: Map<string, IndexedVector> = new Map();
  private lastOrder = 0;
  private pendingOrder?: (id: string) => number | undefined;
  private generation = 0;
  private changes: Map<string, boolean> = new Map();
  private listener: VectorChangeListener | null = null;
  private kernel = loadVectorKernel();
  private cudaRows = 0;

  get cudaScoredRows(): number {
    return this.cudaRows;
  }

  get backend(): "node" | "rust" | "blood" | "cuda" {
    return this.kernel?.backend ?? "node";
  }

  setChangeListener(listener: VectorChangeListener | null): void {
    // The resolver retains the previous listener's journal if startup skips replay.
    this.pendingOrder = undefined;
    this.listener = listener && ((id, entry) => listener(id, entry && snapshot(entry)));
  }

  setChangeSignal(listener: (id: string | null, present: boolean) => void): void {
    this.pendingOrder = undefined;
    this.listener = (id, entry) => listener(id, entry !== null);
  }

  add(obsId: string, sessionId: string, embedding: Float32Array): void {
    this.put(obsId, sessionId, new Float32Array(embedding));
  }

  // Consumes an exclusive embedding. Slices and shared storage must remain usable
  // by other owners, and the index must never retain a mutable alias.
  addTransferred(obsId: string, sessionId: string, embedding: Float32Array, order?: number): void {
    const { buffer } = embedding;
    if (!isArrayBuffer(buffer) || embedding.byteLength !== buffer.byteLength) {
      return this.put(obsId, sessionId, new Float32Array(embedding), order);
    }
    let owned: ArrayBuffer;
    try {
      const proto = ArrayBuffer.prototype;
      owned = "transfer" in proto && typeof proto.transfer === "function"
        ? proto.transfer.call(buffer)
        : structuredClone(buffer, { transfer: [buffer] });
    } catch {
      // Some native and pooled buffers cannot be transferred.
      return this.put(obsId, sessionId, new Float32Array(embedding), order);
    }
    this.put(obsId, sessionId, new Float32Array(owned), order);
  }

  private store(obsId: string, sessionId: string, embedding: Float32Array, order?: number): IndexedVector {
    const previous = this.vectors.get(obsId);
    // Map.set keeps an updated row in place. Only a new insertion needs a new position.
    const position = order ?? this.pendingOrder?.(obsId) ?? previous?.order ?? this.lastOrder + 1;
    this.reserveInsertionOrder(position);
    const entry = { sessionId, embedding, norm: vectorNorm(embedding), order: position };
    this.vectors.set(obsId, entry);
    return entry;
  }

  private put(obsId: string, sessionId: string, embedding: Float32Array, order?: number): void {
    if (this.captureVectors && this.vectors.has(obsId)) this.captureVectors.remove(obsId);
    const entry = this.store(obsId, sessionId, embedding, order);
    this.changes.set(obsId, true);
    this.listener?.(obsId, entry);
  }

  remove(obsId: string): void {
    this.captureVectors?.remove(obsId);
    if (this.vectors.delete(obsId) || this.pendingOrder?.(obsId) !== undefined) {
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

  loadPersisted(obsId: string, sessionId: string, embedding: Float32Array | string, order?: number): void {
    const owned = typeof embedding === "string" ? base64ToFloat32(embedding) : new Float32Array(embedding);
    this.store(obsId, sessionId, owned, order);
  }

  insertionOrder(obsId: string): number | undefined {
    return this.vectors.get(obsId)?.order;
  }

  setPendingOrder(resolve?: (id: string) => number | undefined): void {
    this.pendingOrder = resolve;
  }

  reserveInsertionOrder(order: number): void {
    if (order > this.lastOrder) this.lastOrder = order;
  }

  restoreInsertionOrder(): void {
    // Bucket reads race and the journal coalesces edits by ID. Restore scan order
    // before top-k selection, which can evict tied rows before the final sort.
    let previous = -1;
    for (const entry of this.vectors.values()) {
      if (entry.order <= previous) {
        this.vectors = new Map([...this.vectors].sort(([a, left], [b, right]) =>
          left.order - right.order || (a < b ? -1 : a > b ? 1 : 0)));
        return;
      }
      previous = entry.order;
    }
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
    // Amortize transfers over at least 1.5 MiB and cap the device matrix at 32 MiB.
    const cudaMin = this.kernel?.backend === "cuda" && query.length >= 128 &&
      query.length <= 32768 && isArrayBuffer(query.buffer)
      ? Math.max(256, Math.ceil(393216 / query.length)) : Infinity;
    let batchSize = this.size >= cudaMin ? Math.min(8192, Math.floor(8388608 / query.length)) : 6;
    const dots = this.kernel && this.kernel.backend !== "cuda" && query.length >= 768 && isArrayBuffer(query.buffer)
      ? new Float64Array(6) : undefined;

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
      if (count >= cudaMin && this.kernel?.backend === "cuda") {
        // Keep one hot prefix resident. Streaming the tail through the same
        // buffer evicts it and forces a full upload on every search.
        batchSize = 6;
        rows.length = count;
        let scores: Float64Array | undefined;
        try {
          scores = this.kernel.score(query, rows);
        } catch {
          // Reuse the exact candidates. Predicates may have side effects.
          this.kernel.clear();
          this.kernel = undefined;
        }
        if (scores) {
          this.cudaRows += count;
          for (let j = 0; j < count; j++) {
            consider(ids[j], rows[j], scores[j] / (queryNorm * rows[j].norm));
          }
          count = 0;
          return;
        }
      }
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
      if (count < batchSize) continue;
      if (batchSize !== 6) {
        flush();
        continue;
      }
      // Interleave independent rows without changing addition order within
      // any dot product or the order in which tied scores reach the heap.
      const a = rows[0].embedding, b = rows[1].embedding;
      const c = rows[2].embedding, d = rows[3].embedding;
      const e = rows[4].embedding, f = rows[5].embedding;
      if (dots && this.kernel && this.kernel.backend !== "cuda") {
        let scored = false;
        try {
          scored = this.kernel.dot6(query, a, b, c, d, e, f, dots);
        } catch {
          // Recompute this batch in JS and stop calling a failing module.
        }
        if (scored) {
          for (let j = 0; j < 6; j++) consider(ids[j], rows[j], dots[j] / (queryNorm * rows[j].norm));
          count = 0;
          continue;
        }
        this.kernel = undefined;
      }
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

  // Walks every stored vector and returns the obsIds whose dimension
  // doesn't match `expected`, plus the set of distinct dimensions seen.
  // Used by the persistence-restore guard in src/index.ts to refuse
  // loading any index containing wrong-dimension vectors — including
  // legacy on-disk indexes written before the live-API dimension guard
  // existed (where a mid-session provider swap could mix dimensions
  // inside a single index). Empty `mismatches` plus a single-entry
  // `seenDimensions` matching `expected` is the only clean state.
  validateDimensions(
    expected: number,
  ): { mismatches: Array<{ obsId: string; dim: number }>; seenDimensions: Set<number> } {
    const mismatches: Array<{ obsId: string; dim: number }> = [];
    const seenDimensions = new Set<number>();
    for (const [obsId, entry] of this.vectors) {
      const dim = entry.embedding.length;
      seenDimensions.add(dim);
      if (dim !== expected) {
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
    if (this.kernel?.backend === "cuda") this.kernel.clear();
    this.vectors.clear();
    this.lastOrder = 0;
    if (hadVectors || this.pendingOrder) this.listener?.(null, null);
  }

  restoreFrom(other: VectorIndex): void {
    this.generation++;
    this.vectors = new Map(other.vectors);
    this.reserveInsertionOrder(other.lastOrder);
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
