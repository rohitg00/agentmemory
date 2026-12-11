import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerObserveFunction } from "../src/functions/observe.js";
import { applyUpdateOps, StateKV } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";
import type { CompressedObservation, HookPayload } from "../src/types.js";

const indexed = vi.hoisted(() => new Map<string, CompressedObservation>());
vi.mock("../src/functions/search.js", () => ({
  getSearchIndex: () => ({
    has: (id: string) => indexed.has(id),
    add: (row: CompressedObservation) => indexed.set(row.id, structuredClone(row)),
    remove: (id: string) => indexed.delete(id),
  }),
  getVectorIndex: () => null,
  scheduleIndexSave: () => {},
  vectorIndexAddGuarded: async () => false,
  vectorIndexRemove: () => {},
}));
vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const SESSION = "ses_durable_lookup";
const SCOPE = KV.observations(SESSION);
const ID = "obs_replay0001";
const TIMESTAMP = "2026-11-12T00:00:00.000Z";
type Call = { function_id: string; payload: { scope?: string; key?: string; value?: unknown; ops?: Parameters<typeof applyUpdateOps>[1] } };

function row(id = ID): CompressedObservation {
  return {
    id, sessionId: SESSION, timestamp: TIMESTAMP, type: "command_run",
    title: "Persisted command", facts: [], narrative: "Stored result", concepts: [], files: [], importance: 5,
  };
}

function payload(overrides: Partial<HookPayload> = {}): HookPayload {
  return {
    sessionId: SESSION, project: "fixture", cwd: "/tmp/fixture", hookType: "post_tool_use", timestamp: TIMESTAMP,
    observationId: ID, data: { tool_name: "Bash", tool_input: { command: "echo fixture" }, tool_output: "fixture" },
    ...overrides,
  };
}

function fixture(options: { rejectPointRead?: boolean } = {}) {
  const data = new Map<string, Map<string, unknown>>([
    [SCOPE, new Map([[ID, row()], ["obs_unrelated1", { ...row("obs_unrelated1"), narrative: "x".repeat(32768) }]])],
    [KV.sessions, new Map([[SESSION, { id: SESSION, project: "fixture", status: "active", observationCount: 2 }]])],
  ]);
  const calls: Call[] = [];
  const handlers = new Map<string, (data: HookPayload) => Promise<unknown>>();
  const sdk = {
    registerFunction: (id: string, handler: (data: HookPayload) => Promise<unknown>) => handlers.set(id, handler),
    trigger: async (call: Call): Promise<unknown> => {
      calls.push(structuredClone(call));
      if (!call.function_id.startsWith("state::")) return null;
      const scope = call.payload.scope!;
      const key = call.payload.key!;
      const stored = data.get(scope);
      if (call.function_id === "state::get") {
        if (scope === SCOPE && options.rejectPointRead) throw new Error("point read unavailable");
        return structuredClone(stored?.get(key) ?? null);
      }
      if (call.function_id === "state::list") {
        return structuredClone([...(stored?.values() ?? [])]);
      }
      if (call.function_id === "state::list_keys") return [...(stored?.keys() ?? [])];
      if (call.function_id === "state::delete") return stored?.delete(key) ?? false;
      const entries = stored ?? new Map<string, unknown>();
      data.set(scope, entries);
      if (call.function_id === "state::set") {
        entries.set(key, structuredClone(call.payload.value));
        return call.payload.value;
      }
      if (call.function_id === "state::update") {
        const old_value = structuredClone(entries.get(key) ?? null);
        const new_value = applyUpdateOps(old_value, call.payload.ops!);
        entries.set(key, new_value);
        return { old_value, new_value, errors: [] };
      }
      throw new Error(`Unexpected state invocation: ${call.function_id}`);
    },
  };
  const kv = new StateKV(sdk as never);
  registerObserveFunction(sdk as never, kv);
  const observe = (body = payload()) => handlers.get("mem::observe")!(body) as Promise<Record<string, unknown>>;
  const observationLists = () => calls.filter((call) => call.payload.scope === SCOPE && call.function_id === "state::list");
  return { data, observe, observationLists };
}

beforeEach(() => {
  indexed.clear();
  vi.stubEnv("AGENTMEMORY_AUTO_COMPRESS", "false");
});
afterEach(() => vi.unstubAllEnvs());

describe("durable observation lookup", () => {
  it("replays a stored record without listing its session", async () => {
    const f = fixture();
    const before = structuredClone(f.data);
    expect(await f.observe()).toEqual({ observationId: ID, deduplicated: true, existing: true });
    expect(indexed.get(ID)).toEqual(row());
    expect(f.data).toEqual(before);
    expect(f.observationLists()).toEqual([]);
  });

  it("keeps a direct lookup fast when the stored capture key proves its identity", async () => {
    const f = fixture();
    const key = "cap_" + "a".repeat(40);
    f.data.get(SCOPE)!.set(ID, { ...row(), captureKey: key });
    expect(await f.observe(payload({ captureKey: key }))).toMatchObject({ existing: true, observationId: ID });
    expect(f.observationLists()).toEqual([]);
  });

  it("falls back to the session list when the point read fails", async () => {
    const f = fixture({ rejectPointRead: true });
    expect(await f.observe()).toMatchObject({ existing: true, observationId: ID });
    expect(f.observationLists()).toHaveLength(1);
  });

  it("ignores a record with a different id stored at the requested key", async () => {
    const f = fixture();
    f.data.get(SCOPE)!.set(ID, row("obs_wrong_id1"));
    f.data.get(SCOPE)!.set("legacy-key", row());
    expect(await f.observe()).toMatchObject({ existing: true, observationId: ID });
    expect(indexed.has("obs_wrong_id1")).toBe(false);
    expect(f.observationLists()).toHaveLength(1);
  });

  it("replays an imported capture under its original observation ID", async () => {
    const f = fixture();
    const key = "cap_" + "a".repeat(40);
    const imported = { ...row(), captureKey: key, captureImportedAt: Date.now() };
    f.data.get(SCOPE)!.set(ID, imported);
    const before = structuredClone(f.data);
    const result = await f.observe(payload({
      observationId: "obs_new_replay", captureKey: key, hookType: "prompt_submit",
      data: { prompt: "A replay must not record a second prompt" },
    }));
    expect(result).toEqual({
      observationId: ID, deduplicated: true, existing: true, captureImportedAt: imported.captureImportedAt,
    });
    expect(indexed.has(ID)).toBe(false);
    expect(f.data).toEqual(before);
    expect(f.observationLists()).toHaveLength(1);
  });

  it("refuses an ambiguous or out-of-project imported capture key", async () => {
    const f = fixture();
    const key = "cap_" + "a".repeat(40);
    const imported = { ...row(), captureKey: key, captureImportedAt: Date.now() };
    f.data.get(SCOPE)!.set(ID, imported);
    const replay = payload({ observationId: "obs_new_replay", captureKey: key });
    const source = f.data.get(SCOPE)!;
    expect(await f.observe({ ...replay, project: "other" })).toMatchObject({ success: false });
    expect(source.has("obs_new_replay")).toBe(false);
    source.set("obs_duplicate1", { ...imported, id: "obs_duplicate1" });
    expect(await f.observe(replay)).toMatchObject({ success: false });
    expect(source.has("obs_new_replay")).toBe(false);
    expect(indexed.size).toBe(0);
  });

  it("keeps the configured retention window for imported capture keys", async () => {
    const f = fixture();
    vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
    const key = "cap_" + "a".repeat(40);
    f.data.get(SCOPE)!.set(ID, { ...row(), captureKey: key, captureImportedAt: Date.now() - 3601_000 });
    const replayId = "obs_new_replay";
    expect(await f.observe(payload({ observationId: replayId, captureKey: key })))
      .toMatchObject({ observationId: replayId });
    expect(f.data.get(SCOPE)!.has(replayId)).toBe(true);
  });

  it("writes a new durable observation after one session list", async () => {
    const f = fixture();
    f.data.get(SCOPE)!.delete(ID);
    expect(await f.observe()).toMatchObject({ observationId: ID });
    expect(f.data.get(SCOPE)!.get(ID)).toMatchObject({ id: ID, sessionId: SESSION });
    expect(f.observationLists()).toHaveLength(1);
  });
});
