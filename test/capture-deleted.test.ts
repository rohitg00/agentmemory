import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import type { CompressedObservation, Session } from "../src/types.js";
import type { InboxRecord } from "../src/functions/capture.js";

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

  it.each(["tool", "backfill"])("discards the %s inbox payload if a bound session is forgotten before completion", async kind => {
    const kv = mockKV();
    const { sdk, capture, forget } = await boot(kv);
    const tool = payload("private tool text");
    const { sessionId, project, cwd, timestamp } = tool;
    await kv.set(KV.sessions, sessionId, {
      id: sessionId, project, cwd, startedAt: timestamp, observationCount: 0, status: "active",
      codexNativeCapture: {
        version: 1, initializedAt: timestamp, status: "reconcile_required", indexPending: true,
        source: { sessionId, source: "cli", cwd, createdAt: timestamp, relativePath: "sessions/test.jsonl" },
      },
    });
    const live = { ...tool, hookType: "prompt_submit", data: { prompt: "private prompt text" } };
    if (kind === "backfill") expect(await capture(live, "evt_live_prompt")).toMatchObject({ status: "accepted" });
    const observe = sdk.fns.get("mem::observe")!;
    let observed: unknown;
    let deletion: unknown;
    sdk.fns.set("mem::observe", async input => {
      observed = await observe(input);
      deletion = await forget(sessionId, []);
      return observed;
    });
    const body = kind === "tool" ? tool : { ...live, data: { ...live.data, backfill: true } };
    const result = await capture(body, "evt_forget_during_completion");
    if (kind === "tool") expect(observed).toHaveProperty("observationId");
    else {
      expect(observed).toMatchObject({ deduplicated: true });
      expect(observed).not.toHaveProperty("observationId");
    }
    expect(deletion).toMatchObject({ success: true, deleted: 2 });
    expect(await kv.get(KV.captureSessionForgets, sessionId)).toHaveProperty("codexExclusion");
    expect(observations(kv)).toEqual([]);
    expect(eventRecords(kv).filter(row => row.state !== "deleted")).toEqual([]);
    expect(await kv.list(KV.captureInbox)).toEqual([]);
    expect(result).toMatchObject({ status: "duplicate", state: "completed" });
    expect(result).not.toHaveProperty("observationId");
  });

  it("uses the imported key when the computed observation ID belongs to a different row", async () => {
    const kv = mockKV();
    const { capture, searchIndex } = await boot(kv);
    const { captureKey, observationIdFor } = await import("../src/functions/capture.js");
    const firstBody = payload("original import");
    const eventId = "evc_imported_address_collision";
    const accepted = await capture(firstBody, eventId);
    const originalId = accepted.observationId as string;
    const scope = KV.observations(firstBody.sessionId);
    const original = (await kv.get<CompressedObservation>(scope, originalId))!;
    await kv.set(scope, originalId, { ...original, captureImportedAt: Date.now() });
    clearEventRecords(kv);
    const replay = { ...firstBody, timestamp: new Date(Date.parse(firstBody.timestamp) + 1000).toISOString() };
    const collisionId = observationIdFor(captureKey(firstBody.project, firstBody.sessionId, eventId), replay.timestamp, Date.now());
    const collision = { ...original, id: collisionId, captureKey: undefined, narrative: "unrelated record" };
    await kv.set(scope, collisionId, collision);
    searchIndex().remove(originalId);
    searchIndex().remove(collisionId);

    expect(await capture(replay, eventId)).toMatchObject({ status: "duplicate", observationId: originalId });
    expect(eventRecords(kv)).toHaveLength(1);
    expect(eventRecords(kv)[0]).toMatchObject({ observationId: originalId, key: original.captureKey });
    expect(await kv.get(scope, collisionId)).toEqual(collision);
    expect(observations(kv)).toHaveLength(2);
    expect(searchIndex().has(originalId)).toBe(true);
    expect(searchIndex().has(collisionId)).toBe(false);
  });

  it.each(["ordinary", "bound", "different owner"] as const)(
    "discards only a matching individual forget while pinning an imported replay (%s)",
    async kind => {
      const kv = mockKV();
      const { sdk, capture, forget, searchIndex } = await boot(kv);
      const body = payload("sensitive imported text");
      const event = "pinned-forget-event";
      const { sessionId, project } = body;
      const scope = KV.observations(sessionId);
      const { observationId } = await capture(body, event);
      const row = (await kv.get<CompressedObservation>(scope, observationId as string))!;
      await kv.set(scope, row.id, { ...row, captureImportedAt: Date.now() });
      clearEventRecords(kv);
      if (kind === "bound") {
        Object.assign(kv, { count: async (scope: string) => kv.store.get(scope)?.size ?? 0 });
        const header = await kv.get<Session>(KV.sessions, sessionId);
        await kv.set(KV.sessions, sessionId, { ...header, codexNativeCapture: { version: 1 } });
      }
      const observe = sdk.fns.get("mem::observe")!;
      sdk.fns.set("mem::observe", async input => {
        const result = await observe(input);
        if (kind === "different owner") {
          const key = row.captureKey!;
          await kv.set(KV.captureEvents(key.slice(4, 6)), key, {
            key, sessionId, project, observationId: "unrelated", state: "deleted",
          });
        } else {
          expect(await forget(sessionId, [row.id])).toMatchObject({ deleted: 1 });
        }
        return result;
      });
      const outcome = await capture({ ...body, timestamp: new Date(Date.now() + 1000).toISOString() }, event);
      if (kind === "different owner") {
        expect(outcome).toMatchObject({ status: "rejected" });
        expect(await kv.list(KV.captureInbox)).toMatchObject([{ status: "dead" }]);
        expect(eventRecords(kv)[0].observationId).toBe("unrelated");
      } else {
        expect(outcome).toMatchObject({ status: "duplicate", state: "completed" });
        expect(await kv.list(KV.captureInbox)).toEqual([]);
        expect(eventRecords(kv)).toMatchObject([{ state: "deleted", observationId: row.id }]);
        expect(observations(kv)).toEqual([]);
        expect(searchIndex().has(row.id)).toBe(false);
      }
    },
  );

  it.each(["unchanged", "forgotten", "replaced", "moved"] as const)(
    "pins an imported replay across receipt failure and expiration when the source is %s",
    async (state) => {
      vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
      const start = Date.parse("2026-11-12T00:00:00.000Z");
      vi.useFakeTimers({ now: start, toFake: ["Date"] });
      const kv = mockKV();
      const { capture, forget, searchIndex } = await boot(kv);
      const eventId = "evc_imported_expiration_retry";
      const originalBody = payload("pinned original");
      const accepted = await capture(originalBody, eventId);
      const originalId = accepted.observationId as string;
      const scope = KV.observations(originalBody.sessionId);
      const original = (await kv.get<CompressedObservation>(scope, originalId))!;
      await kv.set(scope, originalId, { ...original, captureImportedAt: start });
      clearEventRecords(kv);

      vi.setSystemTime(start + 3599_000);
      const write = kv.set;
      let failReceipt = true;
      kv.set = async <T>(scope: string, key: string, value: T) => {
        if (failReceipt && scope.startsWith("mem:capture:events:")) {
          failReceipt = false;
          throw Error("completion receipt write failed");
        }
        return write(scope, key, value);
      };
      const replay = { ...originalBody, timestamp: new Date(start + 1000).toISOString() };
      await expect(capture(replay, eventId)).rejects.toThrow("completion receipt write failed");
      expect(observations(kv).map(row => row.id)).toEqual([originalId]);

      vi.setSystemTime(start + 3601_000);
      if (state === "forgotten") {
        expect(await forget(originalBody.sessionId, [originalId])).toMatchObject({ deleted: 1 });
      } else if (state === "replaced") {
        await kv.set(scope, originalId, { ...original, captureImportedAt: Date.now(), narrative: "replacement" });
        searchIndex().remove(originalId);
      } else if (state === "moved") {
        const session = (await kv.get<Session>(KV.sessions, originalBody.sessionId))!;
        await kv.set(KV.sessions, originalBody.sessionId, { ...session, project: "another-project" });
        searchIndex().remove(originalId);
      }
      const restarted = await boot(kv);
      const retried = await restarted.sdk.trigger("mem::capture-retry", { eventId });
      if (state === "unchanged") {
        expect(retried).toMatchObject({ matched: 1, recovered: 1 });
        expect(eventRecords(kv)[0]).toMatchObject({ observationId: originalId, key: original.captureKey });
        expect(await kv.get(scope, originalId)).toEqual({ ...original, captureImportedAt: start });
        expect(searchIndex().has(originalId)).toBe(true);
      } else {
        expect(retried).toMatchObject({ matched: 1, recovered: 0 });
        if (state === "replaced" || state === "moved") {
          expect(await kv.get(KV.captureInbox, original.captureKey!)).toMatchObject({
            status: "dead", lastError: "Imported capture no longer owns its original observation",
          });
        }
        expect(eventRecords(kv).filter(row => row.state !== "deleted")).toHaveLength(0);
        expect(searchIndex().has(originalId)).toBe(false);
      }
      expect(observations(kv).map(row => row.id)).toEqual(state === "forgotten" ? [] : [originalId]);
    },
  );

  it("discards an unpinned retry when a forget wins after the early deletion check", async () => {
    const kv = mockKV();
    const { capture, sdk, forget, searchIndex } = await boot(kv);
    const eventId = "evc_unpinned_import_forget";
    const body = payload("original before address pin failure");
    const accepted = await capture(body, eventId);
    const originalId = accepted.observationId as string;
    const scope = KV.observations(body.sessionId);
    const original = (await kv.get<CompressedObservation>(scope, originalId))!;
    const key = original.captureKey!;
    const eventScope = KV.captureEvents(key.slice(4, 6));
    await kv.set(scope, originalId, { ...original, captureImportedAt: Date.now() });
    clearEventRecords(kv);

    const set = kv.set;
    let failPin = true;
    kv.set = async <T>(scope: string, id: string, value: T) => {
      if (failPin && scope === KV.captureInbox && id === key &&
          (value as { importedCaptureAt?: number }).importedCaptureAt !== undefined) {
        failPin = false;
        throw Error("inbox address write failed");
      }
      return set(scope, id, value);
    };
    const replay = { ...body, timestamp: new Date(Date.parse(body.timestamp) + 1000).toISOString() };
    await expect(capture(replay, eventId)).rejects.toThrow("inbox address write failed");
    const unpinned = await kv.get<InboxRecord>(KV.captureInbox, key);
    expect(unpinned?.observationId).not.toBe(originalId);
    expect(unpinned?.importedCaptureAt).toBeUndefined();

    const get = kv.get;
    let forgetAfterRead = true;
    let tombstone: unknown;
    kv.get = async <T>(scope: string, id: string) => {
      const value = await get<T>(scope, id);
      if (forgetAfterRead && scope === eventScope && id === key) {
        forgetAfterRead = false;
        expect(value).toBeNull();
        expect(await forget(body.sessionId, [originalId])).toMatchObject({ deleted: 1 });
        tombstone = await get(eventScope, key);
      }
      return value;
    };
    const retried = await sdk.trigger("mem::capture-retry", { eventId });
    expect(retried).toEqual({ matched: 1, recovered: 0, dead: 0, waiting: 0 });
    expect(observations(kv)).toEqual([]);
    expect(searchIndex().has(originalId)).toBe(false);
    expect(searchIndex().has(unpinned!.observationId)).toBe(false);
    expect(tombstone).toMatchObject({ state: "deleted", key, observationId: originalId });
    expect(await kv.get(eventScope, key)).toEqual(tombstone);
    expect(await kv.get(KV.captureInbox, key)).toBeNull();
  });

  it("uses the normal capture path for a delivery first accepted after the import window", async () => {
    vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
    const start = Date.parse("2026-11-12T00:00:00.000Z");
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
    const kv = mockKV();
    const { capture } = await boot(kv);
    const eventId = "evc_imported_expiration_fresh";
    const body = payload("expired import");
    const first = await capture(body, eventId);
    const originalId = first.observationId as string;
    const scope = KV.observations(body.sessionId);
    const original = (await kv.get<CompressedObservation>(scope, originalId))!;
    await kv.set(scope, originalId, { ...original, captureImportedAt: start });
    clearEventRecords(kv);

    vi.setSystemTime(start + 3601_000);
    const later = await capture({ ...body, timestamp: new Date().toISOString() }, eventId);
    expect(later).toMatchObject({ status: "accepted", state: "completed" });
    expect(later.observationId).not.toBe(originalId);
    expect(observations(kv)).toHaveLength(2);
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
