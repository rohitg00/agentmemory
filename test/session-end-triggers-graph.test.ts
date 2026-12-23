import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { registerApiTriggers } from "../src/triggers/api.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

describe("api::session::end → event::session::stopped", () => {
  const api = readFileSync("src/triggers/api.ts", "utf-8");

  it("api::session::end fires event::session::stopped after kv.update", () => {
    expect(api).toMatch(
      /api::session::end[\s\S]*?kv\.update\(KV\.sessions[\s\S]*?function_id:\s*"event::session::stopped"/,
    );
  });

  it("event::session::stopped trigger payload includes sessionId", () => {
    expect(api).toMatch(
      /function_id:\s*"event::session::stopped",\s*payload:\s*\{\s*sessionId\s*\}/,
    );
  });

  it("event::session::stopped uses TriggerAction.Void for fire-and-forget", () => {
    expect(api).toMatch(
      /function_id:\s*"event::session::stopped"[\s\S]*?action:\s*TriggerAction\.Void\(\)/,
    );
  });
});

describe("api::graph-build endpoint", () => {
  const api = readFileSync("src/triggers/api.ts", "utf-8");

  it("registers api::graph-build function", () => {
    expect(api).toMatch(/registerFunction\("api::graph-build"/);
  });

  it("registers HTTP trigger at /agentmemory/graph/build", () => {
    expect(api).toMatch(
      /api_path:\s*"\/agentmemory\/graph\/build",\s*http_method:\s*"POST"/,
    );
  });
});

describe("graph build cursor over REST", () => {
  it("passes a cursor on and refuses one that is not a string", async () => {
    const sdk = mockSdk({ looseTrigger: true });
    registerApiTriggers(sdk as never, mockKV() as never);
    const payloads: unknown[] = [];
    sdk.fns.set("mem::graph-build", async (payload: unknown) => { payloads.push(payload); return { success: true }; });
    const post = async (body: object) => (await sdk.fns.get("api::graph-build")!({ body, headers: {}, query_params: {} }) as { status_code: number }).status_code;
    expect(await post({ cursor: "s2" })).toBe(200);
    expect(await post({})).toBe(200);
    expect(payloads).toEqual([expect.objectContaining({ cursor: "s2" }), expect.not.objectContaining({ cursor: expect.anything() })]);
    for (const cursor of [2, "", null]) expect(await post({ cursor })).toBe(400);
    expect(payloads).toHaveLength(2);
  });
});

describe("graph build answers over REST", () => {
  const build = async (answer: () => Promise<unknown>, body: object = {}) => {
    const sdk = mockSdk({ looseTrigger: true });
    registerApiTriggers(sdk as never, mockKV() as never);
    const payloads: unknown[] = [];
    sdk.fns.set("mem::graph-build", async (payload: unknown) => { payloads.push(payload); return answer(); });
    const response = await sdk.fns.get("api::graph-build")!({ body, headers: {}, query_params: {} }) as { status_code: number; body: { error?: string } };
    return { ...response, payloads };
  };

  it("tells a running build, a failed one and one that gave no answer apart", async () => {
    expect((await build(async () => ({ success: false, busy: true }))).status_code).toBe(409);
    expect((await build(async () => ({ success: false, error: "store" }))).status_code).toBe(500);
    const late = await build(async () => { throw Object.assign(new Error("invocation timed out"), { code: "timeout" }); });
    expect(late).toMatchObject({ status_code: 500, body: { error: expect.stringContaining("invocation timed out") } });
    const missing = await build(async () => { throw Object.assign(new Error("no such function"), { code: "function_not_found" }); });
    expect(missing.body.error).toBe("Knowledge graph not enabled");
  });

  it("limits a batch to what one prompt takes", async () => {
    expect((await build(async () => ({ success: true }), { batchSize: 500 })).payloads).toEqual([expect.objectContaining({ batchSize: 25 })]);
  });
});

describe("snapshot restore over REST", () => {
  it("does not say that snapshots are off when a restore takes too long", async () => {
    const sdk = mockSdk({ looseTrigger: true });
    registerApiTriggers(sdk as never, mockKV() as never);
    sdk.fns.set("mem::snapshot-restore", async () => { throw Object.assign(new Error("invocation timed out"), { code: "timeout" }); });
    const response = await sdk.fns.get("api::snapshot-restore")!({ body: { commitHash: "abc1234", mode: "replace" }, headers: {}, query_params: {} });
    expect(response).toMatchObject({ status_code: 500, body: { success: false, error: expect.stringMatching(/can still be running.*"Before restoring abc1234"/s) } });
  });

  it("refuses a mode it does not know instead of merging", async () => {
    const sdk = mockSdk({ looseTrigger: true });
    registerApiTriggers(sdk as never, mockKV() as never);
    const payloads: unknown[] = [];
    sdk.fns.set("mem::snapshot-restore", async (payload: unknown) => { payloads.push(payload); return { success: true }; });
    const post = async (body: object) => (await sdk.fns.get("api::snapshot-restore")!({ body, headers: {}, query_params: {} }) as { status_code: number }).status_code;
    for (const body of [{}, { commitHash: 7 }, { commitHash: "abc1234", mode: "replce" }, { commitHash: "abc1234", mode: 1 }]) expect(await post(body)).toBe(400);
    expect(await post({ commitHash: "abc1234" })).toBe(200);
    expect(await post({ commitHash: "abc1234", mode: "replace", force: true })).toBe(200);
    expect(payloads).toEqual([{ commitHash: "abc1234", mode: undefined, force: false }, { commitHash: "abc1234", mode: "replace", force: true }]);
  });
});

describe("agentmemory status no longer depends on /export", () => {
  const cli = readFileSync("src/cli.ts", "utf-8");

  it("status uses count-only memories endpoint instead of export", () => {
    expect(cli).toMatch(/apiFetch<any>\(base,\s*"memories\?count=true"\)/);
    expect(cli).not.toMatch(/apiFetch<any>\(base,\s*"export"\)/);
  });

  it("status derives obsCount from sessions[].observationCount", () => {
    expect(cli).toMatch(
      /sessionList\.reduce\([\s\S]*?observationCount/,
    );
  });

  it("status reads memCount from memoriesRes.latestCount (count endpoint)", () => {
    expect(cli).toMatch(/memoriesRes\?\.latestCount\s*\?\?\s*memoriesRes\?\.total/);
  });
});
