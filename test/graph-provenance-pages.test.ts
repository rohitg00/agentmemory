import { afterEach, expect, it, vi } from "vitest";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { persistGraphRecords, validateGraphImport } from "../src/state/graph-ingestion.js";
import { meshGraphDelta, projectGraph } from "../src/state/graph-project.js";
import { persistGraphDelta, compactGraphProvenance } from "../src/functions/graph.js";
import { runGraphCompactOnBoot } from "../src/functions/graph-compact-boot.js";
import { checkPayloadFrameSize, SAFE_PAYLOAD_BYTES } from "../src/state/frame-guard.js";
import type { GraphNode, GraphEdge } from "../src/types.js";
import { digest, expandSources, pageBytes, pageLimit, planSources } from "../src/state/graph-provenance.js";
import { KV } from "../src/state/schema.js";

const ids = (n: number) => Array.from({ length: n }, (_, i) => "출처\n\"-" + i);
const node = (n: number, id = "n"): GraphNode => ({
  id, name: id, type: "file", properties: {}, createdAt: "2026-01-01", sourceObservationIds: ids(n),
});
const edge = (n: number): GraphEdge => ({
  id: "e", type: "uses", sourceNodeId: "n", targetNodeId: "m", weight: 1,
  createdAt: "2026-01-01", sourceObservationIds: ids(n),
});
const all = () => vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
afterEach(() => { vi.unstubAllEnvs(); });

it.each(["node", "edge"])("R6-1 keeps newer %s metadata when an older backup adds evidence", async kind => {
  all();
  const local = createGraphIndexState().kv;
  const peer = createGraphIndexState().kv;
  const put = (kv: typeof local, v: number, source: string) => {
    const revision = { updatedAt: `2026-0${v}-01`, sourceObservationIds: [source] };
    return kind === "node"
      ? persistGraphRecords(kv, [{ ...node(0), ...revision, name: "v" + v, properties: { v } }], [])
      : persistGraphRecords(kv, [], [{ ...edge(0), ...revision, weight: v }]);
  };
  const read = async (kv: typeof local) => expandSources(kv, kind === "node"
    ? (await kv.get<GraphNode>(KV.graphNodes, "n"))!
    : (await kv.get<GraphEdge>(KV.graphEdges, "e"))!);
  await put(local, 3, "live");
  await put(peer, 2, "peer");
  await put(local, 1, "backup");
  const latest = kind === "node" ? { name: "v3", properties: { v: 3 } } : { weight: 3 };
  expect(await read(local)).toMatchObject({ ...latest, updatedAt: "2026-03-01", sourceObservationIds: ["live", "backup"] });
  const delta = await meshGraphDelta(local, Date.parse("2026-02-15"), true, true);
  await persistGraphRecords(peer, delta.graphNodes, delta.graphEdges, { mode: "lww" });
  expect(await read(peer)).toMatchObject({ ...latest, updatedAt: "2026-03-01", sourceObservationIds: ["peer", "live", "backup"] });
});

it("R17 C1 exports node evidence after switching back to bounded", async () => {
  all();
  const { kv } = createGraphIndexState();
  const original = { ...node(1), updatedAt: "2026-03-01" };
  await persistGraphRecords(kv, [original], []);
  await persistGraphRecords(kv, [{ ...original, sourceObservationIds: ["fresh"] }], [], { mode: "merge" });
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "bounded");
  const delta = await meshGraphDelta(kv, Date.parse("2026-03-02"), true, false);
  expect(delta.graphNodes[0]?.sourceObservationIds).toContain("fresh");
});

it.each(["global", "project"])("R17 C3 expands a collected %s owner across concurrent page reclamation", async scope => {
  all();
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", scope);
  const { kv, intercept } = createGraphIndexState();
  const row = { ...node(3), project: "alpha" };
  await persistGraphRecords(kv, [row], []);
  let replaced = false;
  intercept(async (fn, p) => {
    if (!replaced && fn === "state::get" && p.scope.startsWith(KV.graphSources)) {
      replaced = true;
      await persistGraphDelta(kv, [{ ...row, sourceObservationIds: ["fresh"] }], []);
    }
  });
  const delta = await meshGraphDelta(kv, 0, true, false);
  expect(replaced).toBe(true);
  expect(delta.graphNodes[0].sourceObservationIds).toEqual([...ids(3), "fresh"]);
});

const live = { ...edge(0), id: "e1", updatedAt: "2026-03-01", weight: 3, isLatest: true };
const closure = { ...edge(0), id: "e1", isLatest: false, tvalidEnd: "2026-02-15", supersededBy: "e2" };
const successor = { ...edge(0), id: "e2", isLatest: true, createdAt: "2026-02-15" };
const since = Date.parse("2026-03-02");

it.each(["bounded", "all"])("R9 sends historical successors and endpoints only within the same project (%s)", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
  const { kv } = createGraphIndexState();
  const peer = createGraphIndexState().kv;
  for (const project of ["p", "other"]) {
    const nodes = ["n", "m", "x", "y"].map(id => ({ ...node(0, id), project }));
    await persistGraphRecords(kv, nodes, [{ ...live, project }]);
    if (project === "other") await persistGraphRecords(kv, [], [{ ...successor, project }]);
  }
  const middle = { ...successor, project: "p", isLatest: false, supersededBy: "e3", targetNodeId: "x" };
  const last = { ...successor, project: "p", id: "e3", targetNodeId: "y" };
  await persistGraphRecords(kv, [], [{ ...closure, project: "p" }, middle, last]);
  const delta = await meshGraphDelta(kv, since, true, true);
  expect(delta.graphEdges.map(e => [e.project, e.id])).toEqual([["p", "e1"], ["p", "e2"], ["p", "e3"]]);
  expect(delta.graphNodes.map(n => n.id).sort()).toEqual(["m", "n", "x", "y"]);
  await persistGraphRecords(peer, delta.graphNodes, delta.graphEdges, { mode: "lww" });
  const part = await projectGraph(peer, "p");
  expect(await part.get(KV.graphSnapshot, "current")).toMatchObject({ stats: { totalEdges: 1 } });
  expect(await part.get(KV.graphEdges, "e1")).toMatchObject({ isLatest: false });
  expect(await part.get(KV.graphEdges, "e3")).toMatchObject({ isLatest: true });
});

it.each(["bounded", "all"])("R9 preserves receiver evidence and reinforcement on closure and replay (%s)", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  const { kv } = createGraphIndexState();
  await persistGraphRecords(kv, [], [{ ...live, sourceObservationIds: ids(32) }]);
  await persistGraphRecords(kv, [], [closure, successor]);
  const delta = await meshGraphDelta(kv, since, true, true);
  for (const updatedAt of ["2026-03-10", "2026-03-01"]) {
    const peer = createGraphIndexState().kv;
    await persistGraphRecords(peer, [], [{ ...live, weight: 5, updatedAt, sourceObservationIds: ["peer-only"] }]);
    const receive = () => persistGraphRecords(peer, delta.graphNodes, delta.graphEdges, { mode: "lww" });
    await receive();
    const row = (await peer.get<GraphEdge>(KV.graphEdges, "e1"))!;
    expect((await expandSources(peer, row)).sourceObservationIds).toContain("peer-only");
    expect(row).toMatchObject({ updatedAt, weight: 5, isLatest: false, supersededBy: "e2" });
    expect(await peer.get(KV.graphSnapshot, "current")).toMatchObject({ stats: { totalEdges: 1 } });
    expect(await receive()).toMatchObject({ edgesSkipped: 2, edgesWritten: 0 });
    expect(await peer.get(KV.graphEdges, "e1")).toEqual(row);
  }
});

it.each(["bounded", "all"])("R9 keeps the earlier validity end against both older and newer backups (%s)", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  for (const tvalidEnd of ["2026-04-01", "2026-02-01", undefined]) {
    const { kv } = createGraphIndexState();
    await persistGraphRecords(kv, [], [{ ...live, tvalidEnd }]);
    await persistGraphRecords(kv, [], [closure, successor]);
    const expectedEnd = tvalidEnd === "2026-02-01" ? tvalidEnd : closure.tvalidEnd;
    expect(await kv.get(KV.graphEdges, "e1")).toMatchObject({ tvalidEnd: expectedEnd });
    const other = createGraphIndexState().kv;
    await persistGraphRecords(other, [], [{ ...live, tvalidEnd }]);
    const backup = [{ ...closure, updatedAt: "2026-03-09" }, successor];
    for (let attempt = 0; attempt < 2; attempt++) {
      await persistGraphRecords(other, [], backup);
      expect(await other.get(KV.graphEdges, "e1")).toMatchObject({ tvalidEnd: expectedEnd });
    }
  }
});

it.each(["bounded", "all"])("R9 accepts the largest valid revision without incrementing it (%s)", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  const { kv } = createGraphIndexState();
  const updatedAt = "+275760-09-13T00:00:00.000Z";
  await persistGraphRecords(kv, [], [{ ...live, updatedAt }]);
  await persistGraphRecords(kv, [], [closure, successor]);
  expect(await kv.get(KV.graphEdges, "e1")).toMatchObject({ updatedAt, isLatest: false });
});

it.each(["bounded", "all"])("R9 advertises a closure once without changing metadata (%s)", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  const { kv } = createGraphIndexState();
  const peer = createGraphIndexState().kv;
  for (const store of [kv, peer]) await persistGraphRecords(store, [], [live]);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-03-06"));
    const merge = () => persistGraphRecords(kv, [], [closure, successor], { mode: "merge" });
    await merge();
    const closed = await kv.get<GraphEdge>(KV.graphEdges, live.id);
    expect(closed).toMatchObject({
      updatedAt: live.updatedAt, weight: 3, isLatest: false, evidenceUpdatedAt: "2026-03-06T00:00:00.000Z",
    });
    const delta = await meshGraphDelta(kv, since, true, true);
    expect(delta.graphEdges.map(e => e.id).sort()).toEqual(["e1", "e2"]);
    const sync = () => persistGraphRecords(peer, delta.graphNodes, delta.graphEdges, { mode: "lww" });
    await sync();
    expect(await peer.get(KV.graphEdges, live.id)).toMatchObject({ isLatest: false, weight: 3 });
    expect(await peer.get(KV.graphSnapshot, "current")).toMatchObject({ stats: { totalEdges: 1 } });
    vi.setSystemTime(new Date("2026-03-07"));
    await merge();
    expect(await kv.get(KV.graphEdges, live.id)).toEqual(closed);
    expect(await sync()).toMatchObject({ edgesSkipped: 2 });
    expect((await meshGraphDelta(peer, Date.parse("2026-03-06"), true, true)).graphEdges).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["tighten", "close", "reinforce closed"])("R16-F01 ranks bounded sources by revision on %s", async kind => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "bounded");
  const previous = ids(32);
  const base = kind === "reinforce closed" ? { ...closure, closedAt: "2026-02-20" } : live;
  for (const updatedAt of ["2026-03-03", "2026-03-02", "2026-03-01"]) {
    const { kv } = createGraphIndexState();
    const local = { ...base, updatedAt: "2026-03-02", sourceObservationIds: previous, tvalidEnd: "2026-03-20" };
    await persistGraphRecords(kv, [], [local]);
    const change = kind === "close" ? { ...closure, closedAt: "2026-03-04" } :
      { ...live, tvalidEnd: kind === "tighten" ? "2026-03-10" : undefined };
    const update = { ...change, updatedAt, evidenceUpdatedAt: "2026-03-05", sourceObservationIds: [previous[0], "fresh"] };
    const deliver = () => persistGraphRecords(kv, [], [update], { mode: "lww" });
    await deliver();
    const row = (await kv.get<GraphEdge>(KV.graphEdges, live.id))!;
    const newer = updatedAt > local.updatedAt;
    expect.soft(row.sourceObservationIds).toEqual(newer ? [...previous.slice(2), previous[0], "fresh"] : previous);
    expect(row.updatedAt).toBe(newer ? updatedAt : local.updatedAt);
    if (kind === "tighten") expect(row.validityBound ?? row.tvalidEnd).toBe("2026-03-10");
    else expect(row.isLatest).toBe(false);
    expect(await deliver()).toMatchObject({ edgesSkipped: 1 });
    expect(await kv.get(KV.graphEdges, live.id)).toEqual(row);
  }
});

it.each(["bounded", "all"])("R10-1 receives later evidence without displacing local sources (%s)", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  const { kv } = createGraphIndexState();
  await persistGraphRecords(kv, [], [live]);
  await persistGraphRecords(kv, [], [closure, successor]);
  const initial = await meshGraphDelta(kv, since, true, true);
  await persistGraphRecords(kv, [], [{ ...closure, sourceObservationIds: ["shared", "later"] }]);
  const later = await meshGraphDelta(kv, since, true, true);
  for (const count of [1, 32]) {
    const peer = createGraphIndexState().kv;
    const previous = count === 1 ? ["peer-only"] : ["shared", ...ids(30), "peer-only"];
    const updatedAt = "2026-03-10";
    await persistGraphRecords(peer, [], [{ ...live, updatedAt, sourceObservationIds: previous }]);
    await persistGraphRecords(peer, [], initial.graphEdges, { mode: "lww" });
    const before = await peer.get<GraphEdge>(KV.graphEdges, live.id);
    expect(before?.isLatest).toBe(false);
    const receive = () => persistGraphRecords(peer, [], later.graphEdges, { mode: "lww" });
    await receive();
    const row = (await peer.get<GraphEdge>(KV.graphEdges, live.id))!;
    expect(row).toMatchObject({ isLatest: false, updatedAt });
    const sources = (await expandSources(peer, row)).sourceObservationIds;
    expect(sources).toEqual(expect.arrayContaining(previous));
    if (mode === "bounded" && count === 32) expect(row).toEqual(before);
    else expect(sources).toContain("later");
    expect(await receive()).toMatchObject({ edgesSkipped: 2 });
  }
});

it.each(["bounded", "all"])("R10-2 keeps closures through open replay and newer reinforcement (%s)", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  for (const strategy of ["merge", "lww"] as const) {
    const { kv } = createGraphIndexState();
    const peer = createGraphIndexState().kv;
    for (const store of [kv, peer]) await persistGraphRecords(store, [], [live]);
    await persistGraphRecords(kv, [], [{ ...closure, sourceObservationIds: ["stored"] }, successor]);
    const open = strategy === "merge" ? live : {
      ...live, updatedAt: "2026-03-11", weight: 7, sourceObservationIds: ids(32),
    };
    await persistGraphRecords(kv, [], [open], { mode: strategy });
    const delta = await meshGraphDelta(kv, since, true, true);
    await persistGraphRecords(peer, [], delta.graphEdges, { mode: "lww" });
    for (const store of [kv, peer]) {
      const row = (await store.get<GraphEdge>(KV.graphEdges, live.id))!;
      expect.soft(row).toMatchObject({
        isLatest: false, tvalidEnd: closure.tvalidEnd, supersededBy: successor.id,
        updatedAt: open.updatedAt, weight: open.weight,
      });
      const sources = (await expandSources(store, row)).sourceObservationIds;
      if (mode === "bounded" && strategy === "lww") expect.soft(sources).toEqual(open.sourceObservationIds);
      else expect.soft(sources).toContain("stored");
      expect.soft(await store.get(KV.graphSnapshot, "current")).toMatchObject({ stats: { totalEdges: 1 } });
    }
  }
});

it.each(["bounded", "all"])("R10-3 includes global successor endpoints only when nodes are requested (%s)", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "global");
  const { kv } = createGraphIndexState();
  await persistGraphRecords(kv, ["n", "m", "x", "unrelated"].map(id => node(0, id)), [live]);
  await persistGraphRecords(kv, [], [closure, { ...successor, targetNodeId: "x" }]);
  const delta = await meshGraphDelta(kv, since, true, true);
  expect(delta.graphEdges.map(e => e.id).sort()).toEqual(["e1", "e2"]);
  expect(delta.graphNodes.map(n => n.id).sort()).toEqual(["n", "x"]);
  expect((await meshGraphDelta(kv, since, false, true)).graphNodes).toEqual([]);
});

for (const strategy of ["merge", "lww"] as const) {
  it.each(["bounded", "all"])(`R11 follows the newer closed revision's successor via ${strategy} (%s)`, async mode => {
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
    const { kv } = createGraphIndexState();
    const prior = { ...closure, updatedAt: "2026-03-01" };
    const newer = { ...closure, updatedAt: "2026-03-10", supersededBy: "e3", tvalidEnd: "2026-03-08" };
    await persistGraphRecords(kv, [], [prior, successor, { ...successor, id: "e3", createdAt: "2026-03-08" }]);
    await persistGraphRecords(kv, [], [newer], { mode: strategy });
    expect.soft(await kv.get(KV.graphEdges, "e1")).toMatchObject({
      isLatest: false, updatedAt: newer.updatedAt, supersededBy: "e3", tvalidEnd: "2026-03-08",
    });
    const delta = await meshGraphDelta(kv, Date.parse("2026-03-09"), true, true);
    expect(delta.graphEdges.map(e => e.id).sort()).toEqual(["e1", "e3"]);
    const winner = await kv.get(KV.graphEdges, "e1");
    for (const replay of [prior, newer]) {
      await persistGraphRecords(kv, [], [replay], { mode: strategy });
      expect(await kv.get(KV.graphEdges, "e1")).toEqual(winner);
    }
  });

  it.each(["bounded", "all"])(`R12 converges on the later closure independently of reinforcement via ${strategy} (%s)`, async mode => {
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const a = createGraphIndexState().kv, b = createGraphIndexState().kv;
      const first = { ...closure, updatedAt: "2026-03-01", closedAt: "2026-03-01" };
      const second = { ...explicit, weight: 1 };
      const reinforcement = { ...live, updatedAt: "2026-03-15", weight: 4 };
      const put = (kv: typeof a, ...rows: GraphEdge[]) => persistGraphRecords(kv, [], rows, { mode: strategy });
      const read = async (kv: typeof a) => (await kv.get<GraphEdge>(KV.graphEdges, "e1"))!;
      vi.setSystemTime(new Date("2026-03-16"));
      await put(a, first, successor);
      await put(a, reinforcement);
      await put(b, second, { ...successor, id: "e3", createdAt: "2026-03-08" });
      const fromA = await read(a), fromB = await read(b);
      expect.soft(fromA).toMatchObject({
        isLatest: false, closedAt: first.updatedAt, updatedAt: reinforcement.updatedAt, weight: 4, supersededBy: "e2",
      });

      // Exchange the original rows so neither direction depends on the other's result.
      const checkpoint = Date.now();
      vi.setSystemTime(new Date("2026-03-17"));
      await put(b, fromA);
      await put(a, fromB, { ...successor, id: "e3", createdAt: "2026-03-08" });
      const delta = await meshGraphDelta(a, checkpoint, true, true);
      expect.soft(delta.graphEdges.map(e => e.id).sort()).toEqual(["e1", "e3"]);
      const converged = [await read(a), await read(b)];
      vi.setSystemTime(new Date("2026-03-18"));
      for (const [i, kv] of [a, b].entries()) {
        expect.soft(converged[i]).toMatchObject({
          updatedAt: reinforcement.updatedAt, weight: 4, isLatest: false, supersededBy: "e3",
          tvalidEnd: second.tvalidEnd, closedAt: second.updatedAt,
        });
        for (const row of [fromA, fromB, converged[1 - i]]) {
          await put(kv, row);
          expect.soft(await read(kv)).toEqual(converged[i]);
        }
        expect((await meshGraphDelta(kv, Date.parse("2026-03-17"), true, true)).graphEdges).toEqual([]);
      }
    } finally {
      vi.useRealTimers();
    }
  });
}

const explicit = { ...closure, updatedAt: "2026-03-10", closedAt: "2026-03-10", supersededBy: "e3", tvalidEnd: "2026-03-08" };
const reinforced = { ...closure, updatedAt: "2026-03-15", weight: 4 };

it.each(["bounded", "all"])("R13-1 rejects invalid markers and repairs stored corruption (%s)", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  const { kv } = createGraphIndexState();
  const bad = { ...reinforced, closedAt: "not-a-date" };
  for (const strategy of ["merge", "lww"] as const) {
    await expect(validateGraphImport(kv, [], [bad], { mode: strategy })).rejects.toThrow("Invalid graph");
    await validateGraphImport(kv, [], [reinforced], { mode: strategy });
    await kv.set(KV.graphEdges, bad.id, bad);
    await persistGraphRecords(kv, [], [explicit], { mode: strategy });
    expect(await kv.get(KV.graphEdges, bad.id)).toMatchObject({ closedAt: explicit.closedAt, supersededBy: "e3" });
  }
});

for (const strategy of ["merge", "lww"] as const) {
  it.each(["bounded", "all"])(`R13-2 ranks explicit closures above legacy metadata via ${strategy} (%s)`, async mode => {
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
    for (const initial of [explicit, { ...closure, closedAt: "2026-03-01" }, closure]) {
      const { kv } = createGraphIndexState();
      const put = (row: GraphEdge) => persistGraphRecords(kv, [], [row], { mode: strategy });
      await put(initial);
      await put(reinforced);
      const row = await kv.get<GraphEdge>(KV.graphEdges, "e1");
      expect.soft(row?.closedAt).toBe((initial as GraphEdge).closedAt);
      expect.soft(row).toMatchObject({ supersededBy: initial.supersededBy, tvalidEnd: initial.tvalidEnd });
      await put(explicit);
      expect.soft(await kv.get(KV.graphEdges, "e1")).toMatchObject({
        weight: 4, updatedAt: reinforced.updatedAt, closedAt: explicit.closedAt, supersededBy: "e3", tvalidEnd: explicit.tvalidEnd,
      });
    }
  });

  it.each(["bounded", "all"])(`R13-3 breaks closure ties symmetrically and only once via ${strategy} (%s)`, async mode => {
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
    const winner = { ...explicit, supersededBy: "e2" };
    for (const other of [explicit, { ...winner, tvalidEnd: "2026-03-09" },
      { ...winner, supersededBy: undefined }, { ...winner, tvalidEnd: undefined }]) {
      for (const [first, second] of [[winner, other], [other, winner]]) {
        const { kv } = createGraphIndexState();
        const put = (row: GraphEdge) => persistGraphRecords(kv, [], [row], { mode: strategy });
        await put(first);
        await put(second);
        const stored = await kv.get<GraphEdge>(KV.graphEdges, "e1");
        expect.soft(stored).toMatchObject({ supersededBy: "e2", tvalidEnd: winner.tvalidEnd, closedAt: winner.closedAt });
        if (first === other) expect.soft(stored?.evidenceUpdatedAt).toBeTruthy();
        await put(first);
        await put(second);
        expect.soft(await kv.get(KV.graphEdges, "e1")).toEqual(stored);
      }
    }
  });
}

it.each(["bounded", "all"])("R13-4 exports a closure newer than the metadata checkpoint (%s)", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  const { kv } = createGraphIndexState();
  await persistGraphRecords(kv, [], [{ ...explicit, updatedAt: "2026-03-01" }]);
  const delta = await meshGraphDelta(kv, Date.parse("2026-03-05"), true, true);
  expect(delta.graphEdges.map(row => row.id)).toEqual(["e1"]);
});

for (const strategy of ["merge", "lww"] as const) {
  function peer() {
    const { kv } = createGraphIndexState();
    return {
      kv,
      put: (row: GraphEdge) => persistGraphRecords(kv, [], [row], { mode: strategy }),
      read: async () => (await kv.get<GraphEdge>(KV.graphEdges, "e1"))!,
    };
  }

  it.each(["bounded", "all"])(`R15-F01 ranks original legacy updates across reinforcement and replay via ${strategy} (%s)`, async mode => {
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
    const a = { ...closure, updatedAt: "2026-03-02", tvalidEnd: "2026-03-25" };
    const b = { ...a, updatedAt: "2026-03-06", supersededBy: "e3" };
    for (const tvalidEnd of [undefined, "2026-03-01"]) {
      const r = { ...live, updatedAt: "2026-03-15", tvalidEnd };
      for (const order of [[a, b], [b, a], [a, r, b], [b, r, a], [r, a, b], [r, b, a]]) {
        const p = peer();
        for (const row of order) await p.put(row);
        const stored = await p.read();
        expect(stored).toMatchObject({ supersededBy: "e3", updatedAt: order.length === 3 ? r.updatedAt : b.updatedAt,
          tvalidEnd: order.length === 3 ? tvalidEnd ?? b.tvalidEnd : b.tvalidEnd });
        if (order.length === 3) expect(stored.legacyClosureOrder).toMatchObject({ updatedAt: b.updatedAt });
        for (const row of order) await p.put(row);
        expect(await p.read()).toEqual(stored);
        const remote = peer();
        await remote.put(JSON.parse(JSON.stringify(stored)));
        await remote.put(a);
        expect((await remote.read()).supersededBy).toBe("e3");
      }
    }
    const previous = { ...a, updatedAt: "2026-03-15", legacyClosureOrder: { createdAt: a.createdAt, tvalidEnd: a.tvalidEnd } };
    const p = peer();
    await p.put(previous);
    await p.put(b);
    expect((await p.read()).supersededBy).toBe("e3");
    await expect(validateGraphImport(p.kv, [], [{ ...a, legacyClosureOrder: { updatedAt: "invalid" } }], { mode: strategy }))
      .rejects.toThrow("Invalid graph");
  });

  it.each(["bounded", "all"])(`R15-F02 carries the earliest open bound through updates via ${strategy} (%s)`, async mode => {
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
    const a = { ...live, tvalidEnd: "2026-03-10" };
    const b = { ...live, tvalidEnd: "2026-03-20", updatedAt: "2026-03-02", weight: 5 };
    const c = { ...explicit, updatedAt: "2026-03-03", closedAt: "2026-03-03", tvalidEnd: "2026-03-25" };
    for (const order of [[a, b, c], [b, c, a], [b, a, c], [a, b, b, c]]) {
      const p = peer();
      for (const row of order) await p.put(row);
      const stored = await p.read();
      expect(stored).toMatchObject({ isLatest: false, tvalidEnd: a.tvalidEnd, validityBound: a.tvalidEnd });
      await p.put(b);
      await p.put(c);
      expect(await p.read()).toEqual(stored);
    }
    const p = peer();
    await p.put(b);
    await p.put(a);
    const open = await p.read();
    expect(open).toMatchObject({ ...b, validityBound: a.tvalidEnd, evidenceUpdatedAt: expect.any(String) });
    const remote = peer();
    await remote.put(open);
    await remote.put(c);
    expect((await remote.read()).tvalidEnd).toBe(a.tvalidEnd);
  });

  it.each(["bounded", "all"])(`R14-1 ignores legacy reinforcements in both orders via ${strategy} (%s)`, async mode => {
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
    const legacy = { ...explicit, closedAt: undefined };
    for (const order of [[legacy, reinforced], [reinforced, legacy]]) {
      for (const tvalidEnd of [undefined, "2026-02-01"]) {
        const p = peer();
        await p.put({ ...live, updatedAt: reinforced.updatedAt, tvalidEnd });
        for (const row of order) await p.put(row);
        const winner = await p.read();
        expect.soft(winner).toMatchObject({ supersededBy: "e3", tvalidEnd: tvalidEnd ?? legacy.tvalidEnd });
        expect(winner.closedAt).toBeUndefined();
        for (const row of order) await p.put(row);
        expect.soft(await p.read()).toEqual(winner);
        const remote = peer();
        const archived = JSON.parse(JSON.stringify(winner));
        await validateGraphImport(remote.kv, [], [archived], { mode: strategy });
        await remote.put(archived);
        await remote.put(reinforced);
        expect((await remote.read()).supersededBy).toBe("e3");
      }
    }
  });

  it.each(["bounded", "all"])(`R14-2 compares bounds and tied validity ends in UTC via ${strategy} (%s)`, async mode => {
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
    const early = "2026-03-10T09:00:00+09:00", late = "2026-03-10T01:00:00Z";
    const closing = { ...explicit, tvalidEnd: late };
    for (const row of [live, explicit]) {
      const earlier = { ...row, tvalidEnd: early };
      for (const order of [[earlier, closing], [closing, earlier]]) {
        const p = peer();
        for (const edge of order) await p.put(edge);
        expect.soft((await p.read()).tvalidEnd).toBe(early);
      }
    }
  });

  it.each(["bounded", "all"])(`R14-3 retains and propagates tighter open bounds via ${strategy} (%s)`, async mode => {
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
    const a = { ...closure, closedAt: "2026-03-02", tvalidEnd: "2026-03-25" };
    const b = { ...explicit, closedAt: "2026-03-06", tvalidEnd: "2026-03-20" };
    const imported = peer();
    const bounded = { ...b, validityBound: "2026-03-10" };
    await imported.put(bounded);
    expect((await imported.read()).tvalidEnd).toBe(bounded.validityBound);
    expect(bounded.tvalidEnd).toBe("2026-03-20");
    for (const order of [[a, b], [b, a]]) {
      const p = peer();
      await p.put({ ...live, tvalidEnd: "2026-03-10" });
      for (const row of order) await p.put(row);
      const stored = await p.read();
      expect.soft(stored).toMatchObject({
        supersededBy: "e3", closedAt: b.closedAt, tvalidEnd: "2026-03-10", validityBound: "2026-03-10",
      });
      const receiver = peer();
      await receiver.put({ ...b, updatedAt: "2026-03-15", weight: 4 });
      await receiver.put(stored);
      const tightened = await receiver.read();
      expect.soft(tightened).toMatchObject({ validityBound: "2026-03-10", tvalidEnd: "2026-03-10", weight: 4 });
      expect.soft(tightened.evidenceUpdatedAt).toBeTruthy();
      await receiver.put(stored);
      expect(await receiver.read()).toEqual(tightened);
      const bad = { ...stored, validityBound: "not-a-date" };
      await expect(validateGraphImport(p.kv, [], [bad], { mode: strategy })).rejects.toThrow("Invalid graph");
    }
  });
}

async function legacySinglePage() {
  all();
  const { kv, intercept } = createGraphIndexState();
  const id = "x".repeat(65_336);
  const page = { ids: [id], next: "" };
  const address = digest(["", "node", "n"]);
  const generation = digest(page.ids);
  const key = [address, generation, 0].join(":");
  const legacy = { ...node(0), sourceRef: { address, generation, total: 1, pages: 1, hash: digest(page) } };
  expect(pageBytes(KV.graphSources, key, page)).toBe(pageLimit);
  await kv.set(KV.graphSources, key, page);
  await kv.set(KV.graphNodes, "n", legacy);
  return { kv, intercept, id, key, legacy };
}

it.each(["reference", "inline"])("R6-2 reuses a verified legacy page for an unchanged %s", async form => {
  const { kv, intercept, id, key, legacy } = await legacySinglePage();
  const input = form === "reference" ? legacy : { ...node(0), sourceObservationIds: [id, id] };
  const update = { ...input, properties: { v: 2 } };
  intercept(async (fn, p) => {
    if (p.scope === KV.graphSources && p.key === key && (fn === "state::set" || fn === "state::delete")) {
      throw Error("unexpected page mutation");
    }
  });
  await validateGraphImport(kv, [update], []);
  await persistGraphRecords(kv, [update], []);
  const result = (await kv.get<GraphNode>(KV.graphNodes, "n"))!;
  expect(result).toMatchObject({ sourceRef: legacy.sourceRef, properties: { v: 2 } });
  expect((await expandSources(kv, result)).sourceObservationIds).toEqual([id]);
});

it("R6-2 reserves leaf space for changes, replacements and new owners", async () => {
  const { kv, id } = await legacySinglePage();
  const inline = { ...node(0), sourceObservationIds: [id] };
  await expect(validateGraphImport(kv, [{ ...inline, sourceObservationIds: [id, "extra"] }], [])).rejects.toThrow("oversize_id");
  await expect(validateGraphImport(kv, [inline], [], { replace: true })).rejects.toThrow("oversize_id");
  await expect(validateGraphImport(kv, [{ ...inline, id: "other" }], [])).rejects.toThrow("oversize_id");
});

it("R6-2 refuses to reuse an unreadable single page", async () => {
  const { kv, id, key, legacy } = await legacySinglePage();
  await kv.delete(KV.graphSources, key);
  const inline = { ...node(0), sourceObservationIds: [id] };
  await expect(validateGraphImport(kv, [inline], [])).rejects.toThrow("Missing graph source page");
  await expect(planSources(kv, inline, legacy)).rejects.toThrow("Missing graph source page");
});

it("keeps the default tail and publishes only fixed references in all mode", async () => {
  const { kv } = createGraphIndexState();
  await persistGraphRecords(kv, [node(33)], []);
  expect((await kv.get<GraphNode>(KV.graphNodes, "n"))?.sourceObservationIds).toEqual(ids(33).slice(1));
  all();
  await persistGraphRecords(kv, [node(1025), node(1, "m")], [edge(513)]);
  expect(await kv.get(KV.graphNodes, "n")).toMatchObject({ sourceRef: { total: 1025 }, sourceObservationIds: [] });
  expect(await kv.get(KV.graphEdges, "e")).toMatchObject({ sourceRef: { total: 513 } });
  await persistGraphDelta(kv, [{ ...node(0), sourceObservationIds: ["extra"] }], []);
  expect(await kv.get(KV.graphNodes, "n")).toMatchObject({ sourceRef: { total: 1026 } });
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "bounded");
  expect((await runGraphCompactOnBoot(kv, { allowLegacyScan: true })).state).toBe("deferred");
  expect((await compactGraphProvenance(kv)).idsRemoved).toBe(0);
  await expect(persistGraphRecords(kv, [node(1)], [])).rejects.toThrow(/provenance/);
  expect(await kv.get(KV.graphNodes, "n")).toMatchObject({ sourceRef: { total: 1026 } });
});

it("resumes interrupted immutable pages and rejects a changed predecessor", async () => {
  all();
  const { kv, intercept } = createGraphIndexState();
  await persistGraphRecords(kv, [node(31)], []);
  let count = 0;
  intercept(async (id, p) => {
    if (id === "state::set" && p.scope === KV.graphSources && p.value?.ids && ++count === 2) throw Error("interrupted");
  });
  await expect(persistGraphRecords(kv, [node(513)], [])).rejects.toThrow("interrupted");
  expect(await kv.get(KV.graphNodes, "n")).toMatchObject({ sourceRef: { total: 31 } });
  const prior = (await kv.get<GraphNode>(KV.graphNodes, "n"))!;
  await kv.set(KV.graphNodes, "n", { ...prior, updatedAt: "2026-04-01" });
  await expect(persistGraphRecords(kv, [node(514)], [])).rejects.toThrow(/pending/);
  await kv.set(KV.graphNodes, "n", prior);
  await persistGraphRecords(kv, [node(513)], []);
  expect(await kv.get(KV.graphNodes, "n")).toMatchObject({ sourceRef: { total: 513 } });
});

it("splits pending writes at the byte budget and at row 51", async () => {
  const { kv, intercept } = createGraphIndexState();
  const batches: number[] = [];
  intercept(async (id, p) => {
    if (id === "state::set" && p.value?.pendingMutation) {
      expect(Buffer.byteLength(JSON.stringify(p.value))).toBeLessThanOrEqual(8388608);
      batches.push(p.value.pendingMutation.writes.filter((w: {scope: string}) => w.scope === KV.graphNodes).length);
    }
  });
  await persistGraphRecords(kv, Array.from({length: 51}, (_, i) => node(0, String(i))), []);
  expect(batches).toEqual([50, 1]);
  batches.length = 0;
  const rows = Array.from({length: 3}, (_, i) => ({ ...node(0, "large"+i), stale: true, properties: { text: "가".repeat(1000000) } }));
  expect((await persistGraphRecords(kv, rows, [])).nodesWritten).toBe(3);
  expect(batches).toHaveLength(2);
});

it("rejects an oversize source before replacing the committed record", async () => {
  all();
  const { kv } = createGraphIndexState();
  await persistGraphRecords(kv, [node(1)], []);
  await expect(persistGraphRecords(kv, [{ ...node(0), sourceObservationIds: ["가".repeat(23000)] }], [])).rejects.toThrow("oversize_id");
  expect(await kv.get(KV.graphNodes, "n")).toMatchObject({ sourceRef: { total: 1 } });
});

it("guards the complete frame including JSON escapes", () => {
  for (const delta of [-1, 0, 1]) {
    const value = { ids: ["가\"\n"] };
    value.ids[0] += "a".repeat(SAFE_PAYLOAD_BYTES + delta - Buffer.byteLength(JSON.stringify(value)));
    expect(checkPayloadFrameSize(value, "page")?.bytes ?? null).toBe(delta > 0 ? SAFE_PAYLOAD_BYTES + delta : null);
  }
});
it("counts escaped keys and UTF-8 bytes at the exact page boundary", async () => {
  all();
  let overhead = 0;
  for (const delta of [null, -1, 0, 1]) {
    const { kv, intercept } = createGraphIndexState();
    let bytes = 0;
    intercept(async (id, { scope, key, value }) => {
      if (id === "state::set" && scope === KV.graphSources && value?.ids) {
        const leafKey = key.split(":")[0] + ":leaf:" + "0".repeat(64);
        bytes = Buffer.byteLength(JSON.stringify({ scope, key: leafKey, value }));
      }
    });
    const tail = delta === null ? "" : "a".repeat(65536 + delta - overhead);
    const save = persistGraphRecords(kv, [{ ...node(1), sourceObservationIds: [ids(1)[0] + tail] }], []);
    if (delta === 1) await expect(save).rejects.toThrow("oversize_id");
    else {
      await save;
      if (delta === null) { expect(bytes).toBeGreaterThan(0); overhead = bytes; }
      else expect(bytes).toBe(65536 + delta);
    }
  }
});

it("checks the actual serialized pending snapshot at 8 MiB", async () => {
  let overhead = 0;
  for (const delta of [null, -1, 0, 1]) {
    const { kv, intercept } = createGraphIndexState();
    let bytes = 0;
    intercept(async (id, { value }) => {
      if (id === "state::set" && value?.pendingMutation) bytes = Buffer.byteLength(JSON.stringify(value));
    });
    const tail = delta === null ? "" : "a".repeat(8388608 + delta - overhead);
    const save = persistGraphRecords(kv, [{ ...node(1), stale: true, properties: { tail } }], []);
    if (delta === 1) await expect(save).rejects.toThrow(/8 MiB/);
    else {
      await save;
      if (delta === null) overhead = bytes;
      else expect(bytes).toBe(8388608 + delta);
    }
  }
});

it("R5-1 promotes a maximum-size source to two leaves on a newer mesh revision", async () => {
  all();
  const { kv } = createGraphIndexState();
  const key = "0".repeat(64) + ":leaf:" + "0".repeat(64);
  const maxId = "x".repeat(pageLimit - pageBytes(KV.graphSources, key, { ids: [""], next: "" }));
  expect(pageBytes(KV.graphSources, key, { ids: [maxId], next: "" })).toBe(pageLimit);
  await persistGraphRecords(kv, [], [{ ...edge(0), sourceObservationIds: [maxId] }]);
  await persistGraphRecords(kv, [], [{ ...edge(0), updatedAt: "2026-02-01", sourceObservationIds: ["obs_second"] }], { mode: "lww" });
  const row = (await kv.get<GraphEdge>(KV.graphEdges, "e"))!;
  expect(row.sourceRef).toMatchObject({ tree: true, pages: 2 });
  expect((await expandSources(kv, row)).sourceObservationIds).toEqual([maxId, "obs_second"]);
});

it("R5-3 replays a failed history write from the same journal as the superseded edge", async () => {
  all();
  const { kv, intercept, store } = createGraphIndexState();
  await persistGraphRecords(kv, [], [edge(129)]);
  const predecessor = { ...edge(129), isLatest: false, supersededBy: "new" };
  let interrupted = false;
  intercept(async (fn, p) => {
    if (fn === "state::set" && p.scope === KV.graphEdgeHistory && !interrupted) {
      interrupted = true;
      throw Error("archive interrupted");
    }
  });
  await expect(persistGraphRecords(kv, [], [predecessor, { ...edge(1), id: "new" }], { archiveEdges: ["e"] }))
    .rejects.toThrow("archive interrupted");
  expect(store.get(KV.graphSnapshot)?.get("current")).toMatchObject({ dirty: true, pendingMutation: expect.anything() });
  const archived = (await kv.get<GraphEdge>(KV.graphEdgeHistory, "e"))!;
  expect(archived).toMatchObject({ isLatest: false, sourceRef: { tree: true, pages: 2 } });
  expect(archived).toEqual(await kv.get(KV.graphEdges, "e"));
  expect((await expandSources(kv, archived)).sourceObservationIds).toEqual(ids(129));
  expect(await kv.get(KV.graphEdges, "new")).toMatchObject({ id: "new" });
  expect(await kv.get(KV.graphSnapshot, "current")).not.toHaveProperty("pendingMutation");
});

it("R5-3 archives even an already indexed unchanged edge", async () => {
  const { kv } = createGraphIndexState();
  const row = edge(1);
  await persistGraphRecords(kv, [], [row]);
  await persistGraphRecords(kv, [], [row], { archiveEdges: ["e"] });
  expect(await kv.get(KV.graphEdgeHistory, "e")).toEqual(await kv.get(KV.graphEdges, "e"));
});

it.each([2, 32])("R18 D1 unions newer bounded open evidence with %i local sources", async size => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "bounded");
  const { kv } = createGraphIndexState();
  await persistGraphRecords(kv, [], [{ ...live, sourceObservationIds: ids(size) }]);
  const update = { ...live, updatedAt: "2026-03-02", sourceObservationIds: [ids(size)[0], "fresh"] };
  const receive = () => persistGraphRecords(kv, [], [update], { mode: "lww" });
  await receive();
  expect((await kv.get<GraphEdge>(KV.graphEdges, live.id))!.sourceObservationIds)
    .toEqual([...ids(size).slice(1), ...update.sourceObservationIds].slice(-32));
  expect(await receive()).toMatchObject({ edgesSkipped: 1 });
});

it.each(["2026-03-01", "2026-02-28"])("R18 D2 unions unstamped peer evidence at %s once", async updatedAt => {
  all();
  const { kv } = createGraphIndexState();
  await persistGraphRecords(kv, [], [{ ...live, sourceObservationIds: ["local"] }]);
  const receive = () => persistGraphRecords(kv, [], [{
    ...live, weight: 7, updatedAt, sourceObservationIds: ["peer"],
  }], { mode: "lww" });
  await receive();
  const saved = (await kv.get<GraphEdge>(KV.graphEdges, live.id))!;
  expect(await expandSources(kv, saved)).toMatchObject({
    sourceObservationIds: ["local", "peer"], weight: live.weight, updatedAt: live.updatedAt,
    evidenceUpdatedAt: expect.any(String),
  });
  expect(await receive()).toMatchObject({ edgesSkipped: 1 });
  expect(await kv.get(KV.graphEdges, live.id)).toEqual(saved);
});

it.each(["global", "project"])("R18 CR4 reloads a successor chain and its endpoints after %s reclamation", async scope => {
  all();
  vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", scope);
  const { kv, intercept } = createGraphIndexState();
  const project = "alpha";
  const first = { ...live, project, updatedAt: "2026-03-04", sourceObservationIds: ["old"] };
  await persistGraphRecords(kv, ["n", "m", "x", "y"].map(id => ({ ...node(0, id), project })), [first]);
  let replaced = false;
  intercept(async (fn, p) => {
    if (!replaced && fn === "state::get" && p.scope.startsWith(KV.graphSources)) {
      replaced = true;
      await persistGraphRecords(kv, [], [
        { ...first, isLatest: false, closedAt: "2026-03-05", supersededBy: "e2", sourceObservationIds: ["fresh"] },
        { ...successor, project, targetNodeId: "x", isLatest: false, supersededBy: "e3" },
        { ...successor, project, id: "e3", targetNodeId: "y", updatedAt: "2026-03-06" },
      ]);
    }
  });
  const delta = await meshGraphDelta(kv, since, true, true);
  expect(replaced).toBe(true);
  expect(delta.graphEdges.map(e => e.id).sort()).toEqual(["e1", "e2", "e3"]);
  expect(delta.graphNodes.map(n => n.id)).toEqual(expect.arrayContaining(["n", "x", "y"]));
});

it.each(["bounded", "all"])("R19 F02 relays the latest evidence clock across metadata updates (%s)", async mode => {
  vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
  const { kv } = createGraphIndexState();
  const base = { ...live, updatedAt: "2026-04-01", sourceObservationIds: ["shared"] };
  await persistGraphRecords(kv, [], [base]);
  const update = { ...base, weight: 4, updatedAt: "2026-04-03", evidenceUpdatedAt: "2026-04-07" };
  const receive = (row: GraphEdge) => persistGraphRecords(kv, [], [row], { mode: "lww" });
  await receive(update);
  const delta = await meshGraphDelta(kv, Date.parse("2026-04-05"), false, true);
  expect(delta.graphEdges).toMatchObject([{ weight: 4, evidenceUpdatedAt: "2026-04-07" }]);
  expect(await receive(update)).toMatchObject({ edgesSkipped: 1 });
  await receive({ ...update, updatedAt: "2026-04-04", evidenceUpdatedAt: "2026-04-07T00:30:00+09:00" });
  expect(await kv.get(KV.graphEdges, base.id)).toMatchObject({ evidenceUpdatedAt: "2026-04-07" });
});
