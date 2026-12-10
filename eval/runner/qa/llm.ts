export interface ChatRequest {
  model: string;
  prompt: string;
  system?: string;
  temperature: number;
  maxTokens: number;
  json?: boolean;
  topP?: number;
  seed?: number;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface ChatResult {
  text: string;
  responseModel: string | null;
  requestId: string | null;
  usage: ChatUsage | null;
  latencyMs: number;
  attempts: number;
  truncated?: boolean;
}

export interface ChatClient {
  endpoint: string;
  batchMode?: string;
  complete(request: ChatRequest): Promise<ChatResult>;
}

export interface ChatClientOptions {
  apiKey: string;
  baseUrl: string;
  timeoutMs?: number;
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_BASE_URL = "https://api.openai.com/v1";
export const PROVIDER_API_ENDPOINTS = [DEFAULT_BASE_URL, "https://api.anthropic.com/v1"];

export function redact(text: string): string {
  return text.replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(?:sk-|m0-|sk_)[A-Za-z0-9_-]+/g, "[redacted]").slice(0, 500);
}

const REASONING_MODEL = /^(?:[\w-]+\/)?(?:o\d|gpt-5)/i;
const REASONING_ALLOWANCE = 4096;
export const BUDGET_EXHAUSTED = "Reasoning model used its whole completion budget before finishing";

const NO_TEMPERATURE_CLAUDE_MODEL = /^(?:[\w-]+\/)?claude-(?:opus|sonnet|haiku|fable)-(?:[5-9]|4-[7-9])/i;
const THINKING_CLAUDE_MODEL = /^(?:[\w-]+\/)?claude-(?:opus|sonnet|haiku|fable)-[5-9]/i;

export function thinksBeforeAnswering(model: string): boolean {
  return REASONING_MODEL.test(model) || THINKING_CLAUDE_MODEL.test(model);
}

export function requestSettings(model: string, temperature: number, maxTokens: number): Record<string, number> {
  if (REASONING_MODEL.test(model)) return { max_completion_tokens: maxTokens + REASONING_ALLOWANCE };
  if (THINKING_CLAUDE_MODEL.test(model)) return { max_tokens: maxTokens + REASONING_ALLOWANCE };
  return NO_TEMPERATURE_CLAUDE_MODEL.test(model) ? { max_tokens: maxTokens } : { temperature, max_tokens: maxTokens };
}
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function publicEndpoint(baseUrl: string): string {
  const url = new URL(baseUrl);
  return url.protocol + "//" + url.host + url.pathname.replace(/\/+$/, "");
}

class RetryableError extends Error {
  constructor(message: string, readonly retryAfterMs?: number) { super(message); }
}

function retryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, 60_000) : undefined;
}

function parseCompletion(body: unknown, reasoning: boolean): Omit<ChatResult, "latencyMs" | "attempts"> {
  const value = body as { id?: unknown; model?: unknown; choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } };
  const text = value?.choices?.[0]?.message?.content;
  if (typeof text !== "string") throw new Error("Chat completion returned no message content");
  const usage = value.usage && typeof value.usage.prompt_tokens === "number" && typeof value.usage.completion_tokens === "number"
    ? { promptTokens: value.usage.prompt_tokens, completionTokens: value.usage.completion_tokens } : null;
  return { text, responseModel: typeof value.model === "string" ? value.model : null,
    requestId: typeof value.id === "string" ? value.id : null, usage,
    ...(reasoning && value.choices?.[0]?.finish_reason === "length" ? { truncated: true } : {}) };
}

export function createChatClient(options: ChatClientOptions): ChatClient {
  if (!options.apiKey) throw new Error("An API key is required for the reader and judge models");
  const url = new URL(options.baseUrl);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error("Refusing to send the API key to " + url.protocol + "//" + url.host + "; use https or a loopback gateway");
  }
  url.username = "";
  url.password = "";
  url.pathname = url.pathname.replace(/\/+$/, "") + "/chat/completions";
  const completionsUrl = url.toString();
  const endpoint = publicEndpoint(options.baseUrl);
  const scrub = (text: string) => redact(options.apiKey.length >= 8 ? text.split(options.apiKey).join("[redacted]") : text);
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxAttempts = options.maxAttempts ?? 6;
  const timeoutMs = options.timeoutMs ?? 120_000;
  return {
    endpoint,
    async complete(request) {
      const payload: Record<string, unknown> = {
        model: request.model, messages: [
          ...(request.system === undefined ? [] : [{ role: "system", content: request.system }]),
          { role: "user", content: request.prompt },
        ],
        n: 1,
        ...requestSettings(request.model, request.temperature, request.maxTokens),
      };
      if (request.json) payload.response_format = { type: "json_object" };
      if (request.topP !== undefined) payload.top_p = request.topP;
      if (request.seed !== undefined) payload.seed = request.seed;
      const start = performance.now();
      for (let attempt = 1; ; attempt++) {
        try {
          const response = await fetchImpl(completionsUrl, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + options.apiKey },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (response.status === 429 || response.status >= 500) {
            throw new RetryableError("HTTP " + response.status, retryAfter(response.headers.get("retry-after")));
          }
          if (!response.ok) {
            throw new Error("Chat completion failed with HTTP " + response.status + ": " + scrub(await response.text()));
          }
          return { ...parseCompletion(await response.json(), thinksBeforeAnswering(request.model)), latencyMs: performance.now() - start, attempts: attempt };
        } catch (error) {
          const retryable = error instanceof RetryableError ||
            (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError" || error instanceof TypeError));
          if (!retryable || attempt >= maxAttempts) {
            throw new Error(scrub(error instanceof Error ? error.message : String(error)) +
              (retryable ? " after " + attempt + " attempts" : ""));
          }
          const delay = error instanceof RetryableError && error.retryAfterMs !== undefined
            ? error.retryAfterMs : Math.min(30_000, 1000 * 2 ** (attempt - 1));
          await sleep(delay);
        }
      }
    },
  };
}

export function chatClientFromEnv(env: NodeJS.ProcessEnv = process.env): ChatClient {
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is required for the reader and judge models " +
      "(set OPENAI_BASE_URL to use another OpenAI-compatible endpoint, or pass --mock for a keyless smoke run)");
  }
  return createChatClient({ apiKey, baseUrl: env.OPENAI_BASE_URL || DEFAULT_BASE_URL });
}

export function readerClientFromEnv(env: NodeJS.ProcessEnv = process.env): ChatClient | null {
  if (!env.READER_BASE_URL) {
    if (env.READER_API_KEY) throw new Error("READER_API_KEY needs READER_BASE_URL, the reader model's OpenAI-compatible endpoint");
    return null;
  }
  if (!env.READER_API_KEY) throw new Error("READER_BASE_URL needs READER_API_KEY for the reader model");
  return createChatClient({ apiKey: env.READER_API_KEY, baseUrl: env.READER_BASE_URL });
}
