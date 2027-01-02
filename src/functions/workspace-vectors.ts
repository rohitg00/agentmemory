import type { IIIClient } from "iii-sdk";
import { z } from "zod";

export const MAX_VECTOR_PASSAGES = 1024;
const BATCH_SIZE = 32;
const MAX_EMBEDDING_TEXT = 4096;

const embeddingBatch = z.object({
  model: z.string().min(1).max(128),
  vectors: z.array(z.array(z.number()).min(1).max(4096)).max(BATCH_SIZE),
});

function unit(values: number[]): Float32Array {
  const norm = Math.hypot(...values);
  if (!Number.isFinite(norm) || !norm) throw new Error("Invalid embedding");
  return Float32Array.from(values, value => value / norm);
}

function cosine(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

type Candidate = { id: string; content: string };

export class WorkspaceVectors {
  private model?: string;
  private dimensions?: number;
  private readonly vectors = new Map<string, Float32Array>();

  async rank<T extends Candidate>(sdk: IIIClient, query: string, passages: T[], lexical: T[]) {
    if (!passages.length) return [];
    const deadline = Date.now() + 20_000;
    const embed = async (texts: string[]) => {
      const timeoutMs = deadline - Date.now();
      if (timeoutMs <= 0) throw new Error("Embedding deadline exceeded");
      const result = embeddingBatch.parse(await sdk.trigger({
        function_id: "workspace::embed", payload: { texts }, timeoutMs,
      }));
      if (result.vectors.length !== texts.length) throw new Error("Incomplete embedding batch");
      const dimensions = result.vectors[0].length;
      if (result.vectors.some(v => v.length !== dimensions)) throw new Error("Inconsistent dimensions");
      if (this.model !== result.model || this.dimensions !== dimensions) {
        this.vectors.clear();
        this.model = result.model;
        this.dimensions = dimensions;
      }
      return result.vectors.map(unit);
    };

    // Redaction can expand a valid query. Limit only the worker input, without splitting a surrogate pair.
    const text = query.slice(0, MAX_EMBEDDING_TEXT).replace(/[\uD800-\uDBFF]$/u, "");
    const [question] = await embed([text]);
    const model = this.model;
    const missing = passages.filter(p => !this.vectors.has(p.id));
    let overflow = this.vectors.size + missing.length - MAX_VECTOR_PASSAGES;
    if (overflow > 0) {
      const keep = new Set(passages.map(p => p.id));
      for (const id of this.vectors.keys()) {
        if (keep.has(id)) continue;
        this.vectors.delete(id);
        if (--overflow === 0) break;
      }
    }
    for (let i = 0; i < missing.length; i += BATCH_SIZE) {
      const batch = missing.slice(i, i + BATCH_SIZE);
      const vectors = await embed(batch.map(p => p.content));
      if (this.model !== model || this.dimensions !== question.length) throw new Error("Embedding model changed");
      for (const [j, passage] of batch.entries()) this.vectors.set(passage.id, vectors[j]);
    }

    const matches = new Map(lexical.map((p, rank) => [p.id, { hit: p, rank }]));
    return passages.map(p => {
      const match = matches.get(p.id);
      const similarity = cosine(question, this.vectors.get(p.id)!);
      // Give lexical matches a bounded bonus that halves at the ninth result.
      const bonus = match ? 0.15 / (1 + match.rank / 8) : 0;
      return { ...(match?.hit ?? p), similarity, score: similarity + bonus };
    });
  }
}
