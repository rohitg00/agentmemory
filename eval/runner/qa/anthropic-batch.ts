import { publicEndpoint, redact, requestSettings, thinksBeforeAnswering, type ChatClient, type ChatRequest, type ChatResult } from "./llm.js";

export const ANTHROPIC_API = "https://api.anthropic.com/v1";
export const ANTHROPIC_BATCH_MODE = "anthropic-message-batches";

export interface AnthropicBatchClientOptions {
  apiKey: string;
  baseUrl?: string;
  flushMs?: number;
  pollMs?: number;
  timeoutMs?: number;
  maxBatch?: number;
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface Pending {
  id: string;
  model: string;
  params: Record<string, unknown>;
  start: number;
  attempts: number;
  resolve(result: ChatResult): void;
  reject(error: Error): void;
}

interface BatchResult {
  custom_id?: string;
  result?: { type?: string; message?: unknown; error?: { type?: string; error?: { type?: string } } };
}

const RETRYABLE_RESULT_ERRORS = new Set(["api_error", "overloaded_error", "rate_limit_error", "timeout_error"]);

export function messageParams(request: ChatRequest): Record<string, unknown> {
  if (!/^claude-/i.test(request.model)) throw new Error("The Anthropic batch client needs a Claude model, not " + request.model);
  if (request.json || request.topP !== undefined || request.seed !== undefined) {
    throw new Error("The Anthropic batch client sends plain text requests only");
  }
  return {
    model: request.model,
    ...requestSettings(request.model, request.temperature, request.maxTokens),
    ...(request.system === undefined ? {} : { system: request.system }),
    messages: [{ role: "user", content: request.prompt }],
  };
}

export function parseMessage(body: unknown, reasoning: boolean): Omit<ChatResult, "latencyMs" | "attempts"> {
  const value = body as { id?: unknown; model?: unknown; stop_reason?: unknown; content?: Array<{ type?: unknown; text?: unknown }>;
    usage?: { input_tokens?: unknown; output_tokens?: unknown } };
  const blocks = Array.isArray(value?.content) ? value.content.filter((c) => c.type === "text" && typeof c.text === "string") : [];
  const truncated = reasoning && value?.stop_reason === "max_tokens";
  if (!blocks.length && !truncated) throw new Error("Batch message returned no text content");
  const usage = typeof value.usage?.input_tokens === "number" && typeof value.usage.output_tokens === "number"
    ? { promptTokens: value.usage.input_tokens, completionTokens: value.usage.output_tokens } : null;
  return { text: blocks.map((c) => c.text as string).join(""), responseModel: typeof value.model === "string" ? value.model : null,
    requestId: typeof value.id === "string" ? value.id : null, usage,
    ...(truncated ? { truncated: true } : {}) };
}

export function createAnthropicBatchClient(options: AnthropicBatchClientOptions): ChatClient & { batchIds: string[] } {
  if (!options.apiKey) throw new Error("An API key is required for the Anthropic batch client");
  const base = (options.baseUrl ?? ANTHROPIC_API).replace(/\/+$/, "");
  if (!base.startsWith("https://")) throw new Error("Refusing to send the API key to a non-https batch endpoint");
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const flushMs = options.flushMs ?? 5_000;
  const pollMs = options.pollMs ?? 30_000;
  const maxBatch = options.maxBatch ?? 1_000;
  const maxAttempts = options.maxAttempts ?? 3;
  const scrub = (text: string) => redact(options.apiKey.length >= 8 ? text.split(options.apiKey).join("[redacted]") : text);
  const headers = { "content-type": "application/json", "x-api-key": options.apiKey, "anthropic-version": "2023-06-01" };
  const batchIds: string[] = [];
  let queue: Pending[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sequence = 0;

  async function api(url: string, init: { method?: string; body?: string } = {}, timeoutMs = 120_000): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      if (attempt > 1) await sleep(Math.min(60_000, 1000 * 2 ** (attempt - 1)));
      let response: Response;
      let body: string;
      try {
        response = await fetchImpl(url, { ...init, headers, signal: AbortSignal.timeout(options.timeoutMs ?? timeoutMs) });
        body = await response.text();
      } catch (error) {
        const message = "Anthropic batch request failed: " + scrub(error instanceof Error ? error.message : String(error));
        if (init.method === "POST") throw new Error(message + " (not resubmitted, since the batch may have been created)");
        if (attempt >= 6) throw new Error(message);
        continue;
      }
      if (response.ok) return body;
      if (init.method === "POST" && response.status >= 500) {
        throw new Error("Anthropic batch creation failed with HTTP " + response.status
          + " (not resubmitted, since the batch may have been created): " + scrub(body));
      }
      if (response.status !== 429 && response.status < 500) {
        throw new Error("Anthropic batch request failed with HTTP " + response.status + ": " + scrub(body));
      }
      if (attempt >= 6) throw new Error("Anthropic batch request failed with HTTP " + response.status + " after " + attempt + " attempts");
    }
  }

  function settle(pending: Pending, entry: BatchResult): void {
    const result = entry.result;
    if (result?.type === "succeeded") {
      try {
        pending.resolve({ ...parseMessage(result.message, thinksBeforeAnswering(pending.model)),
          latencyMs: performance.now() - pending.start, attempts: pending.attempts });
      } catch (error) {
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }
    const errorType = result?.error?.error?.type ?? result?.error?.type;
    const retryable = result?.type === "expired" || (result?.type === "errored" && !!errorType && RETRYABLE_RESULT_ERRORS.has(errorType));
    if (retryable && pending.attempts < maxAttempts) {
      pending.attempts++;
      enqueue(pending);
      return;
    }
    pending.reject(new Error("Batch request " + (result?.type ?? "missing") + (errorType ? " (" + errorType + ")" : "") +
      " after " + pending.attempts + " attempts"));
  }

  async function run(batch: Pending[]): Promise<void> {
    const byId = new Map(batch.map((p) => [p.id, p]));
    try {
      const created = JSON.parse(await api(base + "/messages/batches", { method: "POST",
        body: JSON.stringify({ requests: batch.map((p) => ({ custom_id: p.id, params: p.params })) }) })) as
        { id: string; processing_status?: string; results_url?: string | null };
      batchIds.push(created.id);
      let status = created;
      while (status.processing_status !== "ended" || !status.results_url) {
        await sleep(pollMs);
        status = JSON.parse(await api(base + "/messages/batches/" + created.id)) as typeof created;
      }
      const results = await api(status.results_url, {}, 600_000);
      for (const line of results.split("\n")) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line) as BatchResult;
        const pending = entry.custom_id === undefined ? undefined : byId.get(entry.custom_id);
        if (!pending) continue;
        byId.delete(entry.custom_id!);
        settle(pending, entry);
      }
      for (const pending of byId.values()) settle(pending, {});
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      for (const pending of byId.values()) pending.reject(failure);
    }
  }

  function flush(): void {
    if (timer) clearTimeout(timer);
    timer = null;
    const batch = queue;
    queue = [];
    if (batch.length) void run(batch);
  }

  function enqueue(pending: Pending): void {
    queue.push(pending);
    if (queue.length >= maxBatch) flush();
    else if (!timer) timer = setTimeout(flush, flushMs);
  }

  return {
    endpoint: publicEndpoint(base),
    batchMode: ANTHROPIC_BATCH_MODE,
    batchIds,
    complete(request) {
      const params = messageParams(request);
      return new Promise<ChatResult>((resolve, reject) => {
        enqueue({ id: "r" + ++sequence, model: request.model, params, start: performance.now(), attempts: 1, resolve, reject });
      });
    },
  };
}
