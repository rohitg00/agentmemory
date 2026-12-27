/**
 * Shared embedding-dimension logic for OpenAI-compatible providers.
 *
 * OpenAI and OpenRouter expose the same underlying embedding models, so they
 * share one dimension table and one resolver. OpenRouter namespaces model ids
 * (e.g. "openai/text-embedding-3-small"); the lookup strips a leading
 * "provider/" prefix so both bare and namespaced keys resolve to the same
 * dimensions.
 *
 * The dimension guard (index.ts) throws on mismatch, so a wrong value here
 * breaks every embed call — keep entries accurate. Callers pass the relevant
 * env-var name (OPENAI_EMBEDDING_DIMENSIONS / OPENROUTER_EMBEDDING_DIMENSIONS)
 * so error messages point at the knob the operator actually set.
 */
const MODEL_DIMENSIONS: Record<string, number> = {
  "text-embedding-3-small": 1536,
  "text-embedding-3-large": 3072,
  "text-embedding-ada-002": 1536,
};

function lookupModelDimensions(rawModel: string): number | undefined {
  // OpenRouter variant suffixes (":floor", ":nitro") pick a provider, not a
  // different model, so the vectors keep the base model's width.
  const model = rawModel.replace(/:[^/:]+$/, "");
  if (Object.hasOwn(MODEL_DIMENSIONS, model)) return MODEL_DIMENSIONS[model];
  const slash = model.indexOf("/");
  if (slash === -1) return undefined;
  const bare = model.slice(slash + 1);
  return Object.hasOwn(MODEL_DIMENSIONS, bare) ? MODEL_DIMENSIONS[bare] : undefined;
}

export function resolveDimensions(
  model: string,
  override: string | undefined,
  envName: string,
): number | undefined {
  if (override !== undefined && override.trim().length > 0) {
    const parsed = parseInt(override, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(
        `${envName} must be a positive integer, got: ${override}`,
      );
    }
    return parsed;
  }
  return lookupModelDimensions(model);
}

export { MODEL_DIMENSIONS };

// One probe contains a single vector. Count decoded bytes even when the
// server streams a compressed response or omits Content-Length.
const MAX_PROBE_BYTES = 512 * 1024;

export async function readDimensionProbe(response: Response): Promise<Float32Array[]> {
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Embedding dimension probe failed");
  }
  const reader = response.body.getReader();
  const bytes = new Uint8Array(MAX_PROBE_BYTES);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_PROBE_BYTES) {
        void reader.cancel().catch(() => {});
        throw new Error("Embedding dimension probe response too large");
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return parseEmbeddings(JSON.parse(new TextDecoder().decode(bytes.subarray(0, size))), 1);
}

// Float32Array would coerce strings, nulls and oversized numbers into unusable vectors.
export function parseEmbeddings(payload: unknown, count: number): Float32Array[] {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length !== count) {
    throw new Error("Unexpected embedding response count");
  }
  return data.map((item) => {
    const values: unknown = item?.embedding;
    if (!Array.isArray(values) || !values.length ||
        !values.every((v) => typeof v === "number" && Number.isFinite(Math.fround(v)))) {
      throw new Error("Invalid embedding vector");
    }
    return new Float32Array(values);
  });
}
