import type { IIIClient } from "iii-sdk";
import type { EmbeddingProvider } from "../../types.js";

const MODEL = "all-MiniLM-L6-v2-cuda-v1";

export class CudaEmbeddingProvider implements EmbeddingProvider {
  readonly name = "cuda";
  readonly dimensions = 384;

  constructor(private readonly client: () => Pick<IIIClient, "trigger">) {}

  async embed(text: string): Promise<Float32Array> {
    const [vector] = await this.embedBatch([text]);
    return vector;
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const vectors: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += 32) {
      const batch = texts.slice(i, i + 32).map(text => text.trim().slice(0, 4096).replace(/[\uD800-\uDBFF]$/, ""));
      if (batch.some(text => !text)) throw new Error("Empty CUDA embedding input");
      const reply: unknown = await this.client().trigger({
        function_id: "mem::embed::cuda", payload: { texts: batch }, timeoutMs: 2000,
      });
      if (!reply || typeof reply !== "object" || !("model" in reply) || reply.model !== MODEL ||
          !("vectors" in reply) || !Array.isArray(reply.vectors) || reply.vectors.length !== batch.length) {
        throw new Error("Unexpected CUDA embedding batch");
      }
      for (const row of reply.vectors) {
        if (!Array.isArray(row) || row.length !== this.dimensions || !row.every(Number.isFinite)) {
          throw new Error("Invalid CUDA embedding vector");
        }
        const vector = Float32Array.from(row);
        let norm = 0;
        for (const value of vector) norm += value * value;
        if (!(Math.abs(norm - 1) <= 0.01)) throw new Error("Expected normalized CUDA embedding");
        vectors.push(vector);
      }
    }
    return vectors;
  }
}
