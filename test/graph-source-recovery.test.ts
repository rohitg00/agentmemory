import { afterEach, expect, it, vi } from "vitest";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { persistGraphRecords } from "../src/state/graph-ingestion.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { digest, expandSources, querySourcePage, storeSources } from "../src/state/graph-provenance.js";
import { collectGraphRows, projectGraph, projectKey } from "../src/state/graph-project.js";
import { queryGraphIndex } from "../src/functions/graph-index-query.js";
import { GraphRetrieval } from "../src/functions/graph-retrieval.js";
import { compactGraphProvenance, registerGraphFunction } from "../src/functions/graph.js";
import { KV } from "../src/state/schema.js";
import type { GraphNode } from "../src/types.js";

const node = (ids: string[], id = "n", project?: string): GraphNode => ({
  type: "file", name: id, id, properties: {}, createdAt: "2026-01-01", sourceObservationIds: ids, project,
});
const seq = (n: number) => Array.from({ length: n }, (_, i) => "obs_" + (i + 1));
const setup = () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  return createGraphIndexState();
};
type Store = ReturnType<typeof setup>["kv"];
const owners = (kv: Store, id: string) => querySourcePage(kv, { sourceKind: "observation", sourceId: id }, "test");
const lookup = (kv: Store, id: string, sourceCursor?: string) =>
  querySourcePage(kv, { sourceKind: "node", sourceId: id, sourceCursor }, "test");
function handlers(kv: Store) {
  const functions = new Map<string, () => Promise<unknown>>();
  registerGraphFunction({ registerFunction: (name: string, fn: () => Promise<unknown>) => functions.set(name, fn) } as never,
    kv, { name: "noop" } as never);
  return (name: string) => functions.get("mem::graph-" + name)!();
}
afterEach(() => { vi.unstubAllEnvs(); });

it("keeps the first posting live after 135 generations without rewriting it", async () => {
  const { kv, calls } = setup();
  for (const id of seq(135)) await persistGraphRecords(kv, [node([id])], []);
  const first = await owners(kv, "obs_1");
  expect(first.sourceOwners).toEqual([{ kind: "node", id: "n" }]);
  expect(first.sourceCursor).toBeUndefined();
  expect(calls.filter(c => c.id === "state::set" && c.key === "owners:" + digest("obs_1"))).toHaveLength(1);
  expect((await expandSources(kv, (await kv.get<GraphNode>(KV.graphNodes, "n"))!)).sourceObservationIds).toEqual(seq(135));
}, 30000);

it("checks live membership even for a posted owner with the right id and generation", async () => {
  const { kv, store } = setup();
  await persistGraphRecords(kv, [node(["a"])], []);
  const entries = store.get(KV.graphSources)!;
  for (const [key,value] of [...entries]) if (key.startsWith("owners:" + digest("a"))) {
    entries.set(key.replace(digest("a"), digest("b")), value);
  }
  expect((await owners(kv, "b")).sourceOwners).toEqual([]);
  const row = await kv.get<GraphNode>(KV.graphNodes, "n");
  await kv.set(KV.graphNodes, "n", { ...row, stale: true });
  expect((await owners(kv, "a")).sourceOwners).toEqual([]);
});

it("does not publish source pages twice when an 8 MiB batch splits", async () => {
  const { kv, intercept } = setup();
  const pages: string[] = [];
  intercept(async (id, p) => {
    if (id === "state::set" && p.scope === KV.graphSources && p.value?.ids) pages.push(p.key);
  });
  const rows = seq(3).map(id => ({ ...node([id], id), stale: true, properties: { text: "가".repeat(1000000) } }));
  await persistGraphRecords(kv, rows, []);
  expect(pages).toHaveLength(3);
  expect(new Set(pages).size).toBe(3);
});

it("does not emit orphan pages or postings for a rejected single header", async () => {
  const { kv, calls } = setup();
  await expect(persistGraphRecords(kv, [{ ...node(["a"]), stale: true,
    properties: { text: "a".repeat(8388608) } }], [])).rejects.toThrow(/8 MiB/);
  expect(calls.filter(c => c.id === "state::set" && c.scope === KV.graphSources)).toEqual([]);
});

it("merges incoming references with prior evidence in stable order", async () => {
  const { kv } = setup();
  await persistGraphRecords(kv, [node(["x","a"])], []);
  const incoming = await storeSources(kv, node(["b","a","c"]));
  await persistGraphRecords(kv, [incoming, node(["d"])], []);
  expect((await lookup(kv, "n")).sourceIds).toEqual(["x","a","b","c","d"]);
  expect((await owners(kv, "c")).sourceOwners).toHaveLength(1);
});

it.each([false, true])("resumes a multi-observation source cursor, partial=%s", async busy => {
  const { kv, intercept } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  const ids = ["obs_1", "obs_2"];
  for (const id of ids) await kv.set(KV.observations("s"), id, { id, sessionId: "s", title: id });
  const edges = seq(129).map(id => ({ id, type: "uses" as const, weight: 1, createdAt: "2026-01-01",
    sourceNodeId: "x", targetNodeId: "y", sourceObservationIds: ["obs_1"] }));
  await persistGraphRecords(kv, [node([], "x"), node([], "y"), node(["obs_2"], "other")], edges);
  const read: string[] = [];
  intercept(async (fn, p) => {
    if (fn !== "state::get") return;
    if (p.scope === KV.graphNodes || p.scope === KV.graphEdges) read.push(p.key);
    if (busy && p.key === "owners:" + digest("obs_1")) throw Error("busy");
  });
  const graph = new GraphRetrieval(kv, undefined, () => "s");
  const page = async (cursor?: string) => {
    const query = graph.createQuery();
    await query.expandFromChunks(ids, 1, 10, "all", cursor);
    return query.diagnostics();
  };
  const first = await page();
  expect(first.sourceCursor).toBeTruthy();
  if (busy) {
    expect(first.partial).toBe(true);
    busy = false;
  }
  let cursor = first.sourceCursor;
  for (let i = 0; i < 3 && cursor; i++) cursor = (await page(cursor)).sourceCursor;
  expect(cursor).toBeUndefined();
  expect(read).toContain("obs_129");
  expect(read.filter(id => id === "other")).toHaveLength(1);
}, 30000);

it.each(["absent", "stale", "unowned"])("returns a terminal empty page for %s", async reason => {
  const { kv } = setup();
  if (reason === "stale") await kv.set(KV.graphNodes, "n", { ...node(["a"]), stale: true });
  const result = reason === "unowned" ? await owners(kv, "a") : await lookup(kv, "n");
  expect(result.partial).not.toBe(true);
  expect(result.sourceCursor).toBeUndefined();
  expect(result.sourceOwners ?? result.sourceIds).toEqual([]);
});

it("rejects a forged out-of-range source page instead of retrying", async () => {
  const { kv } = setup();
  await persistGraphRecords(kv, [node(seq(129))], []);
  const cursor = (await lookup(kv, "n")).sourceCursor!;
  await expect(lookup(kv, "n", cursor.replace(".1.", ".9."))).rejects.toThrow(/cursor|page/);
});

it("rejects whitespace at the project boundary", () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  expect(() => projectKey(" projA ")).toThrow(/project/);
});

it("refuses global reset in project mode", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv } = setup();
  await persistGraphRecords(kv, [node(["a"], "n", "A")], []);
  expect(await handlers(kv)("reset")).toMatchObject({ success: false });
  expect(await collectGraphRows(kv, KV.graphNodes)).toHaveLength(1);
});

it("compacts a single named bounded project without crossing into another", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv } = createGraphIndexState();
  const a = await projectGraph(kv, "A"), b = await projectGraph(kv, "B");
  for (const project of ["A", "B"]) {
    await persistGraphRecords(kv, [node(["first"], "n", project)], []);
    await (await projectGraph(kv, project)).set(KV.graphNodes, "n", node(seq(33), "n", project));
  }
  const opts = { scope: "nodes" as const, project: "A" };
  expect((await compactGraphProvenance(kv, opts)).idsRemoved).toBe(1);
  expect((await lookup(a, "n")).sourceIds).toEqual(seq(33).slice(1));
  expect((await lookup(b, "n")).sourceIds).toEqual(seq(33));
  await expect(compactGraphProvenance(kv)).rejects.toThrow(/project/);
});

it("repairs the partition directory even when the index is ready", async () => {
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv } = setup();
  await initializeGraphIndex(await projectGraph(kv, "A"), { status: "ready" });
  await persistGraphRecords(kv, [node(["a"], "n", "A")], []);
  expect(await collectGraphRows(kv, KV.graphNodes)).toHaveLength(1);
});

it("supersedes abandoned staging on unchanged prior without exposing abandoned owners", async () => {
  const { kv, intercept } = setup();
  await persistGraphRecords(kv, [node(["base"])], []);
  intercept(async (id, p) => {
    if (id === "state::delete" && p.key.startsWith("staging:")) throw Error("crash");
  });
  await expect(persistGraphRecords(kv, [node(["lost"])], [])).rejects.toThrow("crash");
  intercept();
  await persistGraphRecords(kv, [node(["new"])], []);
  expect((await lookup(kv, "n")).sourceIds).toEqual(["base","new"]);
  expect((await owners(kv, "lost")).sourceOwners).toEqual([]);
  expect((await owners(kv, "new")).sourceOwners).toHaveLength(1);
});

it("reports incomplete statistics for 1025 distinct sources", async () => {
  const { kv } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  await persistGraphRecords(kv, [node(seq(1025))], []);
  expect(await handlers(kv)("stats")).toMatchObject({ coverage: "partial" });
});

it("rejects a source reference belonging to another node", async () => {
  const { kv } = setup();
  await persistGraphRecords(kv, [node(["private"])], []);
  const row = await kv.get<GraphNode>(KV.graphNodes, "n");
  await kv.set(KV.graphNodes, "m", { ...row, id: "m" });
  await expect(lookup(kv, "m")).rejects.toThrow(/owner/);
});

it("rejects a nonzero page on a now-inline record", async () => {
  const { kv } = setup();
  await persistGraphRecords(kv, [node(seq(129))], []);
  const cursor = (await lookup(kv, "n")).sourceCursor!;
  await kv.set(KV.graphNodes, "n", node(["inline"]));
  await expect(lookup(kv, "n", cursor)).rejects.toThrow(/cursor|page/);
});

it("rejects corrupt contents and allows a missing immutable page to be retried", async () => {
  const { kv, store } = setup();
  await persistGraphRecords(kv, [node(["private"])], []);
  const ref = (await kv.get<GraphNode>(KV.graphNodes, "n"))!.sourceRef!;
  const key = [ref.address, ref.generation, 0].join(":");
  const pages = store.get(KV.graphSources)!;
  const saved = pages.get(key);
  pages.delete(key);
  const result = await lookup(kv, "n");
  expect(result.partial).toBe(true);
  pages.set(key, saved);
  expect((await lookup(kv, "n", result.sourceCursor)).sourceIds).toEqual(["private"]);
  pages.set(key, { ids: ["another"], next: "" });
  await expect(lookup(kv, "n")).rejects.toThrow(/source page/);
});

it("recovers a reused overflow slot after an interrupted append", async () => {
  const { kv, intercept } = setup();
  const shared = "shared";
  const rows = seq(128).map(id => node([shared], id));
  await persistGraphRecords(kv, rows, []);
  intercept(async (id, p) => {
    if (id === "state::set" && p.key === "owners:" + digest(shared)) throw Error("cut");
  });
  await expect(persistGraphRecords(kv, [node([shared], "a")], [])).rejects.toThrow("cut");
  intercept();
  await persistGraphRecords(kv, [node([shared], "b"), node([shared], "a")], []);
  const first = await owners(kv, shared);
  const next = await querySourcePage(kv, { sourceKind: "observation", sourceId: shared, sourceCursor: first.sourceCursor }, "test");
  expect(next.sourceOwners?.map(r => r.id)).toEqual(["b", "a"]);
});

it("validates edge ownership and ignores non-latest edges in both directions", async () => {
  const { kv } = setup();
  const edge = { id: "e", type: "uses" as const, weight: 1, createdAt: "2026-01-01",
    sourceNodeId: "x", targetNodeId: "y", sourceObservationIds: ["origin"] };
  await persistGraphRecords(kv, [node([], "x"), node([], "y")], [edge]);
  const stored = await kv.get<typeof edge>(KV.graphEdges, "e");
  const query = (id: string) => querySourcePage(kv, { sourceKind: "edge", sourceId: id }, "test");
  await kv.set(KV.graphEdges, "copied", { ...stored, id: "copied" });
  await expect(query("copied")).rejects.toThrow(/owner/);
  await kv.set(KV.graphEdges, "e", { ...stored, isLatest: false });
  expect((await owners(kv, "origin")).sourceOwners).toEqual([]);
  expect(await query("e")).toEqual({ nodes: [], edges: [], depth: 0, sourceIds: [] });
});

it("does not return old sources after a reset during a page read", async () => {
  const { kv, intercept } = setup();
  await persistGraphRecords(kv, [node(["x"])], []);
  intercept(async (fn, p) => {
    if (fn === "state::get" && p.scope === KV.graphSources) {
      await kv.set(KV.graphControl, "generation", "11111111-1111-1111-1111-111111111111");
    }
  });
  expect(await queryGraphIndex(kv, { sourceKind: "node", sourceId: "n" })).toMatchObject({ partial: true });
});

it("resolves bounded reverse hits from the retrieval index", async () => {
  const { kv } = createGraphIndexState();
  await initializeGraphIndex(kv, { status: "ready" });
  await persistGraphRecords(kv, [node(["x"])], []);
  expect((await queryGraphIndex(kv, { sourceKind: "observation", sourceId: "x" })).sourceOwners)
    .toEqual([{ kind: "node", id: "n" }]);
});

it("preserves a verified owner when a later owner is unavailable", async () => {
  const { kv, intercept } = setup();
  await persistGraphRecords(kv, [node(["x"], "a"), node(["x"], "b")], []);
  intercept(async (fn, p) => {
    if (fn === "state::get" && p.scope === KV.graphNodes && p.key === "b") throw Error("busy");
  });
  const page = await owners(kv, "x");
  expect(page).toMatchObject({ partial: true, sourceOwners: [{ kind: "node", id: "a" }] });
  intercept();
  expect((await querySourcePage(kv, { sourceKind: "observation", sourceId: "x", sourceCursor: page.sourceCursor }, "test"))
    .sourceOwners).toEqual([{ kind: "node", id: "b" }]);
});

it("resumes a source cursor inside a posting page at the first unconsumed node", async () => {
  const { kv } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  await kv.set(KV.observations("s"), "obs_1", { id: "obs_1", sessionId: "s", title: "x" });
  await persistGraphRecords(kv, seq(26).map(id => node(["obs_1"], id)), []);
  const graph = new GraphRetrieval(kv, undefined, () => "s");
  const query = graph.createQuery();
  await query.expandFromChunks(["obs_1"]);
  const cursor = query.diagnostics().sourceCursor;
  expect(cursor).toBeTruthy();
  const next = graph.createQuery();
  await next.expandFromChunks(["obs_1"], 1, 10, "all", cursor);
  expect(next.diagnostics().sourceCursor).toBeUndefined();
});

it("stops loading source owners when retrieval is cancelled", async () => {
  const { kv, intercept } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  await kv.set(KV.observations("s"), "obs_1", { id: "obs_1", sessionId: "s", title: "x" });
  await persistGraphRecords(kv, seq(3).map(id => node(["obs_1"], id)), []);
  const query = new GraphRetrieval(kv, undefined, () => "s").createQuery();
  let reads = 0;
  intercept(async (fn, p) => {
    if (fn === "state::get" && p.scope === KV.graphNodes) { reads++; query.cancel(); }
  });
  await expect(query.expandFromChunks(["obs_1"])).rejects.toMatchObject({ name: "AbortError" });
  expect(reads).toBe(1);
});

it("discovers an untouched inline owner after enabling full provenance", async () => {
  const { kv } = createGraphIndexState();
  await initializeGraphIndex(kv, { status: "ready" });
  await persistGraphRecords(kv, [node(["x"])], []);
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  await persistGraphRecords(kv, [node(["x"], "new")], []);
  const page = await queryGraphIndex(kv, { sourceKind: "observation", sourceId: "x" });
  expect(page.sourceOwners?.map(o => o.id).sort()).toEqual(["n", "new"]);
});

it("validates owner positions and retains the bounded cursor on read failure", async () => {
  const { kv, intercept } = createGraphIndexState();
  await initializeGraphIndex(kv, { status: "ready" });
  await persistGraphRecords(kv, seq(65).map(id => node(["x"], id)), []);
  const args = { sourceKind: "observation" as const, sourceId: "x" };
  const { sourceCursor } = await queryGraphIndex(kv, args);
  expect(sourceCursor).toBeTruthy();
  await expect(queryGraphIndex(kv, { ...args, sourceCursor: sourceCursor!.split(".").slice(0, 2).join(".") })).rejects.toThrow(/cursor/);
  intercept(async (id, p) => { if (id === "state::get" && p.scope.startsWith(KV.graphRetrievalData)) throw Error("busy"); });
  expect(await queryGraphIndex(kv, { ...args, sourceCursor })).toMatchObject({ partial: true, sourceCursor });
});

it.each(["all", "bounded"])("F6 uses the authorized owner beyond the projection after selecting %s", async mode => {
  const { kv } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  for (const id of ["obs_1", "linked"]) await kv.set(KV.observations("s"), id, { id, sessionId: "s", title: id });
  await persistGraphRecords(kv, [node(seq(129), "a"), node(["linked"], "b")], [
    { id: "e", type: "uses", sourceNodeId: "a", targetNodeId: "b", createdAt: "2026-01-01", weight: 1, sourceObservationIds: ["linked"] },
  ]);
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  const result = await new GraphRetrieval(kv, undefined, () => "s").expandFromChunks(["obs_1"]);
  expect(result.map(hit => hit.obsId)).toContain("linked");
});

it("does not claim complete coverage of legacy rows without an index", async () => {
  const { kv } = setup();
  await kv.set(KV.graphNodes, "n", node(["x"]));
  expect(await queryGraphIndex(kv, { sourceKind: "observation", sourceId: "x" })).toMatchObject({ partial: true });
});

it("returns verified full and inline owners across the byte budget", async () => {
  const { kv } = createGraphIndexState();
  await initializeGraphIndex(kv, { status: "ready" });
  const rows = seq(64).map(id => node(["x"], id));
  await persistGraphRecords(kv, rows, []);
  for (const row of rows) await kv.set(KV.graphNodes, row.id, { ...row, properties: { text: "x".repeat(160000) } });
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  await persistGraphRecords(kv, [node(["x"], "full")], []);
  let sourceCursor: string | undefined;
  const ids: string[] = [];
  do {
    const page = await queryGraphIndex(kv, { sourceKind: "observation", sourceId: "x", sourceCursor });
    ids.push(...(page.sourceOwners ?? []).map(o => o.id));
    expect(page.sourceCursor || undefined).not.toBe(sourceCursor ?? "first");
    sourceCursor = page.sourceCursor;
  } while (sourceCursor && ids.length <= 65);
  expect(ids.sort()).toEqual([...seq(64), "full"].sort());
});

it("R1 shares immutable leaf pages as the tail grows", async () => {
  const { kv, store } = setup();
  for (let n = 1025; n <= 1028; n++) await persistGraphRecords(kv, [node(seq(n))], []);
  const leaves = [...store.get(KV.graphSources)!.values()].filter(v => (v as { ids?: string[] }).ids?.length === 128);
  expect(leaves).toHaveLength(8);
  expect((await expandSources(kv, (await kv.get<GraphNode>(KV.graphNodes, "n"))!)).sourceObservationIds).toEqual(seq(1028));
});

it("R1 resumes inside one large owner under a strict read budget", async () => {
  const { kv } = setup();
  await persistGraphRecords(kv, [node(seq(2050))], []);
  let cursor: string | undefined;
  for (let i = 0; i < 12; i++) {
    let reads = 0;
    const page = await querySourcePage({ get: async <T>(scope: string, key: string) => {
      if (++reads > 9) throw Error("budget");
      return kv.get<T>(scope, key);
    } }, { sourceKind: "observation", sourceId: "obs_2050", sourceCursor: cursor }, "build");
    if (page.sourceOwners?.length) return;
    expect(page.sourceCursor).toBeTruthy();
    expect(page.sourceCursor).not.toBe(cursor);
    cursor = page.sourceCursor;
  }
  throw Error("did not reach the final source");
});

it("R1 projects the newest evidence for details", async () => {
  const { kv } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  await persistGraphRecords(kv, [node(seq(600))], []);
  const { createGraphIndexReader } = await import("../src/state/graph-retrieval-index.js");
  const reader = await createGraphIndexReader(kv);
  expect((await reader!.getNode("n"))!.sourceObservationIds.slice(0, 40)).toContain("obs_600");
});

it("R1 reports incomplete projected inline coverage", async () => {
  const { kv } = createGraphIndexState();
  await initializeGraphIndex(kv, { status: "ready" });
  await kv.set(KV.graphNodes, "n", node(seq(129)));
  expect(await queryGraphIndex(kv, { sourceKind: "observation", sourceId: "obs_129" })).toMatchObject({ partial: true });
});

it("R1 keeps a failed observation in the chunk cursor", async () => {
  const { kv, intercept } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  await kv.set(KV.observations("s"), "obs_1", { id: "obs_1", sessionId: "s", title: "x" });
  intercept(async (fn, p) => { if (fn === "state::get" && p.key === "obs_1") throw Error("busy"); });
  const query = new GraphRetrieval(kv, undefined, () => "s").createQuery();
  await query.expandFromChunks(["obs_1"]);
  expect(query.diagnostics().sourceCursor).toBeTruthy();
});

it("R17 C2 retries a bounded index read and clears the cursor after recovery", async () => {
  const { kv, intercept } = createGraphIndexState();
  await initializeGraphIndex(kv, { status: "ready" });
  let fail = true;
  intercept(async (fn, p) => {
    if (fail && fn === "state::get" && p.key === "obs_1" && p.scope !== KV.memories) throw Error("offline");
  });
  const first = new GraphRetrieval(kv).createQuery();
  await first.expandFromChunks(["obs_1"]);
  const { partial, sourceCursor } = first.diagnostics();
  expect(partial).toBe(true);
  expect(sourceCursor).toBeTruthy();
  fail = false;
  const next = new GraphRetrieval(kv).createQuery();
  await next.expandFromChunks(["obs_1"], 1, 10, "all", sourceCursor);
  expect(next.diagnostics().sourceCursor).toBeUndefined();
});

it.each(["absent", "failed", "fallback"])("R17 C2 preserves a retry cursor only for unresolved lookup errors (%s)", async kind => {
  const { kv, intercept } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  if (kind === "fallback") await kv.set(KV.memories, "obs_1", {
    id: "obs_1", isLatest: true, title: "memory", content: "ok", type: "fact", createdAt: "2026-01-01",
    updatedAt: "2026-01-01", strength: 5, sessionIds: [], concepts: [], files: [],
  });
  intercept(async (fn, p) => {
    if (kind !== "absent" && fn === "state::get" && p.key === "obs_1" && p.scope !== KV.memories) throw Error("index unavailable");
  });
  const query = new GraphRetrieval(kv).createQuery();
  await query.expandFromChunks(["obs_1"]);
  expect(query.diagnostics().partial).toBe(kind === "failed");
  expect(!!query.diagnostics().sourceCursor).toBe(kind === "failed");
});

it("returns inline evidence after paging through a full posting of edges", async () => {
  const { kv } = createGraphIndexState();
  await initializeGraphIndex(kv, { status: "ready" });
  for (const id of ["obs_1", "obs_2"]) await kv.set(KV.observations("s"), id, { id, sessionId: "s", title: id });
  await persistGraphRecords(kv, [node(["obs_1"], "a"), node(["obs_2"], "b")], [{
    id: "ab", sourceNodeId: "a", targetNodeId: "b", type: "uses", weight: 1,
    sourceObservationIds: ["obs_2"], createdAt: "2026-01-01",
  }]);
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  await persistGraphRecords(kv, [node([], "x"), node([], "y")], seq(129).map(id => ({
    id, type: "uses" as const, weight: 1, createdAt: "2026-01-01",
    sourceNodeId: "x", targetNodeId: "y", sourceObservationIds: ["obs_1"],
  })));
  const graph = new GraphRetrieval(kv, undefined, () => "s");
  const first = graph.createQuery();
  await first.expandFromChunks(["obs_1"]);
  const cursor = first.diagnostics().sourceCursor;
  expect(cursor).toBeTruthy();
  const next = await graph.createQuery().expandFromChunks(["obs_1"], 1, 10, "all", cursor);
  expect(next.map(hit => hit.obsId)).toContain("obs_2");
});

async function mixedSourceGraph(size: number) {
  const { kv, intercept } = createGraphIndexState();
  await initializeGraphIndex(kv, { status: "ready" });
  for (const id of ["obs_x", "obs_y"]) await kv.set(KV.observations("s"), id, { id, sessionId: "s", title: id });
  await persistGraphRecords(kv, [node(["obs_x"], "inline"), node(["obs_y"], "target")], [{
    id: "link", sourceNodeId: "inline", targetNodeId: "target", type: "uses", weight: 1,
    sourceObservationIds: ["obs_y"], createdAt: "2026-01-01",
  }]);
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
  await persistGraphRecords(kv, seq(size).map(id => node(["obs_x"], "paged-" + id)), []);
  return { kv, intercept };
}

async function followChunkPages(graph: GraphRetrieval, cursor?: string) {
  const hits: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < 10; i++) {
    const query = graph.createQuery();
    hits.push(...(await query.expandFromChunks(["obs_x"], 1, 10, "all", cursor)).map(hit => hit.obsId));
    cursor = query.diagnostics().sourceCursor;
    if (!cursor) break;
    expect(seen.has(cursor)).toBe(false);
    seen.add(cursor);
  }
  expect(cursor).toBeUndefined();
  return hits;
}

it.each([24, 25, 26, 50])("finds the earlier inline link after %i newer paged sources", async size => {
  const { kv } = await mixedSourceGraph(size);
  const graph = new GraphRetrieval(kv, undefined, () => "s");
  expect(await followChunkPages(graph)).toEqual(["obs_y"]);

  const { HybridSearch } = await import("../src/state/hybrid-search.js");
  const index = { search: () => [], layerOf: () => "observation", sessionOf: () => "s" };
  const vector = { size: 1, search: () => [{ obsId: "obs_x", sessionId: "s", score: 1 }] };
  const hybrid = new HybridSearch(index as never, vector as never, { embed: async () => [1] } as never, kv, 0.4, 0.6, 0.3, false);
  vi.stubEnv("AGENTMEMORY_GRAPH_BUDGET_MS", "5000");
  const ranked = await hybrid.search("topic");
  expect(ranked.find(hit => hit.observation.id === "obs_y")?.graphScore).toBeGreaterThan(0);
});

it("keeps automatic discovery bounded across 129 newer owners and allows explicit continuation", async () => {
  const { kv } = await mixedSourceGraph(129);
  const graph = new GraphRetrieval(kv, undefined, () => "s");
  const first = graph.createQuery();
  expect(await first.expandFromChunks(["obs_x"], 1, 10, "all", undefined, 3)).toEqual([]);
  const cursor = first.diagnostics().sourceCursor;
  expect(cursor).toBeTruthy();
  expect(await followChunkPages(graph, cursor)).toEqual(["obs_y"]);
});

it("resumes a failed inline lookup without exposing denied evidence or accepting a stale cursor", async () => {
  const { kv, intercept } = await mixedSourceGraph(1);
  intercept(async (fn, p) => {
    if (fn === "state::get" && p.scope === KV.graphNodes && p.key === "inline") throw Error("offline");
  });
  const graph = new GraphRetrieval(kv, undefined, () => "s");
  const first = graph.createQuery();
  expect(await first.expandFromChunks(["obs_x"])).toEqual([]);
  const { sourceCursor, partial } = first.diagnostics();
  expect(sourceCursor).toBeTruthy();
  expect(partial).toBe(true);
  intercept();
  const resume = (authorized: boolean) => graph.createQuery(row => row.id !== "obs_y" || authorized)
    .expandFromChunks(["obs_x"], 1, 10, "all", sourceCursor);
  expect(await resume(false)).toEqual([]);
  expect((await resume(true)).map(hit => hit.obsId)).toEqual(["obs_y"]);
  await persistGraphRecords(kv, [node(["obs_z"], "extra")], []);
  await expect(resume(true)).rejects.toThrow(/cursor/);
});

it("R2 publishes a complete tree when a legacy chain has the same source IDs", async () => {
  const { kv } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  const ids = seq(129);
  const address = digest(["", "node", "n"]);
  const generation = digest(ids);
  const last = { ids: ids.slice(128), next: "" };
  const first = { ids: ids.slice(0, 128), next: digest(last) };
  await kv.set(KV.graphSources, [address, generation, 0].join(":"), first);
  await kv.set(KV.graphSources, [address, generation, 1].join(":"), last);
  const legacy = { ...node([]), sourceRef: { address, generation, total: ids.length, pages: 2, hash: digest(first) } };
  await kv.set(KV.graphNodes, "n", legacy);
  await persistGraphRecords(kv, [node(ids)], []);
  const restored = (await kv.get<GraphNode>(KV.graphNodes, "n"))!;
  expect(restored.sourceRef?.tree).toBe(true);
  expect((await expandSources(kv, restored)).sourceObservationIds).toEqual(ids);
  expect(await kv.get(KV.graphSources, [address, generation, 0].join(":"))).toBeNull();
});

it("R2 re-observing older IDs does not rewrite sealed provenance leaves", async () => {
  const { persistGraphDelta } = await import("../src/functions/graph.js");
  const { kv, store } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  await persistGraphRecords(kv, [node(seq(1025))], []);
  for (let i = 1; i <= 5; i++) {
    await persistGraphDelta(kv, [node(["obs_" + i, "new_" + i])], []);
  }
  const leaves = [...store.get(KV.graphSources)!.keys()].filter(key => key.includes(":leaf:"));
  expect(leaves.length).toBe(8 + 1);
  const row = (await kv.get<GraphNode>(KV.graphNodes, "n"))!;
  expect((await expandSources(kv, row)).sourceObservationIds).toHaveLength(1030);
});

it("F2 retains only active blocks across promotion, shared content and repeated appends", async () => {
  const { kv, store } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  const { persistGraphDelta } = await import("../src/functions/graph.js");
  await persistGraphRecords(kv, [node(seq(125)), node(seq(130), "twin")], []);
  for (let i = 126; i <= 140; i++) {
    const row = node(["obs_" + i]);
    if (i % 2) await persistGraphDelta(kv, [row], []);
    else await persistGraphRecords(kv, [row], []);
  }
  for (const [id, count] of [["n", 140], ["twin", 130]] as const) {
    const current = (await kv.get<GraphNode>(KV.graphNodes, id))!;
    expect((await expandSources(kv, current)).sourceObservationIds).toEqual(seq(count));
    const keys = [...store.get(KV.graphSources)!.keys()].filter(k => k.startsWith(current.sourceRef!.address + ":"));
    expect(keys.filter(k => k.includes(":leaf:"))).toHaveLength(2);
    expect(keys).toHaveLength(3);
  }
});

it("F2 reads legacy shared blocks and leaves them intact when one owner changes", async () => {
  const { kv, store } = setup();
  await persistGraphRecords(kv, [node(seq(129)), node(seq(129), "other")], []);
  const pages = store.get(KV.graphSources)!;
  for (const [key, value] of [...pages]) {
    if (!/^[a-f0-9]{64}:(leaf|dir):/.test(key)) continue;
    pages.set(key.slice(65).replace(/^dir:/, "directory:"), value);
    pages.delete(key);
  }
  await persistGraphRecords(kv, [node(["added"])], []);
  const other = (await kv.get<GraphNode>(KV.graphNodes, "other"))!;
  expect((await expandSources(kv, other)).sourceObservationIds).toEqual(seq(129));
});

it("F2 never reclaims a prior page if publishing the owner fails", async () => {
  const { kv, store, intercept } = setup();
  await persistGraphRecords(kv, [node(["old"])], []);
  const ref = (await kv.get<GraphNode>(KV.graphNodes, "n"))!.sourceRef!;
  intercept(async (fn, p) => {
    if (fn === "state::set" && p.scope === KV.graphNodes) throw Error("owner offline");
  });
  await expect(persistGraphRecords(kv, [node(["next"])], [])).rejects.toThrow();
  expect(store.get(KV.graphSources)!.get([ref.address, ref.generation, 0].join(":"))).toMatchObject({ ids: ["old"] });
});

it("R18 CR3 expands the verified first owner before paging past a deep reverse posting", async () => {
  const { kv } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  for (const id of ["obs_x", "obs_y"]) await kv.set(KV.observations("s"), id, { id, sessionId: "s", title: id });
  await persistGraphRecords(kv, [node(["obs_x"], "a"), node(["obs_y"], "b"), node([], "x"), node([], "y")], [{
    id: "ab", type: "uses", weight: 1, sourceNodeId: "a", targetNodeId: "b", sourceObservationIds: ["obs_y"], createdAt: "2026-01-01",
  }]);
  await persistGraphRecords(kv, [], seq(127).map(id => ({
    id, type: "uses" as const, weight: 1, createdAt: "2026-01-01",
    sourceNodeId: "x", targetNodeId: "y", sourceObservationIds: [...seq(256), "obs_x"],
  })));
  const graph = new GraphRetrieval(kv, undefined, () => "s");
  const hits: string[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 6; i++) {
    const query = graph.createQuery();
    hits.push(...(await query.expandFromChunks(["obs_x"], 1, 10, "all", cursor)).map(hit => hit.obsId));
    cursor = query.diagnostics().sourceCursor;
    if (!i) expect(cursor).toBeTruthy();
    if (!cursor) break;
  }
  expect(cursor).toBeUndefined();
  expect(hits).toContain("obs_y");
}, 30000);

it.each(["late node", "later seed"])("R19 F03 hybrid search reaches a %s after 65 deep edge owners", async kind => {
  const { HybridSearch } = await import("../src/state/hybrid-search.js");
  const { kv } = setup();
  await initializeGraphIndex(kv, { status: "ready" });
  vi.stubEnv("AGENTMEMORY_GRAPH_BUDGET_MS", "5000");
  const start = kind === "late node" ? "obs_x" : "obs_z";
  const seeds = [...new Set(["obs_x", start])];
  for (const id of [...seeds, "obs_y"]) await kv.set(KV.observations("s"), id, { id, sessionId: "s", title: id });
  await persistGraphRecords(kv, [node([], "x"), node([], "y")], seq(65).map(id => ({
    id, type: "uses" as const, weight: 1, createdAt: "2026-01-01",
    sourceNodeId: "x", targetNodeId: "y", sourceObservationIds: [...seq(256), "obs_x"],
  })));
  await persistGraphRecords(kv, [node([start], "a"), node(["obs_y"], "b")], [{
    id: "ab", type: "uses", weight: 1, sourceNodeId: "a", targetNodeId: "b", sourceObservationIds: ["obs_y"], createdAt: "2026-01-01",
  }]);
  const index = { search: () => [], layerOf: () => "observation", sessionOf: () => "s" };
  const vector = { size: seeds.length, search: () => seeds.map(obsId => ({ obsId, sessionId: "s", score: 1 })) };
  const hybrid = new HybridSearch(index as never, vector as never, { embed: async () => [1] } as never, kv, 0.4, 0.6, 0.3, false);
  const hits = await hybrid.search("topic");
  expect(hits.find(hit => hit.observation.id === "obs_y")?.graphScore).toBeGreaterThan(0);
}, 30000);
