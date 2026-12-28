import { expect, it, vi } from "vitest";
import { registerGraphFunction } from "../src/functions/graph.js";
import { readIndexedEntity } from "../src/functions/graph-index-temporal.js";
import { registerTemporalGraphFunctions } from "../src/functions/temporal-graph.js";
import { persistGraphRecords, readNameOwner } from "../src/state/graph-ingestion.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { KV } from "../src/state/schema.js";
import type { GraphNode } from "../src/types.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { mockSdk } from "./helpers/mocks.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const membership = (name: string) => JSON.stringify([KV.graphNameIndex, "concept|" + name]);
const obs = (id: string, ...concepts: string[]) => ({
  id, concepts, title: id, narrative: id, files: [], type: "feature", timestamp: "2026-12-25T10:00:00Z",
});

async function setup(reverse = false, third = false) {
  const { kv, calls } = createGraphIndexState();
  await initializeGraphIndex(kv, { status: "ready" });
  const sdk = mockSdk();
  registerGraphFunction(sdk as never, kv, { name: "noop", compress: vi.fn(), summarize: vi.fn() });
  const compress = vi.fn();
  registerTemporalGraphFunctions(sdk as never, kv, { name: "test", compress, summarize: vi.fn() });
  const ordinary = async (...observations: ReturnType<typeof obs>[]) =>
    expect(await sdk.trigger("mem::graph-extract", { observations })).toMatchObject({ success: true });
  const temporal = async (name = "RAG") => {
    compress.mockResolvedValueOnce(`<temporal_graph><entities><entity type="concept" name="${name}"/></entities></temporal_graph>`);
    expect(await sdk.trigger("mem::temporal-graph-extract", {
      observations: [obs("temporal", name)],
    })).toMatchObject({ success: true, nodesAdded: 1 });
  };
  const pointer = (name: string) => kv.get<string>(KV.graphNameIndex, "concept|" + name);
  const node = (id: string) => kv.get<GraphNode>(KV.graphNodes, id);
  const noScans = () => expect(calls.filter(c => ["state::list", "state::list_keys"].includes(c.id))).toEqual([]);
  const rows = [obs("A", "RAG", "rag"), obs("B", "rag")];
  if (third) rows.push(obs("C", "RaG", "rag"));
  calls.length = 0;
  await ordinary(...(reverse ? rows.reverse() : rows));
  const upper = (await pointer("RAG"))!;
  const lower = (await pointer("rag"))!;
  expect(await node(upper)).toMatchObject({ name: "RAG", sourceObservationIds: ["A"] });
  expect(await node(lower)).toMatchObject({ name: "rag", sourceObservationIds: ["B"] });
  return { kv, ordinary, temporal, pointer, node, upper, lower, noScans };
}

it.each([false, true])("preserves the lowercase pointer immediately after temporal RAG (reverse %s)", async reverse => {
  const { kv, ordinary, temporal, pointer, node, upper, lower, noScans } = await setup(reverse);
  await temporal();
  expect(await pointer("rag")).toBe(lower);
  expect(await pointer("RAG")).toBe(upper);
  expect(await readIndexedEntity(kv, "rag")).toMatchObject({ entity: { id: lower } });
  expect(await readIndexedEntity(kv, "RAG")).toMatchObject({ entity: { id: upper } });
  await ordinary(obs("later", "rag"));
  expect(await node(lower)).toMatchObject({ sourceObservationIds: ["B", "later"] });
  expect(await node(upper)).toMatchObject({ sourceObservationIds: ["A", "temporal"] });
  noScans();
});

it.each(["stale", "rename"])("keeps the ordinary and indexed owner consistent for three variants on %s", async action => {
  const { kv, ordinary, temporal, pointer, node, upper, lower, noScans } = await setup(false, true);
  const mixed = (await pointer("RaG"))!;
  expect(await node(mixed)).toMatchObject({ name: "RaG", sourceObservationIds: ["C"] });
  const [winner, alternate] = [upper, mixed].sort();
  await temporal((await node(alternate))!.name);
  expect(await pointer("rag")).toBe(lower);
  // Earlier stores listed only the temporal writer and the current pointer.
  await kv.set(KV.graphMembership, membership("rag"), { ids: [lower, alternate] });
  const b = (await node(lower))!;
  await persistGraphRecords(kv, [action === "stale" ? { ...b, stale: true } : { ...b, name: "other" }], []);
  expect(await readIndexedEntity(kv, "rag")).toMatchObject({ entity: { id: winner } });
  expect.soft(await pointer("rag")).toBe(winner);
  await ordinary(obs("later", "rag"));
  noScans();
  const evidence = async (id: string) => (await node(id))!.sourceObservationIds.includes("later");
  expect({ preferred: await evidence(winner), other: await evidence(alternate) }).toEqual({ preferred: true, other: false });
});

it("records all owners during ordinary extraction before a temporal writer runs", async () => {
  const { kv, node, pointer, upper, lower, noScans } = await setup(false, true);
  const mixed = (await pointer("RaG"))!;
  const owners = await kv.get<{ ids: string[] }>(KV.graphMembership, membership("rag"));
  expect(owners?.ids.slice().sort()).toEqual([upper, lower, mixed].sort());
  const b = (await node(lower))!;
  await persistGraphRecords(kv, [{ ...b, stale: true }], []);
  expect(await pointer("rag")).toBe([mixed, upper].sort()[0]);
  noScans();
});

it.each([false, true])("rebuilds legacy membership across pages without a retrieval index (reverse %s)", async reverse => {
  const { kv, store, calls } = createGraphIndexState();
  const sdk = mockSdk();
  registerGraphFunction(sdk as never, kv, { name: "noop", compress: vi.fn(), summarize: vi.fn() });
  const make = (id: string, name: string): GraphNode => ({
    id, name, type: "concept", createdAt: "2026-12-25T10:00:00.000Z", properties: {}, sourceObservationIds: [id],
  });
  const lower = make("b", "rag"), upper = make("a", "RAG"), mixed = make("c", "RaG");
  const rows = [lower, ...Array.from({ length: 101 }, (_, i) => make("f" + i, "filler" + i)), mixed, upper];
  store.set(KV.graphNodes, new Map((reverse ? rows.reverse() : rows).map(row => [row.id, row])));
  for (const row of [upper, lower, mixed]) await kv.set(KV.graphMembership, membership(row.name), { ids: [row.id] });
  for (let i = 0; i < 2; i++) {
    calls.length = 0;
    expect(await sdk.trigger("mem::graph-snapshot-rebuild", { force: true, repairIndexes: true })).toMatchObject({ success: true });
    expect(await kv.get(KV.graphNameIndex, "concept|rag")).toBe("b");
    if (i) expect(calls.some(c => c.id === "state::set" && c.scope === KV.graphMembership)).toBe(false);
  }

  await persistGraphRecords(kv, [{ ...lower, name: "different" }], []);
  expect(await kv.get(KV.graphNameIndex, "concept|rag")).toBe("a");
  await persistGraphRecords(kv, [{ ...upper, stale: true }], []);
  expect(await kv.get(KV.graphNameIndex, "concept|rag")).toBe("c");
});

it("ignores a stale membership and exclusions already staged in the same batch", async () => {
  const { kv, node, pointer, upper, lower, noScans } = await setup();
  await kv.set(KV.graphMembership, membership("rag"), { ids: [lower, upper, "missing"] });
  await persistGraphRecords(kv, [
    { ...(await node(upper))!, name: "unrelated" },
    { ...(await node(lower))!, stale: true },
  ], []);
  expect(await pointer("rag")).toBeNull();
  expect(await pointer("unrelated")).toBe(upper);
  noScans();
});

it.each([
  ["2026-12-25T11:00:00+02:00", false],
  ["2026-12-25T09:00:00-01:00", true],
  ["invalid", false],
] as const)("compares an imported creation time %s to the legacy reset instant", async (createdAt, visible) => {
  const { kv } = createGraphIndexState();
  const node: GraphNode = { id: "upper", name: "RAG", type: "concept", createdAt, sourceObservationIds: [], properties: {} };
  await kv.set(KV.graphNodes, node.id, node);
  await kv.set(KV.graphNameIndex, "concept|rag", node.id);
  const { row } = await readNameOwner(kv, node, "2026-12-25T10:00:00.000Z");
  expect(row).toEqual(visible ? node : null);
});

it("updates the literal owner without fetching its siblings or rewriting membership", async () => {
  const { kv, calls } = createGraphIndexState();
  const nodes: GraphNode[] = Array.from({ length: 70 }, (_, i) => ({
    id: "u" + i, type: "concept", name: "RAG", createdAt: "2026-12-25T10:00:00.000Z",
    sourceObservationIds: [], properties: {},
  }));
  await persistGraphRecords(kv, nodes, []);
  for (const name of ["RAG", "rag"]) {
    expect(await kv.get(KV.graphNameIndex, "concept|" + name)).toBe("u0");
  }
  calls.length = 0;
  await persistGraphRecords(kv, [{ ...nodes[0], properties: { changed: true } }], []);
  expect(calls.filter(c => c.scope === KV.graphNodes && c.id === "state::get" && c.key !== "u0")).toEqual([]);
  expect(calls.filter(c => c.scope === KV.graphMembership && c.id === "state::set")).toEqual([]);
  expect(await kv.get(KV.graphNodes, "u0")).toMatchObject({ properties: { changed: true } });
  for (const name of ["RAG", "rag"]) {
    expect(await kv.get(KV.graphNameIndex, "concept|" + name)).toBe("u0");
    expect((await kv.get<{ ids: string[] }>(KV.graphMembership, membership(name)))?.ids).toHaveLength(nodes.length);
  }
});

it("reconsiders other spellings when a rename removes literal priority but keeps the folded name", async () => {
  const { kv, pointer, node, noScans } = await setup(false, true);
  const member = (await pointer("rag"))!;
  const other = (await pointer("RAG"))!;
  const winner = [other, (await pointer("RaG"))!].sort()[0];
  const row = (await node(member))!;
  const renamed = { ...row, id: "z", name: "rag" };
  await persistGraphRecords(kv, [renamed, { ...row, stale: true }], []);
  expect(await pointer("rag")).toBe("z");
  await kv.set(KV.graphMembership, membership("rag"), { ids: ["z"] });
  await persistGraphRecords(kv, [{ ...renamed, name: "Rag" }], []);
  expect(await pointer("rag")).toBe(winner);
  expect(await pointer("Rag")).toBe("z");
  noScans();
});
