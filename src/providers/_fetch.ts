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

export class OutOfTime extends Error {
  constructor() {
    super("The LLM call ran past its deadline");
  }
}

export async function withinDeadline<T>(work: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  work.catch(() => {});
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new OutOfTime()), Math.max(0, deadline - Date.now()));
    })]);
  } finally { clearTimeout(timer); }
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
// timeout budget or the iii invocation timeout. A Retry-After above the cap ends
// the retries, so a hostile header can't dominate the budget.
const MAX_ATTEMPTS = 3;
export const MAX_RETRY_DELAY_MS = 5000;
// Absolute ceiling on the total budget, kept well under the iii 180s invocation
// timeout so retries + sleeps + per-attempt timeouts can never overrun it.
export const HARD_BUDGET_CAP_MS = 170000;
// A retry only makes sense if there's room for at least a token attempt after
// the sleep; without this floor we'd sleep, fire, and get instantly cut off.
const MIN_ATTEMPT_FLOOR_MS = 100;
// Retries allowed per status. An overloaded server (503, 529) turned the request
// away, so trying again costs nothing. The others get one: a rate limit is still
// full a second later, and a gateway or server error can arrive after the
// upstream accepted and billed the request.
export const RETRIES_BY_STATUS: Record<number, number> = {
  408: 1,
  429: 1,
  500: 1,
  502: 1,
  503: 2,
  504: 1,
  529: 2,
};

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
export function parseRetryAfter(header: string | null): number | undefined {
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

// A header takes Latin-1 only. fetch rejects anything else with a bare
// "ByteString" error that points nowhere near the pasted key that caused it.
export function assertHeaderText(name: string, value: string): void {
  const position = [...value].findIndex((char) => char.codePointAt(0)! > 255);
  if (position < 0) return;
  const code = [...value][position]!.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
  throw new Error(
    `The ${name} header has a character that HTTP cannot send (U+${code} at position ${position}). ` +
    "Check the provider's API key and settings in ~/.agentmemory/.env for a pasted dash, quote or comment.",
  );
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
  if (init.headers && !(init.headers instanceof Headers)) {
    for (const [name, value] of Object.entries(init.headers)) assertHeaderText(name, String(value));
  }
  // fetch drops Authorization on a cross-origin redirect, but not api-key.
  if (init.headers && "api-key" in init.headers) init = { redirect: "error", ...init };
  const start = Date.now();
  // Fetch resolves at headers. Keep this same signal alive through retries
  // and the caller's response-body reads, including non-success responses.
  const deadline = AbortSignal.timeout(Math.max(1, Math.floor(budgetMs)));
  const signal = init.signal
    ? AbortSignal.any([init.signal, deadline])
    : deadline;
  signal.throwIfAborted();

  let response = await fetch(url, { ...init, signal });
  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > (RETRIES_BY_STATUS[response.status] ?? 0)) return response;

    const retryAfter = parseRetryAfter(response.headers.get("Retry-After"));
    // Exponential backoff fallback when no Retry-After: 500ms, 1000ms, ...
    const delay = retryAfter ?? 500 * 2 ** (attempt - 1);
    // A server that asks for a longer wait would only refuse an earlier retry.
    if (delay > MAX_RETRY_DELAY_MS) return response;

    // Stop retrying if the sleep plus a minimal attempt would overrun the total
    // budget, and hand back the last response instead of stalling the caller.
    const elapsed = Date.now() - start;
    const remaining = budgetMs - elapsed;
    if (delay + MIN_ATTEMPT_FLOOR_MS > remaining) return response;

    // This response is being discarded for a retry; release its body so the
    // underlying connection is returned to the pool instead of leaking.
    await response.body?.cancel().catch(() => {});
    await sleep(delay, signal);

    signal.throwIfAborted();
    if (Date.now() - start >= budgetMs) {
      throw new DOMException("Provider request timed out", "TimeoutError");
    }
    response = await fetch(url, { ...init, signal });
  }
  return response;
}
