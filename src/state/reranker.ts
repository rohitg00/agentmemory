import type { HybridSearchResult } from "../types.js";
import { getEnvVar } from "../config.js";
import { logger } from "../logger.js";
import { isLoopbackUrl } from "../secret-store.js";

const MODEL = "Xenova/ms-marco-MiniLM-L-6-v2";
const MAX_TOKENS = 512;
const LOAD_RETRY_MS = 60_000;
const RERANK_RETURN_RESERVE_MS = 250;
const LOCAL_RERANK_BUDGET_MS = 9_750;
const MAX_EXTERNAL_RESPONSE_BYTES = 256 * 1024;
const EXTERNAL_RETRY_MS = 60_000;
type ScorePair = (query: string, document: string) => Promise<number>;

let scorer: ScorePair | null = null;
let scorerLoading: Promise<ScorePair | null> | null = null;
let retryAfter = 0;
let externalRetryUrl = "";
let externalRetryAfter = 0;

type ExternalRerankItem = {
  index?: unknown;
  relevance_score?: unknown;
  score?: unknown;
};

async function readExternalRerankPayload(response: Response): Promise<unknown> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_EXTERNAL_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error("External reranker response exceeds the byte limit");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("External reranker response has no body");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > MAX_EXTERNAL_RESPONSE_BYTES - total) {
        void reader.cancel();
        throw new Error("External reranker response exceeds the byte limit");
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function recordExternalFailure(baseUrl: string): void {
  externalRetryUrl = baseUrl;
  externalRetryAfter = Date.now() + EXTERNAL_RETRY_MS;
}

function rerankDeadlineReserve(deadline?: number, hardDeadline = false): number {
  if (deadline === undefined) return 0;
  const remaining = Math.max(0, deadline - Date.now());
  return hardDeadline
    ? Math.min(RERANK_RETURN_RESERVE_MS, Math.floor(remaining / 4))
    : Math.min(LOCAL_RERANK_BUDGET_MS + RERANK_RETURN_RESERVE_MS, remaining);
}

export function rerankReturnReserveMs(deadline: number, hardDeadline: boolean): number {
  const remaining = Math.max(0, deadline - Date.now());
  return hardDeadline
    ? Math.min(RERANK_RETURN_RESERVE_MS, Math.floor(remaining / 4))
    : Math.min(LOCAL_RERANK_BUDGET_MS + RERANK_RETURN_RESERVE_MS, remaining);
}

function localDeadlineReserve(deadline?: number, hardDeadline = false): number {
  if (deadline === undefined) return 0;
  const remaining = Math.max(0, deadline - Date.now());
  return hardDeadline
    ? Math.min(RERANK_RETURN_RESERVE_MS, Math.floor(remaining / 4))
    : Math.min(RERANK_RETURN_RESERVE_MS, remaining);
}

async function withinDeadline<T>(work: Promise<T>, deadline?: number, reserve = 0): Promise<T | null> {
  if (deadline === undefined) return work;
  const remaining = deadline - Date.now() - reserve;
  if (remaining <= 0) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), remaining);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function withinRerankDeadline<T>(work: Promise<T>, deadline?: number, hardDeadline = false): Promise<T | null> {
  return withinDeadline(work, deadline, rerankDeadlineReserve(deadline, hardDeadline));
}

async function withinLocalRerankDeadline<T>(work: Promise<T>, deadline?: number, hardDeadline = false): Promise<T | null> {
  return withinDeadline(work, deadline, localDeadlineReserve(deadline, hardDeadline));
}

async function rerankExternal(
  query: string,
  results: HybridSearchResult[],
  deadline?: number,
  hardDeadline = false,
): Promise<HybridSearchResult[] | null> {
  const configuredBaseUrl = getEnvVar("RERANK_BASE_URL")?.trim();
  if (!configuredBaseUrl) return null;
  let parsedBaseUrl: URL;
  try {
    parsedBaseUrl = new URL(configuredBaseUrl);
  } catch {
    logger.warn("External reranker configuration is invalid", { reason: "invalid URL" });
    return null;
  }
  if (
    !["http:", "https:"].includes(parsedBaseUrl.protocol) ||
    parsedBaseUrl.username ||
    parsedBaseUrl.password ||
    parsedBaseUrl.search ||
    parsedBaseUrl.hash ||
    /\s/.test(configuredBaseUrl)
  ) {
    logger.warn("External reranker configuration is invalid", {
      reason: "URL must use HTTP(S) and contain no credentials, query, or fragment",
    });
    return null;
  }
  const baseUrl = configuredBaseUrl.replace(/\/+$/, "");

  if (externalRetryUrl !== baseUrl) {
    externalRetryUrl = baseUrl;
    externalRetryAfter = 0;
  }
  if (Date.now() < externalRetryAfter) return null;

  const configuredApiKey = getEnvVar("RERANK_API_KEY")?.trim();
  if (configuredApiKey && parsedBaseUrl.protocol !== "https:" && !isLoopbackUrl(baseUrl)) {
    logger.warn("External reranker configuration is invalid", { reason: "API keys require HTTPS except on loopback" });
    return null;
  }
  let apiKey = configuredApiKey;
  if (parsedBaseUrl.protocol === "https:" && !apiKey) {
    const openaiBaseUrl = (getEnvVar("OPENAI_BASE_URL") || "https://api.openai.com")
      .trim()
      .replace(/\/+$/, "");
    if (baseUrl === openaiBaseUrl) apiKey = getEnvVar("OPENAI_API_KEY")?.trim();
  }
  const configuredTimeout = Number(getEnvVar("RERANK_TIMEOUT_MS"));
  const timeout =
    Number.isSafeInteger(configuredTimeout) &&
    configuredTimeout > 0 &&
    configuredTimeout <= 170_000
      ? configuredTimeout
      : 30_000;
  const candidates = results.slice(0, 20);
  const deadlineReserve = rerankDeadlineReserve(deadline, hardDeadline);
  const remainingBudget = deadline === undefined ? timeout : Math.max(0, deadline - Date.now());
  const remaining = deadline === undefined ? timeout : Math.min(timeout, remainingBudget - deadlineReserve);
  if (remaining <= 0) return null;

  try {
    const response = await fetch(`${baseUrl}/rerank`, {
      method: "POST",
      redirect: "error",
      headers: {
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: getEnvVar("RERANK_MODEL")?.trim() || "bge-reranker-v2-m3",
        query,
        documents: candidates.map((result) =>
          `${result.observation.title || ""} ${result.observation.narrative || ""}`.trim(),
        ),
        top_n: candidates.length,
      }),
      signal: AbortSignal.timeout(remaining),
    });
    if (deadline !== undefined && Date.now() >= deadline - deadlineReserve) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      logger.warn("External reranker request failed", { status: response.status });
      if (response.status === 429 || response.status >= 500) recordExternalFailure(baseUrl);
      return null;
    }

    const payload = await readExternalRerankPayload(response) as { results?: unknown };
    if (hardDeadline && deadline !== undefined && Date.now() >= deadline - deadlineReserve) return null;
    const providerResults = payload?.results;
    const scores = new Map<number, number>();
    if (!Array.isArray(providerResults) || providerResults.length !== candidates.length) {
      logger.warn("External reranker returned invalid results", {
        resultCount: Array.isArray(providerResults) ? providerResults.length : 0,
      });
      recordExternalFailure(baseUrl);
      return null;
    }
    for (const value of providerResults) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        logger.warn("External reranker returned invalid results", { resultCount: providerResults.length });
        recordExternalFailure(baseUrl);
        return null;
      }
      const item = value as ExternalRerankItem;
      const index = item.index;
      const score = item.relevance_score ?? item.score;
      if (
        typeof index !== "number" ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= candidates.length ||
        scores.has(index) ||
        typeof score !== "number" ||
        !Number.isFinite(score)
      ) {
        logger.warn("External reranker returned invalid results", { resultCount: providerResults.length });
        recordExternalFailure(baseUrl);
        return null;
      }
      scores.set(index, score);
    }
    externalRetryAfter = 0;

    const reranked: HybridSearchResult[] = candidates
      .map((result, position) => ({ result, score: scores.get(position)!, position }))
      .sort((a, b) => b.score - a.score || a.position - b.position)
      .map(({ result, score }, position) => ({
        ...result,
        rerankScore: score,
        rerankPosition: position + 1,
      }));
    return reranked;
  } catch (error) {
    logger.warn("External reranker request failed", {
      error: error instanceof Error ? error.name : "Unknown error",
    });
    if (!hardDeadline || deadline === undefined || Date.now() < deadline - deadlineReserve) {
      recordExternalFailure(baseUrl);
    }
    return null;
  }
}

async function loadScorer(deadline?: number, hardDeadline = false): Promise<ScorePair | null> {
  if (hardDeadline && deadline !== undefined && Date.now() >= deadline - localDeadlineReserve(deadline, true)) return null;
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

export function rerankSearchBudgetMs(): number {
  const externalBudget = getEnvVar("RERANK_BASE_URL")?.trim() ? rerankTimeoutMs() : 0;
  return externalBudget + LOCAL_RERANK_BUDGET_MS + RERANK_RETURN_RESERVE_MS;
}

export function rerankTimeoutMs(): number {
  const configuredTimeout = Number(getEnvVar("RERANK_TIMEOUT_MS"));
  return Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0 && configuredTimeout <= 170_000
    ? configuredTimeout
    : 30_000;
}

export async function rerank(
  query: string,
  results: HybridSearchResult[],
  topK = 20,
  deadline?: number,
  allowExternalRerank = true,
  externalCandidates = results,
  hardDeadline = false,
): Promise<HybridSearchResult[]> {
  if (results.length <= 1 || !query.trim() || !Number.isSafeInteger(topK) || topK <= 1) return results;

  const remoteCandidates = results.slice(0, topK).filter((result) => Array.isArray(externalCandidates) && externalCandidates.includes(result));
  const external = allowExternalRerank && remoteCandidates.length > 1
    ? await withinRerankDeadline(rerankExternal(query, remoteCandidates, deadline, hardDeadline), deadline, hardDeadline)
    : null;
  if (external) {
    const reranked = new Map(remoteCandidates.map((result, index) => [result, external[index]!]));
    return results.map((result) => reranked.get(result) ?? result);
  }

  if (hardDeadline && deadline !== undefined && Date.now() >= deadline - localDeadlineReserve(deadline, true)) return results;
  const localDeadline = deadline;
  const scorePair = await withinLocalRerankDeadline(loadScorer(localDeadline, hardDeadline), localDeadline, hardDeadline);
  if (!scorePair) return results;
  const candidates = results.slice(0, topK);
  const scores: Array<{ result: HybridSearchResult; score: number; position: number }> = [];
  try {
    for (const [position, result] of candidates.entries()) {
      if (hardDeadline && localDeadline !== undefined && Date.now() >= localDeadline) return results;
      const document = `${result.observation.title || ""} ${result.observation.narrative || ""}`.trim();
      const score = await withinLocalRerankDeadline(scorePair(query, document), localDeadline, hardDeadline);
      if (score === null) return results;
      scores.push({ result, score, position });
    }
  } catch {
    // A partially scored window cannot compare model logits with hybrid scores.
    return results;
  }
  scores.sort((a, b) => b.score - a.score || a.position - b.position);
  const reranked = scores.map<HybridSearchResult>(({ result, score }, i) => ({
    ...result,
    rerankScore: score,
    rerankPosition: i + 1,
  }));
  return reranked.concat(results.slice(candidates.length));
}

export function isRerankerAvailable(): boolean {
  return Boolean(getEnvVar("RERANK_BASE_URL")?.trim() || scorer);
}
