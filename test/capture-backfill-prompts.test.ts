import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import { withEventId, type ObserveBody } from "../src/hooks/_capture.js";
import { BACKFILL_PROMPT_LIMIT, backfillPromptProof, legacyPromptEventId } from "../src/capture/event-id.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

type Kv = ReturnType<typeof mockKV>;

const SESSION = "ses_cursor_backfill";
const TRANSCRIPT = "/home/u/.cursor/projects/p/agent-transcripts/t.jsonl";

async function boot(kv: Kv) {
  const { registerObserveFunction } = await import("../src/functions/observe.js");
  const { registerCaptureFunctions } = await import("../src/functions/capture.js");
  const { DedupMap } = await import("../src/functions/dedup.js");
  const sdk = mockSdk({ looseTrigger: true });
  registerObserveFunction(sdk as never, kv as never, new DedupMap());
  const controller = registerCaptureFunctions(sdk as never, kv as never, {});
  const send = (body: ObserveBody) => {
    const { eventId, ...payload } = body;
    return sdk.trigger("mem::capture", { payload, eventId }) as Promise<Record<string, unknown>>;
  };
  return { send, controller };
}

function base(timestamp: string, data: Record<string, unknown>, sessionId = SESSION): ObserveBody {
  return { hookType: "prompt_submit", sessionId, project: "proj", cwd: "/work/proj", timestamp, data };
}

function cursorLive(prompt: string, timestamp: string): ObserveBody {
  const host = { conversation_id: SESSION, generation_id: "gen-1", hook_event_name: "beforeSubmitPrompt", prompt };
  return withEventId(base(timestamp, { prompt }), host);
}

function backfill(prompt: string, index: number, timestamp = "2026-10-03T12:00:00.000Z"): ObserveBody {
  return withEventId(
    base(timestamp, { prompt, backfill: true }),
    {},
    { source: "transcript", transcript: TRANSCRIPT, index, prompt },
    { stable: true },
  );
}

function cut(text: string, index: number): ObserveBody {
  const body = backfill(text.slice(0, BACKFILL_PROMPT_LIMIT), index);
  Object.assign(body.data as object, { prompt_truncated: true, prompt_proof: backfillPromptProof(text) });
  return body;
}

function prompts(kv: Kv, sessionId = SESSION) {
  return [...(kv.store.get(KV.observations(sessionId))?.values() ?? [])] as Array<{ id: string }>;
}

describe("transcript back-fill of prompts without a host prompt id", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("stores a prompt once when the back-fill replays a live capture", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const live = cursorLive("fix the login bug", "2026-10-03T10:00:00.000Z");
    const replay = backfill("fix the login bug", 0);
    expect(live.eventId).not.toBe(replay.eventId);
    expect(await send(live)).toMatchObject({ status: "accepted" });
    expect(await send(replay)).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(1);
  });

  it("matches the back-fill when only whitespace differs", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    await send(cursorLive("  fix the\nlogin   bug ", "2026-10-03T10:00:00.000Z"));
    expect(await send(backfill("fix the login bug", 0))).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(1);
  });

  it("matches across the back-fill limit when only whitespace differs", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const short = `${"word ".repeat(1599)}end`;
    const wide = short.replace("word word", "word      word");
    expect([short.length, wide.length]).toEqual([7998, 8003]);
    await send(cursorLive(wide, "2026-10-03T10:00:00.000Z"));
    expect(await send(backfill(short, 0))).toMatchObject({ status: "duplicate" });
    await send(cursorLive(short, "2026-10-03T10:00:05.000Z"));
    expect(await send(cut(wide, 1))).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("keeps two identical live prompts and absorbs a two-entry back-fill", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    await send(cursorLive("continue", "2026-10-03T10:00:00.000Z"));
    await send(cursorLive("continue", "2026-10-03T10:00:05.000Z"));
    expect(prompts(kv)).toHaveLength(2);
    expect(await send(backfill("continue", 0))).toMatchObject({ status: "duplicate" });
    expect(await send(backfill("continue", 1))).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("stores the extra occurrence when the back-fill has more copies than were captured live", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    await send(cursorLive("continue", "2026-10-03T10:00:00.000Z"));
    await send(backfill("continue", 0));
    expect(await send(backfill("continue", 1))).toMatchObject({ status: "accepted" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("stores a back-filled prompt that was never captured live", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    await send(cursorLive("first prompt", "2026-10-03T10:00:00.000Z"));
    expect(await send(backfill("first prompt", 0))).toMatchObject({ status: "duplicate" });
    expect(await send(backfill("prompt lost while the service was down", 1))).toMatchObject({ status: "accepted" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("matches a cut back-fill to the live capture of the same full prompt only", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const captured = `${"pasted log line\n".repeat(600)}ends with a timeout`;
    const missed = `${"pasted log line\n".repeat(600)}ends with a crash`;
    await send(cursorLive(captured, "2026-10-03T10:00:00.000Z"));
    expect(await send(cut(missed, 0))).toMatchObject({ status: "accepted" });
    expect(await send(cut(captured, 1))).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("does not store the back-fill again when the session end hook runs twice", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    await send(cursorLive("continue", "2026-10-03T10:00:00.000Z"));
    await send(backfill("continue", 0));
    await send(backfill("never live", 1));
    await send(backfill("continue", 0, "2026-10-03T13:00:00.000Z"));
    await send(backfill("never live", 1, "2026-10-03T13:00:00.000Z"));
    expect(prompts(kv)).toHaveLength(2);
  });

  it("keeps sessions apart", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    await send(cursorLive("continue", "2026-10-03T10:00:00.000Z"));
    const other = withEventId(
      base("2026-10-03T12:00:00.000Z", { prompt: "continue", backfill: true }, "ses_other_session"),
      {},
      { source: "transcript", transcript: TRANSCRIPT, index: 0, prompt: "continue" },
      { stable: true },
    );
    expect(await send(other)).toMatchObject({ status: "accepted" });
    expect(prompts(kv, "ses_other_session")).toHaveLength(1);
  });

  it("still matches after a restart between the live capture and the back-fill", async () => {
    const kv = mockKV();
    const first = await boot(kv);
    await first.send(cursorLive("fix the login bug", "2026-10-03T10:00:00.000Z"));
    vi.resetModules();
    const second = await boot(kv);
    expect(await second.send(backfill("fix the login bug", 0))).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(1);
  });

  it("drops idle ledgers on prune", async () => {
    vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
    const kv = mockKV();
    const { send, controller } = await boot(kv);
    await send(cursorLive("continue", "2026-10-03T10:00:00.000Z"));
    const ledgers = kv.store.get(KV.capturePrompts)!;
    expect(ledgers.size).toBe(1);
    for (const ledger of ledgers.values()) (ledger as { updatedAt: string }).updatedAt = "2020-01-01T00:00:00.000Z";
    await controller.prune();
    expect(ledgers.size).toBe(0);
  });
});

describe("prompts with a host prompt id", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("keeps the host derived id and stores the prompt once", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const host = { session_id: SESSION, prompt_id: "prompt_0123456789", prompt: "continue" };
    const live = withEventId(base("2026-10-03T10:00:00.000Z", { prompt: "continue" }), host);
    const replay = withEventId(base("2026-10-03T12:00:00.000Z", { prompt: "continue" }), host, undefined, { stable: true });
    expect(live.eventId).toMatch(/^evm_/);
    expect(replay.eventId).toBe(live.eventId);
    await send(live);
    expect(await send(replay)).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(1);
  });
});

describe("distinct prompts that share a host prompt id", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  const PROMPT_ID = "11111111-2222-4333-8444-555555555555";
  const OTHER_PROMPT_ID = "22222222-3333-4444-8555-666666666666";
  const live = (prompt: string, timestamp: string) =>
    withEventId(base(timestamp, { prompt }), { session_id: SESSION, prompt_id: PROMPT_ID, prompt });
  const transcriptFill = (prompt: string, index: number, { promptId = PROMPT_ID, truncated = false } = {}) =>
    withEventId(
      base("2026-10-03T12:00:00.000Z", { prompt, backfill: true, prompt_id: promptId, ...(truncated ? { prompt_truncated: true } : {}) }),
      { prompt_id: promptId, prompt },
      { source: "transcript", transcript: TRANSCRIPT, index, prompt },
      { stable: true },
    );

  it("stores both messages, and drops a redelivery and the transcript back-fill of each", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    expect(await send(live("Refactor the parser module.", "2026-10-03T10:00:00.000Z"))).toMatchObject({ status: "accepted" });
    expect(await send(live("Also keep the public API unchanged.", "2026-10-03T10:00:05.000Z"))).toMatchObject({ status: "accepted" });
    expect(prompts(kv)).toHaveLength(2);
    expect(await send(live("Refactor the parser module.", "2026-10-03T10:00:09.000Z"))).toMatchObject({ status: "duplicate" });
    expect(await send(transcriptFill("Refactor the parser module.", 0))).toMatchObject({ status: "duplicate" });
    expect(await send(transcriptFill("Also keep the public API unchanged.", 1))).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(2);
  });

  const legacy = (data: Record<string, unknown>) =>
    ({ ...base("2026-10-02T10:00:00.000Z", data), eventId: legacyPromptEventId(SESSION, PROMPT_ID) });

  it("matches a back-fill against a prompt stored under the legacy prompt id before the upgrade", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    expect(await send(legacy({ prompt: "Review the parser", backfill: true }))).toMatchObject({ status: "accepted" });
    expect(await send(transcriptFill("Review the parser", 0))).toMatchObject({ status: "duplicate" });
    expect(await send(transcriptFill("Also keep the public API unchanged.", 1))).toMatchObject({ status: "accepted" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("matches a truncated back-fill against a long live prompt stored under the legacy prompt id", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const long = Array.from({ length: 1500 }, (_, i) => `word${i}`).join(" ");
    expect(long.length).toBeGreaterThan(8000);
    expect(await send(legacy({ prompt: long }))).toMatchObject({ status: "accepted" });
    const fill = transcriptFill(long.slice(0, 8000), 0, { truncated: true });
    Object.assign(fill.data as object, { prompt_proof: backfillPromptProof(long) });
    expect(await send(fill)).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(1);
    expect(await send(cut(long, 1))).toMatchObject({ status: "accepted" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("does not match a back-fill against a legacy prompt that only shares a short prefix", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    await send(legacy({ prompt: "continue", backfill: true }));
    expect(await send(transcriptFill("continue with the tests", 0))).toMatchObject({ status: "accepted" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("stores an untruncated back-fill that only extends a long legacy prompt", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const long = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");
    expect(long.length).toBeGreaterThan(1000);
    await send(legacy({ prompt: long, backfill: true }));
    expect(await send(transcriptFill(`${long} and also update the docs`, 0))).toMatchObject({ status: "accepted" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("uses the live slot of a legacy match so an identical later turn is still stored", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    expect(await send(legacy({ prompt: "continue" }))).toMatchObject({ status: "accepted" });
    expect(await send(transcriptFill("continue", 0))).toMatchObject({ status: "duplicate" });
    expect(await send(transcriptFill("continue", 1, { promptId: OTHER_PROMPT_ID }))).toMatchObject({ status: "accepted" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("does not prefix-match a back-fill whose length only looks truncated", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const head = Array.from({ length: 250 }, (_, i) => `word${i}`).join(" ");
    const complete = `${head} ${"tail ".repeat(2000)}`.slice(0, 7999);
    expect(complete.length).toBe(7999);
    await send(legacy({ prompt: head, backfill: true }));
    expect(await send(transcriptFill(complete, 0))).toMatchObject({ status: "accepted" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("does not let a short legacy prompt absorb a truncated back-fill that starts with it", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    await send(legacy({ prompt: "continue", backfill: true }));
    expect(await send(transcriptFill(`continue ${"more text ".repeat(800)}`.slice(0, 8000), 0, { truncated: true }))).toMatchObject({ status: "accepted" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("matches a back-fill against a legacy prompt whose stored source was cut at its byte limit", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const wide = "\u8a9e".repeat(6000);
    await send(legacy({ prompt: wide, backfill: true }));
    const stored = prompts(kv)[0] as { source?: { truncated?: boolean; userPrompt?: string } };
    expect(stored.source?.truncated).toBe(true);
    expect(stored.source?.userPrompt?.length).toBeLessThan(wide.length);
    expect(await send(transcriptFill(wide, 0))).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(1);
  });

  it("retires the live slot of a deleted legacy prompt", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const { captureKey } = await import("../src/functions/capture.js");
    const { captureEventScope } = await import("../src/capture/event-record.js");
    await send(legacy({ prompt: "continue" }));
    const key = captureKey("proj", SESSION, legacyPromptEventId(SESSION, PROMPT_ID));
    const done = kv.store.get(captureEventScope(key))!.get(key) as Record<string, unknown>;
    kv.store.get(captureEventScope(key))!.set(key, { ...done, state: "deleted" });
    expect(await send(transcriptFill("continue", 0))).toMatchObject({ status: "duplicate" });
    expect(await send(transcriptFill("continue", 1, { promptId: OTHER_PROMPT_ID }))).toMatchObject({ status: "accepted" });
  });

  it("keeps a matched back-fill a duplicate after the legacy record expires", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const { captureKey } = await import("../src/functions/capture.js");
    const { captureEventScope } = await import("../src/capture/event-record.js");
    await send(legacy({ prompt: "continue" }));
    expect(await send(transcriptFill("continue", 0))).toMatchObject({ status: "duplicate" });
    const key = captureKey("proj", SESSION, legacyPromptEventId(SESSION, PROMPT_ID));
    kv.store.get(captureEventScope(key))!.delete(key);
    expect(await send(transcriptFill("continue", 0))).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(1);
  });

  it("does not treat a complete stored prompt as cut because its record is flagged truncated", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const long = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");
    await send(legacy({ prompt: long, backfill: true }));
    const stored = prompts(kv)[0] as { id: string; source: Record<string, unknown> };
    kv.store.get(KV.observations(SESSION))!.set(stored.id, { ...stored, source: { ...stored.source, truncated: true } });
    expect(await send(transcriptFill(`${long} and also update the docs`, 0))).toMatchObject({ status: "accepted" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("matches a back-fill-only legacy prompt after its legacy record is pruned", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const { captureKey } = await import("../src/functions/capture.js");
    const { captureEventScope } = await import("../src/capture/event-record.js");
    await send({ ...transcriptFill("Review the parser", 0), eventId: legacyPromptEventId(SESSION, PROMPT_ID) });
    const key = captureKey("proj", SESSION, legacyPromptEventId(SESSION, PROMPT_ID));
    kv.store.get(captureEventScope(key))!.delete(key);
    expect(await send(transcriptFill("Review the parser", 0))).toMatchObject({ status: "duplicate" });
    expect(await send(transcriptFill("Review the parser", 0))).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(1);
  });

  it("does not match a distinct back-fill against a short prefix left by a small source budget", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    const { normalizeObservationSource } = await import("../src/functions/observation-source.js");
    const original = Array.from({ length: 180 }, (_, i) => `word${i}`).join(" ");
    await send(legacy({ prompt: original, backfill: true }));
    const stored = prompts(kv)[0] as { id: string; source: Record<string, unknown> };
    const cut = normalizeObservationSource(stored.source, 900)!;
    expect(cut.userPrompt!.length).toBeGreaterThan(original.length / 2);
    expect(cut.userPrompt!.length).toBeLessThan(1000);
    kv.store.get(KV.observations(SESSION))!.set(stored.id, { ...stored, source: cut });
    expect(await send(transcriptFill(`${cut.userPrompt} but take a different approach`, 0))).toMatchObject({ status: "accepted" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("fails the capture instead of storing a back-fill when the legacy lookup cannot be read", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    await send(legacy({ prompt: "Review the parser", backfill: true }));
    const get = kv.get.bind(kv);
    kv.get = (async (scope: string, key: string) => {
      if (scope === KV.observations(SESSION)) throw new Error("state read timed out");
      return get(scope, key);
    }) as typeof kv.get;
    await expect(send(transcriptFill("Review the parser", 0))).rejects.toThrow("state read timed out");
    kv.get = get as typeof kv.get;
    expect(prompts(kv)).toHaveLength(1);
    expect(await send(transcriptFill("Review the parser", 0))).toMatchObject({ status: "duplicate" });
  });

  it("claims the same ledger slot when a matched back-fill with an unparseable timestamp is replayed", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    await send(legacy({ prompt: "continue" }));
    await send(withEventId(base("2026-10-02T10:05:00.000Z", { prompt: "continue" }), { session_id: SESSION, prompt_id: "33333333-4444-4555-8666-777777777777", prompt: "continue" }));
    const replay = () => ({ ...transcriptFill("continue", 0), timestamp: "not-a-date" });
    expect(await send(replay())).toMatchObject({ status: "duplicate" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await send(replay())).toMatchObject({ status: "duplicate" });
    expect(await send(transcriptFill("continue", 1, { promptId: OTHER_PROMPT_ID }))).toMatchObject({ status: "duplicate" });
    expect(prompts(kv)).toHaveLength(2);
  });

  it("stores two back-filled messages under one prompt id that were never captured live", async () => {
    const kv = mockKV();
    const { send } = await boot(kv);
    await send(transcriptFill("Refactor the parser module.", 0));
    await send(transcriptFill("Also keep the public API unchanged.", 1));
    expect(prompts(kv)).toHaveLength(2);
  });
});

describe("prompt ledger durability", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("fails instead of treating an unreadable ledger as empty", async () => {
    const { recordLivePrompt } = await import("../src/capture/prompt-ledger.js");
    const kv = mockKV();
    await recordLivePrompt(kv as never, SESSION, "continue", "obs_ref_one_aaaa");
    const before = JSON.stringify([...kv.store.get(KV.capturePrompts)!.values()]);
    const failing = { ...kv, get: async () => { throw new Error("state read timed out"); } };
    await expect(recordLivePrompt(failing as never, SESSION, "continue", "obs_ref_two_bbbb")).rejects.toThrow("state read timed out");
    expect(JSON.stringify([...kv.store.get(KV.capturePrompts)!.values()])).toBe(before);
  });

  it("answers a retried back-fill claim with the same identity without using another live slot", async () => {
    const { recordLivePrompt, claimBackfillPrompt } = await import("../src/capture/prompt-ledger.js");
    const kv = mockKV();
    await recordLivePrompt(kv as never, SESSION, "continue", "obs_live_one_aaaa");
    expect(await claimBackfillPrompt(kv as never, SESSION, "continue", "obs_fill_one_aaaa")).toBe(true);
    expect(await claimBackfillPrompt(kv as never, SESSION, "continue", "obs_fill_one_aaaa")).toBe(true);
    expect(await claimBackfillPrompt(kv as never, SESSION, "continue", "obs_fill_two_bbbb")).toBe(false);
    await recordLivePrompt(kv as never, SESSION, "continue", "obs_live_one_aaaa");
    expect(await claimBackfillPrompt(kv as never, SESSION, "continue", "obs_fill_two_bbbb")).toBe(false);
  });

  it("records the live prompt on a retry that finds the observation already stored", async () => {
    const kv = mockKV();
    const { registerObserveFunction } = await import("../src/functions/observe.js");
    const sdk = mockSdk({ looseTrigger: true });
    registerObserveFunction(sdk as never, kv as never);
    const realSet = kv.set;
    let failLedger = true;
    kv.set = (async (scope: string, key: string, data: unknown) => {
      if (scope === KV.capturePrompts && failLedger) {
        failLedger = false;
        throw new Error("ledger write failed");
      }
      return realSet(scope, key, data);
    }) as typeof kv.set;
    const live = {
      hookType: "prompt_submit",
      sessionId: SESSION,
      project: "proj",
      cwd: "/work/proj",
      timestamp: "2026-10-03T10:00:00.000Z",
      data: { prompt: "ship it" },
      eventId: "evc_live_ship_it",
      observationId: "obs_live_ship_it_0001",
    };
    await expect(sdk.trigger("mem::observe", live)).rejects.toThrow("ledger write failed");
    expect(await sdk.trigger("mem::observe", live)).toMatchObject({ existing: true });
    const fill = {
      ...live,
      data: { prompt: "ship it", backfill: true },
      eventId: "evc_fill_ship_it",
      observationId: "obs_fill_ship_it_0001",
    };
    expect(await sdk.trigger("mem::observe", fill)).toMatchObject({ deduplicated: true });
    expect(prompts(kv)).toHaveLength(1);
  });
});
