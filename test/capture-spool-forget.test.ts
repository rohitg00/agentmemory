import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { appendSpool, drainSpool, sendOutcome, spoolSummary } from "../src/capture/spool.js";
import { registerCaptureFunctions, type InboxRecord } from "../src/functions/capture.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { KV } from "../src/state/schema.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const url = "http://127.0.0.1:4847";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function setup(dir?: string) {
  if (dir) vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", dir);
  vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "true");
  vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", "true");
  vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_AGE_HOURS", "4");
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerRememberFunction(sdk as never, kv as never);
  registerApiTriggers(sdk as never, kv as never);
  const controller = registerCaptureFunctions(sdk as never, kv as never, { restPort: 4847, durableAfterMs: 0 });
  const post = (body: Record<string, unknown>) =>
    sdk.trigger("api::observe", { body, headers: {}, query_params: {} }) as Promise<{ status_code: number; body: unknown }>;
  return { sdk, kv, controller, post };
}

it.each(["same", "different"])("retries a blocked turn after project changes only for the same agent (%s agent)", async owner => {
  vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
  const { sdk, kv, post } = setup();
  sdk.registerFunction("mem::context", async () => ({ context: "" }));
  const sessionId = "shared-resume";
  const start = async (project: string, agentId = "one") => {
    const result = await sdk.trigger("api::session::start", {
      body: { sessionId, project, cwd: "/" + project, agentId }, headers: {},
    });
    expect(result).toMatchObject({ status_code: 200, body: { session: { project } } });
    expect(result).not.toHaveProperty("body.session.captureSessionFingerprint");
  };
  await start("alpha");
  const scope = KV.observations(sessionId);
  for (let i = 0; i < 5000; i++) await kv.set(scope, String(i), { id: String(i), sessionId });
  const body = {
    sessionId, project: "alpha", cwd: "/alpha", agentId: "one", hookType: "stop", timestamp: new Date().toISOString(),
    data: { turn_id: "blocked", last_assistant_message: "queued fixture" },
  };
  expect(await post(body)).toMatchObject({ status_code: 202 });
  const [queued] = await kv.list<InboxRecord>(KV.captureCodexInbox);
  expect(queued.capacityBlocked).toBe(true);
  expect(queued.sessionFingerprint).toBeTruthy();
  expect(await sdk.trigger("mem::capture-list", {})).not.toHaveProperty("items.0.sessionFingerprint");
  await start("beta");
  await start("beta");
  expect(await sdk.trigger("mem::capture-retry", { key: queued.key })).toMatchObject({ waiting: 1 });
  await start("gamma", owner === "same" ? "one" : "two");
  await kv.delete(scope, "0");
  const retry = await sdk.trigger("mem::capture-retry", { key: queued.key });
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  if (owner === "different") {
    expect(retry).toMatchObject({ recovered: 0 });
    expect(await kv.listKeys(scope)).toHaveLength(4999);
    return;
  }
  expect(retry).toMatchObject({ recovered: 1 });
  expect(await post(body)).toMatchObject({ status_code: 200, body: { status: "duplicate" } });
  expect(await kv.get(KV.sessions, sessionId)).toMatchObject({ project: "gamma", cwd: "/gamma" });
  expect(await kv.get(scope, queued.observationId)).toMatchObject({ captureKey: queued.key });
  expect(await kv.listKeys(scope)).toHaveLength(5000);
});

it("rejects malformed spool times before dispatch even without a deletion fence", async () => {
  const { sdk, post, kv } = setup();
  const body = {
    hookType: "prompt_submit", sessionId: "s", project: "p", cwd: "/p",
    timestamp: new Date().toISOString(), data: { turn_id: "new", prompt: "fresh" },
  };
  const capture = vi.fn(sdk.fns.get("mem::capture")!);
  sdk.fns.set("mem::capture", capture);
  for (const spooledAt of [null, {}, [], 123, "invalid", "2026-02-30T12:00:00.000Z"]) {
    expect(await post({ ...body, spooledAt })).toMatchObject({ status_code: 422, body: { status: "rejected" } });
  }
  expect(capture).not.toHaveBeenCalled();
  expect(await sdk.trigger("mem::capture", { payload: body, spooledAt: {} })).toMatchObject({ status: "rejected" });
  expect(await kv.list(KV.sessions)).toHaveLength(0);
});

it("keeps the deletion cutoff inclusive when the hook clock trails the daemon", async () => {
  const { sdk, post, kv } = setup();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-01T12:00:00Z") });
  await sdk.trigger("mem::forget", { sessionId: "s" });
  vi.setSystemTime(Date.parse("2026-12-01T12:00:05Z"));
  const turn = {
    hookType: "prompt_submit", sessionId: "s", project: "p", cwd: "/p",
    timestamp: new Date().toISOString(), data: { turn_id: "queued", prompt: "queued" },
  };
  for (const spooledAt of ["2026-12-01T11:59:35Z", "2026-12-01T13:00:00+01:00"]) {
    expect(await post({ ...turn, spooledAt })).toMatchObject({
      status_code: 422, body: { retryable: false, error: expect.stringContaining("clock") },
    });
  }
  expect(await kv.list(KV.sessions)).toHaveLength(0);
  expect(await post({ ...turn, spooledAt: "2026-12-01T12:00:00.001Z" })).toMatchObject({ status_code: 201 });
});

it.each(["hook", "daemon"])("does not restore a forgotten turn on first delivery from the %s spool", async route => {
  const dir = mkdtempSync(join(tmpdir(), "capture-forget-"));
  try {
    const { sdk, kv, controller, post } = setup(dir);
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: now - 2 * 3600_000 });
    const body = {
      hookType: "prompt_submit", sessionId: "s", project: "p", cwd: "/p",
      timestamp: new Date().toISOString(), data: { turn_id: "t", prompt: "queued turn" },
    };
    const future = new Date(now + 3 * 3600_000).toISOString();
    expect(appendSpool(url, "evc_spooled", { ...body, spooledAt: future }, "large-turn", { dir }).spooled).toBe(true);
    await sdk.trigger("mem::forget", { sessionId: "s" });
    vi.useRealTimers();
    await controller.prune();

    const result = route === "hook"
      ? await drainSpool(url, async record => {
          const response = await post({ ...record.body, eventId: record.eventId });
          return sendOutcome(response.status_code, response.body);
        }, { dir })
      : (await controller.drainLocalSpool())[0];
    expect(result).toMatchObject({ rejected: 1, remaining: 0 });
    expect(spoolSummary(url, { dir })).toMatchObject({ records: 0, retained: 0 });
    expect(await post({ ...body, spooledAt: "invalid" })).toMatchObject({ status_code: 422 });
    expect(await kv.list(KV.captureCodexInbox)).toHaveLength(0);
    expect(await kv.list(KV.observations("s"))).toHaveLength(0);
    expect(await kv.list(KV.sessions)).toHaveLength(0);

    const fresh = { ...body, data: { turn_id: "new", prompt: "fresh turn" } };
    expect(await post({ ...fresh, spooledAt: new Date().toISOString() })).toMatchObject({ status_code: 201 });
    expect(await post({ ...body, data: { turn_id: "live", prompt: "live turn" } })).toMatchObject({ status_code: 201 });
    expect(await kv.list(KV.observations("s"))).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
