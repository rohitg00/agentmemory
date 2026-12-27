import { describe, it, expect, vi } from "vitest";
import { StateKV } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";
import { pinGraphState } from "../src/state/graph-generation.js";
import { encodeCursor } from "../src/state/list-query.js";

type Call = { function_id: string; payload: Record<string, unknown> };

function fakeSdk(store: Map<string, Map<string, unknown>>, opts: { getMany?: boolean; slow?: number } = {}) {
  const calls: Call[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const sdk = {
    calls,
    get maxInFlight() { return maxInFlight; },
    trigger: async (req: Call) => {
      calls.push(req);
      const p = req.payload as { scope: string; key?: string; keys?: string[]; value?: unknown };
      const scope = store.get(p.scope) ?? new Map<string, unknown>();
      if (req.function_id === "engine::functions::list") {
        return { functions: opts.getMany ? [{ id: "state::get_many" }, { id: "state::get" }] : ["state::get", "state::set", "state::list_keys"] };
      }
      if (req.function_id === "state::list_keys") return { keys: [...scope.keys()] };
      if (req.function_id === "state::get_many") {
        if (!opts.getMany) throw new Error("unknown function state::get_many");
        return { values: (p.keys ?? []).map((k) => scope.get(k) ?? null) };
      }
      if (req.function_id === "state::get") {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (opts.slow) await new Promise((r) => setTimeout(r, 0));
          return scope.get(p.key!) ?? null;
        } finally { inFlight--; }
      }
      if (req.function_id === "state::list") return [...scope.values()];
      if (req.function_id === "state::set") { scope.set(p.key!, p.value); store.set(p.scope, scope); return p.value; }
      if (req.function_id === "state::delete") { scope.delete(p.key!); return; }
      throw new Error(`unexpected ${req.function_id}`);
    },
  };
  return sdk;
}

const seed = (store: Map<string, Map<string, unknown>>, scope: string, entries: Record<string, unknown>) => {
  store.set(scope, new Map(Object.entries(entries)));
};
const id = (time36: string, suffix: string) => `mem_x_kwghexc${time36}_${suffix}`;

describe("StateKV paged reads", () => {
  it.each(["state::list_keys timed out", "payload too large", "access denied", "Function state::get not found"])(
    "does not fetch unbounded values when a key count fails: %s", async (message) => {
      const failure = new Error(message);
      const trigger = vi.fn(async ({ function_id }: Call) => {
        if (function_id === "state::list_keys") throw failure;
        return [{ id: "a" }];
      });
      const kv = new StateKV({ trigger } as never);
      for (const scope of [KV.actions, KV.memories, KV.semantic, KV.procedural, KV.insights, "mem:new-scope"]) {
        await expect(kv.count(scope)).rejects.toBe(failure);
      }
      expect(trigger.mock.calls.every(([call]) => call.function_id === "state::list_keys")).toBe(true);
    },
  );

  it("does not fetch values after a malformed key response", async () => {
    const trigger = vi.fn(async (_call: Call) => ({ keys: ["key", 0] }));
    await expect(new StateKV({ trigger } as never).count(KV.memories)).rejects.toThrow("unexpected shape");
    expect(trigger).toHaveBeenCalledOnce();
  });

  it.each([
    "Function state::list_keys not found",
    "function_not_found: Function state::list_keys not found in namespace agentmemory-3111.",
  ])("supports engines without key listing: %s", async (message) => {
    const trigger = vi.fn(async ({ function_id }: Call) => {
      if (function_id === "state::list_keys") throw new Error(message);
      return [null, { id: "a" }];
    });
    const kv = new StateKV({ trigger } as never);
    await expect(kv.count(KV.memories)).resolves.toBe(2);
    expect(trigger.mock.calls.map(([call]) => call.function_id)).toEqual(["state::list_keys", "state::list"]);
  });

  it("listKeys accepts both {keys} and bare-array responses", async () => {
    const store = new Map();
    seed(store, KV.insights, { a: { id: "a" }, b: { id: "b" } });
    const kv = new StateKV(fakeSdk(store) as never);
    expect(await kv.listKeys(KV.insights)).toEqual(["a", "b"]);
    const bare = fakeSdk(store);
    const raw = bare.trigger;
    bare.trigger = async (req: Call) => req.function_id === "state::list_keys" ? [...store.get(KV.insights)!.keys()] : raw(req);
    expect(await new StateKV(bare as never).listKeys(KV.insights)).toEqual(["a", "b"]);
  });

  it("rejects a malformed inventory instead of caching an empty or incomplete scope", async () => {
    for (const result of [undefined, null, {}, { keys: "abc" }, { keys: ["a", 0] }, ["a", null]]) {
      const kv = new StateKV({ trigger: async () => result } as never);
      await expect(kv.iterate("jobs").next()).rejects.toThrow("state::list_keys");
    }
    const empty = new StateKV({ trigger: async () => ({ keys: [] }) } as never);
    expect((await empty.iterate("jobs").next()).done).toBe(true);
  });

  it("getMany preserves input key order and reports null holes", async () => {
    const store = new Map();
    seed(store, KV.semantic, { a: { id: "a", v: 1 }, c: { id: "c", v: 3 } });
    const kv = new StateKV(fakeSdk(store) as never);
    expect(await kv.getMany(KV.semantic, ["c", "missing", "a"])).toEqual([{ id: "c", v: 3 }, null, { id: "a", v: 1 }]);
  });

  it("getMany honours the concurrency bound", async () => {
    const store = new Map();
    seed(store, KV.semantic, Object.fromEntries([...Array(60)].map((_, i) => [`k${i}`, { id: `k${i}` }])));
    const sdk = fakeSdk(store, { slow: 1 });
    const kv = new StateKV(sdk as never);
    await kv.getMany(KV.semantic, [...Array(60)].map((_, i) => `k${i}`), { concurrency: 8 });
    expect(sdk.maxInFlight).toBeLessThanOrEqual(8);
    expect(sdk.maxInFlight).toBeGreaterThan(1);
  });

  it("iterate yields non-null values page by page", async () => {
    const store = new Map();
    seed(store, KV.graphNodes, Object.fromEntries([...Array(5)].map((_, i) => [`n${i}`, { id: `n${i}` }])));
    store.get(KV.graphNodes)!.set("dead", undefined as never);
    store.get(KV.graphNodes)!.delete("dead");
    const sdk = fakeSdk(store);
    sdk.trigger = async (req: Call) => {
      if (req.function_id === "state::list_keys") return { keys: [...store.get(KV.graphNodes)!.keys(), "dead"] };
      if (req.function_id === "state::get") return store.get((req.payload as { scope: string; key: string }).scope)?.get((req.payload as { scope: string; key: string }).key) ?? null;
      if (req.function_id === "engine::functions::list") return [];
      throw new Error("unexpected");
    };
    const kv = new StateKV(sdk as never);
    const pages: unknown[][] = [];
    for await (const page of kv.iterate(KV.graphNodes, { pageSize: 2 })) pages.push(page);
    expect(pages.map((p) => p.length)).toEqual([2, 2, 1]);
    expect(pages.flat()).toHaveLength(5);
  });

  it("listPage pages desc by generated id time with an opaque cursor", async () => {
    const store = new Map();
    const entries = {
      [id("1", "a")]: { id: id("1", "a") },
      [id("5", "b")]: { id: id("5", "b") },
      [id("3", "c")]: { id: id("3", "c") },
      plain: { id: "plain" },
    };
    seed(store, KV.memories, entries);
    const kv = new StateKV(fakeSdk(store) as never);
    const first = await kv.listPage<{ id: string }>(KV.memories, { limit: 2 });
    expect(first.total).toBe(4);
    expect(first.items.map((i) => i.id)).toEqual([id("5", "b"), id("3", "c")]);
    expect(first.nextCursor).toBeTruthy();
    const second = await kv.listPage<{ id: string }>(KV.memories, { limit: 2, cursor: first.nextCursor });
    expect(second.items.map((i) => i.id)).toEqual([id("1", "a"), "plain"]);
    expect(second.nextCursor).toBeUndefined();
  });

  it("listPage asc order and deleted cursor keys keep paging", async () => {
    const store = new Map();
    const a = id("1", "a"), b = id("3", "b"), c = id("5", "c");
    seed(store, KV.memories, { [a]: { id: a }, [b]: { id: b }, [c]: { id: c } });
    const kv = new StateKV(fakeSdk(store) as never);
    const page = await kv.listPage<{ id: string }>(KV.memories, { limit: 3, order: "asc", cursor: encodeCursor({ key: id("4", "gone") }) });
    expect(page.items.map((i) => i.id)).toEqual([c]);
  });

  it("applies graph scope resolution through the pinned view", async () => {
    const store = new Map();
    seed(store, "mem:graph:control", { generation: "11111111-2222-3333-4444-555555555555" });
    seed(store, `${KV.graphNodes}:generation:11111111-2222-3333-4444-555555555555`, { n1: { id: "n1" } });
    const kv = new StateKV(fakeSdk(store) as never);
    const pinned = await pinGraphState(kv);
    const seen: unknown[] = [];
    for await (const page of pinned.iterate(KV.graphNodes)) seen.push(...page);
    expect(seen).toEqual([{ id: "n1" }]);
  });

  it("redis backend orders each iterate page like insertion", async () => {
    const store = new Map();
    seed(store, KV.insights, { b: { id: "b", createdAt: "2026-01-02T00:00:00Z" }, a: { id: "a", createdAt: "2026-01-01T00:00:00Z" } });
    const kv = new StateKV(fakeSdk(store) as never, { backend: "redis" });
    const pages: { id: string }[][] = [];
    for await (const page of kv.iterate<{ id: string }>(KV.insights, { pageSize: 10 })) pages.push(page);
    expect(pages[0]!.map((i) => i.id)).toEqual(["a", "b"]);
  });
});

describe("collectAll redis ordering", () => {
  it("orders the whole result like list() even across page boundaries", async () => {
    const store = new Map();
    const entries: Record<string, unknown> = {};
    for (let i = 0; i < 250; i++) {
      const key = `k${i}`;
      entries[key] = { id: key, createdAt: new Date(1700000000000 + i * 1000).toISOString() };
    }
    seed(store, KV.insights, entries);
    const kv = new StateKV(fakeSdk(store) as never, { backend: "redis" });
    const listed = await kv.list<{ id: string }>(KV.insights);
    const { collectAll } = await import("../src/state/kv.js");
    const collected = await collectAll<{ id: string }>(kv, KV.insights);
    expect(collected.map((r) => r.id)).toEqual(listed.map((r) => r.id));
  });
});
