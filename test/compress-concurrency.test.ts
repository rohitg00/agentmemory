import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { getCompressConcurrency, registerCompressFunction, type CompressResult } from "../src/functions/compress.js";
import { HARD_BUDGET_CAP_MS } from "../src/providers/_fetch.js";
import { KV } from "../src/state/schema.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const xml = "<observation><type>file_edit</type><title>Edit</title><facts><fact>f</fact></facts><narrative>Changed a file.</narrative><concepts></concepts><files></files><importance>5</importance></observation>";

async function setup() {
  const kv = mockKV();
  const sdk = mockSdk();
  let active = 0;
  let peak = 0;
  const finish: Array<() => void> = [];
  const compress = vi.fn(async () => {
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => finish.push(resolve));
    active--;
    return xml;
  });
  registerCompressFunction(sdk as never, kv as never, { name: "test", compress, summarize: vi.fn() } as never);
  const run = async (id: string, queued = true) => {
    await kv.set(KV.observations(`s-${id}`), id, {
      id, sessionId: `s-${id}`, timestamp: "2026-12-22T10:00:00.000Z", hookType: "post_tool_use",
      toolName: "Edit", toolInput: { file: "a" }, toolOutput: "done", raw: {},
    });
    return sdk.trigger("mem::compress", { observationId: id, sessionId: `s-${id}`, queued }) as Promise<CompressResult>;
  };
  return { run, compress, finish, peak: () => peak };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("live compression", () => {
  it("runs a bounded number of LLM calls at once and still finishes every observation", async () => {
    vi.stubEnv("AGENTMEMORY_COMPRESS_CONCURRENCY", "2");
    const { run, compress, finish, peak } = await setup();
    const all = Promise.all(Array.from({ length: 7 }, (_, i) => run(`o${i}`)));
    for (let done = 0; done < 7; done++) {
      await vi.waitFor(() => expect(finish.length).toBeGreaterThan(done));
      finish[done]!();
    }
    expect((await all).every((result) => result.success)).toBe(true);
    expect(compress).toHaveBeenCalledTimes(7);
    expect(peak()).toBe(2);
  });

  it("does not hold back a retry that a user asked for", async () => {
    vi.stubEnv("AGENTMEMORY_COMPRESS_CONCURRENCY", "1");
    const { run, finish, compress } = await setup();
    const live = run("live");
    await vi.waitFor(() => expect(compress).toHaveBeenCalledTimes(1));
    const retry = run("retry", false);
    await vi.waitFor(() => expect(compress).toHaveBeenCalledTimes(2));
    finish.forEach((done) => done());
    expect((await Promise.all([live, retry])).every((result) => result.success)).toBe(true);
  });

  it("starts the timeout when the call starts, not while it waits", async () => {
    vi.stubEnv("AGENTMEMORY_COMPRESS_CONCURRENCY", "1");
    vi.stubEnv("AGENTMEMORY_COMPRESS_TIMEOUT_MS", "1000");
    vi.useFakeTimers();
    const { run, finish } = await setup();
    const first = run("first");
    const second = run("second");
    await vi.advanceTimersByTimeAsync(900);
    finish[0]!();
    await vi.advanceTimersByTimeAsync(900);
    finish[1]!();
    expect((await Promise.all([first, second])).map((result) => result.success)).toEqual([true, true]);
  });

  it("keeps the slot of a timed-out call until its request ends", async () => {
    vi.stubEnv("AGENTMEMORY_COMPRESS_CONCURRENCY", "1");
    vi.stubEnv("AGENTMEMORY_COMPRESS_TIMEOUT_MS", "1000");
    vi.useFakeTimers();
    const { run, compress, finish, peak } = await setup();
    const slow = run("slow");
    const next = run("next");
    await vi.advanceTimersByTimeAsync(1500);
    expect(await slow).toMatchObject({ success: false, error: "compression_timeout" });
    expect(compress).toHaveBeenCalledTimes(1);
    finish[0]!();
    await vi.advanceTimersByTimeAsync(1);
    expect(compress).toHaveBeenCalledTimes(2);
    finish[1]!();
    await vi.advanceTimersByTimeAsync(1);
    expect(await next).toMatchObject({ success: true });
    expect(peak()).toBe(1);
  });

  it("turns a call away when too many are waiting", async () => {
    vi.stubEnv("AGENTMEMORY_COMPRESS_CONCURRENCY", "1");
    const { run, compress } = await setup();
    void run("running");
    await vi.waitFor(() => expect(compress).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 1000; i++) void run(`w${i}`);
    expect(await run("late")).toMatchObject({ success: false, error: "compression_backlog", retryable: true });
    expect(compress).toHaveBeenCalledTimes(1);
  });

  it("gives up the slot of a call that never ends", async () => {
    vi.stubEnv("AGENTMEMORY_COMPRESS_CONCURRENCY", "1");
    vi.stubEnv("AGENTMEMORY_COMPRESS_TIMEOUT_MS", "1000");
    vi.useFakeTimers();
    const { run, compress } = await setup();
    void run("stuck");
    void run("next");
    await vi.advanceTimersByTimeAsync(HARD_BUDGET_CAP_MS);
    expect(compress).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1100);
    expect(compress).toHaveBeenCalledTimes(2);
  });

  it.each([["", 4], ["0", 4], ["abc", 4], ["65", 4], ["1", 1], ["64", 64]])("reads the limit %j as %i", (value, expected) => {
    vi.stubEnv("AGENTMEMORY_COMPRESS_CONCURRENCY", value);
    expect(getCompressConcurrency()).toBe(expected);
  });
});

it.each([false, true])("handles missing pages, missing before claim=%s", async missing => {
  const kv = mockKV();
  const sdk = mockSdk();
  const pages = KV.turnText("s", "id");
  const losePage = async () => kv.delete(pages, (await kv.listKeys(pages))[0]!);
  registerCompressFunction(sdk as never, kv as never, { name: "test", compress: async () => { await losePage(); return xml; }, summarize: vi.fn() } as never);
  const scope = KV.observations("s");
  const row = {
    id: "id", sessionId: "s", timestamp: "2026-12-22T10:00:00.000Z", title: "Edit", narrative: "edit", facts: [], concepts: [], files: [],
    compression: { status: "pending" }, source: { hookType: "post_tool_use", toolName: "Edit", toolInput: { file: "a" }, toolOutput: "done" }
  };
  const { writeTurnText } = await import("../src/functions/observation-source.js");
  await writeTurnText(kv as never, row, "source text");
  await kv.set(scope, "id", row);
  if (missing) await losePage();
  const result = await sdk.trigger("mem::compress", { sessionId: "s", observationId: "id" }) as CompressResult;
  if (missing) {
    expect(result).toMatchObject({ success: false, error: "source_unavailable" });
    expect(await kv.get(scope, "id")).toMatchObject({ compression: { status: "failed", error: "source_unavailable" } });
  }
  expect(result).not.toMatchObject({ error: "observation_changed", skipped: true });
  expect(await kv.get(scope, "id")).not.toMatchObject({ compression: { status: "complete" } });
});
