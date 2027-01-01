import type { IIIClient } from "iii-sdk";
import type { VectorIndex } from "../../state/vector-index.js";
import type { EmbeddingProvider } from "../../types.js";
import { detectEmbeddingProvider, getEnvVar } from "../../config.js";
import { bootWarn } from "../../logger.js";
import { llmTimeoutBudgetMs } from "../_fetch.js";
import { GeminiEmbeddingProvider } from "./gemini.js";
import { OpenAIEmbeddingProvider } from "./openai.js";
import { VoyageEmbeddingProvider } from "./voyage.js";
import { CohereEmbeddingProvider } from "./cohere.js";
import { OpenRouterEmbeddingProvider } from "./openrouter.js";
import { LocalEmbeddingProvider } from "./local.js";
import { ClipEmbeddingProvider } from "./clip.js";

export {
  GeminiEmbeddingProvider,
  OpenAIEmbeddingProvider,
  VoyageEmbeddingProvider,
  CohereEmbeddingProvider,
  OpenRouterEmbeddingProvider,
  LocalEmbeddingProvider,
  ClipEmbeddingProvider,
};

let imageEmbeddingProvider: EmbeddingProvider | null = null;

export function createImageEmbeddingProvider(): EmbeddingProvider | null {
  if (process.env["AGENTMEMORY_IMAGE_EMBEDDINGS"] !== "true") return null;
  if (imageEmbeddingProvider) return imageEmbeddingProvider;
  imageEmbeddingProvider = withDimensionGuard(new ClipEmbeddingProvider());
  return imageEmbeddingProvider;
}

// Only built-ins that allocate fresh vectors can surrender their buffers.
// Track the guarded method itself so replacing embedBatch revokes this guarantee.
const freshBatches = new WeakSet<EmbeddingProvider["embedBatch"]>();

function guardBuiltin(provider: EmbeddingProvider): EmbeddingProvider {
  const wrapped = withDimensionGuard(provider);
  freshBatches.add(wrapped.embedBatch);
  return wrapped;
}

export async function embedIndexBatch(index: VectorIndex, provider: EmbeddingProvider, texts: string[]) {
  const embedBatch = provider.embedBatch;
  const embeddings = await embedBatch.call(provider, texts);
  // Transferring one view must never detach a later row in the batch.
  const canTransfer = freshBatches.has(embedBatch) &&
    new Set(embeddings.map(v => v.buffer)).size === embeddings.length;
  const add = canTransfer ? index.addTransferred.bind(index) : index.add.bind(index);
  return { embeddings, add };
}

export async function createEmbeddingProvider(client?: () => Pick<IIIClient, "trigger">): Promise<EmbeddingProvider | null> {
  const detected = detectEmbeddingProvider();
  if (!detected) return null;

  switch (detected) {
    case "gemini":
      return guardBuiltin(new GeminiEmbeddingProvider(getEnvVar("GEMINI_API_KEY")!));
    case "openai":
      return initializeCompatibleProvider(new OpenAIEmbeddingProvider());
    case "voyage":
      return guardBuiltin(new VoyageEmbeddingProvider(getEnvVar("VOYAGE_API_KEY")!));
    case "cohere":
      return guardBuiltin(new CohereEmbeddingProvider(getEnvVar("COHERE_API_KEY")!));
    case "openrouter":
      return initializeCompatibleProvider(new OpenRouterEmbeddingProvider(getEnvVar("OPENROUTER_API_KEY")!));
    case "cuda": {
      if (!client) throw new Error("CUDA embeddings require an AgentMemory worker connection");
      const { CudaEmbeddingProvider } = await import("./cuda.js");
      return guardBuiltin(new CudaEmbeddingProvider(client));
    }
    case "local":
      return guardBuiltin(new LocalEmbeddingProvider());
    default:
      return null;
  }
}

async function initializeCompatibleProvider(
  provider: OpenAIEmbeddingProvider | OpenRouterEmbeddingProvider,
): Promise<EmbeddingProvider | null> {
  // The guard and checkpoint replay both need the real width before the first write.
  let dimensions = provider.dimensions;
  if (dimensions === undefined) {
    try {
      const timeoutMs = Math.min(5_000, llmTimeoutBudgetMs());
      const [sample] = await provider.embedBatch(["dimension check"], { timeoutMs });
      dimensions = sample.length;
    } catch {
      const setting = `${provider.name.toUpperCase()}_EMBEDDING_DIMENSIONS`;
      bootWarn(
        `Could not detect ${provider.name} embedding dimensions. Using keyword search only. ` +
        `Check your embedding provider or set ${setting} to the model's output width, then restart AgentMemory.`,
      );
      return null;
    }
  }
  return guardBuiltin(Object.assign(provider, { dimensions }));
}

// Wrong-dimension vectors corrupt the index silently: vector-index.ts
// returns 0 from cosineSimilarity on length mismatch instead of throwing,
// so a bad vector is stored, never matches anything, and the memory
// becomes invisible without an error. Catch it at the boundary.
export function withDimensionGuard(provider: EmbeddingProvider): EmbeddingProvider {
  const expected = provider.dimensions;
  const check = (v: Float32Array, where: string): Float32Array => {
    if (v.length !== expected) {
      throw new Error(
        `Embedding dimension mismatch in ${provider.name}.${where}: expected ${expected}, got ${v.length}`,
      );
    }
    return v;
  };
  // Preserve the provider's prototype chain so `instanceof` checks
  // against concrete classes (e.g. GeminiEmbeddingProvider) keep working.
  const wrapped = Object.create(provider) as EmbeddingProvider;
  wrapped.embed = async (t) => check(await provider.embed(t), "embed");
  wrapped.embedBatch = async (ts) => {
    const out = await provider.embedBatch(ts);
    out.forEach((v, i) => check(v, `embedBatch[${i}]`));
    return out;
  };
  if (provider.embedImage) {
    wrapped.embedImage = async (s: string) =>
      check(await provider.embedImage!(s), "embedImage");
  }
  return wrapped;
}
