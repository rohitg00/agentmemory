import { AsyncLocalStorage } from "node:async_hooks";
import { OutOfTime } from "../providers/_fetch.js";
import type { MemoryProvider } from "../types.js";
import { withKeyedLock } from "../state/keyed-mutex.js";

export interface MaintenanceRun {
  ticket: string;
  lock: string;
  limited: boolean;
  closed?: boolean;
  deferred?: "scheduled" | "budget" | "waiting_provider";
  failure?: string;
  check(): MaintenanceRun["deferred"];
  spend(tokens: number, estimated: boolean): Promise<void>;
}

export const maintenanceRun = new AsyncLocalStorage<MaintenanceRun>();
const receipt = new AsyncLocalStorage<{ tokens: number }>();

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

// Providers can receive more than one completion (e.g. an incomplete answer and its retry).
export function reportMaintenanceUsage(usage: unknown): void {
  const bill = receipt.getStore();
  if (!bill || !usage || typeof usage !== "object") return;
  const row = usage as Record<string, unknown>;
  const total = count(row.total_tokens) || count(row.prompt_tokens) + count(row.completion_tokens) ||
    count(row.input_tokens) + count(row.output_tokens) + count(row.cache_read_input_tokens) + count(row.cache_creation_input_tokens);
  if (Number.isSafeInteger(total + bill.tokens)) bill.tokens += total;
}

function noteFailure(run: MaintenanceRun, error: unknown): void {
  const text = error instanceof Error ? error.message : String(error);
  const status = error && typeof error === "object" && "status" in error ? Number(error.status) :
    Number(/^(?:[^(]*?\bAPI error\s*|HTTP\s+)?\(?([45]\d\d)\b/i.exec(text)?.[1]);
  if (status === 401 || status === 403) run.failure = "Provider rejected the credentials.";
  else if (/insufficient_quota|billing|exceeded your current quota/i.test(text)) run.failure = "Provider quota exhausted.";
  else if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
    run.failure = `Provider rejected the request (HTTP ${status}).`;
  } else if (error instanceof OutOfTime || status === 408 || status === 429 || status >= 500 ||
      /circuit_breaker_open|provider_queue_full|fetch failed|timed? ?out|unavailable|network|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|rate.limit/i.test(text) ||
      /connection (?:error|refused|reset|closed|failed)|socket hang up/i.test(text)) {
    run.deferred = "waiting_provider";
    run.failure = status === 429 ? "Provider rate limited the request." : "Provider unavailable.";
  } else run.failure = "Provider request failed.";
}

async function charge(run: MaintenanceRun, input: string[], invoke: () => Promise<string>) {
  run.deferred ??= run.check();
  if (run.closed || run.deferred) throw new Error("maintenance_deferred");
  const bill = { tokens: 0 };
  let result: string | undefined;
  try {
    result = await receipt.run(bill, invoke);
    return result;
  } catch (error) {
    noteFailure(run, error);
    throw error;
  } finally {
    if (bill.tokens) await run.spend(bill.tokens, false);
    else if (result !== undefined) {
      const bytes = input.reduce((n, part) => n + Buffer.byteLength(part), Buffer.byteLength(result));
      await run.spend(Math.max(1, Math.ceil(bytes / 3)), true);
    }
  }
}

export function meterProvider(provider: MemoryProvider): MemoryProvider {
  function call(input: string[], invoke: () => Promise<string>) {
    const run = maintenanceRun.getStore();
    if (!run) return invoke();
    // Parallel summary chunks must not all pass the same remaining budget.
    return run.limited ? withKeyedLock(run.lock, () => charge(run, input, invoke)) : charge(run, input, invoke);
  }
  return {
    name: provider.name,
    compress: (system, prompt) => call([system, prompt], () => provider.compress(system, prompt)),
    summarize: (system, prompt) => call([system, prompt], () => provider.summarize(system, prompt)),
    ...(provider.describeImage && {
      describeImage: (image: string, type: string, prompt: string) =>
        call([image, prompt], () => provider.describeImage!(image, type, prompt)),
    }),
  };
}
