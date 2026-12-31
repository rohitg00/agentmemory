import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { reconcileTurns, type TurnCheckpoint } from "../src/cli/import-conversations.js";
import { runFileImport } from "../src/cli/import-files.js";
import { registerCaptureFunctions, type CaptureResult, type InboxRecord } from "../src/functions/capture.js";
import { captureKey, codexEvent, legacyTurnPromptId } from "../src/capture/event-id.js";
import { captureEventScope, guardedRecovery } from "../src/capture/event-record.js";
import type { CompressedObservation, HookPayload } from "../src/types.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { createHash } from "node:crypto";
import { scrubImportText } from "../src/cli/import-input.js";
import { scrubHookPrompt, stripPrivateData } from "../src/functions/privacy.js";
import { getSearchIndex } from "../src/functions/search.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { KV } from "../src/state/schema.js";
import { safeSessionId, sanitizeUtf16Deep } from "../src/utils/utf16.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

let dir: string;
// The old worker used one user message key per turn, regardless of its text.
const legacyEventId = "evc_" + createHash("sha256").update(JSON.stringify(["p", "s", "a", "user", "prompt_submit"]))
  .digest("hex").slice(0, 32);
const time = "2026-10-01T00:00:00Z";
const line = (type: string, payload: object) => JSON.stringify({ type, timestamp: time, payload }) + "\n";
const user = (turn_id: string) => line("event_msg", { type: "user_message", turn_id, message: "same question" });
const log = line("session_meta", { id: "s" }) + user("a") +
  line("event_msg", { type: "agent_message", turn_id: "a", phase: "commentary", message: "waiting" }) +
  line("event_msg", { type: "agent_message", turn_id: "a", phase: "final_answer", message: "done" });
function options() {
  return { path: join(dir, "rollout.jsonl"), session: "s", project: "p", from: time, to: "2026-10-02T00:00:00Z" };
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "turn-fixture-"));
  writeFileSync(options().path, log);
  vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "true");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it("keeps token type prompts distinct across capture, replay and reconciliation", async () => {
  const prompts = ["Use token: number", "Use token: boolean", "Use token: number"];
  writeFileSync(options().path, line("session_meta", { id: "s" }) + prompts.map(message =>
    line("event_msg", { type: "user_message", turn_id: "a", message })).join(""));
  const sdk = mockSdk({ looseTrigger: true }), kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const service = {
    withExclusionGuard: async (_event: unknown, work: () => Promise<void>) => work(),
    invoke: async (id: string, payload: unknown) => sdk.trigger(id, payload),
    save: async () => {},
  };
  for (const prompt of prompts) {
    await sdk.trigger("mem::capture", { payload: {
      sessionId: "s", project: "p", hookType: "prompt_submit", timestamp: time, data: { turn_id: "a", prompt },
    } });
  }
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  expect(await reconcileTurns({ ...options(), dryRun: false }, service)).toMatchObject({ confirmed: 2 });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it("recovers distinct follow-ups in a single turn once, with the original live event addresses", async () => {
  const follow = line("event_msg", { type: "user_message", turn_id: "a", message: "another question" });
  writeFileSync(options().path, log + follow + follow);
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const live = await sdk.trigger("mem::capture", { payload: {
    sessionId: "s", project: "p", hookType: "prompt_submit", timestamp: time,
    data: { turn_id: "a", prompt: "another question" },
  } });
  const service = {
    withExclusionGuard: async (_event: unknown, work: () => Promise<void>) => work(),
    invoke: vi.fn(async (id: string, payload: unknown) => sdk.trigger(id, payload)),
    save: vi.fn(async () => {}),
  };
  expect(live).toMatchObject({ state: "completed" });
  expect(await reconcileTurns({ ...options(), dryRun: false }, service)).toMatchObject({ candidates: 3 });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(3);
});

it.each(["s\ud800", " s\ud800 "])("guards and replays the captured UTF-16 address for %j", async session => {
  const project = "p\udc00";
  writeFileSync(options().path, line("session_meta", { id: session }) + user("t\ud800"));
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const guard = vi.fn(async (_address: unknown, run: () => Promise<void>) => run());
  const opts = { ...options(), session, project, dryRun: false };
  const service = {
    withExclusionGuard: guard,
    invoke: (id: string, payload: unknown) => sdk.trigger(id, sanitizeUtf16Deep(payload)),
    save: vi.fn(async () => {}),
  };
  expect(await reconcileTurns(opts, service)).toMatchObject({ confirmed: 1 });
  const canonical = { project: "p\ufffd", session: safeSessionId(session.trim()), turn: "t\ufffd" };
  expect(guard.mock.calls[0]?.[0]).toMatchObject({ project, session, turn: "t\ud800" });
  expect(guard.mock.calls[1]?.[0]).toMatchObject(canonical);
  expect(await reconcileTurns(opts, service)).toMatchObject({ confirmed: 1 });
  expect(await kv.listKeys(KV.observations(canonical.session))).toHaveLength(1);
});

it.each(["prompt_submit", "stop"] as const)("honors a v1 exclusion on the selected address for %s", async hookType => {
  const project = " p ", session = " s ", turn = " t ";
  const message = hookType === "prompt_submit" ? { type: "user_message" } : { type: "agent_message", phase: "final_answer" };
  const data = { turn_id: turn, prompt: "original", last_assistant_message: "original" };
  writeFileSync(options().path, line("session_meta", { id: session }) +
    line("event_msg", { ...message, turn_id: turn, message: "original" }));
  const bound = codexEvent(project, session, hookType, data)!;
  const deniedId = bound.legacyEventId ?? bound.eventId;
  const invoke = vi.fn(async (name: string, _input: unknown) => {
    if (name !== "mem::capture-drain") throw new Error("an excluded event reached capture");
    return { discarded: true };
  });
  const save = vi.fn(async () => {});
  const result = await reconcileTurns({ ...options(), project, session, dryRun: false }, {
    async withExclusionGuard(address, run) {
      if (address.project === project && address.session === session && address.turn === turn && address.eventId === deniedId) {
        return "excluded";
      }
      return run();
    }, invoke, save,
  });
  expect(result).toMatchObject({ confirmed: 0, excluded: 1 });
  expect(invoke).toHaveBeenCalledWith("mem::capture-drain", expect.objectContaining({ discard: true }));
  expect(save).toHaveBeenCalledTimes(1);
});

it("also respects an exclusion keyed by the canonical prompt ID", async () => {
  writeFileSync(options().path, line("session_meta", { id: "s" }) + user("a"));
  const id = codexEvent("p", "s", "prompt_submit", { turn_id: "a", prompt: "same question" })!.eventId;
  const invoke = vi.fn(async (name: string) => {
    if (name !== "mem::capture-drain") throw new Error("canonical exclusion bypassed");
    return { discarded: true };
  });
  const result = await reconcileTurns({ ...options(), dryRun: false }, {
    withExclusionGuard: async (address, apply) => address.eventId === id ? "excluded" as const : apply(),
    invoke, save: async () => {},
  });
  expect(result).toMatchObject({ confirmed: 0, excluded: 1 });
});

it.each(["deleted", "forgotten", "existing", "cursor"] as const)(
  "respects a padded selection's original turn during recovery: %s", async state => {
    const o = { ...options(), project: " p ", session: " s ", dryRun: false };
    writeFileSync(o.path, line("session_meta", { id: o.session }) + user("a") + user("b"));
    const sdk = mockSdk({ looseTrigger: true });
    const kv = mockKV();
    registerObserveFunction(sdk as never, kv as never, undefined, 5000);
    registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
    const first = legacyTurnPromptId(o.project, o.session, "a");
    const key = captureKey(o.project, o.session, first);
    const id = "obs_turn_" + key.slice(4);
    const service = {
      withExclusionGuard: async (_address: unknown, run: () => Promise<void>) => run(),
      invoke: (fn: string, input: unknown) => sdk.trigger(fn, input),
      save: vi.fn(async (_cursor: TurnCheckpoint) => {}),
    };
    if (state === "deleted" || state === "forgotten") {
      if (state === "deleted") {
        await kv.set(captureEventScope(key), key, { state: "deleted", sessionId: o.session, observationId: id, key });
      } else {
        await kv.set(KV.captureSessionForgotten, o.session, { sessionId: o.session, forgottenAtMs: Date.parse(time) });
      }
      await expect(reconcileTurns(o, service)).rejects.toThrow(/refused|pending/);
      expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
      expect(service.save).not.toHaveBeenCalled();
      return;
    }
    if (state === "existing") {
      await kv.set(KV.observations(o.session), id, {
        id, sessionId: o.session, captureKey: key, source: { userPrompt: "same question" },
        codexTurn: { turnId: "a", role: "user", event: "prompt_submit" },
      });
    }
    expect(await reconcileTurns(o, service)).toMatchObject({ confirmed: 2 });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(state === "existing" ? 1 : 2);
    const cursor = { ...service.save.mock.calls[0][0], eventId: first };
    expect(await reconcileTurns({ ...o, cursor }, service)).toMatchObject({ confirmed: 1 });
    await expect(reconcileTurns({ ...o, cursor: { ...cursor, prefix: "changed" } }, service)).rejects.toThrow(/changed/);
  },
);

function finalRecord(rec: InboxRecord, project: string, sessionId: string) {
  const data = { turn_id: "a", last_assistant_message: "done" };
  const { turn, eventId } = codexEvent(project, sessionId, "stop", data)!;
  const key = captureKey(project, sessionId, eventId);
  const payload = { ...rec.payload, hookType: "stop" as const, data, project, sessionId, codexTurn: turn };
  return { ...rec, hookType: payload.hookType, project, sessionId, payload, key, eventId, observationId: "obs_turn_" + key.slice(4) };
}

it.each(["live", "recover", "legacy", "pending", "deleted", "forget before write", "forget before confirmation",
  "mixed", "mixed pending", "mixed deleted", "mixed excluded", "mixed isolated", "mixed queued", "mixed late delete",
  "mixed forget", "mixed forget pending"])(
  "keeps one final answer across padded session addresses (%s)", async state => {
    const o = { ...options(), project: " p ", session: " s ", dryRun: false };
    writeFileSync(o.path, line("session_meta", { id: o.session }) +
      line("event_msg", { type: "task_complete", turn_id: "a", last_agent_message: "done" }));
    const { sdk, kv, rec } = legacyPrompt("unused");
    const final = (project: string, sessionId: string) => finalRecord(rec, project, sessionId);
    const old = final(o.project, o.session);
    const mixed = state.startsWith("mixed");
    const before = mixed ? final(o.project, "s") : old;
    const current = final("p", "s");
    if (state === "mixed isolated") {
      vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
      await kv.set(KV.sessions, "s", { id: "s", project: o.project });
    }
    const live = () => sdk.trigger("mem::capture", { payload: current.payload, eventId: current.eventId });
    const save = vi.fn(async (_cursor: TurnCheckpoint) => {});
    const service = {
      withExclusionGuard: async (_address: unknown, run: () => Promise<void>) => state === "mixed excluded" ? "excluded" as const : run(),
      invoke: async (fn: string, input: unknown) => {
        if (state.startsWith("mixed forget") && fn === "mem::capture-drain") {
          await kv.set(KV.captureSessionForgotten, o.session, { forgottenAtMs: Date.now() });
        }
        if (state === "forget before confirmation" && fn === "mem::capture-drain") {
          await kv.set(KV.captureSessionForgotten, "s", { forgottenAtMs: Date.now() });
        }
        return sdk.trigger(fn, input);
      },
      save,
    };
    if (state === "live") await live();
    if (["legacy", "forget before confirmation", "mixed", "mixed isolated", "mixed forget"].includes(state)) {
      await sdk.trigger("mem::observe", { ...before.payload, captureKey: before.key, eventId: before.eventId, observationId: before.observationId });
    }
    if (state.endsWith("pending") || state === "mixed excluded") {
      await kv.set(KV.captureRecoveryInbox, before.key, { ...before, recovery: true });
    }
    if (state === "mixed excluded") {
      expect(await reconcileTurns(o, service)).toMatchObject({ excluded: 1 });
      expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
      return;
    }
    if (state === "mixed queued") await kv.set(KV.captureCodexInbox, before.key, before);
    if (state.endsWith("deleted")) await kv.set(captureEventScope(before.key), before.key, { state: "deleted" });
    if (state === "forget before write" || state === "mixed late delete") {
      const observe = sdk.fns.get("mem::observe")!;
      sdk.fns.set("mem::observe", async (payload: unknown) => {
        if (mixed) await kv.set(captureEventScope(before.key), before.key, { state: "deleted" });
        else await kv.set(KV.captureSessionForgotten, o.session, { forgottenAtMs: Date.now() });
        return observe(payload);
      });
    }
    if (state.startsWith("mixed forget")) {
      await expect(reconcileTurns(o, service)).rejects.toThrow(/pending/);
      expect(save).not.toHaveBeenCalled();
      expect(await kv.listKeys(KV.observations("s"))).toEqual([before.observationId]);
      return;
    }
    if (state.startsWith("forget") || state.endsWith("deleted") || state === "mixed queued" || state === "mixed late delete") {
      await expect(reconcileTurns(o, service)).rejects.toThrow(/pending|refused/);
      expect(save).not.toHaveBeenCalled();
      expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
      if (state !== "forget before confirmation") expect(await kv.listKeys(KV.observations(o.session))).toEqual([]);
      return;
    }
    expect(await reconcileTurns(o, service)).toMatchObject({ confirmed: 1 });
    const cursor = { ...save.mock.calls[0][0], eventId: old.eventId };
    expect(await reconcileTurns({ ...o, cursor }, service)).toMatchObject({ confirmed: 0 });
    if (state === "recover") expect(await live()).toMatchObject({ status: "duplicate" });
    if (mixed && state !== "mixed isolated") {
      expect(await live()).toMatchObject({ status: "duplicate", observationId: before.observationId });
    }
    // The upgraded hook passes both original spellings through to the worker.
    expect(await sdk.trigger("mem::capture", { payload: old.payload, eventId: old.eventId }))
      .toMatchObject({ status: "duplicate", eventId: current.eventId });
    expect(await reconcileTurns(o, service)).toMatchObject({ confirmed: 1 });
    const legacy = state === "legacy" || state === "pending";
    expect(await kv.listKeys(KV.observations("s"))).toEqual(legacy ? [] : [mixed ? before.observationId : current.observationId]);
    expect(await kv.listKeys(KV.observations(o.session))).toEqual(legacy ? [old.observationId] : []);
    expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  },
);

it.each(["original", "session-trimmed", "current", "current without receipt", "committed retry",
  "current and ordinary original", "current and ordinary mixed", "another agent", "other canonical agent", "also queued canonical"])(
  "prefers a committed final to a pending retry (%s)", async address => {
    const o = { ...options(), project: " p ", session: " s ", dryRun: false };
    writeFileSync(o.path, line("session_meta", { id: o.session }) +
      line("event_msg", { type: "task_complete", turn_id: "a", last_agent_message: "done" }));
    const { sdk, kv, rec } = legacyPrompt("unused", true);
    const final = (project: string, sessionId: string) => finalRecord(rec, project, sessionId);
    const original = final(o.project, o.session);
    const middle = final(o.project, "s");
    const current = final("p", "s");
    const canonicalQueue = address.includes("canonical");
    const existing = address === "original" || address === "committed retry" ? original
      : address === "session-trimmed" || canonicalQueue ? middle : current;
    const parked = canonicalQueue ? current
      : existing === middle || address === "committed retry" || address === "current and ordinary original" ? original : middle;
    if (address.endsWith("agent")) {
      vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
      parked.payload.agentId = "other";
    }
    if (address === "current" || address.includes("ordinary")) {
      await sdk.trigger("mem::capture", { payload: existing.payload, eventId: existing.eventId });
    } else {
      await sdk.trigger("mem::observe", { ...existing.payload, captureKey: existing.key, eventId: existing.eventId,
        observationId: existing.observationId });
    }
    const ordinary = address.includes("ordinary") || canonicalQueue || address === "another agent";
    if (ordinary) await kv.set(KV.captureCodexInbox, parked.key, parked);
    else await kv.set(KV.captureRecoveryInbox, parked.key, { ...parked, recovery: true });
    const service = {
      withExclusionGuard: async (_address: unknown, run: () => Promise<void>) => run(),
      invoke: (fn: string, input: unknown) => sdk.trigger(fn, input),
      save: vi.fn(async () => {}),
    };
    if (address.endsWith("agent")) {
      await expect(reconcileTurns(o, service)).rejects.toThrow(/refused|pending/);
      expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([parked.key]);
      expect(service.save).not.toHaveBeenCalled();
      return;
    }
    expect(await reconcileTurns(o, service)).toMatchObject({ confirmed: 1 });
    if (ordinary) await sdk.trigger("mem::capture-retry", { key: parked.key });
    expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
    expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
    expect(await sdk.trigger("mem::capture", { payload: original.payload, eventId: original.eventId }))
      .toMatchObject({ status: "duplicate", observationId: existing.observationId });
    expect([...await kv.listKeys(KV.observations("s")), ...await kv.listKeys(KV.observations(o.session))])
      .toEqual([existing.observationId]);
  },
);

it.each([[true, false], [false, false], [true, true], [false, true]])(
  "keeps one answer with two queued addresses (original first=%j, both guarded=%j)", async (first, guarded) => {
    const o = { ...options(), project: " p ", session: " s ", dryRun: false };
    writeFileSync(o.path, line("session_meta", { id: o.session }) +
      line("event_msg", { type: "task_complete", turn_id: "a", last_agent_message: "done" }));
    const { sdk, kv, rec } = legacyPrompt("unused");
    const parked = finalRecord(rec, o.project, first ? o.session : "s");
    const regular = finalRecord(rec, o.project, first ? "s" : o.session);
    const service = {
      withExclusionGuard: async (_address: unknown, run: () => Promise<void>) => run(),
      invoke: (fn: string, input: unknown) => sdk.trigger(fn, input),
      save: vi.fn(async () => {}),
    };
    await kv.set(KV.captureRecoveryInbox, parked.key, { ...parked, recovery: true });
    const second = { ...regular, acceptedAt: new Date().toISOString() };
    if (guarded) {
      await kv.set(KV.captureRecoveryInbox, regular.key, { ...second, recovery: true });
    } else {
      await kv.set(KV.captureCodexInbox, regular.key, second);
      await expect(reconcileTurns(o, service)).rejects.toThrow(/refused/);
      expect(service.save).not.toHaveBeenCalled();
      await sdk.trigger("mem::capture-retry", { key: regular.key });
    }
    expect(await reconcileTurns(o, service)).toMatchObject({ confirmed: 1 });
    expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
    expect([...await kv.listKeys(KV.observations("s")), ...await kv.listKeys(KV.observations(o.session))])
      .toEqual([guarded ? parked.observationId : regular.observationId]);
  },
);

it.each(["ordinary", "before retry", "before observe"])(
  "does not replay a legacy final over a concurrent current answer (%s)", async when => {
    const o = { ...options(), project: " p ", session: " s ", dryRun: false };
    writeFileSync(o.path, line("session_meta", { id: o.session }) +
      line("event_msg", { type: "task_complete", turn_id: "a", last_agent_message: "done" }));
    const { sdk, kv, rec } = legacyPrompt("unused");
    const parked = finalRecord(rec, o.project, "s");
    const current = finalRecord(rec, "p", "s");
    const observe = sdk.fns.get("mem::observe")!;
    const publish = () => observe({ ...current.payload, captureKey: current.key, eventId: current.eventId,
      observationId: current.observationId });
    await kv.set(KV.captureRecoveryInbox, parked.key, { ...parked, recovery: true });
    if (when === "ordinary") await kv.set(KV.captureCodexInbox, current.key, current);
    if (when === "before observe") {
      sdk.fns.set("mem::observe", async input => {
        sdk.fns.set("mem::observe", observe);
        await publish();
        return observe(input);
      });
    }
    const service = {
      withExclusionGuard: async (_address: unknown, run: () => Promise<void>) => run(),
      invoke: async (fn: string, input: unknown) => {
        if (when === "before retry" && fn === "mem::capture-retry") await publish();
        return sdk.trigger(fn, input);
      },
      save: vi.fn(async () => {}),
    };
    await expect(reconcileTurns(o, service)).rejects.toThrow(/refused|pending/);
    expect(service.save).not.toHaveBeenCalled();
    if (when === "ordinary") await sdk.trigger("mem::capture-retry", { key: current.key });
    expect(await reconcileTurns(o, service)).toMatchObject({ confirmed: 1 });
    expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
    expect(await kv.listKeys(KV.observations("s"))).toEqual([current.observationId]);
  },
);

it("does not sweep a padded transcript recovery outside its exclusion guard", async () => {
  const o = { ...options(), project: " p ", dryRun: false };
  writeFileSync(o.path, line("session_meta", { id: o.session }) + user("a"));
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  const controller = registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  sdk.fns.set("mem::observe", vi.fn(sdk.fns.get("mem::observe")!).mockRejectedValueOnce(new Error("paused")));
  const service = {
    withExclusionGuard: async (_address: unknown, run: () => Promise<void>) => run(),
    invoke: async (fn: string, input: unknown) => {
      if (fn === "mem::capture-retry") throw new Error("interrupted");
      return sdk.trigger(fn, input);
    },
    save: vi.fn(async () => {}),
  };
  await expect(reconcileTurns(o, service)).rejects.toThrow("interrupted");
  const payload = { sessionId: "s", project: o.project, cwd: "/p", timestamp: time, hookType: "prompt_submit",
    data: { turn_id: "a", prompt: "same question" } };
  const eventId = legacyTurnPromptId(o.project, "s", "a");
  expect(await sdk.trigger("mem::capture", { payload, eventId, spooledAt: time }))
    .toMatchObject({ status: "rejected", code: "prompt_identity", retryable: true });
  await controller.sweep();
  await sdk.trigger("mem::capture-retry", { all: true });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
  expect(await reconcileTurns(o, { ...service, withExclusionGuard: async () => "excluded" as const }))
    .toMatchObject({ excluded: 1 });
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
});

it.each([false, true])("reuses verified single-prompt rows across the address change, retained=%s", async retained => {
  vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", String(retained));
  const { writeTurnText } = await import("../src/functions/observation-source.js");
  const key = captureKey("p", "s", legacyEventId);
  const id = "obs_turn_" + key.slice(4);
  const row = { id, sessionId: "s", captureKey: key, title: "earlier", narrative: "question",
    codexTurn: { turnId: "a", role: "user", event: "prompt_submit" },
    source: { userPrompt: retained ? "preview" : "same question" } };
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  if (retained) await writeTurnText(kv as never, row, "same question");
  await kv.set(KV.observations("s"), id, row);
  const replay = () => sdk.trigger("mem::capture", { payload: {
    sessionId: "s", project: "p", hookType: "prompt_submit", timestamp: time,
    data: { turn_id: "a", prompt: "same question" },
  } });
  expect(await replay()).toMatchObject({ status: "duplicate", observationId: id });
  const service = {
    withExclusionGuard: async (_address: unknown, work: () => Promise<void>) => work(),
    invoke: vi.fn(async (name: string, input: unknown) => sdk.trigger(name, input)),
    save: vi.fn(async (_cursor: TurnCheckpoint) => {}),
  };
  appendFileSync(options().path, line("event_msg", { type: "user_message", turn_id: "a", message: "follow up" }));
  const o = { ...options(), dryRun: false };
  expect(await reconcileTurns(o, service)).toMatchObject({ confirmed: 3 });
  const oldCursor = { ...service.save.mock.calls[0][0], eventId: legacyEventId };
  expect(await reconcileTurns({ ...o, cursor: oldCursor }, service)).toMatchObject({ confirmed: 2 });
  await expect(reconcileTurns({ ...o, cursor: { ...oldCursor, prefix: "changed" } }, service)).rejects.toThrow(/changed/);
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(3);
  if (retained) {
    const scope = KV.turnText("s", id);
    await kv.delete(scope, (await kv.listKeys(scope))[0]!);
    expect(await replay()).toMatchObject({ status: "rejected", retryable: true, error: "Incomplete turn text" });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(3);
  }
});

function legacyPrompt(prompt: string, retained = false) {
  vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", String(retained));
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const payload: HookPayload = { sessionId: "s", project: "p", cwd: "/", hookType: "prompt_submit",
    timestamp: time, data: { turn_id: "a", prompt } };
  const binding = codexEvent("p", "s", "prompt_submit", { turn_id: "a", prompt })!;
  const eventId = legacyEventId;
  const key = captureKey("p", "s", eventId);
  const observationId = "obs_turn_" + key.slice(4);
  const header = { key, eventId, observationId, project: "p", sessionId: "s", acceptedAt: time, attempts: 1 };
  const rec: InboxRecord = { ...header, codexTurn: true, payload: { ...payload, codexTurn: binding.turn },
    hookType: "prompt_submit", updatedAt: time, eventSource: "client", status: "retrying" };
  const publish = async () => {
    await sdk.trigger("mem::observe", { ...rec.payload, eventId, captureKey: key, observationId });
    await kv.set(captureEventScope(key), key, { ...header, completedAt: time });
  };
  const send = (text = prompt, hints?: string) => sdk.trigger("mem::capture", {
    payload: { ...payload, data: { turn_id: "a", prompt: text, ...(hints && { maskKinds: hints }) } },
  }) as Promise<CaptureResult>;
  const recover = async () => {
    writeFileSync(options().path, line("session_meta", { id: "s" }) +
      line("event_msg", { type: "user_message", turn_id: "a", message: prompt }));
    return reconcileTurns({ ...options(), dryRun: false }, {
      withExclusionGuard: async (_, work) => work(), invoke: (name, input) => sdk.trigger(name, input), save: async () => {},
    });
  };
  return { sdk, kv, rec, publish, send, recover, observationId };
}

it.each([true, false])("keeps a legacy deletion that wins between receipt lookup and observation publication (queued=%s)", async queued => {
  const { sdk, kv, publish, rec, send, observationId } = legacyPrompt("removed while waiting");
  await publish();
  const get = kv.get;
  let removed = false;
  kv.get = async <T>(scope: string, key: string) => {
    const value = await get<T>(scope, key);
    if (!removed && key === rec.key && scope === captureEventScope(rec.key)) {
      removed = true;
      await kv.set(scope, key, { state: "deleted", observationId, sessionId: "s" });
      await kv.delete(KV.observations("s"), observationId);
    }
    return value;
  };
  if (queued) {
    expect(await sdk.trigger("mem::capture", { payload: rec.payload, eventId: rec.eventId, spooledAt: time }))
      .toMatchObject({ status: "rejected", retryable: false });
  } else {
    expect(await send()).toMatchObject({ status: "duplicate" });
  }
  expect(removed).toBe(true);
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
});

async function oldMaskedPrompt(input: string, path: string) {
  const fixture = legacyPrompt(stripPrivateData(input), path === "retained");
  const { sdk, kv, rec, publish } = fixture;
  if (path === "pending" || path === "recovery") {
    const scope = path === "pending" ? KV.captureCodexInbox : KV.captureRecoveryInbox;
    await kv.set(scope, rec.key, { ...rec, ...(path === "recovery" ? { recovery: true } : {}) });
  } else {
    await publish();
  }
  const reconcile = async (message: string) => {
    writeFileSync(options().path, line("session_meta", { id: "s" }) +
      line("event_msg", { type: "user_message", turn_id: "a", message }));
    return reconcileTurns({ ...options(), dryRun: false }, {
      withExclusionGuard: async (_, work) => work(), invoke: (name, arg) => sdk.trigger(name, arg), save: async () => {},
    });
  };
  return { ...fixture, reconcile };
}

const changedPrivateSpellings = [
  { message: 'Compare "<private " where x > 1', old: 'Compare "[REDACTED]' },
  { message: 'a <private note="a>b</private>SECRET-TAIL">x</private> z', old: 'a [REDACTED]SECRET-TAIL">x</private> z' },
];
it.each(["retained", "preview", "pending", "recovery"].flatMap(path =>
  changedPrivateSpellings.map(pair => ({ ...pair, path }))))(
  "reconciles the original v1 private spelling exactly once ($path, %#)", async ({ path, message, old }) => {
    const { kv, observationId, reconcile, send } = await oldMaskedPrompt(old, path);
    for (let replay = 0; replay < 2; replay++) {
      expect(await reconcile(message)).toMatchObject({ confirmed: 1 });
      expect(await kv.listKeys(KV.observations("s"))).toEqual([observationId]);
    }
    if (path === "pending" || path === "recovery") {
      expect(JSON.stringify(await kv.list(KV.observations("s")))).not.toContain("SECRET-TAIL");
    }
    const hook = scrubHookPrompt(message);
    expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "duplicate", observationId });
    expect((await send(hook.prompt + " different")).status).toBe("accepted");
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  },
);

it.each(["preview", "retained", "pending", "recovery"])(
  "holds a live comparison replay for transcript verification (%s)", async path => {
    const prefix = 'function check() { return "';
    const message = prefix + '<private note=demo" > 5; }';
    const other = message.replace("5", "6");
    const { kv, observationId, send, reconcile } = await oldMaskedPrompt(prefix + "[REDACTED]", path);
    for (const text of [message, other]) {
      const hook = scrubHookPrompt(text);
      expect(hook.prompt).toBe(text);
      expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({
        status: "rejected", code: "ambiguous_prompt", retryable: true,
      });
    }
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(path === "pending" || path === "recovery" ? 0 : 1);
    expect(await reconcile(message)).toMatchObject({ confirmed: 1 });
    expect(await send(message)).toMatchObject({ status: "duplicate", observationId });
    expect(await send(other)).toMatchObject({ status: "accepted" });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  },
);

it("gives public follow-ups distinct event IDs across hook and receiver redaction", () => {
  const id = (prompt: string) => codexEvent("p", "s", "prompt_submit", { turn_id: "a", prompt })!.eventId;
  const first = 'Summarize "<private>The customer said "no"</private>" in the first report.';
  const second = first.replace("first", "second");
  expect(id(first)).not.toBe(id(second));
  for (const value of [first, second, 'password=return "<private a=x" > 5']) {
    expect(id(value)).toBe(id(scrubHookPrompt(value).prompt));
  }
});

it.each(["pending", "recovery"])("does not persist a larger borrowed prompt when a retry is blocked (%s)", async path => {
  const prefix = 'return "';
  const message = prefix + '<private note=demo" > 5 ' + "x".repeat(14_000);
  const { sdk, kv, rec, reconcile, observationId } = await oldMaskedPrompt(prefix + "[REDACTED]", path);
  const scope = path === "pending" ? KV.captureCodexInbox : KV.captureRecoveryInbox;
  const payloadBytes = Buffer.byteLength(JSON.stringify(rec.payload));
  await kv.set(scope, rec.key, { ...rec, payloadBytes, ...(path === "recovery" ? { recovery: true } : {}) });
  const observe = vi.fn(sdk.fns.get("mem::observe")!).mockResolvedValueOnce({ code: "session_capacity" });
  sdk.fns.set("mem::observe", observe);
  await expect(reconcile(message)).rejects.toThrow();
  expect(observe.mock.calls[0]?.[0]).toMatchObject({ data: { prompt: message } });
  const queued = await kv.get<InboxRecord>(scope, rec.key);
  expect(queued).toMatchObject({ status: "retrying", payload: rec.payload, payloadBytes });
  expect(Buffer.byteLength(JSON.stringify(queued!.payload))).toBe(payloadBytes);
  expect(await reconcile(message)).toMatchObject({ confirmed: 1 });
  expect(await kv.get(scope, rec.key)).toBeFalsy();
  expect(await kv.get(KV.observations("s"), observationId)).toMatchObject({ source: { userPrompt: expect.stringContaining("note=demo") } });
});

it.each(["preview", "retained", "pending", "recovery"])(
  "recovers comparisons separated by a saved v1 capture (%s)", async path => {
    const prefix = 'function check() { return "';
    const first = prefix + '<private note=demo" > 5; }';
    const next = first.replace("5", "6");
    const { sdk, send, kv, observationId } = await oldMaskedPrompt(prefix + "[REDACTED]", path);
    const earlier = "2026-09-30T23:59:59.900Z";
    const later = "2026-10-01T00:00:02Z";
    const o = { ...options(), from: earlier, dryRun: false };
    const prompt = (message: string, at: string) =>
      line("event_msg", { type: "user_message", turn_id: "a", message }).replace(time, at);
    writeFileSync(o.path, line("session_meta", { id: "s" }) + prompt(first, earlier) + prompt(next, later));
    const service = {
      withExclusionGuard: async (_event: unknown, work: () => Promise<void>) => work(),
      invoke: async (id: string, payload: unknown) => sdk.trigger(id, payload),
      save: async () => {},
    };
    expect(await send(next)).toMatchObject({ code: "ambiguous_prompt", retryable: true });
    for (let replay = 0; replay < 2; replay++) {
      expect(await reconcileTurns(o, service)).toMatchObject({ confirmed: 2 });
      expect(await send(first)).toMatchObject({ status: "duplicate", observationId });
      if (path === "pending" || path === "recovery") {
        expect(await kv.get(KV.observations("s"), observationId)).toMatchObject({ source: { userPrompt: first } });
      }
      const second = await send(next);
      expect(second).toMatchObject({ status: "duplicate" });
      expect(second.observationId).not.toBe(observationId);
      expect(await kv.get(KV.observations("s"), second.observationId!)).toMatchObject({ source: { userPrompt: next } });
      expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
    }
  },
);

it.each(["delayed", "literal", "hidden", "out of range", "invalid time", "skew"])(
  "holds v1 comparison pairs without a unique capture window (%s)", async scenario => {
    const prefix = 'return "';
    const old = prefix + "[REDACTED]";
    const { sdk, kv, observationId } = await oldMaskedPrompt(old, "preview");
    const earlier = "2026-09-30T23:59:00Z";
    const later = "2026-10-01T00:00:01Z";
    const first = prefix + '<private note=demo" > 5';
    const row = (message: string, at: string, ignored = false) =>
      line("event_msg", { type: "user_message", turn_id: "a", message, ignored }).replace(time, at);
    const at = scenario === "delayed" ? time : scenario === "invalid time" ? "invalid" : later;
    const other = scenario === "literal" ? old : first.replace("5", "6");
    writeFileSync(options().path, line("session_meta", { id: "s" }) +
      row(first, scenario === "skew" ? later : earlier) + row(other, at, scenario === "hidden"));
    const save = vi.fn(async (_cursor: TurnCheckpoint) => {});
    await expect(reconcileTurns({ ...options(), from: earlier, dryRun: false,
      ...(scenario === "out of range" ? { to: later } : {}),
    }, {
      withExclusionGuard: async (_, work) => work(), invoke: (name, input) => sdk.trigger(name, input), save,
    })).rejects.toThrow();
    expect(save).not.toHaveBeenCalled();
    expect(await kv.listKeys(KV.observations("s"))).toEqual([observationId]);
    expect((await kv.get<CompressedObservation>(KV.observations("s"), observationId))?.codexTurn?.verifiedPromptEventId)
      .toBeUndefined();
  },
);

it("does not use a comparison timestamp to discard a shared recovery slot", async () => {
  const { sdk, kv, rec } = await oldMaskedPrompt('return "[REDACTED]', "recovery");
  const prompt = (n: number) => line("event_msg", { type: "user_message", turn_id: "a",
    message: 'return "<private note=demo" > ' + n });
  writeFileSync(options().path, line("session_meta", { id: "s" }) +
    prompt(5) + prompt(6).replace(time, "2026-10-01T00:00:02Z"));
  const save = vi.fn(async (_cursor: TurnCheckpoint) => {});
  await expect(reconcileTurns({ ...options(), dryRun: false }, {
    withExclusionGuard: async () => "excluded", invoke: (name, input) => sdk.trigger(name, input), save,
  })).rejects.toThrow();
  expect(save).not.toHaveBeenCalled();
  expect(await kv.get(KV.captureRecoveryInbox, rec.key)).toEqual({ ...rec, recovery: true });
});

it.each([true, false])("guards competing prompts with one v1 private spelling (saved=%s)", async saved => {
  const { sdk, kv, publish, observationId } = legacyPrompt('Compare "[REDACTED]');
  if (saved) await publish();
  const messages = [1, 2].map(n => 'Compare "<private " where x > ' + n);
  writeFileSync(options().path, line("session_meta", { id: "s" }) + messages.map(message =>
    line("event_msg", { type: "user_message", turn_id: "a", message })).join(""));
  const save = vi.fn(async (_cursor: TurnCheckpoint) => {});
  const work = reconcileTurns({ ...options(), dryRun: false }, {
    withExclusionGuard: async (_, work) => work(), invoke: (name, arg) => sdk.trigger(name, arg), save,
  });
  if (saved) {
    await expect(work).rejects.toThrow();
    expect(save).not.toHaveBeenCalled();
    expect(await kv.listKeys(KV.observations("s"))).toEqual([observationId]);
  } else {
    expect(await work).toMatchObject({ confirmed: 2 });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  }
});

const ownerCases = ["existing", "retry", "existing with hook", "retry with hook", "exclude", "unrelated", "forget before retry", "forget before write", "forget before confirmation"];
it.each(ownerCases.flatMap(state => [
  { state, canonical: true, session: " s " },
  { state, canonical: false, session: " s " },
  ...(state.endsWith("with hook") ? [{ state, canonical: false, session: " s\ud800 " }] : []),
]))(
  "checks the padded v1 mask and queued recovery ($state, canonical=$canonical, $session)", async ({ state, canonical, session }) => {
    const o = { ...options(), project: " p ", session, dryRun: false };
    const message = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
    writeFileSync(o.path, line("session_meta", { id: o.session }) +
      line("event_msg", { type: "user_message", turn_id: "a", message }));
    const { sdk, kv, rec } = legacyPrompt(stripPrivateData(message));
    const trimmed = safeSessionId(session.trim());
    const send = (prompt: string) => sdk.trigger("mem::capture", {
      payload: { ...rec.payload, sessionId: trimmed, data: { turn_id: "a", prompt } },
    });
    const project = canonical ? "p" : o.project;
    const sessionId = canonical ? trimmed : safeSessionId(o.session);
    const other = canonical ? safeSessionId(o.session) : trimmed;
    const eventId = legacyTurnPromptId(project, sessionId, "a");
    const key = captureKey(project, sessionId, eventId);
    const observationId = "obs_turn_" + key.slice(4);
    const payload = { ...rec.payload, project, sessionId };
    if (state.startsWith("existing")) {
      await sdk.trigger("mem::observe", { ...payload, eventId, captureKey: key, observationId });
    } else {
      if (state === "unrelated") payload.data = { turn_id: "a", prompt: "another prompt" };
      await kv.set(KV.captureRecoveryInbox, key, { ...rec, payload, project, sessionId,
        recovery: true, key, eventId, observationId });
    }
    // A trimmed HTTP request can already be waiting when the transcript
    // identifies the original session. Retry it before the final drain.
    let contentKey: string | undefined;
    if (state.endsWith("with hook")) {
      const { prompt } = scrubHookPrompt(message);
      const id = codexEvent("p", trimmed, "prompt_submit", { turn_id: "a", prompt })!.eventId;
      contentKey = captureKey("p", trimmed, id);
      const observe = sdk.fns.get("mem::observe")!;
      sdk.fns.set("mem::observe", vi.fn().mockRejectedValueOnce(new Error("paused")));
      expect(await send(prompt)).toMatchObject({ state: "retrying" });
      sdk.fns.set("mem::observe", observe);
    }
    const excluded = state === "exclude" || state === "unrelated";
    const { registerRememberFunction } = await import("../src/functions/remember.js");
    registerRememberFunction(sdk as never, kv as never);
    const service = {
      withExclusionGuard: async (_address: unknown, run: () => Promise<void>) => excluded ? "excluded" as const : run(),
      invoke: async (fn: string, input: unknown) => {
        if ((state === "forget before retry" && fn === "mem::capture-retry") ||
            (state === "forget before confirmation" && fn === "mem::capture-drain")) {
          await sdk.trigger("mem::forget", { sessionId: other });
        }
        if (contentKey && fn === "mem::capture-drain") {
          expect(await send(scrubHookPrompt(message).prompt)).toMatchObject({ status: "duplicate", observationId });
          await sdk.trigger("mem::capture-retry", { key: contentKey });
        }
        return sdk.trigger(fn, input);
      },
      save: vi.fn(async () => {}),
    };
    if (state === "forget before write") {
      const observe = sdk.fns.get("mem::observe")!;
      sdk.fns.set("mem::observe", async (input: unknown) => {
        await kv.set(KV.captureSessionForgotten, other, { sessionId: other, forgottenAtMs: Date.now() });
        return observe(input);
      });
    }
    if (state.startsWith("forget")) {
      await expect(reconcileTurns(o, service)).rejects.toThrow(/pending|refused/);
      expect(service.save).not.toHaveBeenCalled();
      if (state !== "forget before confirmation") expect(await kv.listKeys(KV.observations(sessionId))).toEqual([]);
      return;
    }
    expect(await reconcileTurns(o, service)).toMatchObject(excluded ? { excluded: 1 } : { confirmed: 1 });
    expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
    expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual(state === "unrelated" ? [key] : []);
    expect(await kv.listKeys(KV.observations(other))).toEqual([]);
    expect(await kv.listKeys(KV.observations(sessionId))).toEqual(excluded ? [] : [observationId]);
    if (!excluded) {
      expect(await reconcileTurns(o, service)).toMatchObject({ confirmed: 1 });
      expect(await kv.listKeys(KV.observations(other))).toEqual([]);
      if (contentKey) {
        const { prompt } = scrubHookPrompt(message);
        expect(await send(prompt)).toMatchObject({ status: "duplicate", observationId });
        expect(await send("different follow-up")).toMatchObject({ status: "accepted" });
        await sdk.trigger("mem::forget", { observationIds: [observationId], sessionId });
        expect(await send(prompt)).toMatchObject({ status: "duplicate", deleted: true });
      }
    }
  },
);

const interruptions = ["before", "guard", "retry", "write", "confirmation", "none"];
it.each(interruptions.flatMap(when => [false, true].map(fast => ({ when, fast }))))(
  "checks both padded owners for an interrupted content-key recovery ($when, fast clock=$fast)", async ({ when, fast }) => {
    const now = Date.now();
    const timestamp = new Date(now + (fast ? 60000 : -60000)).toISOString();
    const acceptedAt = new Date(now - 1000).toISOString();
    const o = { ...options(), project: " p ", session: " s ", dryRun: false,
      from: new Date(now - 120000).toISOString(), to: new Date(now + 120000).toISOString() };
    writeFileSync(o.path, line("session_meta", { id: o.session }) + user("a").replace(time, timestamp));
    const { sdk, kv, rec } = legacyPrompt("same question");
    const eventId = codexEvent("p", "s", "prompt_submit", rec.payload.data as Record<string, unknown>)!.eventId;
    const key = captureKey("p", "s", eventId);
    const observationId = "obs_turn_" + key.slice(4);
    if (when !== "guard") {
      await kv.set(KV.captureRecoveryInbox, key, { ...rec, payload: { ...rec.payload, timestamp },
        acceptedAt, recovery: true, key, eventId, observationId });
    }
    const { registerRememberFunction } = await import("../src/functions/remember.js");
    registerRememberFunction(sdk as never, kv as never);
    const save = vi.fn(async () => {});
    if (when === "before") {
      await kv.set(KV.captureSessionForgotten, o.session, { sessionId: o.session, forgottenAtMs: now - 500 });
    }
    if (when === "write") {
      const observe = sdk.fns.get("mem::observe")!;
      sdk.fns.set("mem::observe", async (input: unknown) => {
        await kv.set(KV.captureSessionForgotten, o.session, { sessionId: o.session, forgottenAtMs: Date.now() });
        return observe(input);
      });
    }
    const attempt = reconcileTurns(o, {
      withExclusionGuard: async (_, run) => {
        if (when !== "guard") return run();
        // The first enqueue would happen after Forget, with no older row to consult.
        await sdk.trigger("mem::forget", { sessionId: o.session });
        const clock = vi.spyOn(Date, "now").mockReturnValue(now + 5000);
        try { return await run(); } finally { clock.mockRestore(); }
      },
      invoke: async (fn, input) => {
        if ((when === "retry" && fn === "mem::capture-retry") || (when === "confirmation" && fn === "mem::capture-drain")) {
          await sdk.trigger("mem::forget", { sessionId: o.session });
        }
        return sdk.trigger(fn, input);
      },
      save,
    });
    if (when === "none") {
      expect(await attempt).toMatchObject({ confirmed: 1 });
      expect(await kv.listKeys(KV.observations("s"))).toEqual([observationId]);
    } else {
      await expect(attempt).rejects.toThrow(/pending|refused/);
      expect(save).not.toHaveBeenCalled();
      if (when !== "confirmation") expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
    }
  },
);

const snapshotOwners = [
  { session: " s ", forget: " s " },
  { session: " s ", forget: "s" },
  { session: "s", forget: "s" },
];
it.each(snapshotOwners.flatMap(owner => ["a", "b"].map(turn => ({ ...owner, turn }))))(
  "keeps one deletion cutoff for padded follow-ups with a fast clock ($session, $forget, $turn)", async ({ session, forget, turn }) => {
    const now = Date.now();
    const timestamp = new Date(now + 60000).toISOString();
    const o = { ...options(), session, dryRun: false,
      from: new Date(now - 1000).toISOString(), to: new Date(now + 120000).toISOString() };
    const prompts = user("a") + line("event_msg", { type: "user_message", turn_id: turn, message: "second question" });
    writeFileSync(o.path, line("session_meta", { id: session }) + prompts.replaceAll(time, timestamp));
    const { sdk, kv } = legacyPrompt("same question");
    const { registerRememberFunction } = await import("../src/functions/remember.js");
    registerRememberFunction(sdk as never, kv as never);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const save = vi.fn(async (cursor: TurnCheckpoint) => {
      if (cursor.index !== 1) return;
      clock.mockReturnValue(now + 1000);
      await sdk.trigger("mem::forget", { sessionId: forget });
      clock.mockReturnValue(now + 5000);
    });
    try {
      await expect(reconcileTurns(o, {
        withExclusionGuard: async (_, work) => work(), invoke: (name, input) => sdk.trigger(name, input), save,
      })).rejects.toThrow(/pending|refused/);
      expect(save.mock.calls.map(([c]) => c.index)).toEqual([1]);
      expect(await kv.listKeys(KV.observations("s"))).toHaveLength(forget === "s" ? 0 : 1);
    } finally {
      clock.mockRestore();
    }
  },
);

it.each(["recovery", "spool", "legacy"])("rechecks an unpadded prompt when Forget wins the admission race (%s)", async path => {
  const { sdk, kv, rec } = legacyPrompt("same question");
  const { registerRememberFunction } = await import("../src/functions/remember.js");
  registerRememberFunction(sdk as never, kv as never);
  const now = Date.parse(time) + 60000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const read = kv.get;
  let armed = path !== "recovery";
  let forgotten = false;
  kv.get = async <T>(scope: string, key: string) => {
    const stale = await read<T>(scope, key);
    if (armed && scope === KV.captureSessionForgotten && key === "s") {
      armed = false;
      await sdk.trigger("mem::forget", { sessionId: "s" });
      forgotten = true;
      clock.mockReturnValue(now + 5000);
    }
    return stale;
  };
  try {
    if (path === "recovery") {
      writeFileSync(options().path, line("session_meta", { id: "s" }) + user("a") +
        line("event_msg", { type: "user_message", turn_id: "a", message: "second question" }));
      const save = vi.fn(async () => { armed = true; });
      await expect(reconcileTurns({ ...options(), dryRun: false }, {
        withExclusionGuard: async (_, work) => work(), invoke: (name, input) => sdk.trigger(name, input), save,
      })).rejects.toThrow(/pending|refused/);
      expect(save).toHaveBeenCalledTimes(1);
    } else {
      const eventId = path === "legacy" ? rec.eventId
        : codexEvent("p", "s", "prompt_submit", rec.payload.data as Record<string, unknown>)!.eventId;
      expect(await sdk.trigger("mem::capture", { payload: rec.payload, eventId, spooledAt: time }))
        .toMatchObject({ status: "rejected", retryable: false });
    }
    expect(forgotten).toBe(true);
    expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
    expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
    expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it.each(["retained", "preview"])("keeps literal follow-ups distinct after verifying a %s legacy mask", async path => {
  const input = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
  const literal = stripPrivateData(input);
  const { sdk, kv, rec, send, observationId, reconcile } = await oldMaskedPrompt(input, path);
  expect(await reconcile(input)).toMatchObject({ confirmed: 1 });
  // A legacy hook still means the original. A current, literal prompt has its own ID.
  const replay = () => sdk.trigger("mem::capture", { payload: rec.payload, eventId: rec.eventId });
  expect(await replay()).toMatchObject({ status: "duplicate", observationId });
  const other = await send(literal, "?");
  expect(other.status).toBe("accepted");
  expect(other.observationId).not.toBe(observationId);
  expect(await reconcile(literal)).toMatchObject({ confirmed: 1 });
  expect(await replay()).toMatchObject({ status: "duplicate", observationId });
  expect(await send(literal, "?")).toMatchObject({ status: "duplicate", observationId: other.observationId });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it.each([false, true])("never falls back to ordinary capture on a disabled Codex worker (deleted=%s)", async deleted => {
  const { sdk, kv, rec } = legacyPrompt("offline follow up");
  const { payload } = rec;
  const eventId = codexEvent("p", "s", "prompt_submit", payload.data as Record<string, unknown>)!.eventId;
  if (deleted) await kv.set(captureEventScope(rec.key), rec.key, { state: "deleted", observationId: rec.observationId });
  vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "false");
  expect(await sdk.trigger("mem::capture", { payload, eventId })).toMatchObject({ status: "rejected", retryable: true });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
  expect(await kv.listKeys(KV.captureInbox)).toEqual([]);
  vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "true");
  expect(await sdk.trigger("mem::capture", { payload, eventId })).toMatchObject({ status: deleted ? "duplicate" : "accepted" });
});

it.each(["pending", "recovery"])("protects a separate legacy %s prompt while forgetting a follow-up", async path => {
  const { registerRememberFunction } = await import("../src/functions/remember.js");
  const { sdk, kv, send, rec, reconcile, observationId } = await oldMaskedPrompt("survivor", path);
  registerRememberFunction(sdk as never, kv as never);
  const second = await send("forget me");
  expect(second.status).toBe("accepted");
  const deleted = await sdk.trigger("mem::forget", { sessionId: "s", observationIds: [second.observationId] });
  expect(deleted).toMatchObject({ deleted: 1 });
  expect(await kv.get(captureEventScope(rec.key), rec.key)).not.toMatchObject({ state: "deleted" });
  if (path === "recovery") expect(await reconcile("survivor")).toMatchObject({ confirmed: 1 });
  else await sdk.trigger("mem::capture-retry", { key: rec.key });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([observationId]);
  expect(await send("forget me")).toMatchObject({ status: "duplicate" });
});

it("retains a downgrade guard when an unrelated pending recovery is discarded", async () => {
  const { registerRememberFunction } = await import("../src/functions/remember.js");
  const { sdk, kv, send, rec } = await oldMaskedPrompt("excluded", "recovery");
  registerRememberFunction(sdk as never, kv as never);
  const other = await send("remove");
  expect(await sdk.trigger("mem::forget", { sessionId: "s", observationIds: [other.observationId] }))
    .toMatchObject({ deleted: 1 });
  writeFileSync(options().path, line("session_meta", { id: "s" }) +
    line("event_msg", { type: "user_message", turn_id: "a", message: "excluded" }));
  await reconcileTurns({ ...options(), dryRun: false }, {
    withExclusionGuard: async () => "excluded", invoke: (name, arg) => sdk.trigger(name, arg), save: async () => {},
  });
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  expect(await kv.get(captureEventScope(rec.key), rec.key)).toMatchObject({ legacyOnly: true, observationId: "" });
  expect(await send("remove")).toMatchObject({ status: "duplicate" });
  expect(await send("survivor")).toMatchObject({ status: "accepted" });
});

it.each(["retained", "preview", "pending", "recovery"])("binds a %s legacy prompt only once when the literal arrives first", async path => {
  const original = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
  const literal = stripPrivateData(original);
  const { kv, send, reconcile, observationId } = await oldMaskedPrompt(original, path);
  for (const prompt of [literal, original, literal, original]) expect(await reconcile(prompt)).toMatchObject({ confirmed: 1 });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  const hook = scrubHookPrompt(original);
  expect(await send(literal, "?")).toMatchObject({ status: "duplicate", observationId });
  const other = await send(hook.prompt, hook.maskKinds);
  expect(other.status).toBe("duplicate");
  expect(other.observationId).not.toBe(observationId);
});

it.each(["retained", "preview"])("admits a live masked follow-up after confirming a %s literal first", async path => {
  const original = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
  const literal = stripPrivateData(original);
  const { kv, send, reconcile, observationId } = await oldMaskedPrompt(original, path);
  expect(await reconcile(literal)).toMatchObject({ confirmed: 1 });
  const hook = scrubHookPrompt(original);
  const live = await send(hook.prompt, hook.maskKinds);
  expect(live.status).toBe("accepted");
  expect(live.observationId).not.toBe(observationId);
  expect(await send(literal, "?")).toMatchObject({ status: "duplicate", observationId });
  expect(await reconcile(original)).toMatchObject({ confirmed: 1 });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it.each([true, false])("never binds or duplicates a damaged masked source after proof=%s", async proof => {
  const input = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
  const { kv, send, observationId, reconcile, rec } = await oldMaskedPrompt(input, "retained");
  const hook = scrubHookPrompt(input);
  if (proof) {
    expect(await reconcile(input)).toMatchObject({ confirmed: 1 });
    await kv.delete(captureEventScope(rec.key), rec.key);
    expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "duplicate", observationId });
  }
  const scope = KV.turnText("s", observationId);
  await kv.delete(scope, (await kv.listKeys(scope))[0]!);
  expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "rejected", retryable: true });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([observationId]);
});

it("does not confirm transcript recovery when writing its verified binding fails", async () => {
  const input = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
  const { kv, send, rec, observationId, reconcile } = await oldMaskedPrompt(input, "preview");
  const hook = scrubHookPrompt(input);
  const set = kv.set;
  kv.set = async (scope, key, value) => {
    if (scope === KV.observations("s") && key === observationId) throw new Error("failed binding");
    return set(scope, key, value);
  };
  await expect(reconcile(input)).rejects.toThrow();
  expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ code: "ambiguous_prompt" });
  kv.set = set;
  expect(await reconcile(input)).toMatchObject({ confirmed: 1 });
  await kv.delete(captureEventScope(rec.key), rec.key);
  expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "duplicate", observationId });
});

it.each(['"', "'"])("defers an unterminated quoted legacy tail with %s until a transcript proves it", async quote => {
  const input = "read password=" + quote + "x".repeat(24) + " tail";
  const hook = scrubHookPrompt(input);
  const { kv, send, observationId, reconcile } = await oldMaskedPrompt(input, "pending");
  expect(hook.maskKinds).toBe("b" + quote);
  expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "rejected", code: "ambiguous_prompt" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(0);
  expect(await reconcile(input)).toMatchObject({ confirmed: 1 });
  expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "duplicate", observationId });
  expect(await send(hook.prompt + " visible", hook.maskKinds)).toMatchObject({ status: "accepted" });
});

it.each(['"', "'"])("keeps mask hints outside subsequent redaction passes for %s", quote => {
  const input = "inspect AKIA" + "1".repeat(16) + "password=" + quote + "read password=" +
    quote + "x".repeat(24) + " tail" + quote + " more";
  const hook = scrubHookPrompt(input);
  expect(scrubImportText(input)).toBe("inspect [REDACTED_SECRET][REDACTED_SECRET]");
  expect(hook.prompt).toBe(scrubImportText(input));
  expect(hook.maskKinds).toBe("sb");
  expect(codexEvent("p", "s", "prompt_submit", { turn_id: "a", prompt: input })?.eventId)
    .toBe(codexEvent("p", "s", "prompt_submit", { turn_id: "a", ...hook })?.eventId);
});

it.each(["retained", "preview", "pending", "recovery"])(
  "recognizes the complete legacy mask on a %s prompt without consuming changed text", async path => {
    const input = 'inspect APP_TOKEN=' + 'x'.repeat(32) + ' then password="' + 'y'.repeat(24) + ' tail" next';
    const clean = scrubHookPrompt(input);
    expect(stripPrivateData(input)).not.toBe(clean.prompt);
    const { kv, send, observationId, reconcile } = await oldMaskedPrompt(input, path);
    // Hints alone cannot prove a duplicate. The original can.
    expect(await send(clean.prompt, clean.maskKinds)).toMatchObject({ status: "rejected", code: "ambiguous_prompt" });
    expect(await reconcile(input)).toMatchObject({ confirmed: 1 });
    expect(await kv.listKeys(KV.observations("s"))).toEqual([observationId]);
    expect(await send(clean.prompt, clean.maskKinds)).toMatchObject({ status: "duplicate", observationId });
    expect(await kv.listKeys(KV.observations("s"))).toEqual([observationId]);
    expect(await send(clean.prompt + " action", clean.maskKinds)).toMatchObject({ status: "accepted" });
  },
);

it.each(["retained", "preview", "pending", "recovery"])(
  "never confirms a different visible suffix from a %s mask hint", async path => {
    const old = "inspect sk-" + "x".repeat(25) + "!IMPORTANT next";
    const next = "inspect password=" + "y".repeat(24) + "!tail next";
    const { kv, rec, send, observationId, reconcile } = await oldMaskedPrompt(old, path);
    const hook = scrubHookPrompt(next);
    expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "rejected", code: "ambiguous_prompt" });
    expect(await reconcile(next)).toMatchObject({ confirmed: 1 });
    const rows = await kv.list<CompressedObservation>(KV.observations("s"));
    expect(rows.filter(row => row.id !== observationId)).toHaveLength(1);
    if (path === "recovery") expect(await kv.get(KV.captureRecoveryInbox, rec.key)).toBeTruthy();
  },
);

it("defers a quoted legacy mask with a clipped tail while admitting another visible suffix", async () => {
  const intro = "long ".repeat(190) + "\n";
  const raw = intro + 'password="' + "x".repeat(24) + ' tail" next words';
  const { send } = await clippedBeforeUpgrade(stripPrivateData(raw), intro + '[REDACTED_SECRET] tail" next');
  const replay = scrubHookPrompt(raw);
  expect(await send(replay.prompt, replay.maskKinds)).toMatchObject({ status: "rejected", retryable: true });
  expect(await send(replay.prompt.replace("next", "other"), replay.maskKinds)).toMatchObject({ status: "accepted" });
});

it.each(["TEAM_AUTHORIZATION: ", "DEMO_CREDENTIAL: ", "T-API-Key ", "T-API-Key : ", "T-TOKEN\t"])(
  "defers a preview cut at whitespace inside a credential field %j", async prefix => {
    const head = "long ".repeat(190) + "\n";
    const raw = head + prefix + (prefix.includes(":") ? "" : "=") + "example next";
    const { send, kv } = await clippedBeforeUpgrade(raw, head + prefix);
    const hook = scrubHookPrompt(raw);
    expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "rejected", retryable: true });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
  },
);

it("keeps a visible word separator when ruling out a clipped replay", async () => {
  const intro = "long ".repeat(190);
  const { send } = await clippedBeforeUpgrade(intro + "do this next", intro + "do ");
  expect(await send(intro + "do")).toMatchObject({ status: "rejected", retryable: true });
  expect(await send(intro + "done")).toMatchObject({ status: "accepted" });
});

it("a damaged legacy prompt blocks only its own replay", async () => {
  const { kv, publish, send, observationId } = legacyPrompt("first message", true);
  await publish();
  const receipt = await send("already captured");
  const scope = KV.turnText("s", observationId);
  await kv.delete(scope, (await kv.listKeys(scope))[0]!);
  expect(await send()).toMatchObject({ status: "rejected", retryable: true });
  expect.soft(await send("already captured")).toMatchObject({ status: "duplicate", observationId: receipt.observationId });
  expect.soft(await send("another follow-up")).toMatchObject({ status: "accepted", state: "completed" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(3);
});

it("matches clipped legacy prompts without swallowing another prompt with the same long prefix", async () => {
  const prefix = "한글🙂".repeat(2500);
  const { kv, publish, send, observationId, recover } = legacyPrompt(prefix + "A");
  await publish();
  const row = await kv.get<CompressedObservation>(KV.observations("s"), observationId);
  expect(row?.turnText).toBeUndefined();
  expect(row?.source?.truncated).toBe(true);
  expect(await send()).toMatchObject({ status: "duplicate", observationId });
  expect(await recover()).toMatchObject({ confirmed: 1 });
  expect(await send(prefix + "B")).toMatchObject({ status: "accepted", state: "completed" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it("recognizes a clipped replay after its receipt and live ledger expire", async () => {
  const text = "same sentence. ".repeat(2000) + "end";
  const { kv, publish, send, observationId, rec } = legacyPrompt(text);
  await publish();
  await kv.delete(captureEventScope(rec.key), rec.key);
  for (const key of await kv.listKeys(KV.capturePrompts)) await kv.delete(KV.capturePrompts, key);
  expect(await send()).toMatchObject({ status: "duplicate", observationId });
  expect(await send(text + " more")).toMatchObject({ status: "accepted" });
});

it("keeps equal-length changes beyond the saved preview after the ledger expires", async () => {
  const prefix = "word ".repeat(6000);
  const { kv, publish, send, observationId, rec } = legacyPrompt(prefix + "one");
  await publish();
  await kv.delete(captureEventScope(rec.key), rec.key);
  for (const key of await kv.listKeys(KV.capturePrompts)) await kv.delete(KV.capturePrompts, key);
  expect(await send(prefix + "two")).toMatchObject({ status: "accepted", state: "completed" });
  expect(await send()).toMatchObject({ status: "duplicate", observationId });
  expect(await send(prefix + "two")).toMatchObject({ status: "duplicate" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it.each(["\t", "  "])("preserves indentation changes beyond a clipped prompt, indentation=%j", async indent => {
  const prefix = "text ".repeat(6000);
  const { kv, publish, send, observationId } = legacyPrompt(prefix + "\n code()");
  await publish();
  expect(await send(prefix + "\n" + indent + "code()")).toMatchObject({ status: "accepted" });
  expect(await send(prefix + "\r\n code()")).toMatchObject({ status: "duplicate", observationId });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it.each([true, false])("keeps canonical replays retryable when retained pages are damaged, upgraded=%s", async upgraded => {
  const { kv, publish, send, observationId } = legacyPrompt("café\r\n    next", true);
  await publish();
  if (!upgraded) {
    const row = (await kv.get<CompressedObservation>(KV.observations("s"), observationId))!;
    await kv.set(KV.observations("s"), observationId, {
      ...row, codexTurn: { turnId: "a", role: "user", event: "prompt_submit" },
    });
  }
  const scope = KV.turnText("s", observationId);
  await kv.delete(scope, (await kv.listKeys(scope))[0]!);
  expect(await send("cafe\u0301\n    next")).toMatchObject({ status: "rejected", retryable: true });
  expect(await send("unrelated")).toMatchObject({ status: "accepted" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it("does not guess the identity of an old clipped prompt from its prefix, size or whitespace ledger", async () => {
  const prefix = "word ".repeat(6000);
  const { kv, publish, send, observationId } = legacyPrompt(prefix + " x");
  await publish();
  const row = (await kv.get<CompressedObservation>(KV.observations("s"), observationId))!;
  expect(row.source?.truncated).toBe(true);
  await kv.set(KV.observations("s"), observationId, {
    ...row, codexTurn: { turnId: "a", role: "user", event: "prompt_submit" },
  });
  expect(await send(prefix + "\tx")).toMatchObject({
    status: "rejected", retryable: true, error: "Cannot verify clipped legacy prompt",
  });
  for (const key of await kv.listKeys(KV.capturePrompts)) await kv.delete(KV.capturePrompts, key);
  expect(await send(prefix + " y")).toMatchObject({ status: "rejected", retryable: true });
  expect(await send("unrelated")).toMatchObject({ status: "accepted" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

async function clippedBeforeUpgrade(message: string, visible: string) {
  const fixture = legacyPrompt(message);
  const { kv, publish, observationId } = fixture;
  await publish();
  const row = (await kv.get<CompressedObservation>(KV.observations("s"), observationId))!;
  const { normalizeObservationSource } = await import("../src/functions/observation-source.js");
  const size = Buffer.byteLength(JSON.stringify({ ...row.source, userPrompt: visible, truncated: true }));
  const source = normalizeObservationSource(row.source, size);
  expect(source).toMatchObject({ truncated: true, userPrompt: visible });
  await kv.set(KV.observations("s"), observationId, {
    ...row, source, codexTurn: { turnId: "a", role: "user", event: "prompt_submit" },
  });
  return fixture;
}

it("holds a comparison replay clipped inside the old private mask", async () => {
  const prefix = "context ".repeat(200) + 'return "';
  const { kv, send } = await clippedBeforeUpgrade(prefix + "[REDACTED]", prefix + "[REDA");
  const message = prefix + '<private note=demo" > 5';
  expect(await send(message)).toMatchObject({ status: "rejected", retryable: true });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
  expect(await send("other " + message)).toMatchObject({ status: "accepted" });
});

it.each(['"', "'"])("keeps a clipped quoted escape after an inner mask retryable (%s)", async quote => {
  const prefix = "context ".repeat(200);
  const input = prefix + "password=" + quote + "a API_KEY=" + "x".repeat(24) + "!tail\\" + quote + "more" + quote + " end";
  const old = stripPrivateData(input);
  const { kv, send } = await clippedBeforeUpgrade(old, old.slice(0, old.indexOf("\\") + 1));
  const hook = scrubHookPrompt(input);
  expect(hook).toEqual({ prompt: prefix + "[REDACTED_SECRET] end", maskKinds: "b" });
  expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "rejected", retryable: true });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
  expect(await send("other " + hook.prompt, hook.maskKinds)).toMatchObject({ status: "accepted" });
});

it.each(["pass", "password=", "[REDACT"])("defers a legacy replay clipped during redaction at %s", async cut => {
  const prefix = "please check\r\n";
  const secret = cut.startsWith("[") ? "<private>test</private>" : "password=canary";
  const { kv, send, recover } = await clippedBeforeUpgrade(prefix + secret + "\nmore", prefix + cut);
  expect(await send()).toMatchObject({ status: "rejected", retryable: true });
  await expect(recover()).rejects.toThrow("Codex capture refused");
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
});

it.each([
  ["cafe\u0301 and more", "cafe", "café and more"],
  ["\u1112\u1161\u11ab글", "\u1112\u1161", "한글"],
])("defers a normalized replay cut within a combining character in %s", async (message, visible, replay) => {
  const { kv, send } = await clippedBeforeUpgrade(message, visible);
  expect(await send(replay)).toMatchObject({ status: "rejected", retryable: true });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
});

it.each(["sk-" + "x".repeat(20), "password=canary"])("keeps a stable prompt identity across adjacent fields %s", async tail => {
  const text = "inspect AKIA" + "1".repeat(16) + tail;
  const clean = scrubImportText(text);
  expect(clean).toBe("inspect [REDACTED_SECRET][REDACTED_SECRET]");
  expect(scrubImportText(clean)).toBe(clean);
  expect(scrubImportText(stripPrivateData(text))).toBe(clean);
  const { send, recover, kv } = legacyPrompt(text);
  const original = await send();
  expect(await send(clean)).toMatchObject({ status: "duplicate", observationId: original.observationId });
  expect(await recover()).toMatchObject({ confirmed: 1 });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
});

it.each([[false, false], [true, false], [false, true], [true, true]])(
  "rechecks a legacy match after transcript confirmation (retained=%s, expired=%s)", async (retained, expired) => {
    const original = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
    const literal = stripPrivateData(original);
    const { sdk, kv, publish, rec, send, observationId } = legacyPrompt(literal, retained);
    await publish();
    if (expired) await kv.delete(captureEventScope(rec.key), rec.key);
    const { prompt, maskKinds } = scrubHookPrompt(original);
    const id = (text: string) => codexEvent("p", "s", "prompt_submit", { turn_id: "a", prompt: text })!.eventId;
    const key = captureKey("p", "s", id(prompt));
    const read = kv.get;
    let confirmed = false;
    kv.get = async <T>(scope: string, k: string) => {
      const row = await read<T>(scope, k);
      if (!confirmed && scope === KV.observations("s") && k === observationId) {
        confirmed = true;
        // The guarded transcript writer commits between lookup and acknowledgment.
        await guardedRecovery.run(key, () => sdk.trigger("mem::capture-drain", {
          key, priorPrompt: { project: "p", sessionId: "s", key: rec.key, prompt },
        }), undefined, undefined, () => id(literal));
      }
      return row;
    };
    const first = await send(literal, "?");
    kv.get = read;
    expect(confirmed).toBe(true);
    expect(await kv.get(KV.observations("s"), observationId)).toMatchObject({
      codexTurn: { verifiedPromptEventId: id(prompt) },
    });
    expect(first).toMatchObject({ status: "rejected", code: "ambiguous_prompt", retryable: true });
    expect(await send(prompt, maskKinds)).toMatchObject({ status: "duplicate", observationId });
    const fresh = await send(literal, "?");
    expect(fresh.status).toBe("accepted");
    expect(fresh.observationId).not.toBe(observationId);
    expect(await send(literal, "?")).toMatchObject({ status: "duplicate", observationId: fresh.observationId });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  },
);

it.each(["preview", "verified", "pending", "recovery"])("matches a queued prompt to the transcript before retry (%s)", async state => {
  const input = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
  const { sdk, kv, rec, send, observationId, reconcile } = await oldMaskedPrompt(input, state);
  const { prompt } = scrubHookPrompt(input);
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn().mockRejectedValueOnce(new Error("paused")));
  expect(await send(prompt)).toMatchObject({ state: "retrying" });
  sdk.fns.set("mem::observe", observe);
  const id = (text: string) => codexEvent("p", "s", "prompt_submit", { turn_id: "a", prompt: text })!.eventId;
  const key = captureKey("p", "s", id(prompt));
  if (state === "verified") {
    await guardedRecovery.run(key, () => sdk.trigger("mem::capture-drain", {
      key, priorPrompt: { project: "p", sessionId: "s", key: rec.key, prompt },
    }), undefined, undefined, () => id(stripPrivateData(input)));
  }
  // A second drainer can run after the v1 write, before final confirmation.
  const drain = sdk.fns.get("mem::capture-drain")!;
  sdk.fns.set("mem::capture-drain", async (data: unknown) => {
    if (state === "pending" || state === "recovery") await sdk.trigger("mem::capture-retry", { key });
    return drain(data);
  });
  expect(await reconcile(input)).toMatchObject({ confirmed: 1 });
  await sdk.trigger("mem::capture-retry", { key: rec.key });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([observationId]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect(await kv.get(captureEventScope(key), key)).toBeNull();
  expect(await send(prompt)).toMatchObject({ status: "duplicate", observationId });
});

it.each([false, true].flatMap(retained => ["fresh", "retry", "deleted"].map(path => ({ retained, path }))))(
  "sees a legacy confirmation between admission and observe ($path, retained=$retained)", async ({ retained, path }) => {
    const input = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
    const literal = stripPrivateData(input);
    const { sdk, kv, publish, rec, send, observationId } = legacyPrompt(literal, retained);
    await publish();
    const { prompt } = scrubHookPrompt(input);
    const id = (text: string) => codexEvent("p", "s", "prompt_submit", { turn_id: "a", prompt: text })!.eventId;
    const key = captureKey("p", "s", id(prompt));
    const observe = sdk.fns.get("mem::observe")!;
    if (path === "retry") {
      sdk.fns.set("mem::observe", vi.fn().mockRejectedValueOnce(new Error("paused")));
      expect(await send(prompt)).toMatchObject({ state: "retrying" });
    }
    let confirmed = false;
    sdk.fns.set("mem::observe", async (payload: unknown) => {
      const result = await guardedRecovery.run(key, () => sdk.trigger("mem::capture-drain", {
        key, priorPrompt: { project: "p", sessionId: "s", key: rec.key, prompt },
      }), undefined, undefined, () => id(literal));
      confirmed = (result as { observationId?: string })?.observationId === observationId;
      if (path === "deleted") {
        await kv.set(captureEventScope(rec.key), rec.key, { state: "deleted", observationId });
        await kv.delete(KV.observations("s"), observationId);
      }
      return observe(payload);
    });
    const result = path === "retry" ? await sdk.trigger("mem::capture-retry", { key }) : await send(prompt);
    sdk.fns.set("mem::observe", observe);
    expect(confirmed).toBe(true);
    expect(await kv.listKeys(KV.observations("s"))).toEqual(path === "deleted" ? [] : [observationId]);
    expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
    if (path === "deleted") return;
    if (path === "fresh") expect(result).toMatchObject({ status: "duplicate", observationId });
    expect(await kv.get(captureEventScope(key), key)).toBeNull();
    expect(await send(prompt)).toMatchObject({ status: "duplicate", observationId });
    expect(await send(literal, "?")).toMatchObject({ status: "accepted" });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  },
);

it.each(["legacy", "retained", "current", "marked"])("does not revive a forgotten %s observation while waiting to repair its index", async path => {
  const { kv, publish, send, rec } = legacyPrompt("racing deletion", path === "retained");
  if (path !== "current") await publish();
  const id = path === "current" ? (await send()).observationId! : rec.observationId;
  const scope = KV.observations("s");
  const { captureKey: key } = (await kv.get<CompressedObservation>(scope, id))!;
  const get = kv.get;
  let observed!: () => void;
  const ready = new Promise<void>(resolve => { observed = resolve; });
  kv.get = async <T>(s: string, k: string) => {
    const value = await get<T>(s, k);
    if (s === scope && k === id) observed();
    return value;
  };
  let replay!: Promise<CaptureResult>;
  await withKeyedLock("obs:s", async () => {
    replay = send();
    await ready;
    await kv.set(captureEventScope(key!), key!, { state: "deleted", observationId: id, sessionId: "s" });
    if (path !== "marked") await kv.delete(scope, id);
    getSearchIndex().remove(id);
  });
  expect(await replay).toMatchObject({ status: "duplicate", observationId: id });
  expect(getSearchIndex().has(id)).toBe(false);
});

it.each([
  ["password=canary words", "pass"],
  ["DEMO_PASSWORD=canary", "DEMO_PASSWORD="],
  ["Bearer abcdefghi", "Bearer abc"],
  ["password=" + "x".repeat(25) + "!tail next", "[REDACTED_SECRET]!tail n"],
  ["password=" + "x".repeat(30) + "!tail next, auth: q", "[REDACTED_SECRET]!tail next, aut"],
  ["password=" + "x".repeat(30) + "!tail next, token=" + "y".repeat(30), "[REDACTED_SECRET]!tail next, [RED"],
])("defers pre-scrubbed hook replays at a clipped %s field", async (field, cut) => {
  const input = "check\r\n" + field + " end";
  const { send, kv } = await clippedBeforeUpgrade(input, "check\r\n" + cut);
  expect(await send(scrubImportText(input))).toMatchObject({ status: "rejected", retryable: true });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
  expect(await send("other [REDACTED_SECRET]")).toMatchObject({ status: "accepted" });
});

it("defers a masked token union clipped at a complete type name without accepting a duplicate", async () => {
  for (const type of ["number", "boolean", "string[]"]) {
    const lead = "earlier context ".repeat(200);
    const prefix = lead + "fixture token: " + type;
    const message = prefix + "|string next";
    const hook = scrubHookPrompt(message);
    expect(hook.prompt).toBe(lead + "fixture [REDACTED_SECRET] next");
    const { kv, send, recover } = await clippedBeforeUpgrade(message, prefix);
    for (const hints of [hook.maskKinds, undefined]) {
      expect(await send(hook.prompt, hints)).toMatchObject({ status: "rejected", retryable: true });
    }
    await expect(recover()).rejects.toThrow("Codex capture refused");
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
    expect(await send("other " + hook.prompt, hook.maskKinds)).toMatchObject({ status: "accepted" });
    const separate = await clippedBeforeUpgrade(prefix + " next", prefix + " ");
    expect(await separate.send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "accepted" });
  }
});

it.each(['"', "'", "~"])("admits a different masked value after a clipped annotation with a %s hint", async hint => {
  const lead = "earlier context ".repeat(200);
  const visible = lead + "fixture token: number";
  const { kv, send } = await clippedBeforeUpgrade(visible + "|string next", visible);
  const quote = hint === "~" ? "" : hint;
  const hook = scrubHookPrompt(lead + "fixture password=" + quote + "x".repeat(24) + "!tail" + quote + " next");
  expect(hook.maskKinds).toBe("b" + hint);
  expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "accepted" });
  expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "duplicate" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  for (const cut of ["pass", "token:"]) {
    const label = lead + "fixture " + cut;
    const previous = await clippedBeforeUpgrade(label + " more", label);
    expect(await previous.send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "accepted" });
  }
  const raw = lead + "fixture [REDACTED_SECRET]!tail next";
  const masked = await clippedBeforeUpgrade(raw, lead + "fixture [RED");
  expect(await masked.send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "rejected", retryable: true });
});

it("keeps the replay guard for adjacent masks after a clipped annotation", async () => {
  const visible = "earlier context ".repeat(200) + "token: number";
  const input = visible + "|string password=short";
  const { kv, send } = await clippedBeforeUpgrade(input, visible);
  const hook = scrubHookPrompt(input);
  expect(hook.maskKinds).toBe("bb");
  expect(await send(hook.prompt, hook.maskKinds)).toMatchObject({ status: "rejected", retryable: true });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
  // A v1 mask can start inside the unquoted value. The visible prefix
  // still identifies a possible replay even when the inner value is quoted.
  for (const quote of ["", '"', "'"]) {
    const nested = visible + "|password=" + quote + "x".repeat(24) + "!tail" + quote;
    const stored = stripPrivateData(nested);
    expect(stored.startsWith(visible + "|[REDACTED_SECRET]")).toBe(true);
    const previous = await clippedBeforeUpgrade(stored, visible);
    const current = scrubHookPrompt(nested);
    expect(current.maskKinds).toBe("b");
    expect(await previous.send(current.prompt, current.maskKinds)).toMatchObject({ status: "rejected", retryable: true });
    expect(await previous.kv.listKeys(KV.observations("s"))).toHaveLength(1);
  }
});

it.each(["actual", "unrelated", "README", "notes.txt", "authored", "next-step"])(
  "accepts a pre-scrubbed follow-up that replaces the ordinary last word %s", async word => {
    const prefix = "look here ";
    const { send, kv } = await clippedBeforeUpgrade(prefix + word + " after", prefix + word);
    const next = scrubImportText(prefix + "password=canary now");
    expect(await send(next)).toMatchObject({ status: "accepted" });
    expect(await send(next)).toMatchObject({ status: "duplicate" });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  },
);

it.each(["demo", "HOST-", "host_pw", "demo_pass", "API-KE", "secret", "Basi", "autho"])(
  "defers an exact masked replay with a clipped credential label %s", async cut => {
    const labels: Record<string, string> = {
      demo: "demo_password=value", "HOST-": "HOST-token=value", host_pw: "host_pw_credential=example",
      demo_pass: "demo_passwd=example", "API-KE": "API-KEY=example", secret: "secret=example",
      Basi: "Basic xxxxxxxx", autho: "authorization: token",
    };
    const text = "look " + labels[cut] + " now";
    const { send, recover, kv } = await clippedBeforeUpgrade(text, "look " + cut);
    expect(await send(scrubImportText(text))).toMatchObject({ status: "rejected", retryable: true });
    await expect(recover()).rejects.toThrow("Codex capture refused");
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
  },
);

it("distinguishes a qualified credential cut from an ordinary word on long masked hook replays", async () => {
  const intro = "long ".repeat(190) + "\n";
  const raw = intro + "team_password=example after";
  const { send, kv } = await clippedBeforeUpgrade(raw, intro + "tea");
  const replay = scrubHookPrompt(raw);
  expect(replay).toEqual({ prompt: scrubImportText(raw), maskKinds: "q" });
  expect(JSON.stringify(replay)).not.toMatch(/team|example|\\u0000/);
  expect(await send(replay.prompt, replay.maskKinds)).toMatchObject({ status: "rejected", retryable: true });
  const other = scrubHookPrompt(intro + "password=canary after team_token=other");
  expect(other.maskKinds).toBe("bq");
  expect(await send(other.prompt, other.maskKinds)).toMatchObject({ status: "accepted" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it.each(["API_KEY", "api-key", "APIKEY", "authorization", "password", "token", "credential"])(
  "defers a masked replay at every suffix cut of a qualified %s label", async label => {
    const intro = "long ".repeat(190) + "\n";
    for (const width of [59, 64]) {
      const prefix = intro + "T".repeat(width) + "_";
      const message = prefix + label + "=example after";
      const hook = scrubHookPrompt(message);
      expect(hook).toEqual({ prompt: intro + "[REDACTED_SECRET] after", maskKinds: "q" });
      for (let end = 0; end <= label.length + 1; end++) {
        const { send, kv } = await clippedBeforeUpgrade(message, prefix + (label + "=").slice(0, end));
        expect(await send(hook.prompt, hook.maskKinds), `${width}+${end}`)
          .toMatchObject({ status: "rejected", retryable: true });
        expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
      }
    }
  },
);

it.each([
  ["", "APP_API_KEY", "password=canary"],
  ["[REDACTED_SECRET] and ", "APP_API_KEY", "password=canary"],
  ["", "APP_API_KEY", "password=canary then [REDACTED_SECRET]"],
  ["", "APP_API_KEY", "Bearer abcdefghi then [REDACTED_SECRET]"],
  ["", "APP_API_KEY", "password=[REDACTED_SECRET]"],
  ["", "APP_API_KEY=", "password=canary then TEAM_SECRET=other"],
  ["token=one then ", "DEMO_PASSWORD", "auth=canary"],
  ["ORG_TOKEN=one then ", "DEMO_TOKEN", "API_KEY=canary"],
  ["", "TEAM_AUTHORIZATION", "Bearer abcdefghi"],
] as const)("accepts an unqualified mask after an unrelated clipped label %s%s", async (lead, cut, next) => {
  const intro = "long ".repeat(190) + "\n" + lead;
  const before = intro + cut.replace(/=$/, "") + "=previous and more";
  const { kv, send } = await clippedBeforeUpgrade(before, intro + cut);
  const replay = scrubHookPrompt(before);
  expect(await send(replay.prompt, replay.maskKinds)).toMatchObject({ status: "rejected", retryable: true });
  const follow = scrubHookPrompt(intro + next + " different");
  expect(await send(follow.prompt, follow.maskKinds)).toMatchObject({ status: "accepted" });
  expect(await send(follow.prompt, follow.maskKinds)).toMatchObject({ status: "duplicate" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it.each([
  ["APP_API_KEY", "sk-" + "x".repeat(25)],
  ["password=", "npm_" + "X".repeat(36)],
  ["TEAM_TOKEN:", "ghp_" + "z".repeat(36)],
  ["secret", "-----BEGIN PRIVATE KEY-----example-----END PRIVATE KEY-----"],
  ["Basic ", "xoxb-example"],
])("distinguishes a standalone secret from a clipped field at %s", async (cut, token) => {
  const prefix = "long ".repeat(190) + "[REDACTED_SECRET] then ";
  const { send, kv } = await clippedBeforeUpgrade(prefix + cut + "old example", prefix + cut);
  const follow = scrubHookPrompt(prefix + token + " different");
  expect(follow.prompt).toBe(prefix + "[REDACTED_SECRET] different");
  expect(await send(follow.prompt, follow.maskKinds)).toMatchObject({ status: "accepted" });
  expect(await send(follow.prompt, follow.maskKinds)).toMatchObject({ status: "duplicate" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it.each(["[", "[REDACTED_SEC", "[REDACTED_SECRET]", "[REDACTED_SECRET] plus"])(
  "preserves a legacy qualifier retained before a partial mask %s", async suffix => {
    const intro = "long ".repeat(190) + "\n";
    const original = intro + "APP_TOKEN=" + "x".repeat(32) + " plus more";
    const { send, recover, kv } = await clippedBeforeUpgrade(original, intro + "APP_" + suffix);
    const replay = scrubHookPrompt(original);
    expect(await send(replay.prompt, replay.maskKinds)).toMatchObject({ status: "rejected", retryable: true });
    await expect(recover()).rejects.toThrow("Codex capture refused");
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
  },
);

it.each(["APP_[", "APP_[REDACTED_SECRET] same", "token=", "[REDACTED_SECRET]!"])(
  "keeps literal placeholders distinct from clipped legacy text %s", async cut => {
    const intro = "long ".repeat(190) + "\n";
    const { send, kv } = await clippedBeforeUpgrade(intro + cut + " original", intro + cut);
    const next = scrubHookPrompt(intro + "[REDACTED_SECRET] same context");
    expect(await send(next.prompt, next.maskKinds)).toMatchObject({ status: "accepted" });
    expect(await send(next.prompt, next.maskKinds)).toMatchObject({ status: "duplicate" });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  },
);

it("reconciles a literal placeholder after a clipped legacy qualifier", async () => {
  const intro = "long ".repeat(190) + "\n";
  const { sdk, kv } = await clippedBeforeUpgrade(intro + "APP_TOKEN=" + "x".repeat(32) + " first part",
    intro + "APP_[REDACTED_SECRET] first");
  writeFileSync(options().path, line("session_meta", { id: "s" }) +
    line("event_msg", { type: "user_message", turn_id: "a", message: intro + "[REDACTED_SECRET] first part" }));
  const invoke = vi.fn(async (name: string, payload: unknown) => sdk.trigger(name, payload));
  const result = await reconcileTurns({ ...options(), dryRun: false }, {
    withExclusionGuard: async (_, work) => work(), invoke, save: async () => {},
  });
  expect(result.confirmed).toBe(1);
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it("still compares content after a partially masked qualified field", async () => {
  const intro = "long ".repeat(190) + "\n";
  const field = intro + "APP_TOKEN=" + "x".repeat(32);
  const { send } = await clippedBeforeUpgrade(field + " first part", intro + "APP_[REDACTED_SECRET] first");
  const next = scrubHookPrompt(field + " next part");
  expect(await send(next.prompt, next.maskKinds)).toMatchObject({ status: "accepted" });
});

it("distinguishes a bare field ending at its delimiter from a new qualified one", async () => {
  const intro = "long ".repeat(190) + "\n";
  const { send, kv } = await clippedBeforeUpgrade(intro + "password=old and more", intro + "password=");
  const next = scrubHookPrompt(intro + "APP_API_KEY=canary different");
  expect(await send(next.prompt, next.maskKinds)).toMatchObject({ status: "accepted" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it("keeps the positions of qualified fields after a literal mask", async () => {
  const intro = "long ".repeat(190) + "[REDACTED_SECRET] then ";
  const raw = intro + "team_token=example";
  const { send, kv } = await clippedBeforeUpgrade(raw, intro + "tea");
  const replay = scrubHookPrompt(raw);
  expect(replay.maskKinds).toBe("?q");
  expect(await send(replay.prompt, replay.maskKinds)).toMatchObject({ status: "rejected", retryable: true });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
});

it("reconciles a different unqualified field after a clipped qualified label", async () => {
  const intro = "long ".repeat(190) + "\n";
  const { sdk, kv } = await clippedBeforeUpgrade(intro + "APP_API_KEY=old and more", intro + "APP_API_KEY");
  writeFileSync(options().path, line("session_meta", { id: "s" }) +
    line("event_msg", { type: "user_message", turn_id: "a", message: intro + "password=canary different" }));
  const invoke = vi.fn(async (name: string, payload: unknown) => sdk.trigger(name, payload));
  const save = vi.fn(async (_cursor: TurnCheckpoint) => {});
  const result = await reconcileTurns({ ...options(), dryRun: false }, {
    withExclusionGuard: async (_, work) => work(), invoke, save,
  });
  expect(result.confirmed).toBe(1);
  expect(save).toHaveBeenCalledOnce();
  expect(JSON.stringify(invoke.mock.calls)).not.toMatch(/canary|APP_API_KEY|password/);
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it("accepts a change after a complete redaction marker in the visible prefix", async () => {
  const { kv, send } = await clippedBeforeUpgrade("password=canary\nfirst words", "password=canary\nfirst");
  expect(await send("[REDACTED_SECRET]\nsecond")).toMatchObject({ status: "accepted" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it.each(["[REDACTED] next", "[REDACTED_SECRET] next", "password=canary next", "prefix password=canary next"])(
  "accepts an unrelated follow-up even when it contains a marker, %s", async prompt => {
    const { kv, send } = await clippedBeforeUpgrade("prefix actual words here", "prefix actual");
    expect(await send(prompt)).toMatchObject({ status: "accepted" });
    expect(await send(prompt)).toMatchObject({ status: "duplicate" });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  },
);

it("does not treat a later combining mark reordered across the clipping point as a new prompt", async () => {
  const { kv, recover, send } = await clippedBeforeUpgrade("literal … e\u0301\u0323 more", "literal … e\u0301");
  await expect(recover()).rejects.toThrow("Codex capture refused");
  expect(await send("literal … e\u0300 more")).toMatchObject({ status: "accepted" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it("defers a recovery whose importer removed the remainder of a partially masked value", async () => {
  const input = "intro\npassword=" + "x".repeat(24) + "!tail more";
  const { kv, send, recover } = await clippedBeforeUpgrade(input, "intro\n[REDACTED_SECRET]!");
  await expect(recover()).rejects.toThrow("Codex capture refused");
  expect(await send(input)).toMatchObject({ status: "rejected", retryable: true });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
});

it("only compares a live preview within the matching recovery guard", async () => {
  let resume!: () => void;
  const ready = new Promise<void>(done => { resume = done; });
  const check = vi.fn(() => true);
  let after!: Promise<void>;
  await guardedRecovery.run("first", async () => {
    expect(guardedRecovery.matchesPreview("second", "preview")).toBe(false);
    expect(guardedRecovery.matchesPreview("first", "preview")).toBe(true);
    expect(guardedRecovery.maskPositions("second")).toBeUndefined();
    expect(guardedRecovery.maskPositions("first")).toBe("bq");
    after = ready.then(() => {
      expect(guardedRecovery.matchesPreview("first", "preview")).toBe(false);
      expect(guardedRecovery.maskPositions("first")).toBeUndefined();
      expect(guardedRecovery.getStore()).toBeUndefined();
    });
  }, check, () => "bq");
  resume();
  await after;
  expect(check).toHaveBeenCalledTimes(1);
});

it.each(["D", "DEMO", "DEMO_", "DEMO_PA", "DEMO_PASSWORD="])(
  "checks the live preview before import filtering at %s without sending the earlier value", async cut => {
    const message = "intro\nDEMO_PASSWORD=canary words";
    const { sdk, kv, send } = await clippedBeforeUpgrade(message, "intro\n" + cut);
    writeFileSync(options().path, line("session_meta", { id: "s" }) +
      line("event_msg", { type: "user_message", turn_id: "a", message }));
    const invoke = vi.fn(async (name: string, payload: unknown) => sdk.trigger(name, payload));
    const save = vi.fn(async (_cursor: TurnCheckpoint) => {});
    await expect(reconcileTurns({ ...options(), dryRun: false }, {
      withExclusionGuard: async (_, work) => work(), invoke, save,
    })).rejects.toThrow("Codex capture refused");
    expect(save).not.toHaveBeenCalled();
    expect(JSON.stringify(invoke.mock.calls)).not.toContain("canary");
    expect(await send()).toMatchObject({ status: "rejected", retryable: true });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
  },
);

it.each(["short", "short…", "short\n"])("accepts a shorter follow-up before the end of a clipped legacy preview %j", async prompt => {
  const { kv, send, sdk } = await clippedBeforeUpgrade(prompt + " more text", prompt + " more");
  writeFileSync(options().path, line("session_meta", { id: "s" }) +
    line("event_msg", { type: "user_message", turn_id: "a", message: prompt }));
  const save = vi.fn(async (_cursor: TurnCheckpoint) => {});
  const result = await reconcileTurns({ ...options(), dryRun: false }, {
    withExclusionGuard: async (_, work) => work(), invoke: (name, input) => sdk.trigger(name, input), save,
  });
  expect(result.confirmed).toBe(1);
  expect(save).toHaveBeenCalledOnce();
  expect(await send(prompt)).toMatchObject({ status: "duplicate" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it("persists the address of a clipped legacy inbox retry before the prompt ledger is pruned", async () => {
  const prefix = "word ".repeat(6000);
  const { sdk, kv, rec, send, observationId } = legacyPrompt(prefix + "one");
  await kv.set(KV.captureCodexInbox, rec.key, rec);
  await sdk.trigger("mem::capture-retry", { key: rec.key });
  const row = await kv.get<CompressedObservation>(KV.observations("s"), observationId);
  expect(row?.source?.truncated).toBe(true);
  expect(await kv.get(KV.captureCodexInbox, rec.key)).toBeNull();
  for (const key of await kv.listKeys(KV.capturePrompts)) await kv.delete(KV.capturePrompts, key);
  expect(await send()).toMatchObject({ status: "duplicate", observationId });
  expect(await send(prefix + "two")).toMatchObject({ status: "accepted" });
});

it("uses the original ledger when the session budget clips the legacy source further", async () => {
  const text = "same sentence. ".repeat(2000) + "end";
  const { kv, publish, send, observationId } = legacyPrompt(text);
  await publish();
  const row = (await kv.get<CompressedObservation>(KV.observations("s"), observationId))!;
  const { normalizeObservationSource } = await import("../src/functions/observation-source.js");
  await kv.set(KV.observations("s"), observationId, { ...row, source: normalizeObservationSource(row.source, 512) });
  expect(await send()).toMatchObject({ status: "duplicate", observationId });
});

it.each(["old-first", "new-first", "together", "reconcile-first"])(
  "does not duplicate a masked pre-upgrade spool across hook and import (%s)", async order => {
    const original = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
    const { sdk, kv, send, rec } = legacyPrompt(stripPrivateData(original));
    const hook = scrubHookPrompt(original);
    expect(stripPrivateData(original)).toBe("inspect APP_[REDACTED_SECRET] next");
    expect(hook.prompt).toBe("inspect [REDACTED_SECRET] next");
    const drain = () => sdk.trigger("mem::capture", {
      payload: rec.payload, eventId: rec.eventId, spooledAt: time,
    }) as Promise<CaptureResult>;
    const live = () => send(hook.prompt, hook.maskKinds);
    const reconcile = async () => {
      writeFileSync(options().path, line("session_meta", { id: "s" }) +
        line("event_msg", { type: "user_message", turn_id: "a", message: original }));
      return reconcileTurns({ ...options(), dryRun: false }, {
        withExclusionGuard: async (_, work) => work(), invoke: (name, arg) => sdk.trigger(name, arg), save: async () => {},
      });
    };
    const deferred = { status: "rejected", retryable: true, code: "ambiguous_prompt" };
    if (order === "reconcile-first") await reconcile();
    if (order === "together") await Promise.all([drain(), live()]);
    else if (order === "old-first") {
      expect(await drain()).toMatchObject(deferred);
      expect(await kv.listKeys(KV.observations("s"))).toHaveLength(0);
      await live();
    } else { await live(); await drain(); }
    const before = await kv.listKeys(KV.observations("s"));
    expect(before).toHaveLength(1);
    expect(await reconcile()).toMatchObject({ confirmed: 1 });
    expect(await live()).toMatchObject({ status: "duplicate", observationId: before[0] });
    expect(await drain()).toMatchObject({ status: "duplicate", observationId: before[0] });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
    expect(await send(hook.prompt + " again", hook.maskKinds)).toMatchObject({ status: "accepted" });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  },
);

it.each(["APP_TOKEN=", "token=", "demo_password=", 'password="', "secret='"])(
  "keeps unrecoverable old mask suffixes out of storage until the transcript attests %s", async name => {
    const original = "read " + name + "x".repeat(22) + (/['"]$/.test(name) ? " canary now" : "!canary now");
    const { sdk, kv, rec } = legacyPrompt(stripPrivateData(original), true);
    const replay = () => sdk.trigger("mem::capture", { payload: rec.payload, eventId: rec.eventId, spooledAt: time });
    expect(await replay()).toMatchObject({ status: "rejected", retryable: true, code: "ambiguous_prompt" });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(0);
    writeFileSync(options().path, line("session_meta", { id: "s" }) +
      line("event_msg", { type: "user_message", turn_id: "a", message: original }));
    const service = {
      withExclusionGuard: async (_: unknown, work: () => Promise<void>) => work(),
      invoke: (name: string, arg: unknown) => sdk.trigger(name, arg), save: async () => {},
    };
    expect(await reconcileTurns({ ...options(), dryRun: false }, service)).toMatchObject({ confirmed: 1 });
    const [row] = await kv.list<CompressedObservation>(KV.observations("s"));
    expect(JSON.stringify(row)).not.toContain("canary");
    expect(await replay()).toMatchObject({ status: "duplicate", observationId: row!.id });
    await kv.delete(KV.observations("s"), row!.id);
    expect(await replay()).toMatchObject({ status: "rejected", retryable: true });
    await kv.set(captureEventScope(row!.captureKey!), row!.captureKey!, { state: "deleted", observationId: row!.id });
    expect(await replay()).toMatchObject({ status: "rejected", retryable: false });
  },
);

it("admits unambiguous old spooled follow-ups and keeps a literal outside the mask alias", async () => {
  const input = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
  const { sdk, kv, rec, send } = legacyPrompt(stripPrivateData(input));
  const replay = () => sdk.trigger("mem::capture", { eventId: rec.eventId, payload: rec.payload, spooledAt: time });
  const literal = await send(stripPrivateData(input), "?");
  expect(literal).toMatchObject({ status: "accepted" });
  expect(await replay()).toMatchObject({ status: "rejected", retryable: true, code: "ambiguous_prompt" });
  for (const prompt of ["one", "two", "one"]) {
    await sdk.trigger("mem::capture", { eventId: rec.eventId, spooledAt: time,
      payload: { ...rec.payload, data: { turn_id: "a", prompt } } });
  }
  writeFileSync(options().path, line("session_meta", { id: "s" }) +
    line("event_msg", { type: "user_message", turn_id: "a", message: input }));
  await reconcileTurns({ ...options(), dryRun: false }, {
    withExclusionGuard: async (_, work) => work(), invoke: (name, arg) => sdk.trigger(name, arg), save: async () => {},
  });
  const hook = scrubHookPrompt(input);
  const actual = await send(hook.prompt, hook.maskKinds);
  expect(actual.observationId).not.toBe(literal.observationId);
  expect(await replay()).toMatchObject({ status: "duplicate", observationId: actual.observationId });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(4);
  const saved = await kv.get<CompressedObservation>(KV.observations("s"), literal.observationId!);
  const key = saved!.captureKey!;
  await kv.set(captureEventScope(key), key, { state: "deleted", observationId: literal.observationId });
  expect(await replay()).toMatchObject({ status: "duplicate", observationId: actual.observationId });
});

it("can verify an unchanged old mask after recovery without acknowledging it on hints alone", async () => {
  const { sdk, rec, recover } = legacyPrompt("inspect [REDACTED_SECRET] then continue");
  const replay = () => sdk.trigger("mem::capture", { payload: rec.payload, eventId: rec.eventId, spooledAt: time });
  expect(await replay()).toMatchObject({ status: "rejected", retryable: true, code: "ambiguous_prompt" });
  expect(await recover()).toMatchObject({ confirmed: 1 });
  expect(await replay()).toMatchObject({ status: "duplicate" });
});

it.each([false, true])("prefers the verified mask conversion when both spellings are recovered (literal first=%s)", async first => {
  const original = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
  const literal = stripPrivateData(original);
  const { sdk, kv, rec, send } = legacyPrompt(literal);
  const prompts = first ? [literal, original] : [original, literal];
  writeFileSync(options().path, line("session_meta", { id: "s" }) +
    prompts.map(message => line("event_msg", { type: "user_message", turn_id: "a", message })).join(""));
  const service = {
    withExclusionGuard: async (_: unknown, work: () => Promise<void>) => work(),
    invoke: (name: string, arg: unknown) => sdk.trigger(name, arg), save: async () => {},
  };
  expect(await reconcileTurns({ ...options(), dryRun: false }, service)).toMatchObject({ confirmed: 2 });
  const hook = scrubHookPrompt(original);
  const expected = await send(hook.prompt, hook.maskKinds);
  const other = await send(literal, "?");
  expect(expected.observationId).not.toEqual(other.observationId);
  const old = () => sdk.trigger("mem::capture", { eventId: rec.eventId, payload: rec.payload, spooledAt: time });
  expect(await old()).toMatchObject({ status: "duplicate", observationId: expected.observationId });
  const row = await kv.get<CompressedObservation>(KV.observations("s"), other.observationId!);
  const key = row!.captureKey!;
  await kv.set(captureEventScope(key), key, { state: "deleted", observationId: row!.id });
  await kv.delete(KV.observations("s"), row!.id);
  expect(await old()).toMatchObject({ status: "duplicate", observationId: expected.observationId });
});

it.each([false, true])("defers conflicting mask conversions in either recovery order (reverse=%s)", async reverse => {
  const field = "inspect APP_TOKEN=";
  const value = "x".repeat(32) + " next";
  const older = field + value;
  const newer = field + '"' + value;
  expect(stripPrivateData(older)).toBe(stripPrivateData(newer));
  expect(scrubHookPrompt(older).prompt).not.toBe(scrubHookPrompt(newer).prompt);
  const { sdk, kv, rec } = legacyPrompt(stripPrivateData(older));
  const pair = reverse ? [newer, older] : [older, newer];
  writeFileSync(options().path, line("session_meta", { id: "s" }) +
    pair.map(message => line("event_msg", { type: "user_message", turn_id: "a", message })).join(""));
  const service = {
    withExclusionGuard: async (_: unknown, work: () => Promise<void>) => work(),
    invoke: (name: string, arg: unknown) => sdk.trigger(name, arg), save: async () => {},
  };
  for (let i = 0; i < 2; i++) {
    expect(await reconcileTurns({ ...options(), dryRun: false }, service)).toMatchObject({ confirmed: 2 });
    expect(await sdk.trigger("mem::capture", { eventId: rec.eventId, payload: rec.payload, spooledAt: time }))
      .toMatchObject({ status: "rejected", retryable: true, code: "ambiguous_prompt" });
  }
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it("does not renew a queued delivery suppressed by a deleted prompt or session", async () => {
  const { sdk, kv, rec, publish } = legacyPrompt("original");
  await publish();
  const replay = () => sdk.trigger("mem::capture", {
    payload: rec.payload, eventId: rec.eventId, spooledAt: time,
  });
  expect(await replay()).toMatchObject({ status: "duplicate" });
  await kv.set(KV.captureSessionForgotten, "s", { sessionId: "s", forgottenAtMs: Date.parse(time) });
  expect(await replay()).toMatchObject({ status: "rejected", retryable: false });
  await kv.delete(KV.captureSessionForgotten, "s");
  await kv.set(captureEventScope(rec.key), rec.key, { ...rec, state: "deleted" });
  expect(await replay()).toMatchObject({ status: "rejected", retryable: false });
});

it("serializes a legacy retry with an arriving spool replay", async () => {
  const { kv, sdk, send, rec, observationId } = legacyPrompt("same question");
  await kv.set(KV.captureCodexInbox, rec.key, rec);
  const [replay] = await Promise.all([send(), sdk.trigger("mem::capture-retry", { key: rec.key })]);
  expect(replay).toMatchObject({ status: "duplicate", observationId });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([observationId]);
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
});

it.each([false, true])("discards only the excluded legacy recovery payload, matching=%s", async match => {
  const { sdk, kv, rec } = legacyPrompt(match ? "same question" : "other");
  await kv.set(KV.captureRecoveryInbox, rec.key, { ...rec, recovery: true });
  writeFileSync(options().path, line("session_meta", { id: "s" }) + user("a"));
  await reconcileTurns({ ...options(), dryRun: false }, {
    withExclusionGuard: async () => "excluded", invoke: (name, input) => sdk.trigger(name, input), save: async () => {},
  });
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual(match ? [] : [rec.key]);
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
});

it.each([false, true])("replays a legacy inbox prompt at one address, guarded=%s", async recovery => {
  const { sdk, kv, rec, send, observationId, recover } = legacyPrompt("same question");
  const scope = recovery ? KV.captureRecoveryInbox : KV.captureCodexInbox;
  await kv.set(scope, rec.key, { ...rec, ...(recovery ? { recovery: true } : {}) });
  expect(await send()).toMatchObject({ status: "duplicate", state: "retrying", observationId });
  expect(await send("independent")).toMatchObject({ status: "accepted", state: "completed" });
  if (recovery) {
    expect(await sdk.trigger("mem::capture", { payload: rec.payload, eventId: rec.eventId, spooledAt: time }))
      .toMatchObject({ status: "rejected", code: "prompt_identity", retryable: true });
    await guardedRecovery.run("cap_" + "0".repeat(40), () => sdk.trigger("mem::capture-retry", { key: rec.key }));
    expect(await kv.get(scope, rec.key)).toBeTruthy();
  }
  expect(await recover()).toMatchObject({ confirmed: 1 });
  expect(await kv.get(scope, rec.key)).toBeNull();
  expect(await send()).toMatchObject({ status: "duplicate", observationId });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it("previews through the CLI and refuses unguarded writes, missing range, session mismatch and incomplete input", async () => {
  const o = options();
  const report = vi.fn();
  const request = vi.fn();
  expect(await runFileImport({ base: "", source: "codex", args: [o.path, "--reconcile-turns", "--session", o.session,
    "--project", o.project, "--from", o.from, "--to", o.to], log: report, request })).toBe(0);
  expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({ dryRun: true, candidates: 2 });
  expect(request).not.toHaveBeenCalled();
  await expect(reconcileTurns({ ...o, dryRun: false })).rejects.toThrow(/exclusion/);
  for (const patch of [{ from: "" }, { session: "other" }, { path: "" }]) {
    await expect(reconcileTurns({ ...o, ...patch })).rejects.toThrow();
  }
  appendFileSync(o.path, '{"type":"event_msg"');
  await expect(reconcileTurns(o)).rejects.toThrow();
});

it("only checkpoints confirmed events, validates append history and resumes without duplicate writes", async () => {
  const o = { ...options(), dryRun: false };
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  let cursor: TurnCheckpoint | undefined;
  const service = {
    withExclusionGuard: async (_event: unknown, work: () => Promise<void>) => work(),
    invoke: vi.fn(async (id: string, payload: unknown) => sdk.trigger(id, payload)),
    save: vi.fn(async (c: TurnCheckpoint) => { cursor = c; }),
  };
  const invoke = service.invoke.getMockImplementation()!;
  service.invoke.mockImplementationOnce(invoke).mockImplementationOnce(invoke).mockRejectedValueOnce(new Error("interrupted"));
  await expect(reconcileTurns(o, service)).rejects.toThrow("interrupted");
  expect(cursor?.index).toBe(1);
  const saved = cursor;
  await expect(reconcileTurns({ ...o, cursor, path: join(dir, "unreadable") }, service)).rejects.toThrow();
  expect(cursor).toEqual(saved);
  expect(service.save).toHaveBeenCalledTimes(1);
  await reconcileTurns({ ...o, cursor }, service);
  expect((await kv.list(KV.observations("s"))).length).toBe(2);
  appendFileSync(o.path, user("b"));
  await reconcileTurns({ ...o, cursor }, service);
  expect((await kv.list(KV.observations("s"))).length).toBe(3);
  const calls = service.invoke.mock.calls.length;
  await reconcileTurns({ ...o, cursor }, service);
  expect(service.invoke).toHaveBeenCalledTimes(calls);
  writeFileSync(o.path, log.replace("same question", "changed") + user("b"));
  await expect(reconcileTurns({ ...o, cursor }, service)).rejects.toThrow(/changed/);
  expect(service.save).toHaveBeenCalledTimes(3);
});

it.skipIf(!zlib.zstdCompressSync)("reads complete concatenated frames and rejects truncation", async () => {
  const o = { ...options(), path: options().path + ".zst" };
  const input = Buffer.concat([zlib.zstdCompressSync(log), zlib.zstdCompressSync(user("b"))]);
  writeFileSync(o.path, input);
  expect((await reconcileTurns(o)).candidates).toBe(3);
  writeFileSync(o.path, input.subarray(0, -1));
  await expect(reconcileTurns(o)).rejects.toThrow();
});
it("drains only the selected pending event and leaves unrelated events queued", async () => {
  const o = { ...options(), dryRun: false };
  writeFileSync(o.path, line("session_meta", { id: "s" }) + user("a"));
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn(observe).mockRejectedValueOnce(new Error("temporary")));
  await kv.set(KV.captureInbox, "other", { key: "other", status: "retrying" });
  const service = {
    withExclusionGuard: async (_address: unknown, work: () => Promise<void>) => work(),
    invoke: vi.fn(async (id: string, payload: unknown) => sdk.trigger(id, payload)),
    save: vi.fn(async () => {}),
  };
  await expect(reconcileTurns(o, { ...service, withExclusionGuard: async () => {} })).rejects.toThrow(/blocked/);
  expect(service.invoke).not.toHaveBeenCalled();
  expect((await reconcileTurns(o, service)).confirmed).toBe(1);
  expect(service.invoke.mock.calls.map(([id]) => id)).toEqual(["mem::capture", "mem::capture-retry", "mem::capture-drain"]);
  expect(await kv.list(KV.captureInbox)).toEqual([{ key: "other", status: "retrying" }]);
  expect(service.save).toHaveBeenCalledTimes(1);
});

it("uses only explicit context and excludes metadata, discarded turns and non-final messages", async () => {
  const o = options();
  writeFileSync(o.path, line("session_meta", { id: "s" }) +
    line("event_msg", { type: "user_message", message: "no context" }) +
    line("event_msg", { type: "user_message", message: "# AGENTS.md instructions", turn_id: "ignored" }) +
    user("a") + line("event_msg", { type: "turn_aborted", turn_id: "a" }) +
    line("turn_context", { turn_id: "b" }) +
    line("event_msg", { type: "user_message", message: "bound question" }) +
    line("event_msg", { type: "agent_message", message: "progress" }) +
    line("event_msg", { type: "task_complete", last_agent_message: "bound answer" }) +
    line("event_msg", { type: "user_message", message: "removed", deleted: true, turn_id: "c" }));
  expect((await reconcileTurns(o)).candidates).toBe(2);
  expect((await reconcileTurns({ ...o, from: "2026-10-01T00:10:00Z" })).candidates).toBe(0);
});

it.each([false, true])("does not let an unguarded retry finish a historical write after interruption, excluded=%s", async excluded => {
  const o = { ...options(), dryRun: false };
  writeFileSync(o.path, line("session_meta", { id: "s" }) + user("a"));
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  const controller = registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn(observe).mockRejectedValueOnce(new Error("paused")));
  const service = {
    withExclusionGuard: async (_address: unknown, work: () => Promise<void>) => work(),
    invoke: async (id: string, payload: unknown) => sdk.trigger(id, payload),
    save: vi.fn(async () => {}),
  };
  await expect(reconcileTurns(o, { ...service, invoke: async (id, payload) => {
    if (id === "mem::capture-retry") throw new Error("interrupted");
    return sdk.trigger(id, payload);
  } })).rejects.toThrow("interrupted");
  expect(await kv.list(KV.captureInbox)).toHaveLength(0);
  const [queued] = await kv.list<import("../src/functions/capture.js").InboxRecord>(KV.captureRecoveryInbox);
  queued.nextAttemptAt = new Date(0).toISOString();
  await controller.sweep();
  await sdk.trigger("mem::capture-retry", { all: true });
  expect(await kv.list(KV.observations("s"))).toHaveLength(0);
  expect(service.save).not.toHaveBeenCalled();
  if (excluded) {
    expect((await reconcileTurns(o, { ...service, withExclusionGuard: async () => "excluded" as const })).excluded).toBe(1);
    expect(await kv.list(KV.captureRecoveryInbox)).toHaveLength(0);
    expect(service.save).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));
  } else {
    expect((await reconcileTurns(o, service)).confirmed).toBe(1);
    expect(await kv.list(KV.observations("s"))).toHaveLength(1);
  }
});

it("R1-2 advances through explicit exclusions and keeps the checkpoint on undecided input", async () => {
  const o = { ...options(), dryRun:false };
  writeFileSync(o.path,line("session_meta",{id:"s"})+user("a")+user("b"));
  const kv=mockKV(), sdk=mockSdk({looseTrigger:true});
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never,kv as never,{durableAfterMs:0});
  const service = {
    invoke:async (id:string, input:unknown)=>sdk.trigger(id,input),
    save:vi.fn(async (_c:TurnCheckpoint)=>{}),
    withExclusionGuard:async ({turn}:{turn:string},work:()=>Promise<void>)=>turn==="a" ? "excluded" as const : work(),
  };
  await expect(reconcileTurns(o,{...service,withExclusionGuard:async()=>{}})).rejects.toThrow();
  expect(service.save).not.toHaveBeenCalled();
  expect(await reconcileTurns(o,service)).toMatchObject({confirmed:1,excluded:1});
  expect(service.save.mock.calls.map(([c])=>c.index)).toEqual([1,2]);
  expect(await kv.list(KV.observations("s"))).toHaveLength(1);
});

it("R1-3 accepts whitespace variations but rejects distinct finals", async () => {
  const o=options();
  appendFileSync(o.path,line("event_msg",{type:"task_complete",turn_id:"a",last_agent_message:"done  \n"}));
  expect((await reconcileTurns(o)).candidates).toBe(2);
  appendFileSync(o.path,line("event_msg",{type:"task_complete",turn_id:"a",last_agent_message:"different"}));
  await expect(reconcileTurns(o)).rejects.toThrow(/Conflicting/);
});

it("detects conflicting finals before redaction without exposing either value", async () => {
  const answer = (message: string) => line("event_msg", { type: "task_complete", turn_id: "a", last_agent_message: message });
  writeFileSync(options().path, line("session_meta", { id: "s" }) +
    line("event_msg", { type: "agent_message", turn_id: "a", phase: "final_answer", message: "Use password=canary" }) +
    answer("Use password=canary  \n"));
  expect((await reconcileTurns(options())).candidates).toBe(1);
  appendFileSync(options().path, answer("Use password=finch"));
  await expect(reconcileTurns(options())).rejects.toThrow(/^Conflicting Codex turn records$/);
});

it.skipIf(!zlib.zstdCompressSync)("counts skippable and data frames together", async () => {
  const o = { ...options(), path: options().path + ".zst" };
  const skip = Buffer.from([80, 42, 77, 24, 0, 0, 0, 0]);
  const frames = [zlib.zstdCompressSync(log), ...Array<Buffer>(49).fill(zlib.zstdCompressSync("\n"))];
  writeFileSync(o.path, Buffer.concat(frames));
  expect((await reconcileTurns(o)).candidates).toBe(2);
  writeFileSync(o.path, Buffer.concat([...frames, ...Array<Buffer>(9951).fill(skip)]));
  await expect(reconcileTurns(o)).rejects.toThrow(/Too many Zstandard frames/);
});

it.skipIf(!zlib.zstdCompressSync)("rejects trailing junk after a valid frame", async () => {
  const o = { ...options(), path: options().path + ".zst" };
  writeFileSync(o.path, Buffer.concat([zlib.zstdCompressSync(log), Buffer.from("junk")]));
  await expect(reconcileTurns(o)).rejects.toThrow(/Invalid Zstandard frame/);
});

it.skipIf(!zlib.zstdCompressSync)("bounds decoded bytes across valid frames", async () => {
  const o = { ...options(), path: options().path + ".zst" };
  writeFileSync(o.path, Buffer.concat([zlib.zstdCompressSync(log), zlib.zstdCompressSync("\n".repeat(32 * 1024 * 1024))]));
  await expect(reconcileTurns(o)).rejects.toThrow(/Cannot create a Buffer larger|exceeds 32 MiB|ERR_BUFFER_TOO_LARGE/);
});

it("uses only filtered text in guarded recovery", async () => {
  writeFileSync(options().path, log.replace("same question", "Use password=canary"));
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const seen: unknown[] = [];
  await reconcileTurns({ ...options(), dryRun: false }, {
    withExclusionGuard: async (_, work) => work(),
    save: async () => { },
    invoke: async (id, payload) => { seen.push(payload); return sdk.trigger(id, payload); },
  });
  expect(JSON.stringify(seen)).toContain("Use [REDACTED_SECRET]");
  expect(JSON.stringify(seen)).not.toContain("canary");
});
