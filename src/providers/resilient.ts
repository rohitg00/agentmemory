import type { MemoryProvider, CircuitBreakerState } from "../types.js";
import { llmCallerDeadline, OutOfTime } from "./_fetch.js";
import { CircuitBreaker } from "./circuit-breaker.js";
import { getEnvVar } from "../config.js";

// Keep the default summary chunk fan-out available within a single worker.
const DEFAULT_MAX_CONCURRENT = 6;
// Waiting compression calls retain their prompts until dispatch.
const MAX_QUEUED = 512;

class Semaphore {
  private active = 0;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly limit: number) {}

  async acquire(deadline: number): Promise<void> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new OutOfTime();
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    if (this.waiting.size >= MAX_QUEUED) {
      throw new Error("provider_queue_full");
    }
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const grant = () => {
        clearTimeout(timer);
        resolve();
      };
      this.waiting.add(grant);
      if (Number.isFinite(remaining)) {
        timer = setTimeout(() => {
          if (this.waiting.delete(grant)) reject(new OutOfTime());
        }, remaining);
      }
    });
  }

  release(): void {
    const next = this.waiting.values().next().value;
    if (next) {
      this.waiting.delete(next);
      next();
    } else this.active--;
  }
}

const BILLING_FAILURE = /\bbilling (?:error|failure|failed|(?:is )?(?:inactive|disabled|required|not active)|(?:hard )?limit (?:reached|exceeded))\b/i;

function isBackpressure(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  if (/insufficient_quota|exceeded your current quota/i.test(message) || BILLING_FAILURE.test(message.replace(/[_-]/g, " "))) {
    return false;
  }
  // A gateway failure can quote an upstream rate-limit error in its body.
  const status = err && typeof err === "object" && "status" in err && typeof err.status === "number"
    ? err.status
    : Number(/^(?:[^({]*?\bAPI error\s*|HTTP\s+)?\(?([45]\d\d)\b/i.exec(message)?.[1]);
  if (Number.isFinite(status)) return status === 429 || status === 529;
  return /rate[ _]limit|too many (concurrent )?requests|overloaded_error/i.test(message);
}

function resolveMaxConcurrent(configured: number | undefined): number {
  const candidate =
    configured ??
    Number(getEnvVar("AGENTMEMORY_MAX_PROVIDER_CONCURRENCY") ?? NaN);
  if (!Number.isFinite(candidate)) return DEFAULT_MAX_CONCURRENT;
  const whole = Math.floor(candidate);
  return whole >= 1 ? whole : DEFAULT_MAX_CONCURRENT;
}

const FILTER_CODE = /content_filter|ResponsibleAIPolicyViolation/;
const REJECTED_STATUS = /^[^{]*\(400\)/;

export function isPayloadRejection(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return REJECTED_STATUS.test(message) && FILTER_CODE.test(message);
}

export class ResilientProvider implements MemoryProvider {
  private readonly breaker = new CircuitBreaker();
  private readonly gate: Semaphore;
  name: string;
  declare readonly describeImage?: MemoryProvider["describeImage"];

  constructor(
    private inner: MemoryProvider,
    options: { maxConcurrent?: number } = {},
  ) {
    this.gate = new Semaphore(resolveMaxConcurrent(options.maxConcurrent));
    this.name = `resilient(${inner.name})`;
    const describeImage = inner.describeImage;
    if (typeof describeImage === "function") {
      this.describeImage = (imageData, mimeType, prompt) =>
        this.call(() => describeImage.call(inner, imageData, mimeType, prompt));
    }
  }

  private async call(fn: () => Promise<string>): Promise<string> {
    if (this.breaker.getState().state === "open") throw new Error("circuit_breaker_open");
    const deadline = llmCallerDeadline() ?? Infinity;
    await this.gate.acquire(deadline);
    try {
      if (Date.now() >= deadline) throw new OutOfTime();
      return await this.dispatch(fn);
    } finally {
      this.gate.release();
    }
  }

  private async dispatch(fn: () => Promise<string>): Promise<string> {
    // Admission reserves the one recovery probe, so claim it only after waiting.
    const probe = this.breaker.admit();
    if (probe === null) throw new Error("circuit_breaker_open");
    try {
      const result = await fn();
      this.breaker.recordSuccess(probe);
      return result;
    } catch (err) {
      if (isPayloadRejection(err)) {
        this.breaker.releaseProbe(probe);
      } else if (probe !== 0 || !isBackpressure(err)) {
        this.breaker.recordFailure(probe);
      }
      throw err;
    }
  }

  async compress(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.call(() => this.inner.compress(systemPrompt, userPrompt));
  }

  async summarize(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.call(() => this.inner.summarize(systemPrompt, userPrompt));
  }

  get circuitState(): CircuitBreakerState {
    return this.breaker.getState();
  }
}
