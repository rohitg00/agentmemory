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
  return { kv, call };
}

describe("session context scope", () => {
  afterEach(() => vi.unstubAllEnvs());
  const all = ["history-codex", "history-daemon", "history-dsh"];
  const dsh = { agentId: "dsh", contextScope: "default" };
  it.each([
    { mode: "shared", tag: "architect", fields: {}, writer: "architect", history: all },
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

  it("preserves an explicit query filter for default project context", async () => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
    const { call } = await fixture();
    expect(await call("api::context", { ...current, ...dsh }, { agentId: "codex" })).toEqual(["history-codex"]);
  });
});
