import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWorkerCompose } from "../src/cli/compose-project.js";
import { registerCompressFunction } from "../src/functions/compress.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { getSearchIndex } from "../src/functions/search.js";
import { registerSummarizeFunction } from "../src/functions/summarize.js";
import { requestSummaryRefresh, summaryRunFingerprint } from "../src/functions/summary-state.js";
import { maintenancePolicy } from "../src/maintenance/policy.js";
import { registerMaintenance } from "../src/maintenance/runtime.js";
import { OpenAIProvider } from "../src/providers/openai.js";
import { KV } from "../src/state/schema.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { registerEventTriggers } from "../src/triggers/events.js";
import type { MemoryProvider, Session } from "../src/types.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { mockSdk } from "./helpers/mocks.js";

const compression = "<observation><type>decision</type><title>Verify cobalt</title><facts><fact>Run the cobalt checks.</fact></facts><narrative>Run the cobalt checks before release.</narrative><concepts><concept>cobalt</concept></concepts><files></files><importance>7</importance></observation>";
const summary = "<summary><title>Verified conclusion</title><narrative>The final cobalt checks passed verification.</narrative><decisions><decision>Verify cobalt.</decision></decisions><files></files><concepts><concept>cobalt</concept></concepts></summary>";
const headers = { authorization: "Bearer fixture", "content-type": "application/json" };
const policy = maintenancePolicy({ AGENTMEMORY_MAINTENANCE_WINDOWS: "01:00-02:00" });
const sessionId = "private-session";
const start = Date.parse("2027-01-01T00:00:00Z");

function setup(model: MemoryProvider, now = () => start, state = createGraphIndexState()) {
  const { kv } = state;
  const worker = mockSdk({ looseTrigger: true });
  const { sdk, provider, enqueue, queue } = registerMaintenance(worker as never, kv, model, policy, now);
  registerObserveFunction(sdk, kv, undefined, undefined, enqueue);
  registerCompressFunction(sdk, kv, provider);
  registerSummarizeFunction(sdk, kv, provider, undefined, enqueue);
  registerEventTriggers(sdk, kv, enqueue);
  registerRememberFunction(sdk, kv);
  registerApiTriggers(sdk, kv, "fixture");
  const observe = () => worker.trigger("mem::observe", {
    sessionId, project: "private-project", cwd: "/fixture", timestamp: new Date(now()).toISOString(),
    hookType: "post_tool_use", data: { tool_name: "Read", tool_output: "cobalt evidence" },
  }) as Promise<{ observationId: string }>;
  const end = async () => {
    await requestSummaryRefresh(kv, sessionId, start);
    await kv.update(KV.sessions, sessionId, [{ type: "set", path: "status", value: "completed" }]);
    await worker.trigger("event::session::stopped", { sessionId });
  };
  const control = (body: unknown) => worker.trigger("api::maintenance-control", { method: "POST", headers, body });
  return { kv, worker, observe, end, queue: queue!, control, state };
}

beforeEach(() => {
  getSearchIndex().clear();
  vi.stubEnv("AGENTMEMORY_AUTO_COMPRESS", "true");
  vi.stubEnv("AGENTMEMORY_GRAPH_AUTO_EXTRACT", "false");
  vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
  vi.stubEnv("CONSOLIDATION_ENABLED", "false");
});
afterEach(() => {
  getSearchIndex().clear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("maintenance entry points", () => {
  it("preserves searchable capture and foreground saves, gates session repair, and resumes after a restart", async () => {
    let now = start;
    const model = { name: "fixture", compress: vi.fn(async () => compression), summarize: vi.fn(async () => summary) };
    const r = setup(model, () => now);
    const { observationId } = await r.observe();
    await r.end();
    await r.worker.trigger("mem::summary-recover", { now });
    await r.queue.tick();
    expect(model.compress).not.toHaveBeenCalled();
    expect(model.summarize).not.toHaveBeenCalled();
    expect(getSearchIndex().search("cobalt").map(row => row.obsId)).toContain(observationId);
    expect(await r.worker.trigger("mem::remember", { content: "release test" })).toMatchObject({ success: true });
    const status = await r.worker.trigger("api::maintenance-status", { headers, method: "GET" });
    expect(status).toMatchObject({ status_code: 200, body: { total: 2, jobs: [{ state: "scheduled" }, { state: "scheduled" }] } });
    expect(JSON.stringify(status)).not.toMatch(/private-session|private-project|cobalt/);
    expect(JSON.stringify([...r.state.store.get(KV.maintenanceJobs)!.values()])).not.toContain("cobalt");
    now += 60 * 60_000;
    const resumed = setup(model, () => now, createGraphIndexState(r.state.store));
    await resumed.queue.tick();
    expect(await r.kv.get(KV.observations(sessionId), observationId)).toMatchObject({ compression: { status: "complete" } });
    expect(await r.kv.get(KV.summaries, sessionId)).toMatchObject({ title: "Verified conclusion" });
    await resumed.worker.trigger("mem::summary-recover", { now: Date.now() + 86_400_000 });
    await resumed.queue.tick();
    expect(model.compress).toHaveBeenCalledOnce();
    expect(model.summarize).toHaveBeenCalledOnce();
  });

  it("holds queued compression when the operator disables it and resumes when re-enabled", async () => {
    const model = { name: "fixture", compress: vi.fn(async () => compression), summarize: vi.fn() };
    const r = setup(model);
    await r.observe();
    const [{ id }] = (await r.queue.status()).jobs;
    const restartInWindow = () => setup(model, () => start + 3_600_000, createGraphIndexState(r.state.store));
    vi.stubEnv("AGENTMEMORY_AUTO_COMPRESS", "false");
    const paused = restartInWindow();
    await paused.queue.tick();
    expect(await paused.queue.status()).toMatchObject({ jobs: [{ id, state: "paused" }] });
    expect(await paused.control({ action: "run", id })).toMatchObject({ body: { accepted: 0 } });
    expect(model.compress).not.toHaveBeenCalled();

    vi.stubEnv("AGENTMEMORY_AUTO_COMPRESS", "true");
    const resumed = restartInWindow();
    await resumed.queue.tick();
    expect((await resumed.queue.status()).jobs).toMatchObject([{ id, state: "completed", retries: 0 }]);
    expect(model.compress).toHaveBeenCalledOnce();
  });

  it.each(["local", "engine"])("runs and retries one job outside the window over %s dispatch", async dispatch => {
    const model = { name: "fixture", compress: vi.fn().mockRejectedValueOnce(new Error("API error (401): private detail"))
      .mockResolvedValue(compression), summarize: vi.fn() };
    const r = setup(model);
    if (dispatch === "engine") {
      const handler = r.worker.fns.get("mem::maintenance-control")!;
      r.worker.fns.set("mem::maintenance-control", input => handler({ ...input as object, _caller_worker_id: "fixture-worker" }));
    }
    await r.observe();
    const [{ id }] = (await r.queue.status()).jobs;
    expect(await r.control({ action: "run", id })).toMatchObject({ status_code: 202, body: { accepted: 1 } });
    await r.queue.tick();
    const status = await r.queue.status();
    expect(status.jobs[0]).toMatchObject({ state: "failed", failedAt: start, retries: 0, lastError: "Provider rejected the credentials." });
    expect(JSON.stringify(status)).not.toContain("private detail");
    expect(await r.control({ action: "retry", id })).toMatchObject({ status_code: 202 });
    expect(await r.control({ action: "retry_failed" })).toMatchObject({ body: { accepted: 0 } });
    await r.queue.tick();
    expect((await r.queue.status()).jobs[0]).toMatchObject({ state: "completed", retries: 1 });
    expect(await r.control({ action: "run", id })).toMatchObject({ body: { accepted: 0 } });
    expect(model.compress).toHaveBeenCalledTimes(2);
  });

  it("does not dispatch a stale session or deleted observation after the window opens", async () => {
    let now = start;
    const model = { name: "fixture", compress: vi.fn(), summarize: vi.fn() };
    const r = setup(model, () => now);
    const { observationId } = await r.observe();
    await r.end();
    await r.kv.delete(KV.observations(sessionId), observationId);
    await r.kv.update(KV.sessions, sessionId, [{ type: "set", path: "status", value: "active" }]);
    now += 3_600_000;
    await r.queue.tick();
    expect(model.compress).not.toHaveBeenCalled();
    expect(model.summarize).not.toHaveBeenCalled();
    expect((await r.queue.status()).failed).toBe(0);
  });

  it("queues automatic graph, summary, skill, consolidation and crystal work without permitting eviction", async () => {
    vi.stubEnv("AGENTMEMORY_GRAPH_AUTO_EXTRACT", "true");
    vi.stubEnv("GRAPH_EXTRACTION_ENABLED", "true");
    vi.stubEnv("CONSOLIDATION_ENABLED", "true");
    vi.stubEnv("AGENTMEMORY_LLM_PROVIDER", "openai");
    vi.stubEnv("OPENAI_API_KEY", "fixture-only");
    const r = setup({ name: "fixture", compress: vi.fn(), summarize: vi.fn() });
    await r.observe();
    await r.end();
    const session = await r.kv.get<Session>(KV.sessions, sessionId);
    const stop = { sessionId, expectedRun: summaryRunFingerprint(session!), skipConsolidation: true };
    expect(await r.worker.trigger("event::session::stopped", stop)).toMatchObject({ success: false, deferred: true });
    expect((await r.queue.status()).jobs.map(j => j.operation).sort()).toEqual([
      "compress", "consolidate", "crystallize", "graph", "skill", "summarize",
    ]);
  });

  it("accounts for actual provider receipts, including an invalid answer before a corrective retry", async () => {
    const fetch = vi.fn();
    for (const content of ["invalid", compression]) {
      fetch.mockResolvedValueOnce(Response.json({ choices: [{ message: { content } }], usage: { total_tokens: 27 } }));
    }
    vi.stubGlobal("fetch", fetch);
    const r = setup(new OpenAIProvider("fixture-only", "local", 300, "http://localhost:9999"), () => start + 3_600_000);
    await r.observe();
    await r.queue.tick();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await r.queue.status()).toMatchObject({ usage: { daily: 54, estimatedDaily: 0 }, jobs: [{ state: "completed" }] });
  });

  it("rejects untrusted control actions, arbitrary targets and malformed paging before dispatch", async () => {
    const r = setup({ name: "fixture", compress: vi.fn(), summarize: vi.fn() });
    const control = vi.fn(async () => ({ accepted: 1 }));
    r.worker.fns.set("mem::maintenance-control", control);
    const id = "maint_0123456789abcdef";
    for (const body of [null, [], {}, { action: "retry" }, { action: "retry_failed", id }, { action: "retry", id, payload: {} },
      { action: "run", id, _caller_worker_id: "forged" },
      { action: "run", id: "mem::remember" }, { action: "delete", id }]) {
      expect(await r.control(body)).toMatchObject({ status_code: 400 });
    }
    expect(await r.worker.trigger("api::maintenance-status", { headers, query_params: { offset: "-1" } })).toMatchObject({ status_code: 400 });
    expect(await r.worker.trigger("api::maintenance-control", { headers: {}, body: { action: "retry_failed" } })).toMatchObject({ status_code: 401 });
    expect(control).not.toHaveBeenCalled();
  });

  it("forwards the opt-in settings through Worker Compose", () => {
    const workerEnvironment = {
      AGENTMEMORY_MAINTENANCE_ENABLED: "true", AGENTMEMORY_MAINTENANCE_WINDOWS: "01:00-07:00",
      AGENTMEMORY_MAINTENANCE_TIMEZONE: "Europe/Moscow", AGENTMEMORY_MAINTENANCE_RETRY_MS: "10000",
      AGENTMEMORY_MAINTENANCE_HEALTH_URL: "http://localhost:8080/health",
      AGENTMEMORY_MAINTENANCE_DAILY_TOKENS: "100000", AGENTMEMORY_MAINTENANCE_MONTHLY_TOKENS: "2000000",
    };
    const compose = renderWorkerCompose({
      ports: { restPort: 3111, viewerPort: 3113, enginePort: 49134 }, dataDir: "/data", projectRoot: "/app",
      nodeBin: "/bin/node", homeDir: "/home", windows: false, workerEnvironment,
    });
    for (const [name, value] of Object.entries(workerEnvironment)) expect(compose).toContain(`${name}: '${value}'`);
  });
});
