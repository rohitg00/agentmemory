import { afterEach, describe, expect, it, vi } from "vitest";
import { registerEnrichFunction } from "../src/functions/enrich.js";
import { StateKV, applyUpdateOps } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";
import { registerEventTriggers } from "../src/triggers/events.js";

function memory(title: string, type = "bug", project = "app") {
  return { id: title, type, project, title, content: title, files: ["src/app.ts"],
    isLatest: true, createdAt: "2026-01-01T00:00:00Z" };
}

function setup(backend: "file" | "redis" = "file", engine = "ws://localhost:49134") {
  vi.stubEnv("III_ENGINE_URL", engine);
  vi.stubEnv("III_COMPOSE_FILE", "compose.yaml");
  const workers = [{ name: "agentmemory", id: "local" }, { name: "state", id: "initial" }];
  const store = new Map<string, unknown>([
    ["a", memory("ordinary", "fact")], ["b", memory("first")], ["c", memory("private", "bug", "other")],
  ]);
  const reads: string[] = [];
  const handlers = new Map<string, (data: object) => Promise<any>>();
  const sdk = {
    registerFunction: (id: string, fn: (data: object) => Promise<any>) => handlers.set(id, fn),
    registerTrigger: vi.fn(),
    trigger: async ({ function_id: id, payload }: { function_id: string; payload: any }) => {
      if (id === "mem::file-context") return { context: "" };
      if (id === "mem::search") return { results: [] };
      if (id === "engine::workers::list") return { workers };
      if (payload.scope !== KV.memories) throw new Error(payload.scope);
      const key = payload.key;
      switch (id) {
        case "state::list_keys": return [...store.keys()];
        case "state::get": reads.push(key); return structuredClone(store.get(key) ?? null);
        case "state::set": store.set(key, payload.value); return payload.value;
        case "state::delete": return store.delete(key);
        case "state::update": return store.set(key, applyUpdateOps(store.get(key), payload.ops));
        default: throw new Error(id);
      }
    },
  };
  const kv = new StateKV(sdk as never, { backend });
  registerEnrichFunction(sdk as never, kv);
  registerEventTriggers(sdk as never, kv);
  const enrich = handlers.get("mem::enrich")!;
  const run = async (files = ["app.ts"], project = "app") => (await enrich({ sessionId: "s", project, files })).context;
  return { kv, run, reads, store, workers, changed: handlers.get("event::memory::changed")! };
}

afterEach(() => vi.unstubAllEnvs());

describe("file enrichment reads", () => {
  it("skips memory reads for terms alone and reuses only candidate keys for files", async () => {
    const { reads, run, store } = setup();
    await run([]);
    expect(reads).toEqual([]);
    expect(await run()).toContain("first");
    expect(reads.splice(0)).toEqual(["a", "b", "c"]);
    store.set("b", memory("new content"));
    const context = await run();
    expect(context).toContain("new content");
    expect(context).not.toContain("private");
    expect(reads).toEqual(["b", "c"]);
  });

  it("refreshes membership after set, update, supersession and delete, including an empty index", async () => {
    const { kv, run } = setup();
    await run();
    await kv.delete(KV.memories, "c");
    await kv.update(KV.memories, "b", [{ type: "set", path: "isLatest", value: false }]);
    expect(await run()).toBe("");
    await kv.update(KV.memories, "a", [{ type: "set", path: "type", value: "bug" }]);
    expect(await run()).toContain("ordinary");
    await kv.set(KV.memories, "d", memory("added"));
    expect(await run()).toContain("added");
    await kv.delete(KV.memories, "d");
    expect(await run()).not.toContain("added");
  });

  it("rechecks membership when a separate SDK writer promotes an existing key", async () => {
    const { run, store, changed } = setup();
    await run();
    const old_value = store.get("a");
    const new_value = memory("reported");
    store.set("a", new_value);
    await changed({ key: "a", old_value, new_value, event_type: "state:updated" });
    expect(await run()).toContain("reported");
  });

  it("discovers restored bugs under unchanged keys after state restarts", async () => {
    const { run, store, workers } = setup();
    await run();
    store.set("a", memory("restored"));
    workers[1].id = "restarted";
    expect(await run()).toContain("restored");
  });

  it("rescans for both callers when state restarts during a warm read", async () => {
    const { run, kv, store, workers } = setup();
    await run();
    const getMany = kv.getMany.bind(kv);
    let joined!: Promise<string>;
    vi.spyOn(kv, "getMany").mockImplementationOnce(async (scope, keys) => {
      workers[1].id = "replacement";
      store.set("a", memory("restored"));
      joined = run();
      return getMany(scope, keys);
    });
    const first = await run();
    expect(first).toContain("restored");
    expect(await joined).toContain("restored");
  });

  it("discards candidates while the state worker is unknown or another writer is present", async () => {
    const { run, store, workers } = setup();
    await run();
    const state = workers.pop()!;
    store.set("a", memory("recovered"));
    expect(await run()).toContain("recovered");
    workers.push(state);
    expect(await run()).toContain("recovered");
    workers.push({ name: "agentmemory", id: "other" });
    store.set("new", memory("external"));
    expect(await run()).toContain("external");
  });

  it("does not publish an obsolete scan after a concurrent write", async () => {
    const { kv, run } = setup();
    const getMany = kv.getMany.bind(kv);
    vi.spyOn(kv, "getMany").mockImplementationOnce(async (scope, keys) => {
      const rows = await getMany(scope, keys);
      await kv.set(KV.memories, "a", memory("promoted"));
      return rows;
    });
    expect(await run()).toContain("promoted");
    expect(await run()).toContain("promoted");
  });

  it("keeps the new revision's candidates when a previous read finishes last", async () => {
    const { kv, run, reads } = setup();
    await run();
    const getMany = kv.getMany.bind(kv);
    vi.spyOn(kv, "getMany").mockImplementationOnce(async (scope, keys) => {
      const old = await getMany(scope, keys);
      await kv.set(KV.memories, "d", memory("added"));
      await run();
      return old;
    });
    expect(await run()).toContain("added");
    reads.length = 0;
    expect(await run()).toContain("added");
    expect(reads).toEqual(["b", "c", "d"]);
  });

  it("shares an in-flight read while applying each request's own project and file filters", async () => {
    const { reads, run } = setup();
    const [app, other, missing] = await Promise.all([run(), run(["src/app.ts"], "other"), run(["unrelated.ts"])]);
    expect(app).toContain("first");
    expect(app).not.toContain("private");
    expect(other).toContain("private");
    expect(other).not.toContain("first");
    expect(missing).toBe("");
    expect(reads).toEqual(["a", "b", "c"]);
  });

  it("retries incomplete and failed lookups without pinning an empty result", async () => {
    const { kv, run } = setup();
    vi.spyOn(kv, "getMany").mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce([null, null, null]);
    expect(await run()).toBe("");
    expect(await run()).toBe("");
    expect(await run()).toContain("first");
  });

  it.each([["redis", "ws://localhost:49134"], ["file", "ws://remote.example:49134"]] as const)(
    "observes independent writers for %s at %s", async (backend, engine) => {
      const { store, run } = setup(backend, engine);
      await run();
      store.set("a", memory("external"));
      expect(await run()).toContain("external");
    },
  );
});
