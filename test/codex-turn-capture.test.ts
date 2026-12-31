import { getSearchIndex, rebuildKeywordIndex } from "../src/functions/search.js";
import { captureEventScope, markCaptureEventDeleted, clearDeletedTurnPages } from "../src/capture/event-record.js";
import { readTurnText } from "../src/functions/observation-source.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import { registerObserveFunction, checkTurnCapacity } from "../src/functions/observe.js";
import { registerCaptureFunctions } from "../src/functions/capture.js";
import { captureKey, codexEvent, hookSessionId, legacyTurnPromptId } from "../src/capture/event-id.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
afterEach(() => vi.unstubAllEnvs());

function setup() {
  vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "true");
  vi.stubEnv("MAX_OBS_PER_SESSION", "5000");
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const send = (turnId: string, hookType = "stop", text = "same sentence") => sdk.trigger("mem::capture", {
    payload: { sessionId: "s", project: "p", hookType, timestamp: new Date().toISOString(),
      data: { turn_id: turnId, ...(hookType === "stop" ? { last_assistant_message: text } : { prompt: text }) } },
  }) as Promise<CaptureResult>;
  return { sdk, kv, send };
}

it("binds reversed and duplicate hooks by turn and role even after receipt expiry", async () => {
  const { kv, send } = setup();
  const first = await send("turn-a");
  expect(await send("turn-a")).toMatchObject({ status: "duplicate", observationId: first.observationId });
  await send("turn-a", "prompt_submit");
  await send("turn-b");
  for (const [scope, records] of kv.store) if (scope !== KV.observations("s")) records.clear();
  expect((await send("turn-a")).observationId).toBe(first.observationId);
  const rows = await kv.list<CompressedObservation>(KV.observations("s"));
  expect(rows.map(o => o.codexTurn)).toEqual([
    { turnId: "turn-a", role: "assistant", event: "stop" },
    { turnId: "turn-a", role: "user", event: "prompt_submit" },
    { turnId: "turn-b", role: "assistant", event: "stop" },
  ]);
});

it("binds camelCase and snake_case thread and turn IDs to the same prompt and reply", () => {
  const camel = { threadId: "s", turnId: "t", userPrompt: "question", last_assistant_message: "answer" };
  const snake = { thread_id: "s", turn_id: "t", prompt: "question", last_assistant_message: "answer" };
  for (const event of ["prompt_submit", "stop"]) {
    const binding = codexEvent("p", hookSessionId(camel, true), event, camel);
    expect(binding?.turn.turnId).toBe("t");
    expect(binding).toEqual(codexEvent("p", hookSessionId(snake, true), event, snake));
  }
  expect(hookSessionId(camel, false)).toBe("unknown");
  expect(hookSessionId({ ...camel, session_id: " ", thread_id: "" }, true)).toBe("s");
  expect(hookSessionId({ ...camel, session_id: "first", sessionId: "second", conversation_id: "third" }, true)).toBe("first");
});

it("requires turn evidence and filters child tasks, cancellation and progress", () => {
  const host = { turn_id: "t", last_assistant_message: "done" };
  for (const extra of [{ turn_id: "" }, { entrypoint: "sdk-ts" }, { internal: true }, { cancelled: true },
    { status: "aborted" }, { phase: "commentary" }, { phase: "progress" }, { parent_thread_id: "p" }]) {
    expect(codexEvent("p", "s", "stop", { ...host, ...extra })).toBeUndefined();
  }
  const id = codexEvent("p", "s", "stop", host)?.eventId;
  expect(id).toBeTruthy();
  expect(codexEvent("q", "s", "stop", host)?.eventId).not.toBe(id);
  expect(codexEvent("p", "z", "stop", host)?.eventId).not.toBe(id);
});

it("keeps all 4,999 originals and queues the loser at 5,000 across retries", async () => {
  const { sdk, kv, send } = setup();
  const scope = KV.observations("s");
  for (let i = 0; i < 4999; i++) await kv.set(scope, "original"+i, { id: "original"+i, timestamp: "2025-01-01", importance: 1 });
  const results = await Promise.all([send("a"), send("b")]);
  expect(results.map(r => "state" in r ? r.state : r.status).sort()).toEqual(["completed", "retrying"]);
  const [pending] = await kv.list<InboxRecord>(KV.captureCodexInbox);
  const data = pending.payload.data as { turn_id: string; last_assistant_message: string };
  expect(data.last_assistant_message).toBe("same sentence");
  expect((await send(data.turn_id)).status).toBe("duplicate");
  for (let i=0; i<6; i++) await sdk.trigger("mem::capture-retry", { key: pending.key });
  expect((await kv.list<InboxRecord>(KV.captureCodexInbox)).map(r => r.status)).toEqual(["retrying"]);
  expect(kv.store.get(scope)?.size).toBe(5000);
  expect([...kv.store.get(scope)!.keys()].filter(id => id.startsWith("original"))).toHaveLength(4999);
});

it("blocks startup before handlers are registered on unsafe limits, overfull or unreadable sessions", async () => {
  setup();
  const state = { listKeys: async () => ["s"], count: vi.fn(async () => 5000) };
  for (const cap of [0, 500, 5001]) await expect(checkTurnCapacity(state, cap)).rejects.toThrow();
  await checkTurnCapacity(state, 5000);
  state.count.mockResolvedValueOnce(5001).mockRejectedValueOnce(new Error("read"));
  await expect(checkTurnCapacity(state, 5000)).rejects.toThrow();
  await expect(checkTurnCapacity(state, 5000)).rejects.toThrow("read");
  vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "false");
  await checkTurnCapacity(state, 500);
  expect(state.count).toHaveBeenCalledTimes(3);
});

describe("retained turns", () => {
  it("round trips UTF-8 and searches the middle of turns at each byte boundary", async () => {
    const { send, kv } = setup();
    vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", "true");
    await kv.set(KV.sessions, "s", { id: "s", project: "p", status: "active", observationCount: 0 });
    const search = getSearchIndex();
    search.clear();
    const sizes = [3999, 4000, 4001, 16383, 16384, 16385, 8388607, 8388608, 8388609];
    for (const size of sizes) {
      const word = "centrewitness" + size;
      const mid = " 한글😀 " + word + " ";
      const prefix = size < 5000 ? "a ".repeat(900) : " ".repeat(size / 2);
      const body = prefix + mid + " ".repeat(size - Buffer.byteLength(prefix + mid) - 1) + "!";
      expect(Buffer.byteLength(body)).toBe(size);
      const result = await send(String(size), "stop", body);
      expect(result).toMatchObject({ state: "completed" });
      const row = (await kv.get<CompressedObservation>(KV.observations("s"), result.observationId!))!;
      expect(row.turnText?.bytes).toBe(size);
      expect(await readTurnText(kv as never, row)).toBe(body);
      expect(search.search(word).map(entry => entry.obsId)).toEqual([result.observationId]);
    }
    search.clear();
    await rebuildKeywordIndex(kv as never);
    expect(search.search("centrewitness8388609")).toHaveLength(1);
    const target = (await kv.list<CompressedObservation>(KV.observations("s")))[0];
    const scope = KV.turnText("s", target.id);
    await markCaptureEventDeleted(Object.assign(kv, {
      listKeys: async (name: string) => [...(kv.store.get(name)?.keys() ?? [])],
    }) as never, target);
    expect((await kv.list(scope)).length).toBeGreaterThan(0);
    await kv.delete(KV.observations("s"), target.id);
    await clearDeletedTurnPages(kv as never, "s", target.id, target.turnText);
    expect(await kv.list(scope)).toHaveLength(0);
  }, 60000);

  it("scrubs before chunking, retains partial writes for retry and publishes only complete turns", async () => {
    const { send, kv, sdk } = setup();
    vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", "true");
    const set = kv.set;
    let fail = true;
    kv.set = async (scope, key, value) => {
      if (scope.startsWith("mem:turn-text:") && key.endsWith(":1") && fail) {
        fail = false;
        throw new Error("interrupted");
      }
      return set(scope, key, value);
    };
    const body = " ".repeat(32763) + "한글😀 <private>secretfixture</private> recoveryfixture";
    const result = await send("partial", "prompt_submit", body);
    expect(result).toMatchObject({ state: "retrying" });
    expect(await kv.list(KV.observations("s"))).toHaveLength(0);
    await sdk.trigger("mem::capture-retry", { eventId: result.eventId });
    const [row] = await kv.list<CompressedObservation>(KV.observations("s"));
    expect(await readTurnText(kv as never, row)).toBe(body.replace("<private>secretfixture</private>", "[REDACTED]"));
    const scope = KV.turnText("s", row.id);
    await kv.set(scope, row.turnText!.gen + ":1", "bad");
    await expect(readTurnText(kv as never, row)).rejects.toThrow();
  });

  it("reports omissions above the retained input budget", async () => {
    const { send, kv } = setup();
    vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", "true");
    const result = await send("large", "stop", "x".repeat(16 * 1024 * 1024 + 1));
    expect(result).toMatchObject({ status: "rejected", error: expect.stringContaining("turn_text_too_large") });
    expect(await kv.list(KV.observations("s"))).toHaveLength(0);
  }, 15000);
});

import { writeTurnText } from "../src/functions/observation-source.js";
import { getKeywordRetryStatus, stopKeywordRebuildRetry } from "../src/functions/search.js";
import { captureStatusCode } from "../src/triggers/api.js";
import { appendSpool, drainSpool, retainSentOutcome, spoolPolicy } from "../src/capture/spool.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function retained() {
  vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", "true");
  const s = setup();
  const post = (data: object, sessionId = "s") => s.sdk.trigger("mem::capture", {
    payload: { project: "p", sessionId, cwd: "/p", hookType: "prompt_submit", timestamp: new Date().toISOString(), data },
  }) as Promise<CaptureResult>;
  return { ...s, post };
}

it.each(["prompt", "userPrompt"])("redacts %s after normalization for both the identity and storage", async field => {
  const { kv, post } = retained();
  const prompt = "keep password=foo\u000bbar after";
  const expected = "keep [REDACTED_SECRET] after";
  const result = await post({ turn_id: "cut", [field]: prompt });
  const [row] = await kv.list<CompressedObservation>(KV.observations("s"));
  expect(result).toMatchObject({ state: "completed",
    eventId: codexEvent("p", "s", "prompt_submit", { turn_id: "cut", prompt: expected })!.eventId });
  expect(row.source?.userPrompt).toBe(expected);
  expect(await readTurnText(kv as never, row)).toBe(expected);
  expect(JSON.stringify(row)).not.toContain("bar after");
});

it("R1-1 retains userPrompt and makes a valid UTF-16 preview", async () => {
  const { kv, post } = retained();
  const userPrompt = "a".repeat(1999) + "😀" + "b".repeat(4000) + "😀" + "c".repeat(1998);
  expect(await post({ userPrompt, turn_id: "u" })).toMatchObject({ state: "completed" });
  const [row] = await kv.list<CompressedObservation>(KV.observations("s"));
  expect(await readTurnText(kv as never, row)).toBe(userPrompt);
  expect(row.source?.userPrompt?.length).toBeLessThanOrEqual(4000);
  expect(row.source?.userPrompt).not.toMatch(/[\ud800-\udfff]/u);
});

it("R1-4 rejects unbound Codex input without blocking legacy prompts", async () => {
  const { kv, post } = retained();
  for (const attrs of [{ thread_id: "s" }, { phase: "final_answer" }, { internal: true }, { subagent: true }]) {
    expect((await post({ ...attrs, prompt: "missing" })).status).toBe("rejected");
  }
  expect(await kv.list(KV.observations("s"))).toHaveLength(0);
  expect(await post({ prompt: "legacy" })).toMatchObject({ state: "completed" });
});

it("R1-5 reports 413 on a retained input overflow", () => {
  expect(captureStatusCode({status:"rejected", eventId:"test", error:"turn_text_too_large", retryable:false})).toBe(413);
});

it("R1-5 drains a large offline record and retains its sent copy", async () => {
  retained();
  const dir = mkdtempSync(join(tmpdir(), "large-spool-"));
  const url = "http://127.0.0.1:31311";
  const body = { hookType:"stop", data: {turn_id:"t", last_assistant_message:" ".repeat(8388608)+"한글😀"} };
  const event = "evc_1234567890";
  try {
    expect(spoolPolicy({})).toMatchObject({ maxRecordBytes:262144, maxBytes:5242880 });
    expect(appendSpool(url, event, body, "unreachable", {dir}).spooled).toBe(true);
    let text = "";
    const result = await drainSpool(url, async r => {
      text = (r.body.data as typeof body.data).last_assistant_message;
      return "delivered";
    }, {dir});
    expect(result.delivered).toBe(1);
    expect(text === body.data.last_assistant_message).toBe(true);
    expect(retainSentOutcome(url, event, body, {bootId:"1234567890abcdef", durableAfterMs:60000}, {dir})).toBe("retained");
  } finally { rmSync(dir, {recursive:true, force:true}); }
}, 30000);

it.each(["chunk", "row"])("R1-6 rolls back a failed %s write", async kind => {
  const { kv, send } = retained();
  const set = kv.set;
  kv.set = async (scope, key, value) => {
    if (kind === "row" ? scope === KV.observations("s") : scope.startsWith("mem:turn-text:") && key.endsWith(":1")) throw new Error("interrupted");
    return set(scope,key,value);
  };
  const result = await send("t","stop","a".repeat(33000));
  expect(result).toMatchObject({ state: "retrying" });
  expect(await kv.list(KV.turnText("s", result.observationId!))).toHaveLength(0);
});

it("R1-6 removes old tail pages and deletes an unkeyed imported observation", async () => {
  const { kv } = retained();
  const row: Pick<CompressedObservation, "id" | "sessionId" | "turnText"> = { id: "legacy", sessionId: "s" };
  await writeTurnText(kv as never,row,"a".repeat(66000));
  await writeTurnText(kv as never,row,"short");
  expect.soft(await kv.list(KV.turnText("s",row.id))).toHaveLength(1);
  await markCaptureEventDeleted(kv as never,row);
  await clearDeletedTurnPages(kv as never, row.sessionId, row.id, row.turnText);
  expect(await kv.list(KV.turnText("s",row.id))).toHaveLength(0);
});

it("R1-7 refuses a wrong session cap before eviction", async () => {
  const { kv, sdk, send } = setup();
  registerObserveFunction(sdk as never,kv as never,undefined,500);
  for(let i=0;i<500;i++) await kv.set(KV.observations("s"),"old"+i,{id:"old"+i, timestamp:"2020-01-01"});
  expect(await send("unsafe")).toMatchObject({ state: "retrying" });
  expect([...kv.store.get(KV.observations("s"))!.keys()].every(id=>id.startsWith("old"))).toBe(true);
});

it("R1-7 distinct turns survive backfill text dedup", async () => {
  const { post, kv } = retained();
  await post({ turn_id:"a", prompt:"repeated same prompt" });
  await post({ turn_id:"b", prompt:"repeated same prompt", backfill:true });
  expect(await kv.list(KV.observations("s"))).toHaveLength(2);
});

it("R1-8 rejects a damaged duplicate", async () => {
  const { kv, send } = retained();
  const { observationId } = await send("a");
  const pages = KV.turnText("s", observationId!);
  await kv.delete(pages, (await kv.listKeys(pages))[0]!);
  expect((await send("a")).status).toBe("rejected");
});

it("R1-8 isolates corrupt pages from later sessions during retry", async () => {
  const { kv, post } = retained();
  for (const id of ["a","b"]) await post({ turn_id:id, prompt:"text "+id },"bad");
  const ok = await post({ turn_id:"c", prompt:"recovered" },"good");
  for (const row of await kv.list<CompressedObservation>(KV.observations("bad"))) {
    await kv.delete(KV.turnText("bad", row.id), row.turnText!.gen + ":0");
  }
  const scope = KV.turnText("good", ok.observationId!);
  const [key] = await kv.listKeys(scope);
  const page = await kv.get(scope, key);
  await kv.delete(scope, key);
  vi.useFakeTimers();
  try {
    await rebuildKeywordIndex(kv as never);
    await kv.set(scope, key, page);
    await vi.advanceTimersByTimeAsync(31000);
    expect(getSearchIndex().has(ok.observationId!)).toBe(true);
    expect(getKeywordRetryStatus().failedSessions).toBe(1);
  } finally { stopKeywordRebuildRetry(); vi.useRealTimers(); }
});

import { VERSION } from "../src/version.js";
import { createImporter, registerExportImportFunction } from "../src/functions/export-import.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { VectorIndex } from "../src/state/vector-index.js";
import { getVectorIndex, indexRecords, setVectorIndex, getEmbeddingProvider, setEmbeddingProvider } from "../src/functions/search.js";
import type { CompressedObservation, ExportData } from "../src/types.js";
import type { InboxRecord, CaptureResult } from "../src/functions/capture.js";

it.each(["replace", "merge", "skip"] as const)("round trips retained text through export and %s", async strategy => {
  const { sdk, kv, send } = retained();
  registerExportImportFunction(sdk as never, kv as never);
  await kv.set(KV.sessions, "s", { id: "s", project: "p", startedAt: new Date().toISOString() });
  const text = "a ".repeat(18000) + "archivefixture" + " 界".repeat(8000);
  const id = (await send("safe", "stop", text)).observationId!;
  const archive = await sdk.trigger("mem::export", {}) as ExportData;
  expect(archive.turnTextData?.s?.[id] === text).toBe(true);
  const row = archive.observations.s![0]!;
  const restore = (exportData: ExportData, checkOnly = false) => createImporter(kv as never, { checkOnly })({ exportData, strategy });
  const set = vi.spyOn(kv, "set");
  const del = vi.spyOn(kv, "delete");
  for (const check of [true, false]) {
    expect(await restore({ ...archive, turnTextData: undefined }, check)).toMatchObject({ success: false });
    expect(await restore({ ...archive, turnTextData: { s: { [id]: text + "!" } } }, check)).toMatchObject({ success: false });
    expect(await restore({ ...archive, observations: { s: [{ ...row, turnText: { ...row.turnText!, count: 1 } }] } }, check)).toMatchObject({ success: false });
  }
  if (strategy === "merge") {
    expect(await restore({ ...archive, observations: { s: [{ ...row, turnText: undefined }] }, turnTextData: undefined }))
      .toMatchObject({ success: false, error: expect.stringContaining("manifest-free") });
  }
  expect(await restore(archive, true)).toMatchObject({ success: true });
  expect(set).not.toHaveBeenCalled();
  expect(del).not.toHaveBeenCalled();
  if (strategy !== "replace") {
    await kv.delete(KV.observations("s"), id);
    await kv.delete(KV.turnText("s", id), row.turnText!.gen + ":0");
  }
  expect(await restore(archive)).toMatchObject({ success: true });
  const current = (await kv.get<CompressedObservation>(KV.observations("s"), id))!;
  expect(await readTurnText(kv as never, current)).toBe(text);
  expect(getSearchIndex().search("archivefixture").map(hit => hit.obsId)).toContain(id);
});

it("keeps the inbox below the transport limit across all readers", async () => {
  const { kv, sdk } = retained();
  const controller = registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const text = "a".repeat(14 * 1024 * 1024);
  for (let n = 0; n < 5; n++) {
    const key = "k" + n;
    await kv.set(KV.captureInbox, key, {
      key, status: "pending", payload: { data: { prompt: text } }, eventId: key,
      sessionId: key, project: "p", attempts: 0, acceptedAt: "2026-01-01", updatedAt: "2026-01-01"
    });
  }
  const list = kv.list;
  kv.list = async <T>(scope: string) => {
    const rows = await list<T>(scope);
    if (scope === KV.captureInbox && rows.length * text.length > 64 * 1024 * 1024) throw new Error("frame too large");
    return rows;
  };
  sdk.fns.set("mem::observe", async () => ({ code: "session_capacity" }));
  expect((await controller.sweep()).processed).toBe(5);
  expect((await controller.status()).inbox?.retrying).toBe(5);
  const listing = await sdk.trigger("mem::capture-list", {});
  expect(listing).toMatchObject({ total: 5 });
  expect(Buffer.byteLength(JSON.stringify(listing))).toBeLessThan(8192);
  expect(await sdk.trigger("mem::capture-retry", { all: true })).toMatchObject({ waiting: 5 });
  await controller.prune();
  expect((await controller.status()).inbox?.retrying).toBe(5);
}, 30000);

it("keeps capacity retries from blocking a different session", async () => {
  vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX", "1");
  const { sdk, post } = retained();
  sdk.fns.set("mem::observe", vi.fn().mockResolvedValueOnce({ code: "session_capacity" }).mockResolvedValue({ observationId: "other" }));
  expect(await post({ turn_id: "a", prompt: "first" })).toMatchObject({ state: "retrying" });
  expect(await post({ turn_id: "b", prompt: "other" }, "other")).toMatchObject({ state: "completed" });
});

it("retains pages on a failed delete and clears orphan pages on repeat forget", async () => {
  const { sdk, kv, send } = retained();
  registerRememberFunction(sdk as never, kv as never);
  const id = (await send("forget")).observationId!;
  const scope = KV.observations("s");
  const row = await kv.get<CompressedObservation>(scope, id);
  const del = kv.delete;
  kv.delete = async (s, k) => { if (s === scope) throw new Error("failed"); return del(s, k); };
  const forget = () => sdk.trigger("mem::forget", { sessionId: "s", observationIds: [id] });
  await forget();
  expect(await readTurnText(kv as never, row!)).toBe("same sentence");
  await del(scope, id);
  await forget();
  expect(await kv.list(KV.turnText("s", id))).toHaveLength(0);
});

it.each([false, true])("retains an 800 KiB claim in 1 MiB, migrating=%s", async migrating => {
  retained();
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "1048576");
  const dir = mkdtempSync(join(tmpdir(), "claim-"));
  const url = "http://127.0.0.1:31311";
  try {
    expect(appendSpool(url, "evc_1234567890", { data: { turn_id: "t", prompt: "a".repeat(800 * 1024) } }, "unreachable", { dir }).spooled).toBe(true);
    const send = vi.fn(async () => ({ outcome: "delivered" as const, mark: { bootId: "1234567890abcdef", durableAfterMs: 60000 } }));
    const result = await drainSpool(url, send, { dir, recovery: { url, dir }, replayRetained: migrating });
    expect(result.delivered).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await drainSpool(url, send, { dir })).delivered).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("replays a retained claim after the current record budget shrinks", async () => {
  retained();
  const dir = mkdtempSync(join(tmpdir(), "replay-"));
  const url = "http://127.0.0.1:31311";
  try {
    const body = { data: { turn_id: "t", prompt: "a".repeat(800 * 1024) } };
    expect(appendSpool(url, "evc_1234567890", body, "unreachable", { dir }).spooled).toBe(true);
    vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", "false");
    expect(appendSpool(url, "evc_1234567891", body, "unreachable", { dir }).spooled).toBe(false);
    const send = vi.fn(async () => ({ outcome: "delivered" as const, mark: { bootId: "1234567890abcdef", durableAfterMs: 60000 } }));
    expect(await drainSpool(url, send, { dir, recovery: { url, dir } })).toMatchObject({ delivered: 1, remaining: 0 });
    expect(send).toHaveBeenCalledOnce();
    expect((await drainSpool(url, send, { dir })).delivered).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("scans malformed private tag prefixes within the foreground hook budget", async () => {
  const { stripPrivateData } = await import("../src/functions/privacy.js");
  const text = "<private ".repeat(32768);
  const start = performance.now();
  expect(stripPrivateData(text)).toBe(text);
  expect(performance.now() - start).toBeLessThan(1500);
  expect(stripPrivateData("public<Private a='x'>inside<private>nested</private></PRIVATE>visible")).toBe("public[REDACTED]visible");
});

it("does not replace a full index with the preview without KV", async () => {
  const { kv, send } = retained();
  const id = (await send("idx", "stop", "a ".repeat(4000) + "hiddenfixture" + " b".repeat(4000))).observationId!;
  const row = (await kv.get<CompressedObservation>(KV.observations("s"), id))!;
  const idx = getSearchIndex();
  expect(idx.search("hiddenfixture")).toHaveLength(1);
  await indexRecords([row], []);
  expect(idx.search("hiddenfixture")).toHaveLength(1);
});

it.each([false, true])("keeps concurrent updates during rebuild, retained=%s", async paged => {
  const { kv, send } = retained();
  await kv.set(KV.sessions, "s", { id: "s", project: "p" });
  const id = (await send("idx")).observationId!;
  const row = (await kv.get<CompressedObservation>(KV.observations("s"), id))!;
  const plain = { ...row, id: "plain", turnText: undefined, title: "oldfixture", narrative: "oldfixture" };
  if (paged) await writeTurnText(kv as never, plain, "oldfixture");
  await kv.set(KV.observations("s"), plain.id, plain);
  const idx = getSearchIndex();
  const get = kv.get;
  kv.get = async <T>(s: string, k: string) => {
    if (s === KV.turnText("s", id)) idx.add({ ...plain, title: "newfixture", narrative: "newfixture" });
    return get<T>(s, k);
  };
  await rebuildKeywordIndex(kv as never);
  expect(idx.search("newfixture").map(h => h.obsId)).toContain("plain");
});

it("distinguishes follow-ups on one turn but preserves prompt replay and a single final", async () => {
  const { send, kv } = retained();
  const first = await send("same", "prompt_submit", "first");
  const second = await send("same", "prompt_submit", "follow up");
  expect(second.observationId).not.toBe(first.observationId);
  expect(await send("same", "prompt_submit", "follow up")).toMatchObject({ status: "duplicate", observationId: second.observationId });
  const final = await send("same", "stop", "reply");
  expect(await send("same", "stop", "reply again")).toMatchObject({ status: "duplicate", observationId: final.observationId });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(3);
});

it("respects deletion of a pre-follow-up prompt address", async () => {
  const { kv, send } = retained();
  const { captureKey } = await import("../src/capture/event-id.js");
  const { createHash } = await import("node:crypto");
  const identity = JSON.stringify(["p", "s", "legacy", "user", "prompt_submit"]);
  const key = captureKey("p", "s", "evc_" + createHash("sha256").update(identity).digest("hex").slice(0, 32));
  await markCaptureEventDeleted(kv as never, { id: "obs_turn_" + key.slice(4), sessionId: "s", captureKey: key });
  expect(await send("legacy", "prompt_submit", "previously removed")).toMatchObject({ status: "duplicate" });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(0);
});

it("retains a long follow-up at the 5000th slot and queues the next without eviction", async () => {
  const { kv, send } = retained();
  const bucket = KV.observations("s");
  for (let i = 0; i < 4998; i++) await kv.set(bucket, "seed" + i, { id: "seed" + i, timestamp: "2025-01-01" });
  const long = "한글🙂".repeat(65000);
  const first = await send("long", "prompt_submit", long + "1");
  const last = await send("long", "prompt_submit", long + "2");
  expect(first.observationId).not.toBe(last.observationId);
  expect(await send("long", "prompt_submit", long + "2")).toMatchObject({ status: "duplicate" });
  expect(await send("long", "prompt_submit", long + "3")).toMatchObject({ state: "retrying" });
  expect(await kv.listKeys(bucket)).toHaveLength(5000);
  expect(await readTurnText(kv as never, (await kv.get<CompressedObservation>(bucket, last.observationId!))!)).toBe(long + "2");
});

it.each(["prompt", "userPrompt"])("applies the same redaction before persisting direct %s submissions", async field => {
  const { kv, post } = retained();
  const result = await post({ turn_id: "redact", [field]: "keep password=canary then\ncontinue" });
  expect(result).toMatchObject({ state: "completed" });
  const [row] = await kv.list<CompressedObservation>(KV.observations("s"));
  expect(await readTurnText(kv as never, row)).toBe("keep [REDACTED_SECRET] then\ncontinue");
  expect(JSON.stringify(row)).not.toContain("canary");
  expect(await post({ turn_id: "redact", prompt: "keep [REDACTED_SECRET] then\ncontinue" }))
    .toMatchObject({ status: "duplicate", observationId: result.observationId });
});

it("keeps prompt addresses stable across redaction and normalized line endings", () => {
  const bind = (prompt: string) => codexEvent("p", "s", "prompt_submit", { turn_id: "x", prompt })?.eventId;
  expect(bind("hi\r\npassword=hidden")).toEqual(bind("hi\n[REDACTED_SECRET]"));
  expect(bind("hi\r\npassword=hidden")).not.toEqual(bind("different\n[REDACTED_SECRET]"));
});

it("keeps the first live final on a conflicting retry", async () => {
  const { send, kv } = retained();
  const first = await send("same", "stop", "first final");
  const next = await send("same", "stop", "other final");
  expect(next).toMatchObject({ status: "duplicate", observationId: first.observationId });
  const [row] = await kv.list<CompressedObservation>(KV.observations("s"));
  expect(await readTurnText(kv as never, row)).toBe("first final");
});

it("delivers the last large turn queued after another drain claimed its batch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-follow-up-"));
  const url = "http://127.0.0.1:12402";
  vi.stubEnv("AGENTMEMORY_URL", url);
  vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", "true");
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", dir);
  vi.stubEnv("AGENTMEMORY_CAPTURE_DRAIN_CHILD", "0");
  const spawn = vi.fn(() => ({ on: vi.fn(), unref: vi.fn() }));
  const post = vi.fn(async (_: string, init: RequestInit) => new Response("{}", { status: 201 }));
  vi.stubGlobal("fetch", post);
  vi.resetModules();
  vi.doMock("node:child_process", async importOriginal => ({
    ...await importOriginal<typeof import("node:child_process")>(), spawn,
  }));
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const claimed = vi.fn(async () => { await barrier; return "delivered" as const; });
  appendSpool(url, "first", {}, "timeout");
  const active = drainSpool(url, claimed);
  const followUps: Promise<void>[] = [];
  try {
    expect(claimed).toHaveBeenCalledOnce();
    const { captureObservation, runDrainChild } = await import("../src/hooks/_capture.js");
    expect(await captureObservation({
      project: "p", sessionId: "s", cwd: "/p", hookType: "stop", timestamp: new Date().toISOString(),
      eventId: "evc_final", data: { turn_id: "a", last_assistant_message: "z".repeat(300 * 1024) },
    }, 100)).toBe("spooled");
    expect(spawn).toHaveBeenCalledOnce();
    vi.stubEnv("AGENTMEMORY_CAPTURE_DRAIN_CHILD", "1");
    followUps.push(runDrainChild(), runDrainChild());
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(post).not.toHaveBeenCalled();
    release();
    expect((await active).delivered).toBe(1);
    await Promise.all(followUps);
    expect(post).toHaveBeenCalledOnce();
    expect(JSON.parse(String(post.mock.calls[0][1].body))).toMatchObject({ eventId: "evc_final" });
  } finally {
    release();
    await Promise.allSettled([active, ...followUps]);
    vi.doUnmock("node:child_process");
    vi.unstubAllGlobals();
    vi.resetModules();
    rmSync(dir, { recursive: true, force: true });
  }
});


it.each([false, true])("delivers large turns over HTTP if spooling fails, retention=%s", async enabled => {
  const dir = mkdtempSync(join(tmpdir(), "large-hook-"));
  const { createServer } = await import("node:http");
  const received: string[] = [];
  const routes: string[] = [];
  const server = createServer((req, res) => {
    routes.push(req.url!);
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const { data, eventId } = JSON.parse(body);
      received.push(data.prompt);
      res.statusCode = 202;
      res.end(JSON.stringify({ status: "accepted", eventId }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    vi.stubEnv("AGENTMEMORY_URL", "http://127.0.0.1:" + (server.address() as { port: number }).port);
    vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "true");
    vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", String(enabled));
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", dir);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", enabled ? "1024" : "5242880");
    vi.resetModules();
    const { captureObservation } = await import("../src/hooks/_capture.js");
    const prompt = "x".repeat(300 * 1024);
    const data = { turn_id: "a", prompt };
    const eventId = codexEvent("p", "s", "prompt_submit", data)!.eventId;
    expect(await captureObservation({ project: "p", sessionId: "s", cwd: "/p", hookType: "prompt_submit",
      timestamp: new Date().toISOString(), eventId, data }, 3000)).toBe("delivered");
    expect(received).toEqual([prompt]);
    expect(routes).toEqual(["/agentmemory/codex/observe"]);
    expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining("not delivered"));
  } finally {
    stderr.mockRestore();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["forget", "prune"])("reports failed page cleanup and retries through %s", async retry => {
  const { sdk, kv, send } = retained();
  registerRememberFunction(sdk as never, kv as never);
  const id = (await send("cleanup")).observationId!;
  const pages = KV.turnText("s", id);
  const del = kv.delete;
  let fail = true;
  kv.delete = async (s, k) => {
    if (s === pages && fail) { fail = false; throw new Error("unavailable"); }
    return del(s, k);
  };
  const forget = () => sdk.trigger("mem::forget", { sessionId: "s" });
  expect(await forget()).toMatchObject({ cleanupFailed: 1, cleanupFailures: [expect.objectContaining({ id })] });
  expect(await kv.list(pages)).toHaveLength(1);
  expect(await kv.list(KV.turnPageCleanup)).toHaveLength(1);
  if (retry === "forget") expect(await forget()).toMatchObject({ cleanupFailed: 0 });
  else await registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 }).prune();
  expect(await kv.list(pages)).toHaveLength(0);
  expect(await kv.list(KV.turnPageCleanup)).toHaveLength(0);
});

it("forgets pending capacity retries but allows genuinely new captures", async () => {
  const { sdk, kv, send } = retained();
  registerRememberFunction(sdk as never, kv as never);
  const controller = registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  sdk.fns.set("mem::observe", vi.fn(sdk.fns.get("mem::observe")!).mockResolvedValueOnce({ code: "session_capacity" }));
  expect(await send("old")).toMatchObject({ state: "retrying" });
  const [pending] = await kv.list<InboxRecord>(KV.captureCodexInbox);
  await sdk.trigger("mem::forget", { sessionId: "s" });
  await controller.sweep();
  await sdk.trigger("mem::capture-retry", { all: true });
  expect(await kv.list(KV.observations("s"))).toHaveLength(0);
  expect(await kv.list(KV.sessions)).toHaveLength(0);
  expect(await kv.list(KV.captureCodexInbox)).toHaveLength(0);
  expect(await kv.list(KV.turnText("s", pending.observationId))).toHaveLength(0);
  expect(await kv.get(captureEventScope(pending.key), pending.key)).toMatchObject({ state: "deleted" });
  expect(await send("new")).toMatchObject({ state: "completed" });
});

it.each(["present", "pruned"])("keeps selective forget visible to a turn-wide reader with the receipt %s", async receipt => {
  const { sdk, kv, send } = setup();
  registerRememberFunction(sdk as never, kv as never);
  const first = await send("turn", "prompt_submit", "forget this");
  const key = captureKey("p", "s", first.eventId);
  const prior = captureKey("p", "s", legacyTurnPromptId("p", "s", "turn"));
  if (receipt === "pruned") await kv.delete(captureEventScope(key), key);
  expect(await sdk.trigger("mem::forget", { sessionId: "s", observationIds: [first.observationId] }))
    .toMatchObject({ success: true, deleted: 1 });
  // A pre-upgrade daemon checks only the turn-wide address, even
  // when the sender supplies the new content-specific event ID.
  expect(await kv.get(captureEventScope(prior), prior)).toMatchObject({ state: "deleted", key: prior });
  expect(await send("turn", "prompt_submit", "forget this")).toMatchObject({ status: "duplicate" });
  const sibling = await send("turn", "prompt_submit", "keep this");
  expect(sibling).toMatchObject({ status: "accepted", state: "completed" });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([sibling.observationId]);
  expect(await send("turn", "stop")).toMatchObject({ status: "accepted" });
});

it("does not remove a prompt before its turn-wide deletion guard is durable", async () => {
  const { sdk, kv, send } = setup();
  registerRememberFunction(sdk as never, kv as never);
  const first = await send("turn", "prompt_submit", "forget this");
  const prior = captureKey("p", "s", legacyTurnPromptId("p", "s", "turn"));
  const set = kv.set;
  kv.set = async (scope, key, value) => {
    if (scope === captureEventScope(prior) && key === prior) throw new Error("legacy marker not saved");
    return set(scope, key, value);
  };
  const forget = () => sdk.trigger("mem::forget", { sessionId: "s", observationIds: [first.observationId] });
  expect(await forget()).toMatchObject({ deleted: 0 });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([first.observationId]);
  kv.set = set;
  expect(await forget()).toMatchObject({ deleted: 1 });
  expect(await kv.get(captureEventScope(prior), prior)).toMatchObject({ state: "deleted", key: prior });
});

it.each(["before receipt", "during retry"])("preserves selective forget %s on a retained turn", async timing => {
  const { sdk, kv, send } = retained();
  registerRememberFunction(sdk as never, kv as never);
  const observe = sdk.fns.get("mem::observe")!;
  const forget = (id: string) => sdk.trigger("mem::forget", { sessionId: "s", observationIds: [id] });
  let deletion: unknown;
  sdk.fns.set("mem::observe", async payload => {
    const result = await observe(payload) as { observationId: string };
    if (timing === "during retry") throw new Error("lost acknowledgement");
    deletion = await forget(result.observationId);
    return result;
  });
  const first = await send("selective");
  const id = first.observationId!;
  if (timing === "during retry") {
    expect(first).toMatchObject({ state: "retrying" });
    sdk.fns.set("mem::observe", async payload => {
      deletion = await forget(id);
      return observe(payload);
    });
    await sdk.trigger("mem::capture-retry", { eventId: first.eventId });
  }
  sdk.fns.set("mem::observe", observe);
  expect(deletion).toMatchObject({ success: true, deleted: 1 });
  const key = captureKey("p", "s", first.eventId);
  expect.soft(await send("selective")).toMatchObject({ status: "duplicate", observationId: id });
  expect.soft(await kv.get(captureEventScope(key), key)).toMatchObject({ state: "deleted", observationId: id });
  expect.soft(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect.soft(await kv.listKeys(KV.observations("s"))).toEqual([]);
  expect.soft(await kv.listKeys(KV.turnText("s", id))).toEqual([]);
  expect.soft(getSearchIndex().has(id)).toBe(false);
});

it("does not reindex a forgotten duplicate while retained page cleanup is pending", async () => {
  const { sdk, kv, send } = retained();
  registerRememberFunction(sdk as never, kv as never);
  const id = (await send("duplicate")).observationId!;
  const pages = KV.turnText("s", id);
  const get = kv.get, del = kv.delete;
  let deletion: unknown;
  kv.delete = async (scope, key) => {
    if (scope === pages) throw new Error("cleanup unavailable");
    return del(scope, key);
  };
  kv.get = async <T>(scope: string, key: string) => {
    const row = await get<T>(scope, key);
    if (scope === pages && !deletion) {
      deletion = await sdk.trigger("mem::forget", { sessionId: "s", observationIds: [id] });
    }
    return row;
  };
  expect(await send("duplicate")).toMatchObject({ status: "duplicate" });
  expect(deletion).toMatchObject({ deleted: 1, cleanupFailed: 1 });
  expect(await kv.get(KV.observations("s"), id)).toBeNull();
  expect(await kv.listKeys(KV.turnPageCleanup)).toEqual([pages]);
  expect(getSearchIndex().has(id)).toBe(false);
});

it("isolates ordinary pending Codex turns and enforces a combined byte limit", async () => {
  vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES", "4096");
  const { sdk, kv, post } = retained();
  sdk.fns.set("mem::observe", async () => ({ code: "session_capacity" }));
  const data = { prompt: "x".repeat(2400), turn_id: "a" };
  const results = await Promise.all([post(data), post(data, "other")]);
  expect(results).toContainEqual(expect.objectContaining({ retryable: true, status: "rejected" }));
  expect(await kv.list(KV.captureInbox)).toHaveLength(0);
  expect(await kv.list(KV.captureCodexInbox)).toMatchObject([{ codexTurn: true, capacityBlocked: true }]);
});

it("blocks a capture that reaches observe after the forget fence", async () => {
  const { sdk, kv, send } = retained();
  registerRememberFunction(sdk as never, kv as never);
  const observe = sdk.fns.get("mem::observe")!;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  let reached!: () => void;
  const entered = new Promise<void>(resolve => { reached = resolve; });
  sdk.fns.set("mem::observe", async request => {
    reached();
    await gate;
    return observe(request);
  });
  const pending = send("waiting");
  await entered;
  const set = kv.set;
  let confirm!: () => void;
  const fenced = new Promise<void>(resolve => { confirm = resolve; });
  kv.set = async (scope, key, value) => {
    const result = await set(scope, key, value);
    if (scope === KV.captureSessionForgotten) confirm();
    return result;
  };
  const forget = sdk.trigger("mem::forget", { sessionId: "s" });
  await fenced;
  resume();
  await Promise.all([pending, forget]);
  expect(await kv.list(KV.captureCodexInbox)).toHaveLength(0);
  expect(await kv.list(KV.observations("s"))).toHaveLength(0);
  expect(await kv.list(KV.sessions)).toHaveLength(0);
});

it("accounts for legacy and recovery payloads on cold admission and releases their budget", async () => {
  vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES", "4096");
  const { kv, post } = retained();
  for (const scope of [KV.captureInbox, KV.captureRecoveryInbox]) {
    await kv.set(scope, "fixture", { key: "fixture", payload: { data: "a".repeat(1600) } });
  }
  const data = { turn_id: "cold", prompt: "x".repeat(1200) };
  expect(await post(data)).toMatchObject({ status: "rejected", retryable: true });
  await kv.delete(KV.captureRecoveryInbox, "fixture");
  expect(await post(data)).toMatchObject({ state: "completed" });
});

it.each(["damaged", "staging", "before", "lost", "unknown"])("isolates page generations on restore: %s", async failure => {
  const { kv, send } = retained();
  const id = (await send("repair", "stop", "original")).observationId!;
  const scope = KV.observations("s");
  const pages = KV.turnText("s", id);
  const old = (await kv.get<CompressedObservation>(scope, id))!;
  const originalKeys = await kv.listKeys(pages);
  const backup = { ...old };
  const text = "replacement ".repeat(4000);
  await writeTurnText(mockKV() as never, backup, text);
  if (failure === "damaged") await kv.delete(pages, originalKeys[0]!);
  const set = kv.set, get = kv.get;
  let published = false;
  kv.set = async (s, key, value) => {
    if (s === pages && key.endsWith("1") && failure === "staging") throw new Error("interrupt");
    if (s === scope) {
      if (failure !== "damaged") expect(await readTurnText(kv as never, old)).toBe("original");
      if (failure === "before") throw new Error("interrupt");
    }
    const result = await set(s, key, value);
    if (s === scope && (failure === "lost" || failure === "unknown")) {
      published = true;
      throw new Error("interrupt");
    }
    return result;
  };
  kv.get = async <T>(s: string, key: string) => {
    if (s === scope && published && failure === "unknown") throw new Error("read unavailable");
    return get<T>(s, key);
  };
  const { restoreObservation } = await import("../src/functions/observation-source.js");
  const action = restoreObservation(kv as never, backup, { s: { [id]: text } });
  if (failure === "damaged") await action;
  else await expect(action).rejects.toThrow("interrupt");
  const current = (await get<CompressedObservation>(scope, id))!;
  const committed = failure !== "before" && failure !== "staging";
  expect(await readTurnText(kv as never, current)).toBe(committed ? text : "original");
  if (committed) expect(current.turnText!.gen).not.toBe(old.turnText!.gen);
  if (failure === "unknown") expect(await readTurnText(kv as never, old)).toBe("original");
  else expect(await kv.listKeys(pages)).toHaveLength(current.turnText!.count);
});

it("reads unprefixed legacy pages and rejects malformed generation tokens", async () => {
  const { kv, send } = retained();
  const id = (await send("legacy")).observationId!;
  const row = (await kv.get<CompressedObservation>(KV.observations("s"), id))!;
  const pages = KV.turnText("s", id);
  expect(await kv.listKeys(pages)).toEqual([expect.stringMatching(/^[a-f0-9]+:0$/)]);
  await kv.set(pages, "0", { text: "same sentence" });
  delete row.turnText!.gen;
  expect(await readTurnText(kv as never, row)).toBe("same sentence");
  row.turnText!.gen = "../bad";
  await expect(readTurnText(kv as never, row)).rejects.toThrow(/manifest/);
});

it("paginates retained turns within one session, including logs and full text", async () => {
  const { sdk, kv, send } = retained();
  registerExportImportFunction(sdk as never, kv as never);
  await kv.set(KV.sessions, "s", { id: "s", project: "p", startedAt: new Date().toISOString() });
  const texts = new Map<string, string>();
  for (const term of ["firstpageterm", "secondpageterm"]) {
    const value = "a ".repeat(6000) + term + " b".repeat(6000);
    const id = (await send(term, "stop", value)).observationId!;
    await kv.set(KV.accessLog, id, { memoryId: id, count: 2 });
    texts.set(id, value);
  }
  const target = mockKV();
  getSearchIndex().clear();
  const ids = [...texts.keys()].sort();
  for (const [offset, id] of ids.entries()) {
    const page = await sdk.trigger("mem::export", { observationLimit: 1, observationOffset: offset }) as ExportData;
    expect(page.observationPagination?.s).toEqual({ offset, limit: 1, returned: 1, total: 2, hasMore: !offset, nextOffset: offset ? null : 1 });
    expect(page.observations.s!.map(row => row.id)).toEqual([id]);
    expect(page.turnTextData?.s).toEqual({ [id]: texts.get(id) });
    expect(page.accessLogs?.map(log => log.memoryId)).toEqual([id]);
    const restore = createImporter(target as never);
    expect(await restore({ exportData: page, strategy: "replace" })).toMatchObject({ success: false });
    expect(await restore({ exportData: page, strategy: "merge" })).toMatchObject({ success: true });
  }
  for (const id of ids) {
    const row = (await target.get<CompressedObservation>(KV.observations("s"), id))!;
    expect(await readTurnText(target as never, row)).toBe(texts.get(id));
  }
  for (const term of ["firstpageterm", "secondpageterm"]) expect(getSearchIndex().search(term)).toHaveLength(1);
});

it("suggests observation pagination when retained data alone exceeds the response budget", async () => {
  const { sdk, kv } = retained();
  registerExportImportFunction(sdk as never, kv as never);
  await kv.set(KV.sessions, "s", { id: "s", project: "p" });
  const value = '"'.repeat(8 * 1024 * 1024);
  for (const id of ["d", "c", "b", "a"]) {
    const row = { id, sessionId: "s" };
    await writeTurnText(kv as never, row, value);
    await kv.set(KV.observations("s"), id, row);
  }
  expect(await sdk.trigger("mem::export", { maxSessions: 1 })).toMatchObject({
    oversized: true, error: expect.stringMatching(/observationLimit.*observationOffset/),
  });
  const page = await sdk.trigger("mem::export", { observationLimit: 1 }) as ExportData;
  expect(page.observations.s?.[0]?.id).toBe("a");
  expect(page.turnTextData?.s?.a?.length).toBe(value.length);
}, 30000);

it("keeps queued text if an indexed existing row has lost a page", async () => {
  const { sdk, kv, send } = retained();
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", async payload => {
    await observe(payload);
    throw new Error("lost acknowledgement");
  });
  expect(await send("retry")).toMatchObject({ state: "retrying" });
  sdk.fns.set("mem::observe", observe);
  const [rec] = await kv.list<InboxRecord>(KV.captureCodexInbox);
  expect(getSearchIndex().has(rec.observationId)).toBe(true);
  const pages = KV.turnText("s", rec.observationId);
  await kv.delete(pages, (await kv.listKeys(pages))[0]!);
  await sdk.trigger("mem::capture-retry", { key: rec.key });
  expect(await kv.get(KV.captureCodexInbox, rec.key)).toMatchObject({ status: "retrying", payload: rec.payload });
  expect(await kv.get(captureEventScope(rec.key), rec.key)).toBeNull();
});

it("does not let a stale keyword retry clear the newer session backlog", async () => {
  const { kv, send } = retained();
  await kv.set(KV.sessions, "s", { id: "s", project: "p" });
  const id = (await send("paused")).observationId!;
  const pages = KV.turnText("s", id);
  const get = kv.get;
  let step = 0;
  let resume!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  kv.get = async <T>(scope: string, key: string) => {
    if (scope === pages) {
      step++;
      if (step === 1 || step === 3) throw new Error("unavailable");
      if (step === 2) await paused;
    }
    return get<T>(scope, key);
  };
  vi.useFakeTimers();
  try {
    await rebuildKeywordIndex(kv as never);
    await vi.advanceTimersByTimeAsync(30001);
    expect(step).toBe(2);
    await rebuildKeywordIndex(kv as never);
    expect(getKeywordRetryStatus().failedSessions).toBe(1);
    resume();
    await vi.advanceTimersByTimeAsync(1);
    expect(getKeywordRetryStatus().failedSessions).toBe(1);
    await vi.advanceTimersByTimeAsync(30001);
    expect(getSearchIndex().has(id)).toBe(true);
  } finally { resume(); stopKeywordRebuildRetry(); vi.useRealTimers(); }
});

it("repairs a retained access log on skip retry across local page generations", async () => {
  const { kv, send } = retained();
  const id = (await send("receipt")).observationId!;
  const row = (await kv.get<CompressedObservation>(KV.observations("s"), id))!;
  const log = { memoryId: id, count: 3, lastAt: "2026-01-02T00:00:00Z", recent: [1, 2] };
  const archive: ExportData = {
    version: VERSION, exportedAt: new Date().toISOString(), sessions: [], memories: [], summaries: [],
    observations: { s: [row] }, turnTextData: { s: { [id]: "same sentence" } }, accessLogs: [log],
  };
  const target = mockKV();
  const set = target.set;
  let fail = true;
  target.set = async (scope, key, value) => {
    if (scope === KV.accessLog && fail) { fail = false; throw new Error("log unavailable"); }
    return set(scope, key, value);
  };
  const restore = (data = archive) => createImporter(target as never)({ exportData: structuredClone(data), strategy: "skip" });
  await expect(restore()).rejects.toThrow("log unavailable");
  const current = (await target.get<CompressedObservation>(KV.observations("s"), id))!;
  expect(current.turnText?.gen).not.toBe(row.turnText?.gen);
  const receipt = (await target.listKeys(KV.config)).find(key => key.startsWith("import_access"));
  expect(receipt).toBeDefined();
  await restore({ ...archive, accessLogs: [{ ...log, count: 9 }] });
  expect(await target.get(KV.accessLog, id)).toBeNull();
  expect(await restore()).toMatchObject({ success: true, observations: 0 });
  expect(await target.get(KV.accessLog, id)).toEqual(log);
  expect(await target.get(KV.config, receipt!)).toBeNull();
});

it("reindexes a committed retained import after lost acknowledgement", async () => {
  const { kv, send } = retained();
  const id = (await send("recoverindex", "stop", "oldimportfixture")).observationId!;
  const scope = KV.observations("s");
  const old = (await kv.get<CompressedObservation>(scope, id))!;
  const incoming = { ...old, title: "replacement", narrative: "replacement", facts: [], concepts: [] };
  await writeTurnText(mockKV() as never, incoming, "newimportfixture");
  const archive: ExportData = {
    version: VERSION, exportedAt: new Date().toISOString(), sessions: [], memories: [], summaries: [],
    observations: { s: [incoming] }, turnTextData: { s: { [id]: "newimportfixture" } },
  };
  const set = kv.set;
  kv.set = async (s, k, v) => {
    const result = await set(s, k, v);
    if (s === scope && k === id) throw new Error("ack lost");
    return result;
  };
  expect(getSearchIndex().search("oldimportfixture").map(hit => hit.obsId)).toContain(id);
  await expect(createImporter(kv as never)({ exportData: archive, strategy: "merge" })).rejects.toThrow("ack lost");
  expect(getSearchIndex().search("newimportfixture").map(hit => hit.obsId)).toContain(id);
  expect(getSearchIndex().search("oldimportfixture").map(hit => hit.obsId)).not.toContain(id);
});

it.each(["temporary", "skip", "prune", "newer", "uncommitted", "damaged", "forgotten", "staging-failed", "retry-failed"])(
  "reconciles only a confirmed live turn after an unavailable write receipt (%s)",
  async mode => {
    const { kv, sdk, send } = retained();
    const id = (await send("recover-" + mode, "stop", "sourcefixture")).observationId!;
    const scope = KV.observations("s");
    const old = (await kv.get<CompressedObservation>(scope, id))!;
    const incoming = { ...old, title: "summary", narrative: "summary" };
    const text = "pageonlyfixture";
    await writeTurnText(mockKV() as never, incoming, text);
    const archive: ExportData = {
      version: VERSION, exportedAt: new Date().toISOString(), sessions: [], memories: [], summaries: [],
      observations: { s: [incoming] }, turnTextData: { s: { [id]: text } },
    };
    const idx = getSearchIndex();
    if (mode === "skip" || mode === "temporary") {
      await kv.delete(scope, id);
      idx.remove(id);
    }
    const set = kv.set, get = kv.get;
    let attempted = false;
    let failures = 0;
    kv.set = async (s, key, value) => {
      if (s !== scope || key !== id) return set(s, key, value);
      attempted = true;
      if (mode !== "uncommitted") await set(s, key, value);
      throw new Error("write reply lost");
    };
    kv.get = async <T>(s: string, key: string) => {
      if (attempted && s === scope && key === id && (failures++ === 0 || mode !== "temporary")) {
        throw new Error("verification unavailable");
      }
      return get<T>(s, key);
    };
    const restore = createImporter(kv as never);
    const strategy = mode === "skip" || mode === "temporary" ? "skip" : "merge";
    await expect(restore({ exportData: archive, strategy })).rejects.toThrow("write reply lost");
    kv.set = set;
    kv.get = get;
    const live = (await get<CompressedObservation>(scope, id))!;
    const hits = (term: string) => idx.search(term).some(hit => hit.obsId === id);
    if (mode !== "temporary") {
      expect(hits(text)).toBe(false);
      expect(await kv.list(KV.turnPageCleanup)).toHaveLength(1);
    }
    const prune = () => registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 }).prune();
    if (mode === "skip") {
      expect(await restore({ exportData: archive, strategy: "skip" })).toMatchObject({ success: true, skipped: 1, observations: 0 });
    } else if (mode === "staging-failed") {
      const pages = KV.turnText("s", id);
      const keys = kv.listKeys;
      kv.set = async (s, k, value) => {
        if (s === pages) throw new Error("stage failed");
        return set(s, k, value);
      };
      kv.listKeys = async s => {
        if (s === pages) throw new Error("list failed");
        return keys(s);
      };
      await expect(restore({ exportData: archive, strategy: "merge" })).rejects.toThrow("stage failed");
      kv.set = set;
      kv.listKeys = keys;
      await prune();
    } else if (mode === "retry-failed") {
      let failed = false;
      kv.set = async (s, k, value) => {
        if (s === scope && k === id) {
          failed = true;
          throw new Error("second publish failed");
        }
        return set(s, k, value);
      };
      kv.get = async <T>(s: string, k: string) => {
        if (failed && s === scope && k === id) throw new Error("verification failed");
        return get<T>(s, k);
      };
      await expect(restore({ exportData: archive, strategy: "merge" })).rejects.toThrow("second publish failed");
      kv.set = set;
      kv.get = get;
      await prune();
    } else if (mode === "forgotten") {
      registerRememberFunction(sdk as never, kv as never);
      await sdk.trigger("mem::forget", { sessionId: "s" });
      await prune();
      expect(await kv.get(scope, id)).toBeNull();
    } else if (mode === "newer") {
      await set(scope, id, old);
      const rev = idx.watchRevision(id);
      try { await prune(); expect(rev.isCurrent()).toBe(true); }
      finally { rev.release(); }
    } else if (mode === "damaged") {
      const pages = KV.turnText("s", id);
      const key = live.turnText!.gen + ":0";
      const page = await get(pages, key);
      await kv.delete(pages, key);
      await prune();
      expect(hits(text)).toBe(false);
      expect(await kv.list(KV.turnPageCleanup)).toHaveLength(1);
      await set(pages, key, page);
      await prune();
    } else if (mode !== "temporary") await prune();
    const originalSurvived = mode === "uncommitted" || mode === "newer";
    expect(hits("sourcefixture")).toBe(originalSurvived);
    expect(hits(text)).toBe(!originalSurvived && mode !== "forgotten");
    expect(await kv.list(KV.turnPageCleanup)).toHaveLength(0);
  },
);

it("separates cleanup for delimiters in imported session and observation IDs", async () => {
  const { deferTurnPageCleanup, drainDeletedTurnPages } = await import("../src/capture/event-record.js");
  const kv = mockKV();
  const first = KV.turnText("work:abc", "def");
  const second = KV.turnText("work", "abc:def");
  await kv.set(first, "a:0", { text: "first" });
  await kv.set(second, "b:0", { text: "second" });
  await deferTurnPageCleanup(kv as never, "work:abc", "def");
  await deferTurnPageCleanup(kv as never, "work", "abc:def");
  await drainDeletedTurnPages(kv as never, "work");
  expect(await kv.listKeys(second)).toHaveLength(0);
  expect(await kv.listKeys(first)).toHaveLength(1);
  await drainDeletedTurnPages(kv as never);
  expect(await kv.listKeys(first)).toHaveLength(0);
  expect(await kv.list(KV.turnPageCleanup)).toHaveLength(0);
});

it.each(["prune", "skip"])("allows deletion during deferred repair without restoring the vector (%s)", async mode => {
  const { kv, sdk, send } = retained();
  const id = (await send("repair-vector", "stop", "vectorfixture")).observationId!;
  const row = (await kv.get<CompressedObservation>(KV.observations("s"), id))!;
  await kv.set(KV.turnPageCleanup, KV.turnText("s", id), { sessionId: "s", obsId: id, reindex: [row.turnText!.gen] });
  const { isKeyedLockHeld } = await import("../src/state/keyed-mutex.js");
  const previous = getVectorIndex();
  const provider = getEmbeddingProvider();
  const vectors = new VectorIndex();
  const locks: boolean[] = [];
  registerRememberFunction(sdk as never, kv as never);
  const embed = async () => {
    const held = isKeyedLockHeld("obs:s") || isKeyedLockHeld("obs:a");
    locks.push(held);
    if (!held) await sdk.trigger("mem::forget", { sessionId: "s" });
    return new Float32Array([1, 0]);
  };
  try {
    setVectorIndex(vectors);
    setEmbeddingProvider({ name: "test", dimensions: 2, embed, embedBatch: async () => [await embed()] });
    if (mode === "prune") {
      await registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 }).prune();
    } else {
      const archive: ExportData = {
        version: VERSION, exportedAt: new Date().toISOString(), sessions: [], memories: [], summaries: [],
        observations: { s: [row], a: [] }, turnTextData: { s: { [id]: await readTurnText(kv as never, row) } },
      };
      expect(await createImporter(kv as never)({ exportData: archive, strategy: "skip" })).toMatchObject({ skipped: 1 });
    }
    expect(locks).toEqual([false]);
    expect(await kv.get(KV.observations("s"), id)).toBeNull();
    expect(getSearchIndex().has(id)).toBe(false);
    expect(vectors.has(id)).toBe(false);
  } finally {
    setEmbeddingProvider(provider);
    setVectorIndex(previous);
  }
});

it.each(["delete", "list"])("reclaims abandoned staging pages after failed %s cleanup", async failure => {
  const { kv, sdk, send } = retained();
  const set = kv.set, del = kv.delete, keys = kv.listKeys;
  let broken = true;
  kv.set = async (scope, key, value) => {
    if (broken && scope.startsWith("mem:turn-text:") && key.endsWith(":1")) throw new Error("staging");
    return set(scope, key, value);
  };
  kv.delete = async (scope, key) => {
    if (broken && failure === "delete" && scope.startsWith("mem:turn-text:")) throw new Error("busy");
    return del(scope, key);
  };
  kv.listKeys = async scope => {
    if (broken && failure === "list" && scope.startsWith("mem:turn-text:")) throw new Error("busy");
    return keys(scope);
  };
  const text = "a".repeat(33000);
  const result = await send("abandoned", "stop", text);
  expect(result).toMatchObject({ state: "retrying" });
  const id = result.observationId!;
  const pages = KV.turnText("s", id);
  expect(await keys(pages)).toHaveLength(1);
  expect(await kv.get(KV.turnPageCleanup, KV.turnText("s", id))).toMatchObject({ sessionId: "s", obsId: id });
  broken = false;
  await sdk.trigger("mem::capture-retry", { eventId: result.eventId });
  const live = (await kv.get<CompressedObservation>(KV.observations("s"), id))!;
  expect(await readTurnText(kv as never, live)).toBe(text);
  expect(await keys(pages)).toHaveLength(2);
  expect(await kv.list(KV.turnPageCleanup)).toHaveLength(0);
});

it.each(["current", "legacy"])("cleans abandoned generations but keeps %s pages", async layout => {
  const { kv, send } = retained();
  const id = (await send("drain")).observationId!;
  const row = (await kv.get<CompressedObservation>(KV.observations("s"), id))!;
  const pages = KV.turnText("s", id);
  if (layout === "legacy") {
    await kv.set(pages, "0", { text: "same sentence" });
    delete row.turnText!.gen;
    await kv.set(KV.observations("s"), id, row);
  }
  await kv.set(pages, "dead:0", { text: "stale" });
  await kv.set(KV.turnPageCleanup, KV.turnText("s", id), { sessionId: "s", obsId: id, failedAt: new Date().toISOString() });
  const { drainDeletedTurnPages } = await import("../src/capture/event-record.js");
  expect(await drainDeletedTurnPages(kv as never)).toEqual([]);
  expect(await kv.get(pages, "dead:0")).toBeNull();
  expect(await kv.listKeys(pages)).toHaveLength(1);
  expect(await readTurnText(kv as never, row)).toBe("same sentence");
  expect(await kv.list(KV.turnPageCleanup)).toHaveLength(0);
});

it("reclaims obsolete pages when a replacement has no retained body", async () => {
  const { kv, send } = retained();
  const id = (await send("plain-replacement")).observationId!;
  const scope = KV.observations("s");
  const row = (await kv.get<CompressedObservation>(scope, id))!;
  const pages = KV.turnText("s", id);
  await kv.set(scope, id, { ...row, turnText: undefined });
  await kv.set(KV.turnPageCleanup, KV.turnText("s", id), { sessionId: "s", obsId: id });
  const { drainDeletedTurnPages } = await import("../src/capture/event-record.js");
  expect(await drainDeletedTurnPages(kv as never)).toEqual([]);
  expect(await kv.listKeys(pages)).toHaveLength(0);
  expect(await kv.list(KV.turnPageCleanup)).toHaveLength(0);
  expect(await kv.get(scope, id)).toMatchObject({ id });
});

it.each(["stage", "publish"])("preserves the original vector and keyword entry on a failed %s", async phase => {
  const { kv, send } = retained();
  const id = (await send("failed-restore", "stop", "intactkeyword")).observationId!;
  const scope = KV.observations("s");
  const old = (await kv.get<CompressedObservation>(scope, id))!;
  const incoming = { ...old, title: "other", narrative: "other" };
  await writeTurnText(mockKV() as never, incoming, "replacement");
  const archive: ExportData = {
    version: VERSION, exportedAt: new Date().toISOString(), sessions: [], memories: [], summaries: [],
    observations: { s: [incoming] }, turnTextData: { s: { [id]: "replacement" } },
  };
  const original = getVectorIndex();
  const vectors = new VectorIndex();
  vectors.add(id, "s", new Float32Array([1, 0]));
  setVectorIndex(vectors);
  const revision = getSearchIndex().watchRevision(id);
  try {
    const set = kv.set;
    kv.set = async (s, key, value) => {
      if (s === (phase === "stage" ? KV.turnText("s", id) : scope)) throw new Error("unavailable");
      return set(s, key, value);
    };
    await expect(createImporter(kv as never)({ exportData: archive, strategy: "merge" })).rejects.toThrow("unavailable");
    expect(await kv.get(scope, id)).toEqual(old);
    expect(await readTurnText(kv as never, old)).toBe("intactkeyword");
    expect(vectors.has(id)).toBe(true);
    expect(revision.isCurrent()).toBe(true);
  } finally {
    revision.release();
    setVectorIndex(original);
  }
});

it.each(["cleared", "deferred", "replaced", "during read", "during cleanup", "before invalidation"])("skips stale retained work before indexing a later row (%s)", async mode => {
  const { kv, send } = retained();
  const id = (await send("outdated", "stop", "discardfixture")).observationId!;
  const nextId = (await send("later", "stop", "survivorfixture")).observationId!;
  const scope = KV.observations("s");
  const old = (await kv.get<CompressedObservation>(scope, id))!;
  const next = (await kv.get<CompressedObservation>(scope, nextId))!;
  const pages = KV.turnText("s", id);
  const idx = getSearchIndex();
  idx.clear();
  const remove = async () => {
    await kv.delete(scope, id);
    if (mode !== "before invalidation") idx.remove(id);
    if (mode === "cleared" || mode === "during read") await clearDeletedTurnPages(kv as never, "s", id, old.turnText);
  };
  if (mode === "during read" || mode === "during cleanup" || mode === "before invalidation") {
    const get = kv.get;
    kv.get = async <T>(s: string, k: string) => {
      if (s === pages) await remove();
      return get<T>(s, k);
    };
  } else {
    await remove();
    if (mode === "replaced") {
      const updated = {
        ...old, turnText: undefined, source: undefined, title: "replacementfixture", narrative: "replacementfixture",
        subtitle: undefined, facts: [], concepts: [], files: [],
      };
      await kv.set(scope, id, updated);
      idx.add(updated);
    }
  }
  expect(await indexRecords([old, next], [], kv as never)).toBe(1);
  expect(idx.search("survivorfixture").map(hit => hit.obsId)).toContain(nextId);
  expect(idx.search("discardfixture")).toHaveLength(0);
  if (mode === "replaced") expect(idx.search("replacementfixture").map(hit => hit.obsId)).toContain(id);
  else expect(idx.has(id)).toBe(false);
});

it.each([1, ""])("keeps cleanup pending for an unreadable manifest (%j)", async gen => {
  const { kv, send } = retained();
  const id = (await send("invalid-generation")).observationId!;
  const scope = KV.observations("s");
  const row = (await kv.get<CompressedObservation>(scope, id))!;
  const pages = KV.turnText("s", id);
  const original = await kv.listKeys(pages);
  expect(original.length).toBeGreaterThan(0);
  await kv.set(scope, id, { ...row, turnText: { ...row.turnText, gen } });
  await kv.set(KV.turnPageCleanup, KV.turnText("s", id), { sessionId: "s", obsId: id });
  const { drainDeletedTurnPages } = await import("../src/capture/event-record.js");
  expect(await drainDeletedTurnPages(kv as never)).toHaveLength(1);
  expect(await kv.listKeys(pages)).toEqual(original);
  expect(await kv.list(KV.turnPageCleanup)).toHaveLength(1);
});

it("keeps the same recovery pages through repeated failed reads until publication is verified", async () => {
  const { kv, send } = retained();
  const id = (await send("pending-cleanup")).observationId!;
  const scope = KV.observations("s");
  const row = (await kv.get<CompressedObservation>(scope, id))!;
  const pages = KV.turnText("s", id);
  const original = await kv.listKeys(pages);
  await kv.set(pages, "dead:0", { text: "previous generation" });
  const marker = { sessionId: "s", obsId: id };
  await kv.set(KV.turnPageCleanup, pages, marker);
  const { drainDeletedTurnPages } = await import("../src/capture/event-record.js");
  const ref = row.turnText!;
  for (const damage of [
    { id: "other" }, { sessionId: "other" }, { turnText: null },
    { turnText: { ...ref, gen: "a" } }, { turnText: { ...ref, gen: undefined } },
    { turnText: { ...ref, count: 0 } }, { turnText: { ...ref, count: 2 } },
    { turnText: { ...ref, bytes: 1 } }, { turnText: { ...ref, sha256: "0".repeat(64) } },
  ]) {
    await kv.set(scope, id, { ...row, ...damage });
    expect(await drainDeletedTurnPages(kv as never), JSON.stringify(damage)).toHaveLength(1);
    expect(await kv.listKeys(pages)).toEqual([...original, "dead:0"]);
    expect(await kv.get(KV.turnPageCleanup, pages)).toEqual(marker);
  }

  await kv.set(scope, id, row);
  expect(await drainDeletedTurnPages(kv as never)).toEqual([]);
  expect(await kv.listKeys(pages)).toEqual(original);
  expect(await kv.get(KV.turnPageCleanup, pages)).toBeNull();
  expect(await readTurnText(kv as never, row)).toBe("same sentence");
});

it("restores later rows while a skipped turn still needs repair", async () => {
  const { kv, send } = retained();
  const id = (await send("damaged", "stop", "brokenfixture")).observationId!;
  const nextId = (await send("independent", "stop", "healthyfixture")).observationId!;
  const scope = KV.observations("s");
  const existing = (await kv.get<CompressedObservation>(scope, id))!;
  const next = (await kv.get<CompressedObservation>(scope, nextId))!;
  const pages = KV.turnText("s", id);
  const page = (await kv.listKeys(pages))[0];
  const contents = await kv.get(pages, page);
  const marker = { sessionId: "s", obsId: id, reindex: [existing.turnText!.gen] };
  await kv.set(KV.turnPageCleanup, pages, marker);
  await kv.delete(pages, page);
  await kv.delete(scope, nextId);
  getSearchIndex().clear();
  const archive: ExportData = {
    version: VERSION, exportedAt: new Date().toISOString(), sessions: [], memories: [], summaries: [],
    observations: { s: [existing, next] }, turnTextData: { s: { [id]: "brokenfixture", [nextId]: "healthyfixture" } },
  };
  const restore = () => createImporter(kv as never)({ exportData: archive, strategy: "skip" });
  expect(await restore()).toMatchObject({ success: false, skipped: 1, pendingRepairs: 1, observations: 1 });
  expect(await kv.get(scope, id)).toEqual(existing);
  expect(await kv.get(pages, page)).toBeNull();
  expect(await kv.get(KV.turnPageCleanup, pages)).toEqual(marker);
  expect(getSearchIndex().search("healthyfixture").map(hit => hit.obsId)).toContain(nextId);
  await kv.set(pages, page, contents);
  expect(await restore()).toMatchObject({ success: true, skipped: 2, observations: 0 });
  expect(await kv.get(KV.turnPageCleanup, pages)).toBeNull();
  expect(getSearchIndex().search("brokenfixture").map(hit => hit.obsId)).toContain(id);
});

it("reports a damaged live turn after indexing later valid observations", async () => {
  const { kv, send } = retained();
  const id = (await send("broken", "stop", "brokenfixture")).observationId!;
  const nextId = (await send("healthy", "stop", "healthyfixture")).observationId!;
  const rows = await kv.list<CompressedObservation>(KV.observations("s"));
  const pages = KV.turnText("s", id);
  await kv.delete(pages, (await kv.listKeys(pages))[0]);
  const idx = getSearchIndex();
  idx.clear();
  await expect(indexRecords(rows, [], kv as never)).rejects.toThrow("Missing or invalid turn text page");
  expect(idx.has(id)).toBe(false);
  expect(idx.search("healthyfixture").map(hit => hit.obsId)).toContain(nextId);
});

it("drains turn cleanup without a whole-scope response and skips markers that vanished", async () => {
  const { kv } = retained();
  const { drainDeletedTurnPages } = await import("../src/capture/event-record.js");
  const first = KV.turnText("s", "a");
  const second = KV.turnText("t", "b");
  await kv.set(first, "page0", "old");
  await kv.set(second, "page0", "next");
  await kv.set(KV.turnPageCleanup, first, { sessionId: "s", obsId: "a" });
  await kv.set(KV.turnPageCleanup, second, { sessionId: "t", obsId: "b" });
  const keys = kv.listKeys;
  kv.listKeys = async scope => scope === KV.turnPageCleanup ? ["gone", ...await keys(scope)] : keys(scope);
  kv.list = async () => { throw new Error("frame too large"); };
  expect(await drainDeletedTurnPages(kv as never, "s")).toEqual([]);
  expect(await keys(first)).toEqual([]);
  expect(await keys(second)).toEqual(["page0"]);
  expect(await drainDeletedTurnPages(kv as never)).toEqual([]);
  expect(await keys(KV.turnPageCleanup)).toEqual([]);
  expect(await keys(second)).toEqual([]);
});

it("prunes expired forget fences without loading the scope or removing a newer fence", async () => {
  const { sdk, kv } = retained();
  const controller = registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const scope = KV.captureSessionForgotten;
  for (const sessionId of ["expired", "renewed", "bad-time", "wrong-id"]) {
    await kv.set(scope, sessionId, {
      sessionId: sessionId === "wrong-id" ? "other" : sessionId,
      forgottenAtMs: sessionId === "bad-time" ? "invalid" : 1,
    });
  }
  const list = kv.list;
  kv.list = async <T>(name: string) => {
    if (name === scope) throw new Error("frame too large");
    return list<T>(name);
  };
  const get = kv.get;
  const newer = { sessionId: "renewed", forgottenAtMs: Date.now() };
  kv.get = async <T>(name: string, key: string) => {
    const row = await get<T>(name, key);
    if (name === scope && key === "renewed") await kv.set(scope, key, newer);
    return row;
  };
  await controller.prune();
  expect(await get(scope, "expired")).toBeNull();
  expect(await get(scope, "renewed")).toEqual(newer);
  expect(await get(scope, "bad-time")).not.toBeNull();
  expect(await get(scope, "wrong-id")).not.toBeNull();
});
