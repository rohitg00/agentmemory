import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type Kv = ReturnType<typeof mockKV>;

function payload(marker: string, sessionId = "ses_deleted") {
  return {
    hookType: "post_tool_use",
    sessionId,
    project: "proj",
    cwd: "/work/proj",
    timestamp: new Date().toISOString(),
    data: { tool_name: "Bash", tool_input: { command: `echo ${marker}` }, tool_output: marker },
  };
}

async function boot(kv: Kv) {
  const { registerObserveFunction } = await import("../src/functions/observe.js");
  const { registerCaptureFunctions } = await import("../src/functions/capture.js");
  const { registerRememberFunction } = await import("../src/functions/remember.js");
  const { DedupMap } = await import("../src/functions/dedup.js");
  const { getSearchIndex } = await import("../src/functions/search.js");
  const sdk = mockSdk({ looseTrigger: true });
  registerObserveFunction(sdk as never, kv as never, new DedupMap());
  registerRememberFunction(sdk as never, kv as never);
  const controller = registerCaptureFunctions(sdk as never, kv as never);
  const capture = (p: unknown, eventId?: string) =>
    sdk.trigger("mem::capture", { payload: p, eventId }) as Promise<Record<string, unknown>>;
  const forget = (sessionId: string, observationIds: string[]) =>
    sdk.trigger("mem::forget", { sessionId, observationIds }) as Promise<Record<string, unknown>>;
  return { sdk, controller, capture, forget, searchIndex: getSearchIndex };
}

function observations(kv: Kv, sessionId = "ses_deleted") {
  return [...(kv.store.get(KV.observations(sessionId))?.values() ?? [])] as Array<{ id: string; captureKey?: string }>;
}

function eventRecords(kv: Kv) {
  return [...kv.store.entries()]
    .filter(([scope]) => scope.startsWith("mem:capture:events:"))
    .flatMap(([, entries]) => [...entries.values()]) as Array<Record<string, unknown>>;
}

function clearEventRecords(kv: Kv) {
  for (const [scope, entries] of kv.store) {
    if (scope.startsWith("mem:capture:events:")) entries.clear();
  }
}

describe("deleted captured observations", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("records the capture key on the stored observation and ignores one sent by a client", async () => {
    const kv = mockKV();
    const { capture } = await boot(kv);
    const forged = `cap_${"f".repeat(40)}`;
    await capture({ ...payload("keyed"), captureKey: forged }, "evc_000000000101");
    const [obs] = observations(kv);
    expect(obs!.captureKey).toMatch(/^cap_[0-9a-f]{40}$/);
    expect(obs!.captureKey).not.toBe(forged);
    expect(eventRecords(kv).map((r) => r.key)).toEqual([obs!.captureKey]);
  });

  it("keeps a forgotten observation deleted when its event is replayed", async () => {
    const kv = mockKV();
    const { capture, forget, sdk, searchIndex } = await boot(kv);
    const body = payload("forgotten");
    const first = await capture(body, "evc_000000000102");
    await forget("ses_deleted", [first.observationId as string]);
    expect(observations(kv)).toHaveLength(0);
    expect(eventRecords(kv)[0]).toMatchObject({ state: "deleted", observationId: first.observationId });

    const observeCalls = vi.fn(sdk.fns.get("mem::observe")!);
    sdk.fns.set("mem::observe", observeCalls);
    const replay = await capture(body, "evc_000000000102");
    expect(replay).toMatchObject({ status: "duplicate", observationId: first.observationId, deduplicated: true });
    expect(observeCalls).not.toHaveBeenCalled();
    expect(observations(kv)).toHaveLength(0);
    expect(searchIndex().has(first.observationId as string)).toBe(false);
  });

  it("records proof for a new capture and can restore it after the same session ID resumes", async () => {
    const kv = mockKV();
    const { capture, forget, sdk } = await boot(kv);
    const { registerExportImportFunction } = await import("../src/functions/export-import.js");
    registerExportImportFunction(sdk as never, kv as never);
    await capture(payload("before session forget"), "evc_before_session_forget");
    expect(await forget("ses_deleted", [])).toMatchObject({ success: true });
    const latest = await capture(payload("new session generation"), "evc_after_session_forget");
    expect(latest).toMatchObject({ status: "accepted", state: "completed" });
    const marker = await kv.get<{ epoch: string }>(KV.captureSessionForgets, "ses_deleted");
    expect(marker?.epoch).toBeTruthy();
    const current = eventRecords(kv).find(row => row.observationId === latest.observationId);
    expect(current).toMatchObject({ sessionForgetEpoch: marker?.epoch });
    const data = await sdk.trigger("mem::export", {}) as import("../src/types.js").ExportData;
    expect(await sdk.trigger("mem::import", { exportData: data, strategy: "merge" })).toMatchObject({ success: true });
    expect(await sdk.trigger("mem::import", {
      exportData: { ...data, observations: {} }, strategy: "replace",
    })).toMatchObject({ success: true });
    expect(await sdk.trigger("mem::import", { exportData: data, strategy: "skip" })).toMatchObject({ success: true });
    expect(observations(kv).map(row => row.id)).toEqual([latest.observationId]);
    expect(eventRecords(kv).find(row => row.observationId === latest.observationId)).toMatchObject({
      sessionForgetEpoch: marker?.epoch,
    });
  });

  it("does not restore a search entry after the observation is forgotten during duplicate repair", async () => {
    const kv = mockKV();
    const { capture, forget, searchIndex } = await boot(kv);
    await forget("ses_warm_import", ["obs_absent"]);
    const body = payload("forget during repair");
    const eventId = "evc_repair_races_forget";
    const accepted = await capture(body, eventId);
    const observationId = accepted.observationId as string;
    searchIndex().remove(observationId);

    const get = kv.get;
    let signalRead!: () => void;
    let releaseRead!: () => void;
    const readReached = new Promise<void>((resolve) => { signalRead = resolve; });
    const readAllowed = new Promise<void>((resolve) => { releaseRead = resolve; });
    let hold = true;
    kv.get = async <T>(scope: string, key: string) => {
      const stored = await get<T>(scope, key);
      if (hold && scope === KV.observations("ses_deleted") && key === observationId) {
        hold = false;
        signalRead();
        await readAllowed;
      }
      return stored;
    };
    const replay = capture(body, eventId);
    await readReached;
    const forgetting = forget("ses_deleted", [observationId]);
    await Promise.race([
      forgetting,
      new Promise<void>((resolve) => setTimeout(resolve, 100)),
    ]);
    releaseRead();

    expect(await replay).toMatchObject({ status: "duplicate", observationId });
    expect(await forgetting).toMatchObject({ success: true, deleted: 1 });
    expect(observations(kv)).toHaveLength(0);
    expect(searchIndex().has(observationId)).toBe(false);
  });

  it("repairs a missing index entry for an observation that survives duplicate processing", async () => {
    const kv = mockKV();
    const { capture, searchIndex } = await boot(kv);
    const body = payload("normal index repair");
    const eventId = "evc_repair_live_observation";
    const accepted = await capture(body, eventId);
    const observationId = accepted.observationId as string;
    searchIndex().remove(observationId);
    expect(await capture(body, eventId)).toMatchObject({ status: "duplicate", observationId });
    expect(observations(kv)).toHaveLength(1);
    expect(searchIndex().has(observationId)).toBe(true);
  });

  it("keeps it deleted when the event record was lost in a crash before the delete", async () => {
    const kv = mockKV();
    const { capture, forget } = await boot(kv);
    const body = payload("crash-split");
    const first = await capture(body, "evc_000000000103");
    clearEventRecords(kv);
    await forget("ses_deleted", [first.observationId as string]);
    expect(eventRecords(kv)).toEqual([
      expect.objectContaining({ state: "deleted", observationId: first.observationId, sessionId: "ses_deleted" }),
    ]);
    const replay = await capture(body, "evc_000000000103");
    expect(replay).toMatchObject({ status: "duplicate", observationId: first.observationId });
    expect(observations(kv)).toHaveLength(0);
  });

  it("drops a stranded inbox entry for a deleted observation instead of storing it again", async () => {
    const kv = mockKV();
    const { capture, forget, controller } = await boot(kv);
    const body = payload("stranded-deleted");
    const first = await capture(body, "evc_000000000104");
    const [record] = eventRecords(kv);
    clearEventRecords(kv);
    await kv.set(KV.captureInbox, record!.key as string, {
      ...record,
      eventSource: "client",
      hookType: "post_tool_use",
      status: "pending",
      attempts: 1,
      updatedAt: new Date().toISOString(),
      payload: body,
    });
    await forget("ses_deleted", [first.observationId as string]);
    await controller.sweep();
    expect(observations(kv)).toHaveLength(0);
    expect([...(kv.store.get(KV.captureInbox)?.values() ?? [])]).toHaveLength(0);
    expect((await capture(body, "evc_000000000104")).status).toBe("duplicate");
    expect(observations(kv)).toHaveLength(0);
  });

  it("still stores an observation lost in a crash when nobody deleted it", async () => {
    const kv = mockKV();
    const { capture } = await boot(kv);
    const body = payload("lost-not-deleted");
    const first = await capture(body, "evc_000000000105");
    kv.store.get(KV.observations("ses_deleted"))!.clear();
    const resent = await capture(body, "evc_000000000105");
    expect(resent).toMatchObject({ status: "accepted", state: "completed", observationId: first.observationId });
    expect(observations(kv).map((o) => o.id)).toEqual([first.observationId]);
  });

  it("keeps the deleted marker for the retention window counted from the delete", async () => {
    const kv = mockKV();
    vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
    const { capture, forget, controller } = await boot(kv);
    const body = payload("retained-marker");
    const first = await capture(body, "evc_000000000106");
    vi.useFakeTimers({ now: Date.now() + 50 * 60_000, toFake: ["Date"] });
    await forget("ses_deleted", [first.observationId as string]);
    vi.setSystemTime(Date.now() + 20 * 60_000);
    expect(await controller.prune()).toBe(0);
    expect((await capture(body, "evc_000000000106")).status).toBe("duplicate");
    expect(observations(kv)).toHaveLength(0);
  });
});
