import { describe, expect, it } from "vitest";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { KV } from "../src/state/schema.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { getGraphIndexMigrationStatus, registerGraphIndexMigrationFunctions } from "../src/state/graph-index-migration.js";

const sources = (n: number) => Array.from({ length: n }, (_, i) => "private-source-" + i);
const createdAt = "2026-10-14T00:00:00Z";
const node = (id: string) => ({ id, name: "private-name", type: "concept", properties: {}, sourceObservationIds: [], createdAt });
const edge = (id: string) => ({ id, type: "uses", sourceNodeId: "a", targetNodeId: "b", weight: 1, sourceObservationIds: [], createdAt });

async function setup() {
  const state = createGraphIndexState();
  const control = await initializeGraphIndex(state.kv, { status: "ready" });
  const handlers = new Map<string, (data: unknown) => Promise<any>>();
  registerGraphIndexMigrationFunctions({
    registerFunction: (name: string, fn: (data: unknown) => Promise<any>) => handlers.set(name, fn),
  } as never, state.kv);
  const inspect = (opts: unknown = {}) => handlers.get("mem::graph-index-incomplete")!(opts);
  return { ...state, inspect, control };
}

describe("incomplete index records", () => {
  it("directs partial coverage checks to the same daemon and credentials before the first page", async () => {
    const { kv } = await setup();
    expect((await getGraphIndexMigrationStatus(kv)).action).toBeUndefined();
    await kv.set(KV.graphNodes, "bad", { ...node("bad"), sourceObservationIds: sources(129) });
    const { action } = await getGraphIndexMigrationStatus(kv);
    expect(action).toContain("graph-index incomplete");
    expect(action).toMatch(/same daemon.*data directory.*credentials/);
    expect(action).not.toContain("agentmemory graph-index incomplete");
  });

  it("pages across inventories and reads canonical content only for affected records", async () => {
    const { kv, calls, inspect } = await setup();
    await kv.set(KV.graphNodes, "bad", { ...node("bad"), sourceObservationIds: sources(129), name: "private".repeat(90),
      aliases: Array(17).fill("private-alias"), properties: { secret: "private".repeat(100) } });
    await kv.set(KV.graphNodes, "ok", { ...node("ok"), sourceObservationIds: sources(128) });
    await kv.set(KV.graphEdges, "e", { ...edge("e"), sourceObservationIds: [""], isLatest: false });
    await kv.set(KV.graphEdgeHistory, "h", { ...edge("h"), context: { alternatives: ["private"] } });
    calls.length = 0;
    const pages = [];
    let cursor;
    do {
      const page = await inspect({ limit: 1, cursor });
      expect(page).toMatchObject({ success: true, incompleteRecords: 3, scanned: 1 });
      expect(JSON.stringify(page)).not.toMatch(/private|secret/);
      pages.push(page);
      cursor = page.nextCursor;
      expect(pages.length).toBeLessThanOrEqual(4);
    } while (cursor);
    expect(pages.map(page => page.records)).toEqual([
      [],
      [{ kind: "node", id: "bad", reasons: expect.arrayContaining(["source-count", "name", "aliases", "properties"]) }],
      [{ kind: "edge", id: "e", reasons: ["source-id"] }],
      [{ kind: "history", id: "h", reasons: ["context"] }],
    ]);
    expect(calls.filter(c => c.id !== "state::get")).toEqual([]);
    expect(calls.filter(c => c.scope === KV.graphNodes).map(c => c.key)).toEqual(["bad"]);
  });

  it("distinguishes the byte limit and character postings from provenance limits", async () => {
    const { kv, inspect } = await setup();
    await kv.set(KV.graphNodes, "bytes", { ...node("bytes"),
      properties: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [i, "語".repeat(512)])) });
    await kv.set(KV.graphNodes, "characters", { ...node("characters"),
      name: Array.from({ length: 200 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join("") });
    const page = await inspect();
    expect(page.records).toEqual([
      { kind: "node", id: "characters", reasons: ["postings"] },
      { kind: "node", id: "bytes", reasons: ["record-bytes"] },
    ]);
  });

  it("walks linked and inline pages once and rejects the cursor after a write", async () => {
    const { kv, inspect } = await setup();
    for (let i = 0; i < 40; i++) await kv.set(KV.graphNodes, String(i), { ...node(String(i)), properties: { bad: {} } });
    const first = await inspect({ limit: 5 });
    const rest = await inspect({ limit: 40, cursor: first.nextCursor });
    expect(rest.nextCursor).toBeNull();
    expect(new Set([...first.records, ...rest.records].map(r => r.id)).size).toBe(40);
    await kv.set(KV.graphNodes, "new", node("new"));
    expect(await inspect({ cursor: first.nextCursor })).toMatchObject({ success: false, code: "invalid-state" });
  });

  it.each([null, [], { limit: 0 }, { limit: 101 }, { limit: 1.2 }, { cursor: "" }, { cursor: "oops" }, { cursor: "x".repeat(400) }])(
    "rejects malformed request %j before accessing a record", async opts => {
      const { calls, inspect } = await setup();
      calls.length = 0;
      expect(await inspect(opts)).toMatchObject({ success: false, code: "invalid-request" });
      expect(calls).toEqual([]);
    },
  );

  it.each(["building", "paused", "pending", "batchPending", "snapshot"] as const)("refuses %s work without recovery", async phase => {
    const { kv, inspect, store, calls } = await setup();
    await kv.set(KV.graphNodes, "a", { ...node("a"), sourceObservationIds: sources(130) });
    if (phase === "snapshot") store.set(KV.graphSnapshot, new Map([["current", { dirty: true, pendingMutation: {
      writes: [{ scope: KV.graphNodes, key: "a", value: null }], snapshot: { version: 1 },
    } }]]));
    else Object.assign(store.get(KV.graphRetrievalControl)!.get("current") as object,
      phase === "pending" ? { pending: { kind: "node", id: "a" } } : phase === "batchPending" ? { batchPending: true } : { status: phase });
    calls.length = 0;
    expect(await inspect()).toMatchObject({ success: false, code: "invalid-state" });
    expect(calls.some(c => c.id !== "state::get")).toBe(false);
    expect(store.get(KV.graphNodes)!.has("a")).toBe(true);
  });

  it.each([1, 2])("fails closed when snapshot read %i fails, even with an empty inventory", async failedRead => {
    const { inspect, calls, intercept } = await setup();
    let reads = 0;
    calls.length = 0;
    intercept(async (_, payload) => {
      if (payload.scope === KV.graphSnapshot && ++reads === failedRead) throw new Error("private backend message");
    });
    const response = await inspect({ limit: 1 });
    expect(response).toMatchObject({ success: false, code: "storage-unavailable" });
    expect(response.error).not.toMatch(/smaller|private/i);
    expect(response).not.toHaveProperty("records");
    expect(response).not.toHaveProperty("nextCursor");
    expect(calls.every(call => call.id === "state::get")).toBe(true);
  });

  it("reports an exhausted page budget separately and allows a smaller page", async () => {
    const { kv, inspect, store } = await setup();
    const padding = "x".repeat(4 * 1024 * 1024);
    for (const id of ["a", "b"]) {
      const value = { ...node(id), name: "private".repeat(100) };
      await kv.set(KV.graphNodes, id, value);
      store.get(KV.graphNodes)!.set(id, { ...value, padding });
    }
    const response = await inspect({ limit: 2 });
    expect(response).toMatchObject({ success: false, code: "read-budget-exceeded", error: expect.stringContaining("smaller limit") });
    expect(response).not.toHaveProperty("records");
    expect(response).not.toHaveProperty("nextCursor");
    const first = await inspect({ limit: 1 });
    expect(first).toMatchObject({ success: true, scanned: 1, nextCursor: expect.any(String) });
    const id = first.records[0].id;
    store.get(KV.graphNodes)!.set(id, { ...node(id), padding: padding.repeat(2) });
    expect(await inspect({ limit: 1 })).toMatchObject({ code: "read-budget-exceeded", error: expect.stringContaining("minimum page size") });
  });

  it.each(["generation", "revision", "storage"] as const)("discards a partial page on %s change or failure", async cause => {
    const { kv, inspect, store, intercept } = await setup();
    await kv.set(KV.graphNodes, "a", { ...node("a"), name: "private".repeat(100) });
    intercept(async (_id, payload) => {
      if (payload.scope !== KV.graphNodes) return;
      if (cause === "storage") throw new Error("private backend message");
      if (cause === "revision") Object.assign(store.get(KV.graphRetrievalControl)!.get("current") as object, { revision: 50 });
      else store.set(KV.graphControl, new Map([["generation", "d279bb17-5030-4783-b776-9662f42cbf93"]]));
    });
    const response = await inspect();
    expect(response).toMatchObject({ success: false, code: cause === "storage" ? "storage-unavailable" : "invalid-state" });
    expect(response).not.toHaveProperty("records");
    expect(JSON.stringify(response)).not.toContain("private");
  });
});
