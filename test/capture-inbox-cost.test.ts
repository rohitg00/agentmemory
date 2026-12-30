import { afterEach, describe, expect, it, vi } from "vitest";
import { captureKey } from "../src/capture/event-id.js";
import { cancelForgottenCaptures, captureEventScope, inboxScopes, markCaptureEventDeleted } from "../src/capture/event-record.js";
import { registerCaptureFunctions, type CaptureResult, type InboxRecord } from "../src/functions/capture.js";
import { writeTurnText } from "../src/functions/observation-source.js";
import { StateKV } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const payload = {
  hookType: "post_tool_use", sessionId: "ses_inbox", project: "project", cwd: "/project",
  timestamp: "2026-12-01T00:00:00.000Z", data: { tool_name: "Bash", tool_output: "ok" },
};
const client = "evc_client_0001";
const key = captureKey(payload.project, payload.sessionId, client);
const receiptScope = captureEventScope(key);
const pending = { key, eventId: client, status: "pending", observationId: "obs_pending", payload };

function fixture(backend: "file" | "redis" = "file") {
  const engine = mockKV();
  const sdk = mockSdk();
  const calls: string[] = [];
  for (const op of ["get", "set", "delete", "list", "list_keys"] as const) {
    sdk.registerFunction(`state::${op}`, async input => {
      const { scope, key, value } = input as { scope: string; key: string; value: unknown };
      if (inboxScopes.some(s => s === scope)) calls.push(op);
      if (scope === receiptScope && op === "set") calls.push("receipt");
      if (op === "list_keys") return engine.listKeys(scope);
      if (op === "list") return engine.list(scope);
      if (op === "set") return engine.set(scope, key, structuredClone(value));
      return engine[op](scope, key);
    });
  }
  const observe = vi.fn(async (input: unknown) => {
    calls.push("observe");
    return { observationId: (input as { observationId: string }).observationId };
  });
  sdk.registerFunction("mem::observe", observe);
  const kv = new StateKV(sdk as never, { backend });
  const controller = registerCaptureFunctions(sdk as never, kv, { durableAfterMs: 0 });
  const capture = (eventId?: string, body: Record<string, unknown> = payload) =>
    sdk.trigger("mem::capture", { eventId, payload: body }) as Promise<CaptureResult>;
  return { engine, kv, sdk, controller, calls, observe, capture };
}

afterEach(() => vi.unstubAllEnvs());

describe("capture inbox state calls", () => {
  it.each([
    ["server", undefined, ["set", "observe", "delete"]],
    ["client", client, ["set", "observe", "receipt", "delete"]],
  ] as const)("keeps durable writes and skips empty inbox probes for a warm %s event", async (_, eventId, expected) => {
    const { calls, capture, engine } = fixture();
    await capture();
    calls.length = 0;
    const result = await capture(eventId);
    expect(result).toMatchObject({ status: "accepted", state: "completed" });
    expect(calls).toEqual(expected);
    expect(await engine.listKeys(KV.captureInbox)).toEqual([]);
    if (eventId) {
      expect(await engine.get(receiptScope, key)).toMatchObject({ eventId, observationId: result.observationId });
    }
  });

  it.each([
    ["cold file", "file", KV.captureInbox],
    ["another local writer", "file", KV.captureCodexInbox],
    ["another Redis worker", "redis", KV.captureRecoveryInbox],
  ] as const)("honors duplicate and capacity checks with a queued event from %s", async (source, backend, scope) => {
    vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX", "1");
    const { capture, engine, kv, observe } = fixture(backend);
    if (source !== "cold file") await capture();
    observe.mockClear();
    const writer = source === "another local writer" ? kv : engine;
    await writer.set(scope, key, pending);
    expect(await capture(client)).toMatchObject({ status: "duplicate", state: "pending", observationId: "obs_pending" });
    expect(await capture()).toMatchObject({ status: "rejected", retryable: true });
    expect(observe).not.toHaveBeenCalled();
    await writer.delete(scope, key);
    expect(await capture()).toMatchObject({ status: "accepted", state: "completed" });
  });

  it.each(["file", "redis"] as const)("bounds file storage without lowering the Redis budget on %s", async backend => {
    const size = 2 ** 30;
    vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES", String(size * 2));
    const { capture, engine, controller } = fixture(backend);
    expect((await controller.status()).policy.inboxMaxBytes).toBe(backend === "file" ? size / 2 - 4096 : size * 2);
    // Model a large recovery backlog without allocating a gigabyte.
    await engine.set(KV.captureRecoveryInbox, key, { ...pending, payloadBytes: size / 2 - 6000 });
    expect(await capture()).toMatchObject(backend === "file"
      ? { status: "rejected", retryable: true }
      : { status: "accepted", state: "completed" });
    await engine.delete(KV.captureRecoveryInbox, key);
    expect(await capture()).toMatchObject({ status: "accepted", state: "completed" });
  });

  it.each(["deleted", "replaced", "new owner", "resumed", "first turn"])("checks session continuity before retrying a Codex turn (%s)", async mode => {
    vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "true");
    const { capture, engine, sdk, observe } = fixture();
    const session = { id: payload.sessionId, project: payload.project, startedAt: payload.timestamp };
    if (mode !== "first turn") await engine.set(KV.sessions, session.id, session);
    observe.mockRejectedValueOnce(new Error("worker stopped"));
    const turn = { ...payload, hookType: "prompt_submit", data: { prompt: "private", turn_id: "pending" } };
    expect(await capture(client, turn)).toMatchObject({ status: "accepted", state: "retrying" });
    const [row] = await engine.list<InboxRecord>(KV.captureCodexInbox);
    expect(row).toBeDefined();
    // A pre-retention worker deletes the session without writing a forget fence.
    if (mode === "deleted") await engine.delete(KV.sessions, session.id);
    if (mode === "new owner") await engine.set(KV.sessions, session.id, { ...session, agentId: "other" });
    if (mode === "replaced" || mode === "resumed") {
      await engine.set(KV.sessions, session.id, {
        ...session, startedAt: "2026-12-02T00:00:00.000Z",
        ...(mode === "resumed" ? { firstStartedAt: session.startedAt } : {}),
      });
    }
    await sdk.trigger("mem::capture-retry", { all: true });
    const cancelled = mode === "deleted" || mode === "replaced" || mode === "new owner";
    expect(observe).toHaveBeenCalledTimes(cancelled ? 1 : 2);
    expect(await engine.listKeys(KV.captureCodexInbox)).toEqual([]);
    if (cancelled) expect(await engine.get(captureEventScope(row.key), row.key)).toMatchObject({ state: "deleted" });
  });

  it.each(["lost", "live", "marker failure"])("recovers an interrupted retained deletion (%s)", async mode => {
    const { kv, engine, controller } = fixture();
    const id = "obs_turn_" + key.slice(4);
    const pages = KV.turnText(payload.sessionId, id);
    const row = { id, sessionId: payload.sessionId };
    await writeTurnText(kv, row, "private");
    const original = await engine.listKeys(pages);
    expect(original).toHaveLength(1);
    if (mode === "marker failure") {
      const set = engine.set;
      vi.spyOn(engine, "set").mockImplementation(async (scope, k, value) => {
        if (scope === KV.turnPageCleanup) throw new Error("marker unavailable");
        return set(scope, k, value);
      });
      await expect(markCaptureEventDeleted(kv, row)).rejects.toThrow("marker unavailable");
      return;
    }
    if (mode === "live") await engine.set(KV.observations(row.sessionId), id, row);
    await markCaptureEventDeleted(kv, row);
    expect(await engine.listKeys(KV.turnPageCleanup)).toEqual([pages]);
    await controller.prune();
    expect(await engine.listKeys(pages)).toEqual(mode === "live" ? original : []);
    expect(await engine.listKeys(KV.turnPageCleanup)).toEqual([]);
  });

  it.each([true, false])("checks the live observation before clearing pages from a legacy deletion (live %s)", async live => {
    const { engine, controller } = fixture();
    const observationId = "obs_turn_" + key.slice(4);
    const pages = KV.turnText(payload.sessionId, observationId);
    const at = new Date().toISOString();
    await engine.set(pages, "0", "private");
    if (live) await engine.set(KV.observations(payload.sessionId), observationId, { id: observationId });
    await engine.set(receiptScope, key, {
      key, observationId, sessionId: payload.sessionId, state: "deleted", deletedAt: at, completedAt: at,
    });
    await controller.prune();
    expect(await engine.listKeys(pages)).toEqual(live ? ["0"] : []);
    expect(await engine.get(receiptScope, key)).toMatchObject({ state: "deleted" });
  });

  it("recounts bytes when another Redis worker replaces an existing key", async () => {
    vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES", "4096");
    const { capture, engine } = fixture("redis");
    await engine.set(KV.captureInbox, key, pending);
    expect(await capture()).toMatchObject({ status: "accepted", state: "completed" });
    const larger = { ...payload, data: { ...payload.data, tool_output: "x".repeat(3800) } };
    await engine.set(KV.captureInbox, key, { ...pending, payload: larger });
    expect(await capture()).toMatchObject({ status: "rejected", retryable: true });
  });

  it.each(["sweep", "key"])("recovers a restored file inbox despite a cached empty inventory (%s)", async route => {
    const { capture, engine, sdk, controller, observe } = fixture();
    await capture();
    observe.mockClear();
    // Only the state worker restarted. Its restored queue bypasses the application's local revision.
    const restored = {
      ...pending, eventSource: "client", acceptedAt: payload.timestamp,
      sessionId: payload.sessionId, project: payload.project, attempts: 0,
    };
    await engine.set(KV.captureInbox, key, restored);
    const result = route === "sweep"
      ? await controller.sweep()
      : await sdk.trigger("mem::capture-retry", { key });
    expect(result).toMatchObject({ recovered: 1 });
    expect(observe).toHaveBeenCalledOnce();
    expect(await engine.listKeys(KV.captureInbox)).toEqual([]);
    expect(await engine.get(receiptScope, key)).toMatchObject({ observationId: pending.observationId });
  });

  it("counts restored rows that are not due when admitting new captures", async () => {
    vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX", "1");
    const { capture, engine, controller } = fixture();
    await capture();
    await engine.set(KV.captureInbox, key, {
      ...pending, status: "retrying", nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(await controller.sweep()).toMatchObject({ processed: 0 });
    expect(await capture(client)).toMatchObject({ status: "duplicate", state: "retrying" });
    expect(await capture()).toMatchObject({ status: "rejected", retryable: true });
  });

  it("does not mark all inboxes empty when another writer added a row during observe", async () => {
    const { capture, kv, observe } = fixture();
    await capture();
    observe.mockImplementationOnce(async input => {
      await kv.set(KV.captureRecoveryInbox, key, pending);
      return { observationId: (input as { observationId: string }).observationId };
    });
    expect(await capture()).toMatchObject({ status: "accepted", state: "completed" });
    expect(await capture(client)).toMatchObject({ status: "duplicate", state: "pending" });
  });

  it("rechecks a pending write when the engine lost its acknowledgement", async () => {
    const { capture, engine, observe } = fixture();
    await capture();
    const set = engine.set;
    vi.spyOn(engine, "set").mockImplementationOnce(async (scope, key, value) => {
      await set(scope, key, value);
      throw new Error("lost acknowledgement");
    });
    await expect(capture(client)).rejects.toThrow("lost acknowledgement");
    expect(await capture(client)).toMatchObject({ status: "duplicate", state: "pending" });
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it("discards a lost observe reply when forget finished before the inbox write landed", async () => {
    const { capture, engine, kv, observe } = fixture();
    const set = engine.set;
    vi.spyOn(engine, "set").mockImplementationOnce(async (scope, key, value) => {
      const { sessionId, acceptedAt } = value as { sessionId: string; acceptedAt: string };
      const forgottenAtMs = Date.parse(acceptedAt);
      await kv.set(KV.captureSessionForgotten, sessionId, { sessionId, forgottenAtMs, forgottenAt: acceptedAt });
      await cancelForgottenCaptures(kv, sessionId, forgottenAtMs);
      return set(scope, key, value);
    });
    observe.mockRejectedValueOnce(new Error("lost observe response"));
    expect(await capture(client)).toMatchObject({ status: "duplicate", state: "completed" });
    expect(await engine.get(KV.captureInbox, key)).toBeNull();
    expect(await engine.get(receiptScope, key)).toMatchObject({ state: "deleted" });
  });

  it("does not admit two concurrent payloads against the same byte budget", async () => {
    vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES", "4096");
    vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX", "10");
    vi.stubEnv("AGENTMEMORY_CAPTURE_MAX_ATTEMPTS", "3");
    const { capture, observe } = fixture();
    await capture();
    observe.mockRejectedValueOnce(new Error("temporary outage"));
    const body = { ...payload, data: { ...payload.data, tool_output: "x".repeat(2400) } };
    const results = await Promise.all([capture(client, body), capture("evc_client_0002", body)]);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "accepted", state: "retrying" }),
      expect.objectContaining({ status: "rejected", retryable: true }),
    ]));
    expect(observe).toHaveBeenCalledTimes(2);
  });
});

it("uses one session read for server captures and can still replay when a full list fails", async () => {
  const { registerObserveFunction } = await import("../src/functions/observe.js");
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never);
  const scope = KV.observations(payload.sessionId);
  const get = vi.spyOn(kv, "get");
  const list = vi.spyOn(kv, "list");
  const request = { ...payload, captureAcceptedAt: payload.timestamp, observationId: "obs_test_server" };
  const observe = () => sdk.trigger("mem::observe", request);

  expect(await observe()).toMatchObject({ observationId: request.observationId });
  expect(list).toHaveBeenCalledWith(scope);
  expect(get.mock.calls.filter(([name]) => name === scope)).toHaveLength(0);
  expect(await observe()).toMatchObject({ existing: true });
  list.mockRejectedValueOnce(new Error("oversized session"));
  expect(await observe()).toMatchObject({ existing: true });
  await kv.delete(scope, request.observationId);
  list.mockRejectedValueOnce(new Error("oversized session"));
  await expect(observe()).rejects.toThrow("oversized session");
  expect(await kv.listKeys(scope)).toEqual([]);
});
