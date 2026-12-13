import { fetchWithTimeout } from "../providers/_fetch.js";
import type { HybridSearchResult } from "../types.js";

const MODEL = "Xenova/ms-marco-MiniLM-L-6-v2";
const MAX_TOKENS = 512;
const LOAD_RETRY_MS = 60_000;
const HTTP_MAX_QUERY_CHARS = 1_000;
const HTTP_MAX_DOCUMENT_CHARS = 4_000;
const HTTP_TIMEOUT_MS = 10_000;
type ScorePair = (query: string, document: string) => Promise<number>;

interface HttpRerankConfig {
  url: string;
  model: string;
  apiKey?: string;
  timeoutMs: number;
}

function httpRerankConfig(): HttpRerankConfig | null {
  if (process.env.RERANK_PROVIDER?.trim().toLowerCase() !== "http") return null;
  const url = process.env.RERANK_URL?.trim();
  const model = process.env.RERANK_MODEL?.trim();
  if (!url || !model) return null;
  const timeout = Number.parseInt(process.env.RERANK_TIMEOUT_MS ?? "", 10);
  return {
    url,
    model,
    apiKey: process.env.RERANK_API_KEY?.trim() || undefined,
    timeoutMs: Number.isFinite(timeout) && timeout >= 1_000 && timeout <= 60_000 ? timeout : HTTP_TIMEOUT_MS,
  };
}

function httpRerankDocument(result: HybridSearchResult): string {
  const text = `${result.observation.title || ""} ${result.observation.narrative || ""}`.trim();
  return (text || result.observation.id).slice(0, HTTP_MAX_DOCUMENT_CHARS);
}

function parseHttpRerankScores(payload: unknown, size: number): Map<number, number> | null {
  const body = payload as {
    output?: { results?: unknown };
    results?: unknown;
  };
  const items = Array.isArray(body?.output?.results)
    ? body.output.results
    : Array.isArray(body?.results)
      ? body.results
      : null;
  if (!items) return null;
  const scores = new Map<number, number>();
  for (const item of items as Array<{ index?: unknown; relevance_score?: unknown; score?: unknown }>) {
    const index = item?.index;
    if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= size) continue;
    const raw = item?.relevance_score ?? item?.score;
    const score = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(score)) continue;
    scores.set(index as number, score);
  }
  return scores.size === size ? scores : null;
}

async function rerankWithHttp(
  query: string,
  results: HybridSearchResult[],
  topK: number,
  config: HttpRerankConfig,
): Promise<HybridSearchResult[]> {
  const candidates = results.slice(0, topK);
  const response = await fetchWithTimeout(config.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: config.model,
      input: {
        query: query.slice(0, HTTP_MAX_QUERY_CHARS),
        documents: candidates.map(httpRerankDocument),
      },
      parameters: { return_documents: false, top_n: candidates.length },
    }),
  }, config.timeoutMs);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP rerank failed (${response.status})`);
  }
  const scores = parseHttpRerankScores(await response.json(), candidates.length);
  if (!scores) throw new Error("HTTP rerank returned incomplete or invalid scores");
  return candidates
    .map((result, position) => ({ result, position, score: scores.get(position) as number }))
    .sort((a, b) => b.score - a.score || a.position - b.position)
    .map<HybridSearchResult>(({ result, score }, i) => ({
      ...result,
      rerankScore: score,
      rerankPosition: i + 1,
    }))
    .concat(results.slice(candidates.length));
}

let scorer: ScorePair | null = null;
let scorerLoading: Promise<ScorePair | null> | null = null;
let retryAfter = 0;

async function loadScorer(): Promise<ScorePair | null> {
  if (scorer) return scorer;
  if (scorerLoading) return scorerLoading;
  if (Date.now() < retryAfter) return null;

  scorerLoading = (async () => {
    try {
      const { AutoTokenizer, AutoModelForSequenceClassification, Tensor } = await import(
        "@huggingface/transformers"
      );
      const tokenizer = await AutoTokenizer.from_pretrained(MODEL);
      const model = await AutoModelForSequenceClassification.from_pretrained(MODEL, { dtype: "q8" });
      scorer = async (query, document) => {
        const encoded = tokenizer(query, {
          text_pair: document,
          return_tensor: false,
          return_token_type_ids: true,
        });
        const length = encoded.input_ids.length;
        const boundary = encoded.token_type_ids?.indexOf(1) ?? -1;
        if (boundary < 2 || boundary >= length) throw new Error("Invalid BERT pair encoding");

        // This model uses [CLS] query [SEP] document [SEP]. Transformers.js
        // slices combined sequences, so truncate content while retaining both segments.
        let queryLength = boundary - 2;
        let documentLength = length - boundary - 1;
        while (queryLength + documentLength > MAX_TOKENS - 3) {
          if (queryLength > documentLength) queryLength--;
          else documentLength--;
        }
        const inputs = Object.fromEntries(Object.entries(encoded).map(([key, values]) => {
          const tokens = [
            ...values.slice(0, queryLength + 1), values[boundary - 1],
            ...values.slice(boundary, boundary + documentLength), values[length - 1],
          ];
          return [key, new Tensor("int64", BigInt64Array.from(tokens, BigInt), [1, tokens.length])];
        }));
        const { logits } = await model(inputs);
        if (logits?.dims.length !== 2 || logits.dims[0] !== 1 || logits.dims[1] !== 1
          || logits.data.length !== 1 || !Number.isFinite(logits.data[0])) {
          throw new Error("Invalid cross-encoder score");
        }
        return Number(logits.data[0]);
      };
      return scorer;
    } catch {
      retryAfter = Date.now() + LOAD_RETRY_MS;
      return null;
    } finally {
      scorerLoading = null;
    }
  })();
  return scorerLoading;
}

export async function rerank(
  query: string,
  results: HybridSearchResult[],
  topK = 20,
): Promise<HybridSearchResult[]> {
  if (results.length <= 1 || !query.trim() || !Number.isSafeInteger(topK) || topK <= 1) return results;

  const http = httpRerankConfig();
  if (http) {
    try {
      return await rerankWithHttp(query, results, topK, http);
    } catch {
      return results;
    }
  }

  const scorePair = await loadScorer();
  if (!scorePair) return results;
  const candidates = results.slice(0, topK);
  const scores: Array<{ result: HybridSearchResult; score: number; position: number }> = [];
  try {
    for (const [position, result] of candidates.entries()) {
      const document = `${result.observation.title || ""} ${result.observation.narrative || ""}`.trim();
      scores.push({ result, score: await scorePair(query, document), position });
    }
  } catch {
    // A partially scored window cannot compare model logits with hybrid scores.
    return results;
  }
  scores.sort((a, b) => b.score - a.score || a.position - b.position);
  return scores.map<HybridSearchResult>(({ result, score }, i) => ({
    ...result,
    rerankScore: score,
    rerankPosition: i + 1,
  })).concat(results.slice(candidates.length));
}

export function isRerankerAvailable(): boolean {
  return httpRerankConfig() !== null || scorer !== null;
}
