import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  FINALIZE_DUE_KEY,
  clearSessionFinalize,
  registerSessionFinalizeFunction,
  scheduleSessionFinalize,
} from "../src/functions/session-finalize.js";
import { registerSummarizeFunction } from "../src/functions/summarize.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { registerEventTriggers } from "../src/triggers/events.js";
import { KV } from "../src/state/schema.js";
import type { Session } from "../src/types.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    store,
    get: async <T>(scope: string, key: string): Promise<T | null> =>
      (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    update: async (
      scope: string,
      key: string,
      ops: Array<{ type: "set" | "remove"; path: string; value?: unknown }>,
    ): Promise<void> => {
      const row = store.get(scope)?.get(key) as Record<string, unknown> | undefined;
      if (!row) return;
      for (const op of ops) {
        if (op.type === "remove") delete row[op.path];
        else row[op.path] = op.value;
      }
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> =>
      Array.from(store.get(scope)?.values() ?? []) as T[],
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  const triggers: Array<{ function_id: string; payload: unknown }> = [];
  return {
    triggers,
    registerFunction: (id: string, handler: Function) => {
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (input: { function_id: string; payload: unknown }) => {
      triggers.push(input);
      const fn = functions.get(input.function_id);
      return fn ? fn(input.payload) : undefined;
    },
  };
}

const nowMs = Date.UTC(2026, 9, 8, 12, 0, 0);
const MIN = 60_000;
const IDLE_MS = 120_000;

function session(partial: Partial<Session>): Session {
  return {
    id: "s1",
    project: "/proj",
    cwd: "/proj",
    startedAt: new Date(nowMs - 60 * MIN).toISOString(),
    status: "active",
    observationCount: 4,
    ...partial,
  };
}

function stoppedTriggers(sdk: ReturnType<typeof mockSdk>) {
  return sdk.triggers.filter((t) => t.function_id === "event::session::stopped");
}

describe("mem::session-finalize", () => {
  let kv: ReturnType<typeof mockKV>;
  let sdk: ReturnType<typeof mockSdk>;

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("AGENTMEMORY_FINALIZE_IDLE_MS", String(IDLE_MS));
    kv = mockKV();
    sdk = mockSdk();
    registerSessionFinalizeFunction(sdk as never, kv as never);
  });

  it("keeps every due entry in one config record", async () => {
    await scheduleSessionFinalize(kv as never, "s1", nowMs + MIN);
    await scheduleSessionFinalize(kv as never, "s2", nowMs + 2 * MIN);
    expect(await kv.get(KV.config, FINALIZE_DUE_KEY)).toEqual({ s1: nowMs + MIN, s2: nowMs + 2 * MIN });

    await clearSessionFinalize(kv as never, "s1");
    expect(await kv.get(KV.config, FINALIZE_DUE_KEY)).toEqual({ s2: nowMs + 2 * MIN });
  });

  it("preserves a pending finalization when a later Stop cannot read the queue", async () => {
    const state = createGraphIndexState();
    registerApiTriggers(sdk as never, state.kv);
    registerSessionFinalizeFunction(sdk as never, state.kv);
    const stop = (sessionId: string) => sdk.trigger({
      function_id: "api::session::end", payload: { body: { sessionId, final: false } },
    });
    await state.kv.set(KV.sessions, "session-a", session({ id: "session-a" }));
    await state.kv.set(KV.sessions, "session-b", session({ id: "session-b" }));
    expect(await stop("session-a")).toMatchObject({ status_code: 200, body: { reason: "deferred" } });

    const readError = new Error("transient queue read failure");
    state.intercept(async (id, { scope, key }) => {
      if (id === "state::get" && scope === KV.config && key === FINALIZE_DUE_KEY) {
        state.intercept();
        throw readError;
      }
    });
    const [stopB] = await Promise.allSettled([stop("session-b")]);
    const result = await sdk.trigger({
      function_id: "mem::session-finalize", payload: { now: Date.now() + 2 * IDLE_MS },
    });

    expect(await state.kv.get(KV.sessions, "session-a")).toHaveProperty("status", "completed");
    expect(await state.kv.get(KV.sessions, "session-b")).toHaveProperty("status", "active");
    expect(stopB).toEqual({ status: "rejected", reason: readError });
    expect(result).toMatchObject({ success: true, due: 1, finalized: 1, failed: 0 });
  });

  it("preserves disabled idle finalization while still draining summary repairs", async () => {
    vi.stubEnv("AGENTMEMORY_FINALIZE_IDLE_MS", "0");
    await kv.set(KV.sessions, "s1", session({ updatedAt: new Date(nowMs - 3 * MIN).toISOString() }));
    await scheduleSessionFinalize(kv as never, "s1", nowMs - 1);
    const result = await sdk.trigger({ function_id: "mem::session-finalize", payload: { now: nowMs } });
    expect(result).toMatchObject({ finalized: 0 });
    expect((await kv.get<Session>(KV.sessions, "s1"))!.status).toBe("active");
    expect(await kv.get(KV.config, FINALIZE_DUE_KEY)).toEqual({ s1: nowMs - 1 });
    expect(sdk.triggers).toContainEqual({ function_id: "mem::summary-recover", payload: { now: nowMs } });
    expect(stoppedTriggers(sdk)).toHaveLength(0);
  });

  it("completes an idle session once its entry is due and publishes the stopped lifecycle", async () => {
    await kv.set(KV.sessions, "s1", session({ updatedAt: new Date(nowMs - 3 * MIN).toISOString() }));
    await scheduleSessionFinalize(kv as never, "s1", nowMs - 1);

    const result = await sdk.trigger({ function_id: "mem::session-finalize", payload: { now: nowMs } });

    expect(result).toMatchObject({ success: true, due: 1, finalized: 1, rescheduled: 0, dropped: 0 });
    const updated = await kv.get<Session>(KV.sessions, "s1");
    expect(updated!.status).toBe("completed");
    expect(updated!.endedAt).toBe(new Date(nowMs).toISOString());
    expect(stoppedTriggers(sdk)).toEqual([
      expect.objectContaining({
        function_id: "event::session::stopped",
        payload: { sessionId: "s1", expectedRun: expect.stringMatching(/^[a-f0-9]{64}$/) },
      }),
    ]);
    expect(await kv.get(KV.config, FINALIZE_DUE_KEY)).toEqual({});
  });

  async function deferredStop() {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
    vi.stubEnv("AGENT_ID", undefined);
    const original = session({ observationCount: 1 });
    await kv.set(KV.sessions, "s1", original);
    await kv.set(KV.observations("s1"), "obs", {
      id: "obs", timestamp: original.startedAt, title: "Original project", type: "decision",
      narrative: "The original project retained this observation.", facts: [], concepts: [], files: [],
    });
    await scheduleSessionFinalize(kv as never, "s1", nowMs - 1);
    await sdk.trigger({ function_id: "mem::session-finalize", payload: { now: nowMs } });
    // Deliver the queued event only after the test has installed the real consumers.
    const event = stoppedTriggers(sdk)[0];
    const xml = "<summary><title>Original project</title><narrative>Recorded the original project decision.</narrative></summary>";
    const summarize = vi.fn(async () => xml);
    registerSummarizeFunction(sdk as never, kv as never, { name: "test", compress: vi.fn(), summarize });
    registerEventTriggers(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never);
    sdk.registerFunction("mem::context", async () => ({ context: "" }));
    const start = (project = "successor") => sdk.trigger({
      function_id: "api::session::start",
      payload: { body: { sessionId: "s1", project, cwd: original.cwd } },
    });
    return { event, start, summarize, xml };
  }

  it("summarizes an unchanged finalized run", async () => {
    const { event, summarize } = await deferredStop();
    expect(await sdk.trigger(event)).toMatchObject({ success: true });
    expect(summarize).toHaveBeenCalledOnce();
    expect(await kv.get(KV.summaries, "s1")).toMatchObject({ project: "/proj" });
  });

  it("drops a delayed stop before dispatch when a new project reuses the ID", async () => {
    const { event, start, summarize } = await deferredStop();
    await start();
    expect(await sdk.trigger(event)).toMatchObject({ error: "stale_run" });
    expect(sdk.triggers.some(t => t.function_id === "mem::summarize")).toBe(false);
    expect(summarize).not.toHaveBeenCalled();
  });

  it.each(["stop", "repair"])("checks the run again when a restart races the %s dispatch", async source => {
    const { event, start, summarize } = await deferredStop();
    const trigger = sdk.trigger;
    const list = vi.spyOn(kv, "list");
    sdk.trigger = async input => {
      if (input.function_id === "mem::summarize") {
        await start();
        list.mockClear();
      }
      return trigger(input);
    };
    if (source === "stop") {
      expect(await sdk.trigger(event)).toMatchObject({ error: "stale_run" });
    } else {
      await sdk.trigger({ function_id: "mem::summary-repair", payload: await kv.get(KV.summaryRepairs, "s1") });
    }
    expect(list).not.toHaveBeenCalledWith(KV.observations("s1"));
    expect(await kv.get(KV.sessions, "s1")).toMatchObject({ status: "active", project: "successor" });
    expect(summarize).not.toHaveBeenCalled();
    expect(await kv.get(KV.summaries, "s1")).toBeNull();
  });

  it("does not publish over a same-project resume while the provider is working", async () => {
    const { event, start, summarize, xml } = await deferredStop();
    summarize.mockImplementationOnce(async () => {
      await start("/proj");
      return xml;
    });
    expect(await sdk.trigger(event)).toMatchObject({ error: "stale_run" });
    expect(summarize).toHaveBeenCalledOnce();
    expect(await kv.get(KV.summaries, "s1")).toBeNull();
  });

  it("pushes a session that was active after its entry was written to the next idle window", async () => {
    const activeAt = nowMs - 30_000;
    await kv.set(KV.sessions, "s1", session({ updatedAt: new Date(activeAt).toISOString() }));
    await scheduleSessionFinalize(kv as never, "s1", nowMs - 1);

    const result = await sdk.trigger({ function_id: "mem::session-finalize", payload: { now: nowMs } });

    expect(result).toMatchObject({ finalized: 0, rescheduled: 1 });
    expect((await kv.get<Session>(KV.sessions, "s1"))!.status).toBe("active");
    expect(await kv.get(KV.config, FINALIZE_DUE_KEY)).toEqual({ s1: activeAt + IDLE_MS });
    expect(stoppedTriggers(sdk)).toHaveLength(0);
  });

  it("drops entries for sessions that are already completed or gone", async () => {
    await kv.set(
      KV.sessions,
      "done",
      session({ id: "done", status: "completed", updatedAt: new Date(nowMs - 10 * MIN).toISOString() }),
    );
    await scheduleSessionFinalize(kv as never, "done", nowMs - 1);
    await scheduleSessionFinalize(kv as never, "missing", nowMs - 1);

    const result = await sdk.trigger({ function_id: "mem::session-finalize", payload: { now: nowMs } });

    expect(result).toMatchObject({ finalized: 0, dropped: 2 });
    expect(await kv.get(KV.config, FINALIZE_DUE_KEY)).toEqual({});
    expect(stoppedTriggers(sdk)).toHaveLength(0);
  });

  it("leaves entries that are not due yet untouched", async () => {
    await kv.set(KV.sessions, "s1", session({ updatedAt: new Date(nowMs - 10 * MIN).toISOString() }));
    await scheduleSessionFinalize(kv as never, "s1", nowMs + MIN);

    const result = await sdk.trigger({ function_id: "mem::session-finalize", payload: { now: nowMs } });

    expect(result).toMatchObject({ due: 1, finalized: 0, rescheduled: 0, dropped: 0 });
    expect((await kv.get<Session>(KV.sessions, "s1"))!.status).toBe("active");
    expect(await kv.get(KV.config, FINALIZE_DUE_KEY)).toEqual({ s1: nowMs + MIN });
  });

  it("finalizes from the stored record alone, so a restart does not lose pending sessions", async () => {
    await kv.set(KV.sessions, "s1", session({ updatedAt: new Date(nowMs - 10 * MIN).toISOString() }));
    await scheduleSessionFinalize(kv as never, "s1", nowMs - 1);

    const restarted = mockSdk();
    registerSessionFinalizeFunction(restarted as never, kv as never);
    const result = await restarted.trigger({ function_id: "mem::session-finalize", payload: { now: nowMs } });

    expect(result).toMatchObject({ finalized: 1 });
    expect(stoppedTriggers(restarted)).toHaveLength(1);
  });
});
