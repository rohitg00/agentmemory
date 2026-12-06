import { vi } from "vitest";
import type { ObserveSource, ObserverOptions } from "iii-sdk";
import { KV } from "../../src/state/schema.js";

type Handler = (data: unknown) => Promise<unknown>;

export function currentAuditScope(): string {
  return KV.auditMonth(new Date().toISOString().slice(0, 7));
}

export function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    store,
    get: async <T>(scope: string, key: string): Promise<T | null> => {
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    update: async (
      scope: string,
      key: string,
      updates: Array<{ path: string; value: unknown }>,
    ): Promise<void> => {
      const entries = store.get(scope);
      if (!entries) return;
      const value = (entries.get(key) as Record<string, unknown>) ?? {};
      for (const u of updates) value[u.path] = u.value;
      entries.set(key, value);
    },
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

export function mockSdk(opts?: { looseTrigger?: boolean }) {
  const functions = new Map<string, Handler>();
  const looseTrigger = opts?.looseTrigger ?? false;
  return {
    fns: functions,
    registerFunction: (
      idOrOpts: string | { id: string },
      handler: Handler,
      _options?: Record<string, unknown>,
    ) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, handler);
    },
    observe: vi.fn(() => ({ ready: async () => {} })),
    trigger: async (
      idOrInput:
        | string
        | { function_id: string; payload: unknown; action?: unknown },
      data?: unknown,
    ) => {
      const id =
        typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload =
        typeof idOrInput === "string" ? data : (idOrInput.payload as unknown);
      const fn = functions.get(id);
      if (!fn) {
        // looseTrigger mirrors production fan-out where side-effect
        // triggers (cascade, events) may target functions another
        // module registers; tests exercising one module opt in.
        if (looseTrigger) return null;
        throw new Error(`No function: ${id}`);
      }
      return fn(payload);
    },
  };
}

export interface RecordedObserver {
  source: ObserveSource;
  target: string;
  options?: ObserverOptions;
}

export function recordObservers(observers: RecordedObserver[]) {
  return (source: string | ObserveSource, target: string | { function_id: string }, options?: ObserverOptions) => {
    observers.push({
      source: typeof source === "string" ? { function_id: source } : source,
      target: typeof target === "string" ? target : target.function_id,
      options,
    });
    return { ready: async () => {} };
  };
}

export function stateScopeOf(observer: RecordedObserver): string | undefined {
  if (observer.source.function_id !== "state::on-changed") return undefined;
  return (observer.source.filters?.["input.scope"] as { $eq?: string } | undefined)?.$eq;
}

export function routePathOf(observer: RecordedObserver): string | undefined {
  if (observer.source.function_id !== "http::on-request") return undefined;
  return observer.source.args?.path as string | undefined;
}

export function observedStateChange<T>(change: T) {
  return {
    observer_id: "test-observer",
    activation_id: "test-activation",
    function_id: "state::on-changed",
    namespace: "default",
    invocation_id: "test-invocation",
    status: "success" as const,
    input: change,
    started_at_ms: 0,
    duration_ms: 0,
  };
}

export function deliverStateChanges<H extends (payload: never) => unknown>(
  handlers: Map<string, H>,
  observers: RecordedObserver[],
): void {
  for (const observer of observers) {
    if (observer.source.function_id !== "state::on-changed") continue;
    const target = handlers.get(observer.target);
    if (!target) continue;
    handlers.set(observer.target, ((change: unknown) => target(observedStateChange(change) as never)) as H);
  }
}
