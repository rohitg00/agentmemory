import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { appendSpool, drainSpool, parseSentMark, sendOutcome, spoolSummary } from "../src/capture/spool.js";
import { registerCaptureFunctions, type InboxRecord } from "../src/functions/capture.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { codexEvent } from "../src/capture/event-id.js";
import { runCaptureCommand } from "../src/cli/capture.js";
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

it("keeps the Codex prompt route behind the observe authentication middleware", () => {
  const { sdk } = setup();
  expect(sdk.registerTrigger).toHaveBeenCalledWith({
    type: "http", function_id: "api::observe",
    config: { api_path: "/agentmemory/codex/observe", http_method: "POST", middleware_function_ids: ["middleware::api-auth"] },
  });
});

it("keeps a mismatched content address out of both the HTTP and local worker queues", async () => {
  const { kv, post, sdk } = setup();
  const data = { turn_id: "a", prompt: "original" };
  const eventId = codexEvent("p", "s", "prompt_submit", data)!.eventId;
  const payload = { project: "p", sessionId: "s", timestamp: new Date().toISOString(), cwd: "/p",
    hookType: "prompt_submit", data: { ...data, prompt: "other" } };
  const result = await post({ ...payload, eventId });
  expect(result).toMatchObject({ status_code: 503, body: { status: "rejected", code: "prompt_identity" } });
  expect(sendOutcome(result.status_code, result.body)).toBe("retry-record");
  expect(await sdk.trigger("mem::capture", { payload, eventId, spooledAt: payload.timestamp }))
    .toMatchObject({ status: "rejected", retryable: true, code: "prompt_identity" });
  for (const scope of [KV.captureInbox, KV.captureCodexInbox, KV.observations("s")]) expect(await kv.listKeys(scope)).toEqual([]);
});

it("drains healthy work around a legacy refusal without handing a separate prompt to a downgraded daemon", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-prompts-"));
  const data = { turn_id: "a", prompt: "first" };
  const base = { project: "p", sessionId: "s", cwd: "/p", timestamp: new Date().toISOString(), hookType: "prompt_submit" };
  const original = codexEvent("p", "s", "prompt_submit", data)!.legacyEventId!;
  const next = { ...data, prompt: "another" };
  const followup = codexEvent("p", "s", "prompt_submit", next)!.eventId;
  const sent: string[] = [];
  let ready = false;
  vi.stubGlobal("fetch", async (target: string, req: RequestInit) => {
    if (req.method !== "POST") return Response.json({});
    const { eventId } = JSON.parse(String(req.body));
    sent.push(target.replace(url, "") + "/" + eventId);
    if (eventId === original && !ready) {
      return Response.json({ status: "rejected", retryable: true, code: "ambiguous_prompt" }, { status: 503 });
    }
    if (target.endsWith("/codex/observe") && !ready) return new Response(null, { status: 404 });
    return Response.json({ status: "accepted", eventId }, { status: 201 });
  });
  const drain = async () => {
    const output: string[] = [];
    expect(await runCaptureCommand({ base: url, args: ["--drain", "--json"], dirs: [dir], log: line => output.push(line) })).toBe(0);
    return JSON.parse(output.join(""));
  };
  try {
    for (const item of [{ ...base, eventId: original, data }, { ...base, eventId: followup, data: next },
      { ...base, eventId: "healthy-event", hookType: "post_tool_use", data: { tool_name: "Read" } }]) {
      expect(appendSpool(url, item.eventId, item, "offline", { dir }).spooled).toBe(true);
    }
    const result = await drain();
    expect(sent).toEqual(["/agentmemory/observe/" + original, "/agentmemory/observe/healthy-event", "/agentmemory/codex/observe/" + followup]);
    expect(result).toMatchObject({ drain: { delivered: 1, remaining: 2 }, spool: { records: 2, promptPath: expect.stringMatching(/\.prompts\.jsonl$/) } });
    ready = true;
    expect(await drain()).toMatchObject({ drain: { delivered: 2, remaining: 0 }, spool: { records: 0 } });
  } finally {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  }
});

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
    const eventId = codexEvent("p", "s", "prompt_submit", body.data)!.eventId;
    expect(appendSpool(url, eventId, { ...body, spooledAt: future }, "large-turn", { dir }).spooled).toBe(true);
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

it.each(["retrying", "completed"])("withholds recovery marks during session cancellation for %s events", async state => {
  const { sdk, kv, post } = setup();
  if (state === "retrying") sdk.registerFunction("mem::observe", async () => { throw new Error("busy"); });
  const body = {
    eventId: "evc_legacy_ordinary", hookType: "prompt_submit", sessionId: "s", project: "p", cwd: "/p",
    timestamp: new Date().toISOString(), data: { prompt: "no turn identifier" },
  };
  const initial = await post(body);
  expect(initial.body).toMatchObject({ status: "accepted", state });
  expect(parseSentMark((await post(body)).body)).not.toBeNull();

  // Forget writes this fence before cancelling queued events under the capture lock.
  await kv.set(KV.captureSessionForgotten, "s", { sessionId: "s", forgottenAtMs: Date.now() });
  const old = await post(body);
  expect(old.status_code).toBe(200);
  expect(parseSentMark(old.body)).toBeNull();
  const future = new Date(Date.now() + 60_000).toISOString();
  expect(await post({ ...body, spooledAt: future })).toMatchObject({ status_code: 422 });
});

it.each(["hook", "daemon"])("never renews a deleted non-turn event from the %s spool", async route => {
  const dir = mkdtempSync(join(tmpdir(), "capture-replay-"));
  try {
    const { sdk, kv, controller, post } = setup(dir);
    const eventId = "evc_ordinary_prompt";
    const body = {
      hookType: "prompt_submit", sessionId: "s", project: "p", cwd: "/p",
      timestamp: new Date().toISOString(), data: { prompt: "ordinary prompt without a turn id" },
    };
    expect(appendSpool(url, eventId, body, "offline", { dir }).spooled).toBe(true);
    expect(await post({ ...body, eventId })).toMatchObject({ status_code: 201 });
    const ids = await kv.listKeys(KV.observations("s"));
    expect(ids).toHaveLength(1);
    await sdk.trigger("mem::forget", { sessionId: "s", observationIds: ids });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(0);

    // Older hooks send ordinary events without spooledAt and retain any
    // response carrying a durability mark, even on a duplicate.
    const legacy = await post({ ...body, eventId });
    expect(legacy).toMatchObject({ status_code: 200, body: { status: "duplicate" } });
    expect(parseSentMark(legacy.body)).toBeNull();
    const result = route === "hook"
      ? await drainSpool(url, async record => {
          const response = await post({ ...record.body, eventId: record.eventId });
          return { outcome: sendOutcome(response.status_code, response.body), mark: parseSentMark(response.body) };
        }, { dir })
      : (await controller.drainLocalSpool())[0];
    expect(result).toMatchObject({ rejected: 1, duplicates: 0, remaining: 0 });
    expect(spoolSummary(url, { dir })).toMatchObject({ records: 0, retained: 0 });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
