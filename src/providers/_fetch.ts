import { AsyncLocalStorage } from "node:async_hooks";
import { getEnvVar } from "../config.js";

const callerDeadline = new AsyncLocalStorage<number>();

export function withLlmDeadline<T>(deadline: number, work: () => Promise<T>): Promise<T> {
  const outer = callerDeadline.getStore();
  return callerDeadline.run(outer === undefined ? deadline : Math.min(outer, deadline), work);
}

export function llmCallerDeadline(): number | undefined {
  return callerDeadline.getStore();
}

const fallbackPending = new AsyncLocalStorage<boolean>();

export function withFallbackPending<T>(pending: boolean, work: () => Promise<T>): Promise<T> {
  return fallbackPending.run(pending, work);
}

export function llmFallbackPending(): boolean {
  return fallbackPending.getStore() === true;
}

// Bounded retry for transient rate-limit / unavailable responses. Attempts is
// total tries (initial + retries). Retries are bounded by a TOTAL elapsed
// deadline — not per-attempt — so the worst case never blows past the caller's
// timeout budget or the iii invocation timeout. A single retry delay is capped
// low so a hostile Retry-After header can't dominate the budget.
const MAX_ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 5000;
// Absolute ceiling on the total budget, kept well under the iii 180s invocation
// timeout so retries + sleeps + per-attempt timeouts can never overrun it.
const HARD_BUDGET_CAP_MS = 170000;
// A retry only makes sense if there's room for at least a token attempt after
// the sleep; without this floor we'd sleep, fire, and get instantly cut off.
const MIN_ATTEMPT_FLOOR_MS = 100;
const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);
// When a fallback provider is waiting behind this one, retries must not spend
// the caller's whole remaining deadline or the fallback never gets to run.
// Reserve half of what is left when the first retryable response arrives
// (at least this floor, matching the OpenRouter incomplete-retry reserve)
// for the next provider, and cut the retry request itself off there.
const FALLBACK_RESERVE_MIN_MS = 2000;

// Hand a retryable error response back without letting a stalled body eat
// the fallback reserve: the initial fetch signal runs to the full budget,
// so wrap the body in a stream that is cancelled at the retry cutoff.
// Status/headers are preserved and whatever body arrived before the cutoff
// is still readable; after it, the caller's read resolves with that prefix
// and the chain can advance to the fallback.
function boundErrorBody(response: Response, cutoff: number): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelAtCutoff = () => {
    void reader.cancel().catch(() => {});
  };
  const remainingMs = cutoff - Date.now();
  if (remainingMs <= 0) {
    cancelAtCutoff();
  } else {
    timer = setTimeout(cancelAtCutoff, remainingMs);
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (timer !== undefined) clearTimeout(timer);
          controller.close();
          return;
        }
        if (value) controller.enqueue(value);
      } catch {
        if (timer !== undefined) clearTimeout(timer);
        controller.close();
      }
    },
    cancel() {
      if (timer !== undefined) clearTimeout(timer);
      return reader.cancel().catch(() => {});
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Parse a Retry-After header into a delay in milliseconds. Supports both the
 * integer-seconds form and the HTTP-date form. Returns undefined when absent
 * or unparseable, so the caller falls back to exponential backoff. Negative
 * or past values clamp to 0.
 */
function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (trimmed === "") return undefined;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }

  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) {
    return Math.max(0, date - Date.now());
  }

  return undefined;
}

export function llmTimeoutBudgetMs(timeoutMs?: number): number {
  const parsed =
    timeoutMs ??
    Number.parseInt(getEnvVar("AGENTMEMORY_LLM_TIMEOUT_MS") ?? "60000", 10);
  const ms = Number.isFinite(parsed) && parsed > 0 ? parsed : 60000;
  return Math.min(ms, HARD_BUDGET_CAP_MS);
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs?: number,
): Promise<Response> {
  // The caller's timeout is the TOTAL budget for all attempts + sleeps, hard
  // capped so we never approach the iii invocation timeout.
  const budgetMs = llmTimeoutBudgetMs(timeoutMs);
  const start = Date.now();
  // Fetch resolves at headers. Keep this same signal alive through retries
  // and the caller's response-body reads, including non-success responses.
  const deadline = AbortSignal.timeout(Math.max(1, Math.floor(budgetMs)));
  const signal = init.signal
    ? AbortSignal.any([init.signal, deadline])
    : deadline;
  signal.throwIfAborted();

  let response = await fetch(url, { ...init, signal });
  // Earlier cutoff for retries when a fallback is pending, fixed at the
  // first retryable response so later attempts cannot erode the reserve.
  let retryCutoff: number | undefined;
  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
    if (!RETRY_STATUS.has(response.status)) return response;

    if (retryCutoff === undefined && llmFallbackPending()) {
      const caller = llmCallerDeadline();
      const now = Date.now();
      if (caller !== undefined && caller > now) {
        const reserve = Math.max(
          FALLBACK_RESERVE_MIN_MS,
          (caller - now) / 2,
        );
        retryCutoff = caller - reserve;
      }
    }

    const retryAfter = parseRetryAfter(response.headers.get("Retry-After"));
    // Exponential backoff fallback when no Retry-After: 500ms, 1000ms, ...
    const backoff = 500 * 2 ** (attempt - 1);
    const delay = Math.min(retryAfter ?? backoff, MAX_RETRY_DELAY_MS);

    // Stop retrying if the sleep plus a minimal attempt would overrun the total
    // budget — a hostile Retry-After that alone exceeds the remaining budget
    // returns the last response instead of stalling the caller.
    const elapsed = Date.now() - start;
    const remaining = budgetMs - elapsed;
    if (delay + MIN_ATTEMPT_FLOOR_MS > remaining) {
      // Skipping the retry: if a fallback is waiting, bound the error-body
      // read at the cutoff too — callers await response.text() before
      // throwing, and a stalled body would otherwise spend the reserve.
      return retryCutoff !== undefined
        ? boundErrorBody(response, retryCutoff)
        : response;
    }
    // Same check against the fallback reserve: if the sleep plus a minimal
    // attempt would eat into the next provider's time, hand the retryable
    // response back now so the chain can advance while it still can.
    if (
      retryCutoff !== undefined &&
      delay + MIN_ATTEMPT_FLOOR_MS > retryCutoff - Date.now()
    ) {
      return boundErrorBody(response, retryCutoff);
    }

    // This response is being discarded for a retry; release its body so the
    // underlying connection is returned to the pool instead of leaking.
    await response.body?.cancel().catch(() => {});
    await sleep(delay, signal);

    signal.throwIfAborted();
    if (Date.now() - start >= budgetMs) {
      throw new DOMException("Provider request timed out", "TimeoutError");
    }
    // Bound the retry request itself, not just the sleep before it: a
    // stalled retry aborts at the fallback cutoff (surfacing as a timeout
    // the chain advances on) instead of holding the chain until the caller
    // deadline. The cutoff signal also bounds the caller's body read of a
    // retry that only just made it, for the same reason.
    let retrySignal = signal;
    if (retryCutoff !== undefined) {
      const windowMs = retryCutoff - Date.now();
      if (windowMs <= 0) {
        throw new DOMException("Provider request timed out", "TimeoutError");
      }
      retrySignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(Math.max(1, Math.floor(windowMs))),
      ]);
    }
    response = await fetch(url, { ...init, signal: retrySignal });
  }
  return response;
}
