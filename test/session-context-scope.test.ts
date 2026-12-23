import { afterEach, describe, expect, it, vi } from "vitest";
import { registerContextFunction } from "../src/functions/context.js";
import { KV } from "../src/state/schema.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const project = "alpha";
const current = { sessionId: "new", project };
const timestamp = "2026-01-01T00:00:00Z";

async function fixture() {
  const kv = mockKV();
  const sdk = mockSdk();
  registerContextFunction(sdk as never, kv as never, 4000);
  registerApiTriggers(sdk as never, kv as never);
  for (const [id, agentId, name] of [
    ["codex", "codex", project],
    ["dsh", "dsh", project],
    ["daemon", "architect", project],
    ["other", "dsh", "beta"],
  ]) {
    await kv.set(KV.sessions, id, { id, project: name, agentId, startedAt: timestamp });
    if (id === "codex") {
      await kv.set(KV.observations(id), "obs", {
        id: "obs", type: "decision", title: "history-codex", importance: 8,
      });
    } else {
      await kv.set(KV.summaries, id, {
        title: `history-${id}`, narrative: "saved decision", keyDecisions: [], filesModified: [], createdAt: timestamp,
      });
    }
  }
  const call = async (route: string, body: Record<string, unknown>, query_params = {}) => {
    const response = await sdk.trigger(route, { body, query_params }) as { status_code: number; body: { context: string } };
    expect(response.status_code).toBe(200);
    return response.body.context.match(/history-\w+/g)?.sort();
  };
  return { kv, sdk, call };
}

describe("session context scope", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
  const all = ["history-codex", "history-daemon", "history-dsh"];
  const dsh = { agentId: "dsh", contextScope: "default" };
  it.each([
    { mode: "shared", tag: "architect", fields: { contextScope: "default" }, writer: "architect", history: all },
    { mode: "isolated", tag: "architect", fields: {}, writer: "architect", history: ["history-daemon"] },
    { mode: "shared", tag: "architect", fields: dsh, writer: "dsh", history: all },
    { mode: "shared", tag: "", fields: dsh, writer: "dsh", history: all },
    { mode: "isolated", tag: "architect", fields: dsh, writer: "dsh", history: ["history-dsh"] },
    { mode: "isolated", tag: "", fields: dsh, writer: "dsh", history: ["history-dsh"] },
    { mode: "shared", tag: "architect", fields: { agentId: "codex" }, writer: "codex", history: ["history-codex"] },
  ])("uses the same history at startup and retry in $mode mode with AGENT_ID=$tag and $fields", async ({ mode, tag, fields, writer, history }) => {
    vi.stubEnv("AGENT_ID", tag);
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", mode);
    const { kv, call } = await fixture();
    const request = { ...current, ...fields };
    expect(await call("api::session::start", { ...request, cwd: "/work/alpha" })).toEqual(history);
    expect(await kv.get(KV.sessions, current.sessionId)).toMatchObject({ agentId: writer });
    expect(await call("api::context", request)).toEqual(history);
  });

  it("keeps legacy startup scoped even when ten newer sessions belong to another agent", async () => {
    vi.stubEnv("AGENT_ID", "architect");
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
    const { kv, call } = await fixture();
    for (let i = 0; i < 10; i++) {
      const id = `recent${i}`;
      const startedAt = new Date(Date.parse(timestamp) + (i + 1) * 1000).toISOString();
      await kv.set(KV.sessions, id, { id, project, agentId: "developer", startedAt });
      await kv.set(KV.summaries, id, {
        title: `history-${id}`, narrative: "recent", keyDecisions: [], filesModified: [], createdAt: startedAt,
      });
    }
    expect(await call("api::session::start", { ...current, cwd: "/alpha" })).toEqual(["history-daemon"]);
    expect(await kv.get(KV.sessions, current.sessionId)).toMatchObject({ agentId: "architect" });
  });

  it("preserves an explicit query filter for default project context", async () => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
    const { call } = await fixture();
    expect(await call("api::context", { ...current, ...dsh }, { agentId: "codex" })).toEqual(["history-codex"]);
  });

  it.each([
    { daemon: "", project: "beta", agentId: "dsh" },
    { daemon: "", project, agentId: "operator" },
    { daemon: "operator", project, agentId: undefined },
    { daemon: "", project, agentId: undefined },
  ])("rejects conflicting isolated starts and ends for $project/$agentId with daemon '$daemon'", async (input) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(timestamp));
    vi.stubEnv("AGENTMEMORY_FINALIZE_IDLE_MS", "60000");
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    vi.stubEnv("AGENT_ID", input.daemon);
    const { kv, sdk, call } = await fixture();
    const owner = { sessionId: "dsh", project, cwd: "/alpha", agentId: "dsh" };
    await call("api::session::start", owner);
    await kv.set(KV.observations("dsh"), "old", { id: "old", title: "history-old", importance: 8 });
    const before = structuredClone(kv.store);
    const trigger = vi.spyOn(sdk, "trigger");
    const body = { ...owner, project: input.project, agentId: input.agentId };
    for (const offset of [0, -60_000]) {
      vi.setSystemTime(Date.parse(timestamp) + offset);
      expect(await sdk.trigger("api::session::start", { body })).toMatchObject({ status_code: 409 });
    }
    for (const final of [false, true]) {
      expect(await sdk.trigger("api::session::end", { body: { ...body, final } })).toMatchObject({ status_code: 409 });
    }
    expect(trigger).toHaveBeenCalledTimes(4);
    expect(kv.store).toEqual(before);
    expect(await call("api::context", { ...current, agentId: "dsh" })).toEqual(["history-dsh"]);
  });

  it.each([
    { mode: "isolated", daemon: "operator", fields: { project, agentId: "dsh" } },
    { mode: "isolated", daemon: "dsh", fields: {} },
    { mode: "shared", daemon: "", fields: { project: "beta", agentId: "operator" } },
  ])("allows deferred and final ends in $mode mode with daemon '$daemon' and $fields", async ({ mode, daemon, fields }) => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", mode);
    vi.stubEnv("AGENT_ID", daemon);
    vi.stubEnv("AGENTMEMORY_FINALIZE_IDLE_MS", "60000");
    const { sdk, kv } = await fixture();
    const stopped = vi.fn();
    sdk.registerFunction("event::session::stopped", stopped);
    const end = (final: boolean) => sdk.trigger("api::session::end", { body: { sessionId: "dsh", ...fields, final } });
    expect(await end(false)).toMatchObject({ status_code: 200, body: { reason: "deferred" } });
    expect(stopped).not.toHaveBeenCalled();
    expect(await end(true)).toMatchObject({ status_code: 200, body: { ended: true } });
    expect(await kv.get(KV.sessions, "dsh")).toMatchObject({ status: "completed", project, agentId: "dsh" });
    expect(stopped).toHaveBeenCalledTimes(1);
  });

  it("accepts a late agent tag and a directory move within the same isolated project", async () => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    vi.stubEnv("AGENT_ID", "operator");
    const { kv, call } = await fixture();
    await kv.set(KV.sessions, "legacy", { id: "legacy", project, cwd: "/alpha", startedAt: timestamp });
    const body = { sessionId: "legacy", project, cwd: "/alpha" };
    await call("api::session::start", body);
    await call("api::session::start", { ...body, cwd: "/alpha/src" });
    expect(await kv.get(KV.sessions, "legacy")).toMatchObject({ agentId: "operator", cwd: "/alpha/src" });
  });

  it("allows shared project moves without reusing the old summary or falling back to its observations", async () => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
    const { kv, call } = await fixture();
    const agentId = "codex";
    const summary = {
      sessionId: "codex", project, title: "history-summary", narrative: "saved decision",
      keyDecisions: [], filesModified: [], createdAt: timestamp,
    };
    await kv.set(KV.summaries, "codex", summary);
    expect(await call("api::context", { ...current, agentId })).toEqual(["history-summary"]);
    const moved = { sessionId: "codex", project: "beta", cwd: "/beta", agentId };
    await call("api::session::start", moved);
    await call("api::session::start", moved);
    const request = { ...current, project: "beta", agentId };
    expect(await call("api::context", request)).toBeUndefined();
    await kv.set(KV.summaries, "codex", { ...summary, project: "beta", sessionId: "other" });
    expect(await call("api::context", request)).toBeUndefined();
  });

  it("ranks a reused summary by the later of its creation and resume when only one fits", async () => {
    const { kv, call } = await fixture();
    const agentId = "dsh";
    const cwd = "/alpha";
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString();
    const summary = (id: string, createdAt: string) => kv.set(KV.summaries, id, {
      title: `history-${id}`, narrative: "saved decision", keyDecisions: [], filesModified: [], createdAt,
    });
    const oneSummary = () => call("api::context", { ...current, agentId, budget: 45 });
    const original = day(-2);
    await kv.set(KV.sessions, "dsh", { id: "dsh", project, cwd, agentId, startedAt: original });
    await summary("dsh", original);
    await kv.set(KV.sessions, "imported", { id: "imported", project, cwd, agentId, startedAt: day(3) });
    await summary("imported", day(-1));
    expect(await oneSummary()).toEqual(["history-imported"]);

    await call("api::session::start", { sessionId: "dsh", project, cwd, agentId });
    expect(await oneSummary()).toEqual(["history-dsh"]);
    expect(await kv.get(KV.summaries, "dsh")).toMatchObject({ createdAt: original });

    await summary("imported", day(1));
    expect(await oneSummary()).toEqual(["history-imported"]);
    await summary("dsh", day(2));
    expect(await oneSummary()).toEqual(["history-dsh"]);
  });

  it.each([
    ["isolated", { contextScope: "default" }, "developer"],
    ["shared", { contextScope: "default" }, undefined],
    ["shared", {}, "developer"],
  ])("scopes smart search to the calling agent in %s mode with %j as %s", async (mode, fields, agentId) => {
    vi.stubEnv("AGENT_ID", "operator");
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", mode);
    const { sdk } = await fixture();
    let payload: { agentId?: string } | undefined;
    sdk.registerFunction("mem::smart-search", async (data: { agentId?: string }) => { payload = data; return { results: [] }; });
    await sdk.trigger({ function_id: "api::smart-search", payload: { headers: {}, body: { query: "decision", agentId: "developer", ...fields } } });
    expect(payload).toBeDefined();
    expect(payload!.agentId).toBe(agentId);
  });
});
