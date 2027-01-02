import type { IIIClient } from "iii-sdk";
import { isAutoCompressEnabled, isConsolidationEnabled, isGraphAutoExtractEnabled, isGraphExtractionEnabled } from "../config.js";
import { safeAudit } from "../functions/audit.js";
import { evictGuardedSession } from "../functions/evict.js";
import { getSummaryTriggerTimeoutMs, summaryRunFingerprint } from "../functions/summary-state.js";
import { isNoopProvider } from "../providers/noop.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import type { CircuitBreakerState, MaintenanceTask, MemoryProvider, Session } from "../types.js";
import { maintenanceCommand } from "./command.js";
import { maintenanceRun, meterProvider, type MaintenanceRun } from "./meter.js";
import { maintenancePolicy } from "./policy.js";
import { MaintenanceQueue } from "./queue.js";

const operations = {
  compress: "mem::compress",
  summarize: "mem::summarize",
  graph: "mem::graph-extract",
  skill: "mem::skill-extract",
  consolidate: "mem::consolidate-pipeline",
  crystallize: "mem::auto-crystallize",
};
const children = new Set(["mem::reflect", "mem::crystallize"]);
const managed = new Set([...Object.values(operations), ...children]);

// AsyncLocalStorage alone cannot follow an iii invocation over the wire. Only the
// worker's current dispatch ticket can attach a handler to its maintenance meter.
function withRunContext(sdk: IIIClient, current: () => MaintenanceRun | undefined): IIIClient {
  return new Proxy(sdk, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "registerFunction") {
        return (id: string, handler: (data: unknown, ...args: unknown[]) => unknown, ...options: unknown[]) => {
          if (!managed.has(id)) return value.call(target, id, handler, ...options);
          return value.call(target, id, (data: Record<string, unknown>, ...rest: unknown[]) => {
            if (!data || !Object.hasOwn(data, "_maintenanceTicket")) return handler(data, ...rest);
            const { _maintenanceTicket, ...input } = data;
            const run = current();
            if (!run || run.closed || run.ticket !== _maintenanceTicket) throw new Error("Expired maintenance dispatch");
            return maintenanceRun.run(run, () => handler(input, ...rest));
          }, ...options);
        };
      }
      if (prop === "trigger") {
        return (request: { function_id: string; payload?: object }, ...args: unknown[]) => {
          const run = maintenanceRun.getStore();
          if (!run || !children.has(request.function_id)) return value.call(target, request, ...args);
          return value.call(target, { ...request, payload: { ...request.payload, _maintenanceTicket: run.ticket } }, ...args);
        };
      }
      return value.bind(target);
    },
  });
}

function pausedOperations() {
  const paused = new Set<MaintenanceTask["operation"]>();
  if (!isAutoCompressEnabled()) paused.add("compress");
  if (!isGraphAutoExtractEnabled() || !isGraphExtractionEnabled()) paused.add("graph");
  if (!isConsolidationEnabled()) {
    paused.add("skill");
    paused.add("consolidate");
    paused.add("crystallize");
  }
  return paused;
}

async function payloadFor(kv: StateKV, task: MaintenanceTask) {
  if (task.operation === "compress") {
    return { sessionId: task.sessionId, observationId: task.observationId, queued: true };
  }
  if ("sessionId" in task) {
    const session = await kv.get<Session>(KV.sessions, task.sessionId);
    if (!session || summaryRunFingerprint(session) !== task.expectedRun) return;
    if (task.operation === "summarize") return { sessionId: task.sessionId, expectedRun: task.expectedRun };
    if (task.operation === "skill" && (session.status !== "completed" || session.observationCount < 3)) return;
    return { sessionId: task.sessionId };
  }
  return task.operation === "consolidate" ? { tier: "all" } : { olderThanDays: 0 };
}

interface Outcome {
  success?: boolean;
  error?: string;
  skipped?: boolean;
  incomplete?: boolean;
  applied?: boolean;
  failedBatches?: number;
  results?: Record<string, Outcome>;
  groupCount?: number;
  crystalIds?: string[];
}

function failure(result: Outcome | null): string | undefined {
  if (!result) return "No result from the worker.";
  if (result.skipped || ["session_not_found", "no_observations", "stale_run", "source_changed", "observation_not_found"].includes(result.error ?? "")) return;
  if (result.failedBatches || result.incomplete || (result.groupCount ?? 0) > (result.crystalIds?.length ?? 0)) {
    return "Some batches did not complete.";
  }
  if (result.results && Object.values(result.results).some(tier => tier?.success === false || tier?.error || tier?.applied === false)) {
    return "A consolidation stage failed.";
  }
  if (result.error === "source_unavailable") return "The retained source is unavailable.";
  if (result.error === "parse_failed" || result.error === "validation_failed") return "Invalid model response.";
  if (result.success === false || result.error) return "Maintenance operation failed.";
}

export function registerMaintenance(
  worker: IIIClient,
  kv: StateKV,
  provider: MemoryProvider & { circuitState?: CircuitBreakerState },
  policy = maintenancePolicy(),
  now?: () => number,
) {
  let active: MaintenanceRun | undefined;
  const sdk = policy.enabled ? withRunContext(worker, () => active) : worker;
  const execute = async (task: MaintenanceTask, run: MaintenanceRun) => {
    const payload = await payloadFor(kv, task);
    if (!payload) return;
    active = run;
    try {
      const result = await sdk.trigger({
        function_id: operations[task.operation], payload: { ...payload, _maintenanceTicket: run.ticket },
        timeoutMs: task.operation === "summarize" ? getSummaryTriggerTimeoutMs() : 30 * 60_000,
      }) as Outcome;
      const reason = failure(result);
      if (reason) {
        run.failure ??= reason;
        throw new Error(reason);
      }
    } finally {
      active = undefined;
    }
  };
  const onCompleted = async (task: MaintenanceTask) => {
    if ((task.operation !== "summarize" && task.operation !== "graph") || !task.evictAfter) return;
    if (task.operation === "summarize" && await queue?.deferEvictionToGraph(task.sessionId, task.expectedRun, task.evictAfter)) {
      return;
    }
    const evicted = await evictGuardedSession(kv, task.sessionId, task.evictAfter, true, true);
    if (evicted && isConsolidationEnabled()) {
      await queue?.enqueue({ operation: "consolidate" });
      await queue?.enqueue({ operation: "crystallize" });
    }
  };
  const available = () => !isNoopProvider(provider) && provider.circuitState?.state !== "open";
  const queue = policy.enabled ? new MaintenanceQueue(kv, policy, available, execute, now, pausedOperations(), onCompleted) : undefined;
  sdk.registerFunction("mem::maintenance-status", async (data: { offset?: number }) =>
    queue ? queue.status(data?.offset) : { enabled: false });
  sdk.registerFunction("mem::maintenance-control", async (input: { command?: unknown }) => {
    if (!queue) return { accepted: 0, disabled: true };
    // Engine dispatch adds _caller_worker_id to the envelope, never to the strict HTTP command.
    const parsed = maintenanceCommand.safeParse(input?.command);
    if (!parsed.success) return { accepted: 0 };
    const { data } = parsed;
    const result = await queue.control(data);
    if (result.accepted) {
      await safeAudit(kv, "maintenance_control", "mem::maintenance-control", data.action === "retry_failed" ? [] : [data.id],
        { action: data.action, accepted: result.accepted });
    }
    return result;
  });
  return { sdk, provider: queue ? meterProvider(provider) : provider, queue, enqueue: queue?.enqueue.bind(queue) };
}
