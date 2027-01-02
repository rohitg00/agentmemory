import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { maintenancePolicy } from "../src/maintenance/policy.js";
import { MaintenanceQueue } from "../src/maintenance/queue.js";
import { registerMaintenance } from "../src/maintenance/runtime.js";
import { reportMaintenanceUsage, type MaintenanceRun } from "../src/maintenance/meter.js";
import { OutOfTime } from "../src/providers/_fetch.js";
import { KV } from "../src/state/schema.js";
import type { MaintenanceJob, MemoryProvider } from "../src/types.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { mockSdk } from "./helpers/mocks.js";

const enabled = { AGENTMEMORY_MAINTENANCE_ENABLED: "true" };
const task = (observationId: string) => ({ operation: "compress" as const, sessionId: "session", observationId });
const midnight = Date.parse("2027-01-01T00:00:00Z");

beforeEach(() => {
  vi.stubEnv("AGENTMEMORY_AUTO_COMPRESS", "true");
  vi.stubEnv("CONSOLIDATION_ENABLED", "true");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("background maintenance policy", () => {
  it("does not start a queue, wrap calls, or access the store by default", async () => {
    const { kv, calls } = createGraphIndexState();
    const worker = mockSdk();
    const provider = { name: "local", compress: vi.fn(), summarize: vi.fn() };
    const runtime = registerMaintenance(worker as never, kv, provider, maintenancePolicy({}));
    expect(runtime.sdk).toBe(worker);
    expect(runtime.provider).toBe(provider);
    expect(runtime.enqueue).toBeUndefined();
    expect(await worker.trigger("mem::maintenance-status", {})).toEqual({ enabled: false });
    expect(calls).toEqual([]);
    expect(maintenancePolicy({ AGENTMEMORY_MAINTENANCE_ENABLED: "false", AGENTMEMORY_MAINTENANCE_DAILY_TOKENS: "3" }).enabled).toBe(false);
  });

  it("uses inclusive starts, exclusive ends and the local calendar on both sides of midnight", () => {
    const policy = maintenancePolicy({
      AGENTMEMORY_MAINTENANCE_WINDOWS: "01:00-07:00, 22:00-00:30",
      AGENTMEMORY_MAINTENANCE_TIMEZONE: "Europe/Moscow",
    });
    const at = (time: string) => policy.clock(Date.parse(`2027-01-01T${time}:00Z`));
    expect(at("03:59").open).toBe(true);
    expect(at("04:00").open).toBe(false);
    expect(at("19:00").open).toBe(true);
    expect(at("21:29")).toEqual({ day: "2027-01-02", open: true });
    expect(at("21:30").open).toBe(false);
    expect(at("22:00").open).toBe(true);
  });

  it("recognizes both occurrences of a repeated hour and skips a nonexistent hour", () => {
    const env = { AGENTMEMORY_MAINTENANCE_TIMEZONE: "America/New_York" };
    const fall = maintenancePolicy({ ...env, AGENTMEMORY_MAINTENANCE_WINDOWS: "01:00-02:00" });
    for (const time of ["05:30", "06:30"]) {
      expect(fall.clock(Date.parse(`2026-11-01T${time}:00Z`))).toEqual({ day: "2026-11-01", open: true });
    }
    const spring = maintenancePolicy({ ...env, AGENTMEMORY_MAINTENANCE_WINDOWS: "02:00-03:00" });
    expect(spring.clock(Date.parse("2026-03-08T07:00:00Z")).open).toBe(false);
  });

  it.each([
    { AGENTMEMORY_MAINTENANCE_WINDOWS: "07:00-07:00" },
    { AGENTMEMORY_MAINTENANCE_WINDOWS: "01:61-05:00" },
    { AGENTMEMORY_MAINTENANCE_TIMEZONE: "invalid/zone" },
    { AGENTMEMORY_MAINTENANCE_DAILY_TOKENS: "-1" },
    { AGENTMEMORY_MAINTENANCE_MONTHLY_TOKENS: "1000x" },
    { AGENTMEMORY_MAINTENANCE_RETRY_MS: "1" },
    { AGENTMEMORY_MAINTENANCE_HEALTH_URL: "file:///tmp/probe" },
    { AGENTMEMORY_MAINTENANCE_HEALTH_URL: "https://fake:private@localhost/status" },
  ])("pauses invalid settings rather than allowing unmetered work: %j", async bad => {
    const { kv } = createGraphIndexState();
    const work = vi.fn();
    const queue = new MaintenanceQueue(kv, maintenancePolicy({ ...enabled, ...bad }), () => true, work);
    await queue.enqueue(task("a"));
    const status = await queue.status();
    expect(status.error).toBeTruthy();
    expect(JSON.stringify(status)).not.toContain("private");
    expect(await queue.control({ action: "run", id: status.jobs[0].id })).toEqual({ accepted: 0 });
    await queue.tick();
    expect(work).not.toHaveBeenCalled();
  });
});

describe("persistent maintenance jobs", () => {
  it("checks availability without a prompt or credentials and preserves exponential backoff across restarts", async () => {
    let now = midnight;
    const { kv } = createGraphIndexState();
    const healthUrl = "http://localhost:8080/health";
    const policy = maintenancePolicy({ AGENTMEMORY_MAINTENANCE_HEALTH_URL: healthUrl, AGENTMEMORY_MAINTENANCE_RETRY_MS: "1000" });
    const health = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new TypeError("offline")).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", health);
    const work = vi.fn(async () => {});
    const start = () => new MaintenanceQueue(kv, policy, () => true, work, () => now);
    const initial = start();
    await initial.tick();
    expect(health).not.toHaveBeenCalled();
    await Promise.all([initial.enqueue(task("a")), initial.enqueue(task("b")), initial.enqueue(task("a"))]);
    await initial.tick();
    expect(health).toHaveBeenCalledOnce();
    const [url, options] = health.mock.calls[0];
    expect(url).toBe(healthUrl);
    expect(options).toMatchObject({ method: "GET", redirect: "error", credentials: "omit" });
    expect(options.body).toBeUndefined();
    expect(options.headers).toBeUndefined();
    const restarted = start();
    await restarted.tick();
    expect(health).toHaveBeenCalledOnce();
    now += 1000;
    await restarted.tick();
    expect(await restarted.status()).toMatchObject({
      nextProbeAt: now + 2000, total: 2, jobs: [{ state: "waiting_provider" }, { state: "waiting_provider" }],
    });
    expect(work).not.toHaveBeenCalled();
    now += 2000;
    await Promise.all([restarted.tick(), restarted.tick()]);
    expect(health).toHaveBeenCalledTimes(3);
    expect(work).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(await restarted.status())).not.toContain(healthUrl);
    await start().tick();
    expect(work).toHaveBeenCalledTimes(2);
  });

  it("reclaims interrupted work, never runs duplicate requests, and only retries failures", async () => {
    const { kv } = createGraphIndexState();
    const policy = maintenancePolicy(enabled);
    let release!: () => void;
    const hold = new Promise<void>(done => { release = done; });
    const work = vi.fn().mockRejectedValueOnce(new Error("sensitive provider error"))
      .mockRejectedValueOnce(new Error("failed")).mockResolvedValueOnce(undefined).mockReturnValueOnce(hold);
    const queue = new MaintenanceQueue(kv, policy, () => true, work);
    for (const id of ["a", "b", "c"]) await queue.enqueue(task(id));
    const [interrupted] = (await queue.status()).jobs;
    const prior = await kv.get<MaintenanceJob>(KV.maintenanceJobs, interrupted.id);
    await kv.set(KV.maintenanceJobs, interrupted.id, { ...prior, state: "running" });
    const restarted = new MaintenanceQueue(kv, policy, () => true, work);
    await restarted.tick();
    const status = await restarted.status();
    expect(status.failed).toBe(2);
    expect(status.jobs[0].failedAt).toBeGreaterThan(0);
    expect(JSON.stringify(status)).not.toContain("sensitive");
    const id = status.jobs[0].id;
    const retry = () => restarted.control({ action: "retry", id });
    expect(await Promise.all([retry(), retry()])).toEqual([{ accepted: 1 }, { accepted: 0 }]);
    const tick = restarted.tick();
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(4));
    expect(await retry()).toEqual({ accepted: 0 });
    expect(await restarted.control({ action: "retry_failed" })).toEqual({ accepted: 1 });
    release();
    await tick;
    await restarted.tick();
    expect(work).toHaveBeenCalledTimes(5);
    expect((await restarted.status()).jobs.find(j => j.id === id)).toMatchObject({ state: "completed", retries: 1 });
    expect(await retry()).toEqual({ accepted: 0 });
    expect(await restarted.control({ action: "retry_failed" })).toEqual({ accepted: 0 });
  });

  it("retries an unsaved completion without calling the model a second time", async () => {
    const { kv, intercept } = createGraphIndexState();
    const work = vi.fn(async () => {});
    const queue = new MaintenanceQueue(kv, maintenancePolicy(enabled), () => true, work);
    await queue.enqueue(task("a"));
    intercept(async (id, data) => {
      if (id === "state::set" && data.scope === KV.maintenanceJobs && data.value.state === "completed") {
        throw new Error("store offline");
      }
    });
    await expect(queue.tick()).rejects.toThrow("store offline");
    intercept();
    await queue.tick();
    expect((await queue.status()).jobs).toMatchObject([{ state: "completed", retries: 0 }]);
    expect(work).toHaveBeenCalledOnce();
  });

  it("automatically resumes on the first open tick and stops the worker cleanly", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(midnight - 1000);
    const { kv } = createGraphIndexState();
    const work = vi.fn(async () => {});
    const policy = maintenancePolicy({ AGENTMEMORY_MAINTENANCE_WINDOWS: "00:00-01:00" });
    const queue = new MaintenanceQueue(kv, policy, () => true, work);
    await queue.enqueue(task("a"));
    queue.start();
    await vi.advanceTimersByTimeAsync(500);
    expect(work).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(work).toHaveBeenCalledOnce();
    await queue.stop();
    await queue.enqueue(task("b"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(work).toHaveBeenCalledOnce();
  });

  it("pages the backlog and bounds the completed history", async () => {
    const { kv } = createGraphIndexState();
    const queue = new MaintenanceQueue(kv, maintenancePolicy(enabled), () => true, async () => {});
    for (let i = 0; i < 80; i++) await queue.enqueue(task(String(i)));
    expect((await queue.status()).jobs).toHaveLength(25);
    expect((await queue.status(75)).jobs).toHaveLength(5);
    for (let i = 0; i < 4; i++) await queue.tick();
    expect(await kv.count(KV.maintenanceJobs)).toBe(50);
    expect((await queue.status()).jobs.every(j => j.state === "completed")).toBe(true);
  });

  it("allows new corpus-wide jobs after an earlier failure while keeping the failure visible", async () => {
    const { kv } = createGraphIndexState();
    const work = vi.fn().mockRejectedValueOnce(new Error("malformed batch")).mockResolvedValueOnce(undefined);
    const queue = new MaintenanceQueue(kv, maintenancePolicy(enabled), () => true, work);
    await queue.enqueue({ operation: "consolidate" });
    await queue.tick();
    expect(await queue.status()).toMatchObject({ failed: 1, jobs: [{ operation: "consolidate", state: "failed" }] });

    await Promise.all([queue.enqueue({ operation: "consolidate" }), queue.enqueue({ operation: "consolidate" })]);
    const queued = await queue.status();
    expect(queued.total).toBe(2);
    expect(queued.jobs.map(j => j.state).sort()).toEqual(["failed", "pending"]);

    const restarted = new MaintenanceQueue(kv, maintenancePolicy(enabled), () => true, work);
    await restarted.tick();
    const after = await restarted.status();
    expect(work).toHaveBeenCalledTimes(2);
    expect(after.failed).toBe(1);
    expect(after.total).toBe(2);
    expect(after.jobs.map(j => j.state).sort()).toEqual(["completed", "failed"]);
  });
});

describe("maintenance-only accounting", () => {
  it.each(["tick", "stop"] as const)("suspends calls on a failed usage write and saves the charge once on %s", async recovery => {
    const { kv, intercept } = createGraphIndexState();
    const policy = maintenancePolicy({ AGENTMEMORY_MAINTENANCE_DAILY_TOKENS: "20" });
    const work = vi.fn(async (_task: unknown, run: MaintenanceRun) => run.spend(10, false));
    const start = () => new MaintenanceQueue(kv, policy, () => true, work, () => midnight);
    const queue = start();
    await queue.enqueue(task("a"));
    await queue.enqueue(task("b"));
    intercept(async (id, data) => {
      if (id === "state::set" && data.scope === KV.config && data.key === "maintenance:usage") {
        throw new Error("store offline");
      }
    });
    await queue.tick();
    expect(work).toHaveBeenCalledOnce();
    expect(await queue.status()).toMatchObject({ usage: { daily: 10 }, jobs: [{ state: "budget" }, { state: "completed" }] });
    intercept();
    await queue[recovery]();
    const restarted = start();
    await restarted.tick();
    expect((await restarted.status()).usage).toMatchObject({ daily: 20, monthly: 20 });
    expect(work).toHaveBeenCalledTimes(2);
  });

  it("checks each chunk, preserves daily and monthly usage across boots, and honors both local resets", async () => {
    let now = Date.parse("2027-01-29T20:59:00Z");
    const { kv } = createGraphIndexState();
    const policy = maintenancePolicy({
      AGENTMEMORY_MAINTENANCE_DAILY_TOKENS: "12", AGENTMEMORY_MAINTENANCE_MONTHLY_TOKENS: "24",
      AGENTMEMORY_MAINTENANCE_TIMEZONE: "Europe/Moscow",
    });
    const model = {
      name: "fixture", summarize: vi.fn(), compress: vi.fn(async () => {
        reportMaintenanceUsage({ prompt_tokens: 10, completion_tokens: 2 });
        return "response";
      }),
    };
    function start() {
      const r = registerMaintenance(mockSdk() as never, kv, model, policy, () => now);
      r.sdk.registerFunction("mem::compress", async () => {
        await r.provider.compress("system", "prompt");
        return { success: true };
      });
      return { queue: r.queue!, provider: r.provider };
    }
    const { queue, provider } = start();
    await Promise.all([queue.enqueue(task("a")), queue.enqueue(task("b")), queue.enqueue(task("c"))]);
    await queue.tick();
    await provider.compress("foreground", "not maintenance");
    expect(await queue.status()).toMatchObject({ usage: { daily: 12, monthly: 12, estimatedMonthly: 0 } });
    const restarted = start().queue;
    const [waiting] = (await restarted.status()).jobs;
    expect(waiting.state).toBe("budget");
    await restarted.control({ action: "run", id: waiting.id });
    await restarted.tick();
    expect(model.compress).toHaveBeenCalledTimes(2);
    now += 60_000;
    await restarted.tick();
    expect(await restarted.status()).toMatchObject({ usage: { day: "2027-01-30", daily: 12, monthly: 24 } });
    now += 86_400_000;
    await restarted.tick();
    expect(await restarted.status()).toMatchObject({ usage: { day: "2027-01-31", daily: 0, monthly: 24 } });
    expect(model.compress).toHaveBeenCalledTimes(3);
    now += 86_400_000;
    await restarted.tick();
    expect(await restarted.status()).toMatchObject({ usage: { day: "2027-02-01", daily: 12, monthly: 12 } });
    expect(model.compress).toHaveBeenCalledTimes(4);
  });

  it("includes nested model calls and stops parallel chunks once an earlier receipt hits the limit", async () => {
    const { kv } = createGraphIndexState();
    const model = {
      name: "fixture", compress: vi.fn(), summarize: vi.fn(async () => {
        reportMaintenanceUsage({ input_tokens: 2, cache_read_input_tokens: 4, cache_creation_input_tokens: 1, output_tokens: 3 });
        return "done";
      }),
    };
    const r = registerMaintenance(mockSdk() as never, kv, model, maintenancePolicy({ AGENTMEMORY_MAINTENANCE_DAILY_TOKENS: "10" }));
    r.sdk.registerFunction("mem::reflect", async () => {
      await Promise.allSettled([r.provider.summarize("s", "a"), r.provider.summarize("s", "b")]);
      return { success: true };
    });
    r.sdk.registerFunction("mem::consolidate-pipeline", () => r.sdk.trigger({ function_id: "mem::reflect", payload: {} }));
    await r.queue!.enqueue({ operation: "consolidate" });
    await r.queue!.tick();
    expect(model.summarize).toHaveBeenCalledOnce();
    expect(await r.queue!.status()).toMatchObject({ usage: { daily: 10 }, jobs: [{ state: "budget" }] });
  });

  it.each(["OpenAI API error (503): private text", "HTTP 429: private text", "Connection error."])(
    "backs off on %s and distinguishes estimates from reported tokens", async message => {
    let now = midnight;
    const { kv } = createGraphIndexState();
    const model: MemoryProvider = {
      name: "fixture", compress: vi.fn().mockRejectedValueOnce(new Error(message)).mockResolvedValue("xyz"),
      summarize: vi.fn(),
    };
    const r = registerMaintenance(mockSdk() as never, kv, model, maintenancePolicy(enabled), () => now);
    r.sdk.registerFunction("mem::compress", async () => {
      await r.provider.compress("abc", "def");
      return { success: true };
    });
    await r.queue!.enqueue(task("a"));
    await r.queue!.tick();
    const status = await r.queue!.status();
    expect(status.jobs[0].state).toBe("waiting_provider");
    expect(JSON.stringify(status)).not.toContain("private");
    now += 30_000;
    await r.queue!.tick();
    expect(await r.queue!.status()).toMatchObject({
      usage: { daily: 3, estimatedDaily: 3 }, jobs: [{ state: "completed", retries: 1 }],
    });
  });

  it("treats OutOfTime deadlines as transient provider backoff rather than permanent failure", async () => {
    let now = midnight;
    const { kv } = createGraphIndexState();
    const model: MemoryProvider = {
      name: "fixture",
      compress: vi.fn().mockRejectedValueOnce(new OutOfTime()).mockResolvedValue("xyz"),
      summarize: vi.fn(),
    };
    const r = registerMaintenance(mockSdk() as never, kv, model, maintenancePolicy(enabled), () => now);
    r.sdk.registerFunction("mem::compress", async () => {
      await r.provider.compress("abc", "def");
      return { success: true };
    });
    await r.queue!.enqueue(task("a"));
    await r.queue!.tick();
    const waiting = await r.queue!.status();
    expect(waiting.failed).toBe(0);
    expect(waiting.jobs[0]).toMatchObject({ state: "waiting_provider", lastError: "Provider unavailable." });
    now += 30_000;
    await r.queue!.tick();
    expect(await r.queue!.status()).toMatchObject({
      failed: 0,
      jobs: [{ state: "completed", retries: 1 }],
    });
  });
});
