import { getSearchIndex, rebuildKeywordIndex } from "../src/functions/search.js";
import { markCaptureEventDeleted } from "../src/capture/event-record.js";
import { readTurnText } from "../src/functions/observation-source.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockKV, mockSdk } from "./helpers/mocks.js";
import { KV } from "../src/state/schema.js";
import { registerObserveFunction, checkTurnCapacity } from "../src/functions/observe.js";
import { registerCaptureFunctions } from "../src/functions/capture.js";
import { codexEvent } from "../src/capture/event-id.js";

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
  }) as Promise<any>;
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
  const rows = await kv.list<any>(KV.observations("s"));
  expect(rows.map(o => o.codexTurn)).toEqual([
    { turnId: "turn-a", role: "assistant", event: "stop" },
    { turnId: "turn-a", role: "user", event: "prompt_submit" },
    { turnId: "turn-b", role: "assistant", event: "stop" },
  ]);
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
  expect(results.map(r => r.state).sort()).toEqual(["completed", "retrying"]);
  const [pending] = await kv.list<any>(KV.captureInbox);
  expect(pending.payload.data.last_assistant_message).toBe("same sentence");
  expect((await send(pending.payload.data.turn_id)).status).toBe("duplicate");
  for (let i=0; i<6; i++) await sdk.trigger("mem::capture-retry", { key: pending.key });
  expect((await kv.list<any>(KV.captureInbox)).map(r => r.status)).toEqual(["retrying"]);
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
      expect(result.state).toBe("completed");
      const row = await kv.get<any>(KV.observations("s"), result.observationId);
      expect(row.turnText?.bytes).toBe(size);
      expect(await readTurnText(kv as never, row)).toBe(body);
      expect(search.search(word).map(entry => entry.obsId)).toEqual([result.observationId]);
    }
    search.clear();
    await rebuildKeywordIndex(kv as never);
    expect(search.search("centrewitness8388609")).toHaveLength(1);
    const target = (await kv.list<any>(KV.observations("s")))[0];
    const scope = KV.turnText("s", target.id);
    await markCaptureEventDeleted(Object.assign(kv, {
      listKeys: async (name: string) => [...(kv.store.get(name)?.keys() ?? [])],
    }) as never, target);
    expect(await kv.list(scope)).toHaveLength(0);
  }, 60000);

  it("scrubs before chunking, retains partial writes for retry and publishes only complete turns", async () => {
    const { send, kv, sdk } = setup();
    vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", "true");
    const set = kv.set;
    let fail = true;
    kv.set = async (scope, key, value) => {
      if (scope.startsWith("mem:turn-text:") && key === "1" && fail) {
        fail = false;
        throw new Error("interrupted");
      }
      return set(scope, key, value);
    };
    const body = " ".repeat(32763) + "한글😀 <private>secretfixture</private> recoveryfixture";
    const result = await send("partial", "prompt_submit", body);
    expect(result.state).toBe("retrying");
    expect(await kv.list(KV.observations("s"))).toHaveLength(0);
    await sdk.trigger("mem::capture-retry", { eventId: result.eventId });
    const [row] = await kv.list<any>(KV.observations("s"));
    expect(await readTurnText(kv as never, row)).toBe(body.replace("<private>secretfixture</private>", "[REDACTED]"));
    const scope = KV.turnText("s", row.id);
    await kv.set(scope, "1", "bad");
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
