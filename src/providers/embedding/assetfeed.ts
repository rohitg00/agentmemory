import type { EmbeddingProvider } from "../../types.js";
import { getEnvVar } from "../../config.js";
import { fetchWithTimeout } from "../_fetch.js";

const API_URL = "https://api.assetfeed.com/api/v1/models/embeddings";
const MODEL = "assetfeed/assetfeed-embed-v1";
// The endpoint accepts at most 64 inputs per request.
const MAX_BATCH = 64;

export class AssetFeedEmbeddingProvider implements EmbeddingProvider {
  readonly name = "assetfeed";
  readonly dimensions = 1024;
  private apiKey: string;

  constructor(apiKey?: string) {
    this.apiKey = apiKey || getEnvVar("ASSETFEED_API_KEY") || "";
    if (!this.apiKey) throw new Error("ASSETFEED_API_KEY is required");
  }

  async embed(text: string): Promise<Float32Array> {
    const [result] = await this.embedBatch([text]);
    return result;
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += MAX_BATCH) {
      out.push(...(await this.request(texts.slice(i, i + MAX_BATCH))));
    }
    return out;
  }

  private async request(input: string[]): Promise<Float32Array[]> {
    const response = await fetchWithTimeout(API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: MODEL, input }),
    });

    if (!response.ok) {
      const err = await response.text();
      throw new Error(`AssetFeed embedding failed (${response.status}): ${err}`);
    }

    const data = (await response.json()) as {
      data: Array<{ index?: number; embedding: number[] }>;
    };

    if (!Array.isArray(data.data) || data.data.length !== input.length) {
      throw new Error(
        `AssetFeed embedding returned ${data.data?.length ?? 0} vectors for ${input.length} inputs`,
      );
    }

    return [...data.data]
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((d) => new Float32Array(d.embedding));
  }
}
