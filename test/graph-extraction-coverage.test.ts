import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  batchForGraphPrompt,
  markGraphCoverage,
  GRAPH_BATCH_MAX_BYTES,
  GRAPH_BATCH_MAX_OBSERVATIONS,
  GRAPH_LLM_RETRY_MS,
  GRAPH_MAX_LLM_FAILURES,
} from "../src/functions/graph-extraction.js";
import { GRAPH_BUILD_BUDGET_MS, persistGraphDelta, registerGraphFunction, type GraphBuildResult, type GraphExtractResult } from "../src/functions/graph.js";
import { registerEventTriggers } from "../src/triggers/events.js";
import { persistGraphRecords } from "../src/state/graph-ingestion.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { indexObservationSession } from "../src/state/obs-index.js";
import { KV } from "../src/state/schema.js";
import type { CompressedObservation, GraphCoverage, GraphEdge, GraphNode, GraphQueryResult, GraphSnapshot } from "../src/types.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";

const observation = (id: string, over: Partial<CompressedObservation> = {}): CompressedObservation => ({
  id, sessionId: "s1", timestamp: "2026-12-22T10:00:00.000Z", type: "file_edit",
  title: `Edit ${id}`, narrative: `Changed ${id}`, facts: [], concepts: [], files: [`src/${id}.ts`], importance: 5,
  ...over,
});
const answer = (name: string, refs = "1") => `<entities><entity type="concept" name="${name}" source_refs="${refs}"/></entities><relationships></relationships>`;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

async function setup() {
  const { kv, calls } = createGraphIndexState();
  await initializeGraphIndex(kv, { status: "ready" });
  const handlers = new Map<string, (data?: unknown) => Promise<unknown>>();
  const triggered: Array<{ id: string; payload: unknown }> = [];
  const sdk = {
    registerFunction: (id: string, fn: (data?: unknown) => Promise<unknown>) => { handlers.set(id, fn); },
    registerTrigger: () => {},
    trigger: async ({ function_id: id, payload }: { function_id: string; payload: unknown }) => {
      triggered.push({ id, payload });
      return handlers.get(id)?.(payload);
    },
  };
  const compress = vi.fn<(system: string, prompt: string) => Promise<string>>(async () => answer("shared"));
  registerGraphFunction(sdk as never, kv, { name: "test", compress, summarize: vi.fn() } as never);
  const call = <T>(id: string, payload?: unknown) => handlers.get(id)!(payload) as Promise<T>;
  const add = async (sessionId: string, rows: CompressedObservation[]) => {
    await kv.set(KV.sessions, sessionId, { id: sessionId, project: "p", cwd: "/p", startedAt: "2026-12-22T10:00:00.000Z", status: "active", observationCount: rows.length });
    for (const row of rows) await kv.set(KV.observations(sessionId), row.id, { ...row, sessionId });
  };
  const prompts = () => compress.mock.calls.map(([, prompt]) => prompt);
  return { kv, calls, sdk, handlers, triggered, compress, call, add, prompts };
}

beforeEach(() => vi.stubEnv("GRAPH_EXTRACTION_ENABLED", "true"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("graph prompt batches", () => {
  it("keeps all 25 numbered references within the UTF-8 prompt budget", () => {
    const rows = Array.from({ length: 25 }, (_, i) => observation(String(i), { narrative: "한글".repeat(90) }));
    const remaining = GRAPH_BATCH_MAX_BYTES - rows.reduce((n, row) => n + bytes(batchForGraphPrompt([row])[0].prompt), 0);
    expect(remaining).toBeGreaterThan(0);
    rows[24].narrative += "x".repeat(remaining);
    const [batch] = batchForGraphPrompt(rows);
    expect(batch.observations).toHaveLength(25);
    expect(bytes(batch.prompt)).toBeLessThanOrEqual(GRAPH_BATCH_MAX_BYTES);
    expect(batch.prompt.match(/^Source reference: \d+$/gm)).toEqual(rows.map((_, i) => "Source reference: " + (i + 1)));
    rows[24].narrative += "x";
    expect(batchForGraphPrompt(rows).map(b => b.observations.length)).toEqual([24, 1]);
  });

  it("bounds every prompt by count and bytes and keeps each observation once", () => {
    const rows = Array.from({ length: 150 }, (_, i) => observation(`o${i}`, { narrative: "x".repeat(i % 3 ? 1200 : 40) }));
    const batches = batchForGraphPrompt(rows);
    expect(batches.flatMap((batch) => batch.observations.map((row) => row.id))).toEqual(rows.map((row) => row.id));
    for (const batch of batches) {
      expect(batch.observations.length).toBeLessThanOrEqual(GRAPH_BATCH_MAX_OBSERVATIONS);
      expect(bytes(batch.prompt)).toBeLessThanOrEqual(GRAPH_BATCH_MAX_BYTES);
    }
  });

  it("treats a larger batch size as the limit, and keeps a smaller one", () => {
    const rows = Array.from({ length: GRAPH_BATCH_MAX_OBSERVATIONS + 1 }, (_, i) => observation(`o${i}`));
    expect(batchForGraphPrompt(rows, 100).map((batch) => batch.observations.length)).toEqual([GRAPH_BATCH_MAX_OBSERVATIONS, 1]);
    expect(batchForGraphPrompt(rows.slice(0, 5), 2)).toHaveLength(3);
  });

  it("shortens one oversized multibyte observation instead of dropping it or splitting a character", () => {
    const [batch, ...rest] = batchForGraphPrompt([observation("big", {
      narrative: "日本語🎉".repeat(20_000),
      concepts: ["kept", "c".repeat(9_000)],
      files: Array.from({ length: 4_000 }, (_, i) => `src/file-${i}.ts`),
    })]);
    expect(rest).toEqual([]);
    expect(bytes(batch!.prompt)).toBeLessThanOrEqual(GRAPH_BATCH_MAX_BYTES);
    expect(batch!.prompt).toContain("Title: Edit big");
    expect(batch!.prompt).toContain("Concepts: kept");
    expect(batch!.prompt).toContain("日本語🎉");
    expect(batch!.prompt).not.toContain("\uFFFD");
  });
});

describe("mem::graph-extract", () => {
  it("resolves XML-escaped endpoints to observed files and decodes properties exactly once", async () => {
    const { kv, call, compress } = await setup();
    const rows = [observation("a", { files: ["src/a&b.ts"] }), observation("b", { files: ["src/a&amp;b.ts"] })];
    compress.mockResolvedValueOnce(`<entities>
      <entity type="file" name="src/a&amp;b.ts" source_refs="1"/>
      <entity type="file" name="src/a&amp;amp;b.ts" source_refs="2"/>
      <entity type="function" name='run&lt;&quot;a&quot;&gt;' source_refs="1,2">
        <property key='x&amp;y'>it&apos;s &amp;lt; &lt;ok&gt;</property>
      </entity></entities><relationships>
      <relationship type="uses" source="run&lt;&quot;a&quot;&gt;" target="src/a&amp;b.ts" source_refs="1,2"/>
      <relationship type="uses" source="run&lt;&quot;a&quot;&gt;" target="src/a&amp;amp;b.ts" source_refs="1,2"/>
      </relationships>`);
    expect(await call("mem::graph-extract", { observations: rows })).toMatchObject({ failedBatches: 0 });
    const nodes = await kv.list<GraphNode>(KV.graphNodes);
    const edges = await kv.list<GraphEdge>(KV.graphEdges);
    expect(nodes).toHaveLength(3);
    const fn = nodes.find(n => n.type === "function")!;
    expect(fn).toMatchObject({ name: 'run<"a">', properties: { "x&y": "it's &lt; <ok>" } });
    expect(edges).toHaveLength(2);
    for (const row of rows) {
      const file = nodes.find(n => n.name === row.files[0])!;
      expect(file.sourceObservationIds).toEqual([row.id]);
      expect(edges).toContainEqual(expect.objectContaining({
        sourceNodeId: fn.id, targetNodeId: file.id, sourceObservationIds: [row.id],
      }));
    }
  });

  it.each([
    { text: "Called parse<T> with a string", llm: true, reuse: true },
    { text: "Called parse&lt;T&gt; with a string", llm: true, reuse: false },
    { text: "Compared parse&lt;T&gt; with parse<T>", llm: true, reuse: false },
    { text: "Called parse<T> with a string", llm: false, reuse: false },
    { text: "Outdated parse<T> example", llm: true, reuse: false, edited: true },
    { text: "Imported parse<T> example", llm: true, reuse: false, imported: true },
  ])("only reconciles XML spellings with matching prior model evidence ($text, llm=$llm)", async ({ text, llm, reuse, edited, imported }) => {
    const { kv, call, compress, add } = await setup();
    const old = observation("old", { narrative: text, files: [] });
    await add(old.sessionId, [old]);
    await indexObservationSession(kv, old.id, old.sessionId);
    await markGraphCoverage(kv, old.sessionId, new Set([old.id]), [old], llm ? "llm" : "heuristic");
    if (edited) await add(old.sessionId, [{ ...old, title: "Changed after extraction" }]);
    const attrs = { createdAt: old.timestamp, properties: imported ? { source: "graphify" } : {}, sourceObservationIds: [old.id] };
    await persistGraphRecords(kv, [
      { ...attrs, id: "fn", name: "parse&lt;T&gt;", type: "function" },
      { ...attrs, id: "dep", name: "old.ts", type: "file" },
    ], [{ ...attrs, id: "prior", type: "uses", sourceNodeId: "fn", targetNodeId: "dep", weight: 1 }]);
    const rows = [observation("new", { sessionId: "s2", narrative: "Called parse<T>", files: ["new.ts"] })];
    const xml = `<entities><entity type="function" name="parse&lt;T&gt;" source_refs="1"/></entities>
      <relationships><relationship type="uses" source="parse&lt;T&gt;" target="new.ts" source_refs="1"/></relationships>`;
    for (let i = 0; i < 2; i++) {
      compress.mockResolvedValueOnce(xml);
      await call("mem::graph-extract", { observations: rows });
    }
    const id = await kv.get<string>(KV.graphNameIndex, "function|parse<T>");
    const legacyId = await kv.get<string>(KV.graphNameIndex, "function|parse&lt;T&gt;");
    const edges = await kv.list<GraphEdge>(KV.graphEdges);
    expect(edges).toHaveLength(2);
    expect(edges.find(e => e.id === "prior")?.sourceNodeId).toBe("fn");
    expect(edges.find(e => e.id !== "prior")?.sourceNodeId).toBe(id);
    if (!reuse) {
      expect(id).not.toBe("fn");
      expect(legacyId).toBe("fn");
      expect(await kv.get(KV.graphNodes, "fn")).toMatchObject({ sourceObservationIds: ["old"] });
      return;
    }
    expect(id).toBe("fn");
    expect(legacyId).toBeNull();
    expect(await kv.get(KV.graphNodes, "fn")).toMatchObject({ name: "parse<T>", sourceObservationIds: ["old", "new"] });
    expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({ stats: { totalNodes: 3, totalEdges: 2 } });
    expect(await call("mem::graph-query", { query: "parse<T>" })).toMatchObject({ nodes: [{ id: "fn" }] });
  });

  it("does not repair an invalid citation with a second uncited hint", async () => {
    const { kv, call, compress } = await setup();
    compress.mockResolvedValueOnce(`<entities><entity type="function" name="main" source_refs="1"/>
      <entity type="file" name="x" source_refs="99"/><entity type="file" name="x"/></entities>
      <relationships><relationship type="uses" source="main" target="x" source_refs="1"/></relationships>`);
    const rows = [observation("a", { files: ["x"] }), observation("b")];
    expect(await call("mem::graph-extract", { observations: rows })).toMatchObject({ failedBatches: 1 });
    expect(await kv.list(KV.graphEdges)).toEqual([]);
  });

  it.each([
    ["known file hint", '<entity type="file" name="x"/>', "x", 1],
    ["unresolved endpoint", "", "unknown", 0],
    ["disjoint sources", '<entity type="function" name="other" source_refs="2"/>', "other", 0],
  ] as const)("does not retry a valid answer with a %s", async (_, entity, target, count) => {
    const { kv, call, compress, add } = await setup();
    await add("s1", [observation("a", { files: ["x"] }), observation("b")]);
    compress.mockResolvedValueOnce(`<entities><entity type="function" name="main" source_refs="1"/>${entity}</entities>
      <relationships><relationship type="uses" source="main" target="${target}" source_refs="1,2"/></relationships>`);
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ llm: true, failedBatches: 0 });
    expect(await kv.list(KV.graphEdges)).toHaveLength(count);
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ batches: 0 });
  });

  it("keeps both citations for a model-only function linked through a literal or its alias", async () => {
    for (const spelling of ["OpEn", "open"]) {
      const { kv, add, call, compress } = await setup();
      await add("s1", [
        observation("a", { files: [], concepts: ["OpEn", "open"], narrative: "OpEn uses openHandle" }),
        observation("b", { files: [], concepts: ["OpEn", "open"], narrative: "OpEn uses openHandle" }),
        observation("c", { files: [], concepts: ["OPEN", "open"], narrative: "OPEN uses otherHandle" }),
      ]);
      compress.mockResolvedValueOnce(`<entities>
        <entity type="concept" name="${spelling}" source_refs="1,2"/>
        <entity type="function" name="openHandle" source_refs="1,2"/>
        <entity type="function" name="otherHandle" source_refs="3"/>
      </entities><relationships>
        <relationship type="uses" source="${spelling}" target="openHandle" source_refs="1,2"/>
        <relationship type="uses" source="${spelling}" target="otherHandle" source_refs="1,2"/>
      </relationships>`);
      const extract = () => call("mem::graph-extract", { sessionId: "s1" });
      expect(await extract()).toMatchObject({ success: true, failedBatches: 0 });
      const nodes = await kv.list<GraphNode>(KV.graphNodes);
      const byName = new Map(nodes.map(node => [node.name, node]));
      expect(nodes).toHaveLength(4);
      expect(byName.get("OpEn")?.sourceObservationIds).toEqual(["a", "b"]);
      expect(byName.get("OPEN")?.sourceObservationIds).toEqual(["c"]);
      const edges = await kv.list<GraphEdge>(KV.graphEdges);
      expect(edges, spelling).toHaveLength(1);
      expect(edges[0]).toMatchObject({
        type: "uses", sourceNodeId: byName.get("OpEn")!.id, targetNodeId: byName.get("openHandle")!.id,
        sourceObservationIds: ["a", "b"],
      });
      expect(await extract()).toMatchObject({ success: true, batches: 0 });
      expect(compress).toHaveBeenCalledTimes(1);
      expect(await kv.list(KV.graphEdges)).toEqual(edges);
      expect(await kv.list(KV.graphNodes)).toEqual(nodes);
    }
  });

  describe.each([false, true])("shared concept spelling (reverse order: %s)", reverse => {
    it.each(["1", "2", "1,2"])("resolves only the canonical owner cited by %s", async refs => {
      const { kv, call, compress } = await setup();
      const rows = [
        observation("A", { files: [], concepts: ["OAuth", "oauth"] }),
        observation("B", { files: [], concepts: ["OAUTH", "oauth"] }),
      ];
      if (reverse) rows.reverse();
      compress.mockResolvedValueOnce(`<entities><entity type="function" name="main" source_refs="1,2"/></entities>
        <relationships><relationship type="uses" source="main" target="oauth" source_refs="${refs}"/>
        <relationship type="depends_on" source="oauth" target="main" source_refs="${refs}"/></relationships>`);
      await call("mem::graph-extract", { observations: rows });
      const edges = await kv.list<GraphEdge>(KV.graphEdges);
      if (refs === "1,2") return expect(edges).toEqual([]);
      const owner = rows[Number(refs) - 1];
      const node = (await kv.list<GraphNode>(KV.graphNodes)).find(n => n.name === owner.concepts[0])!;
      expect(edges).toHaveLength(2);
      expect(edges.find(e => e.type === "uses")).toMatchObject({ targetNodeId: node.id, sourceObservationIds: [owner.id] });
      expect(edges.find(e => e.type === "depends_on")).toMatchObject({ sourceNodeId: node.id, sourceObservationIds: [owner.id] });
    });
  });

  it("keeps a cited relationship in a bare alias declaration without creating a new concept", async () => {
    const { kv, call, compress, add } = await setup();
    await add("s1", [observation("a", { files: ["api.ts"], concepts: ["JWT", "jwt"] })]);
    compress.mockResolvedValueOnce('<entity type="concept" name="jwt" source_refs="1"/>' +
      '<relationship type="uses" source="jwt" target="api.ts" source_refs="1"/>');
    const result = await call("mem::graph-extract", { sessionId: "s1" });
    const nodes = await kv.list<GraphNode>(KV.graphNodes);
    const concepts = nodes.filter(n => n.type === "concept");
    expect(concepts.map(n => n.name)).toEqual(["JWT"]);
    expect(await kv.list(KV.graphEdges)).toContainEqual(expect.objectContaining({
      type: "uses", sourceNodeId: concepts[0].id, targetNodeId: nodes.find(n => n.name === "api.ts")!.id,
      sourceObservationIds: ["a"],
    }));
    expect(result).toMatchObject({ llm: true, failedBatches: 0 });
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ batches: 0 });
  });

  it.each(["", '<entity type="concept" name="jwt" source_refs="2"/>'])(
    "rejects a bare relationship without a valid entity declaration %s", async declaration => {
      const { kv, call, compress, add } = await setup();
      await add("s1", [observation("a", { files: ["api.ts"], concepts: ["JWT", "jwt"] })]);
      compress.mockResolvedValueOnce(declaration + '<relationship type="uses" source="jwt" target="api.ts" source_refs="1"/>');
      expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ failedBatches: 1 });
      expect((await kv.list<GraphEdge>(KV.graphEdges)).some(edge => edge.type === "uses")).toBe(false);
    },
  );

  it("routes a declared alias and its properties to the cited concept without a self-link", async () => {
    const { kv, call, compress } = await setup();
    compress.mockResolvedValueOnce(`<entities>
      <entity type="concept" name="jwt" source_refs="1"><property key="kind">token</property></entity>
      <entity type="function" name="main" source_refs="1"/></entities>
      <relationships>
      <relationship type="related_to" source="JWT" target="jwt" source_refs="1"/>
      <relationship type="uses" source="main" target="jwt" source_refs="1"/></relationships>`);
    await call("mem::graph-extract", { observations: [observation("a", { files: [], concepts: ["JWT", "jwt"] })] });
    const nodes = await kv.list<GraphNode>(KV.graphNodes);
    expect(nodes).toHaveLength(2);
    const owner = nodes.find(n => n.name === "JWT")!;
    expect(owner.properties).toEqual({ kind: "token" });
    expect(await kv.list(KV.graphEdges)).toEqual([expect.objectContaining({
      type: "uses", targetNodeId: owner.id, sourceObservationIds: ["a"],
    })]);
  });

  it.each(["1", "2", "1,2"])("never invents a third owner for a model alias cited by %s", async refs => {
    const { kv, call, compress } = await setup();
    const rows = [
      observation("A", { files: [], concepts: ["OAuth", "oauth"] }),
      observation("B", { files: [], concepts: ["OAUTH", "oauth"] }),
    ];
    compress.mockResolvedValueOnce(`<entities><entity type="concept" name="oauth" source_refs="${refs}"/>
      <entity type="function" name="main" source_refs="1,2"/></entities>
      <relationships><relationship type="uses" source="main" target="oauth" source_refs="${refs}"/></relationships>`);
    await call("mem::graph-extract", { observations: rows });
    const nodes = await kv.list<GraphNode>(KV.graphNodes);
    expect(nodes.map(n => n.name).sort()).toEqual(["OAUTH", "OAuth", "main"]);
    const edges = await kv.list<GraphEdge>(KV.graphEdges);
    if (refs === "1,2") return expect(edges).toEqual([]);
    const owner = rows[Number(refs) - 1];
    expect(edges).toEqual([expect.objectContaining({
      type: "uses", targetNodeId: nodes.find(n => n.name === owner.concepts[0])!.id, sourceObservationIds: [owner.id],
    })]);
  });

  it("keeps a same-name file link only when no concept pairing shares its evidence", async () => {
    const { kv, call, compress } = await setup();
    const observations = [
      observation("a", { files: [], concepts: ["Readme", "readme"] }),
      observation("b", { files: [], concepts: ["README", "readme"] }),
      observation("c", { files: ["readme"] }),
      observation("d", { files: ["jwt"], concepts: ["JWT", "jwt"] }),
    ];
    const refs = ["3", "1,3", "2,3", "1,2", "1,2,3"];
    const functions = refs.map((ids, i) => `<entity type="function" name="loadDocs${i}" source_refs="${ids}"/>`);
    const links = refs.map((_, i) => `
      <relationship type="uses" source="loadDocs${i}" target="readme" source_refs="1,2,3"/>
      <relationship type="depends_on" source="readme" target="loadDocs${i}" source_refs="1,2,3"/>`);
    compress.mockResolvedValueOnce(`<entities>${functions.join("")}</entities><relationships>
      <relationship type="depends_on" source="JWT" target="jwt" source_refs="4"/>
      ${links.join("")}</relationships>`);
    expect(await call("mem::graph-extract", { observations })).toMatchObject({ llm: true, failedBatches: 0 });
    const nodes = await kv.list<GraphNode>(KV.graphNodes);
    expect(nodes.filter(node => node.name.toLowerCase() === "jwt")).toHaveLength(2);
    const file = nodes.find(node => node.type === "file" && node.name === "readme")!;
    const fn = nodes.find(node => node.name === "loadDocs0")!;
    const edges = (await kv.list<GraphEdge>(KV.graphEdges)).filter(edge => edge.type !== "related_to");
    expect(edges).toHaveLength(2);
    expect(edges.find(e => e.type === "uses")).toMatchObject({
      sourceNodeId: fn.id, targetNodeId: file.id, sourceObservationIds: ["c"],
    });
    expect(edges.find(e => e.type === "depends_on")).toMatchObject({
      sourceNodeId: file.id, targetNodeId: fn.id, sourceObservationIds: ["c"],
    });
  });

  it("keeps an observed endpoint despite a missing entity type", async () => {
    const { kv, call, compress, add } = await setup();
    await add("s1", [observation("a", { files: ["x"], concepts: [] })]);
    compress.mockResolvedValueOnce(`<entities><entity type="function" name="main" source_refs="1"/>
      <entity name="x" source_refs="1"/></entities><relationships>
      <relationship type="uses" source="main" target="x" source_refs="1"/></relationships>`);
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ failedBatches: 1 });
    const file = (await kv.list<GraphNode>(KV.graphNodes)).find(n => n.type === "file")!;
    expect(await kv.list(KV.graphEdges)).toContainEqual(expect.objectContaining({
      type: "uses", targetNodeId: file.id, sourceObservationIds: ["a"],
    }));
  });

  it.each([
    ["JWT", ""], ["jwt", ""], ["JWT", '<entity type="concept" name="JWT" source_refs="1"/>'],
  ])("drops a self-link from the spelling %s with declaration %s", async (source, declaration) => {
    const { kv, call, compress } = await setup();
    const target = source === "JWT" ? "jwt" : "JWT";
    compress.mockResolvedValueOnce(`<entities>${declaration}</entities><relationships>
      <relationship type="related_to" source="${source}" target="${target}" source_refs="1"/></relationships>`);
    await call("mem::graph-extract", { observations: [observation("a", { files: [], concepts: ["JWT", "jwt"] })] });
    expect(await kv.list(KV.graphNodes)).toHaveLength(1);
    expect(await kv.list(KV.graphEdges)).toEqual([]);
  });

  it.each([
    ["main", "auth", "1"], ["auth", "main", "1"],
    ["main", "auth", "1,2"], ["auth", "main", "1,2"],
  ])("checks shared evidence for %s → %s with main in %s", async (source, target, refs) => {
    const { kv, call, compress, add } = await setup();
    await add("s1", [observation("a", { files: [] }), observation("b", { files: ["auth"] })]);
    compress.mockResolvedValueOnce(`<entities><entity type="function" name="main" source_refs="${refs}"/>
      <entity type="function" name="auth" source_refs="1"/><entity type="file" name="auth"/></entities>
      <relationships><relationship type="uses" source="${source}" target="${target}" source_refs="1,2"/></relationships>`);
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ llm: true, failedBatches: 0 });
    const edges = await kv.list<GraphEdge>(KV.graphEdges);
    if (refs === "1,2") return expect(edges).toEqual([]);
    const nodes = (await kv.list<GraphNode>(KV.graphNodes)).filter(n => n.type === "function");
    expect(edges).toEqual([expect.objectContaining({
      sourceNodeId: nodes.find(n => n.name === source)!.id,
      targetNodeId: nodes.find(n => n.name === target)!.id,
      sourceObservationIds: ["a"],
    })]);
  });

  it.each([
    ["mixed references", '<entity type="concept" name="bad" source_refs="2,99"/>'],
    ["unknown reference", '<entity type="concept" name="bad" source_refs="99"/>'],
    ["unknown entity type", '<entity type="class" name="bad" source_refs="2"/>'],
    ["missing name", '<entity type="concept" source_refs="2"/>'],
    ["duplicate attribute", '<entity type="concept" name="bad" source_refs="1" source_refs="2"/>'],
    ["adjacent attributes", '<entity type="concept"name="bad" source_refs="2"/>'],
    ["adjacent edge attributes", '<relationship type="uses" source="x" target="y"source_refs="2"/>'],
    ["broken attribute", '<entity type="concept" name="bad" source_refs=2/>'],
    ["unclosed entity", '<entity type="concept" name="bad" source_refs="2">'],
    ["truncated entity", '<entity type="concept" name="bad" source_refs="2"</entity>'],
    ["unknown edge type", '<relationship type="class" source="x" target="y" source_refs="2"/>'],
    ["missing endpoint", '<relationship type="uses" source="x" source_refs="2"/>'],
    ["uncited edge", '<relationship type="uses" source="x" target="y"/>'],
    ["misplaced citation", '<relationship type="uses" source="x" target="y" source_observation_ids="b"/>'],
    ["bad edge reference", '<relationship type="uses" source="x" target="y" source_refs="99"/>'],
    ["unclosed edge", '<relationship type="uses" source="x" target="y" source_refs="2">'],
    ["truncated edge", '<relationship type="uses" source="x" target="y" source_refs="2"</relationship>'],
  ])("keeps the good record and retries a partial answer: %s", async (_, bad) => {
    const { kv, call, compress, add } = await setup();
    await add("s1", [observation("a", { files: [] }), observation("b", { files: [] })]);
    const edge = bad.startsWith("<relationship");
    compress.mockResolvedValueOnce(`<entities><entity type="function" name="ok" source_refs="1"/>${edge ? "" : bad}</entities>
      <relationships>${edge ? bad : ""}</relationships>`).mockResolvedValueOnce(answer("recovered", "2"));
    const extract = () => call("mem::graph-extract", { sessionId: "s1" });
    const result = await extract();
    expect(await kv.list<GraphNode>(KV.graphNodes)).toEqual([expect.objectContaining({ name: "ok", sourceObservationIds: ["a"] })]);
    expect(result).toMatchObject({ llm: false, failedBatches: 1, llmFailed: expect.any(String) });
    expect(await extract()).toMatchObject({ llm: true, batches: 1 });
    expect((await kv.list<GraphNode>(KV.graphNodes)).find(n => n.name === "recovered")?.sourceObservationIds).toEqual(["b"]);
    expect(await extract()).toMatchObject({ batches: 0 });
  });

  it.each([
    ["invalid entity before an empty numbered block", '1. <entities><entity type="file" name="x" source_refs="99"/></entities>\n2. <entities></entities>', true],
    ["invalid relationship", '<entities/><relationships><relationship type="uses" source="x" target="y" source_refs="99"/></relationships>', true],
    ["uncited relationship", '<entities></entities><relationships><relationship type="uses" source="x" target="y"/></relationships>', true],
    ["missing entity bracket", '<entities><entity type="function" name="main" source_refs="1"</entity></entities>', true],
    ["missing relationship bracket", '<entities/><relationships><relationship type="uses" source="x" target="y" source_refs="1"</relationship></relationships>', true],
    ["unclosed entity", '<entities><entity type="function" name="a" source_refs="1"></entities>', true],
    ["invalid explicitly closed relationship", '<entities></entities><relationships><relationship type="uses" source="x" target="y" source_refs="99"></relationship></relationships>', true],
    ["empty prose mentioning a tag", "<entities>No <entity> found</entities>", false],
  ] as const)("distinguishes rejected records from an empty answer: %s", async (_, xml, retry) => {
    const { add, call, compress, kv } = await setup();
    await add("s1", [observation("a", { files: ["x", "y"] }), observation("b")]);
    compress.mockResolvedValueOnce(xml);
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ llm: !retry, failedBatches: Number(retry) });
    expect((await kv.list<GraphEdge>(KV.graphEdges)).some(edge => edge.type === "uses")).toBe(false);
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ batches: Number(retry) });
  });

  it.each([
    { scenario: "a cited concept in another observation", second: true },
    { scenario: "a single heuristic concept", second: false },
  ])("keeps exact local alias evidence with $scenario", async ({ second }) => {
    const { kv, call, compress } = await setup();
    const rows = [observation("obs_1", { files: [], concepts: ["JWT", "jwt"] })];
    if (second) rows.push(observation("obs_2", { files: [], concepts: ["jwt"] }));
    const refs = second ? "1,2" : "1";
    const entity = second ? '<entity type="concept" name="jwt" source_refs="2"/>' : "";
    compress.mockResolvedValueOnce(`<entities><entity type="function" name="main" source_refs="${refs}"/>${entity}</entities>
      <relationships><relationship type="uses" source="main" target="jwt" source_refs="${refs}"/></relationships>`);
    await call("mem::graph-extract", { observations: rows });
    const concepts = (await kv.list<GraphNode>(KV.graphNodes)).filter(n => n.type === "concept");
    expect(concepts.map(n => n.name).sort()).toEqual(second ? ["JWT", "jwt"] : ["JWT"]);
    const target = concepts.find(n => n.name === (second ? "jwt" : "JWT"))!;
    expect(await kv.list<GraphEdge>(KV.graphEdges)).toEqual([expect.objectContaining({
      type: "uses", targetNodeId: target.id, sourceObservationIds: rows.map(row => row.id),
    })]);
  });

  it.each([false, true])("keeps supported aliases separate from literal owners (reverse %s)", async reverse => {
    for (const declaration of ["absent", "alias", "literal"]) {
      const { kv, call, compress } = await setup();
      const rows = [
        observation("a", { files: [], concepts: ["JWT", "jwt"] }),
        observation("b", { files: [], concepts: ["jwt"] }),
      ];
      if (reverse) rows.reverse();
      const [alias, literal] = reverse ? ["2", "1"] : ["1", "2"];
      const entity = declaration === "absent" ? "" : `<entity type="concept" name="jwt" source_refs="${declaration === "alias" ? alias : literal}">
        <property key="kind">token</property></entity>`;
      compress.mockResolvedValueOnce(`<entities><entity type="function" name="main" source_refs="${alias}"/>${entity}</entities>
        <relationships><relationship type="uses" source="main" target="jwt" source_refs="${alias}"/>
        <relationship type="depends_on" source="main" target="jwt" source_refs="1,2"/>
        <relationship type="imports" source="jwt" target="main" source_refs="1,2"/></relationships>`);
      expect(await call("mem::graph-extract", { observations: rows })).toMatchObject({ llm: true });
      const nodes = await kv.list<GraphNode>(KV.graphNodes);
      const owner = nodes.find(node => node.name === "JWT")!;
      const other = nodes.find(node => node.name === "jwt")!;
      expect(owner.sourceObservationIds).toEqual(["a"]);
      expect(other.sourceObservationIds).toEqual(["b"]);
      expect(owner.properties).toEqual(declaration === "alias" ? { kind: "token" } : {});
      expect(other.properties).toEqual(declaration === "literal" ? { kind: "token" } : {});
      const edges = await kv.list<GraphEdge>(KV.graphEdges);
      expect(edges, declaration).toHaveLength(3);
      for (const type of ["uses", "depends_on"]) {
        expect(edges.find(edge => edge.type === type)).toMatchObject({ targetNodeId: owner.id, sourceObservationIds: ["a"] });
      }
      expect(edges.find(edge => edge.type === "imports")).toMatchObject({ sourceNodeId: owner.id, sourceObservationIds: ["a"] });
    }
  });

  it("does not infer an alias in an observation that never used that spelling", async () => {
    const { kv, call, compress } = await setup();
    compress.mockResolvedValueOnce(`<entities><entity type="function" name="main" source_refs="1,2"/></entities>
      <relationships><relationship type="uses" source="main" target="jwt" source_refs="1,2"/></relationships>`);
    await call("mem::graph-extract", { observations: [
      observation("a", { files: [], concepts: ["JWT"] }), observation("b", { files: [], concepts: ["JWT", "jwt"] }),
    ] });
    expect(await kv.list<GraphEdge>(KV.graphEdges)).toEqual([expect.objectContaining({
      type: "uses", sourceObservationIds: ["b"],
    })]);
  });

  it("accepts an explicitly closed relationship with valid references", async () => {
    const { kv, call, compress, add } = await setup();
    await add("s1", [observation("a", { files: ["x"] })]);
    compress.mockResolvedValueOnce(`<entities><entity type="function" name="main" source_refs="1"/></entities>
      <relationships><relationship type="uses" source="main" target="x" source_refs="1"></relationship></relationships>`);
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ llm: true, failedBatches: 0 });
    expect(await kv.list<GraphEdge>(KV.graphEdges)).toEqual([expect.objectContaining({
      type: "uses", sourceObservationIds: ["a"],
    })]);
  });

  it.each(["explicit", "omitted"])("resolves exact case with an %s file declaration", async mode => {
    const { kv, call, compress } = await setup();
    const file = mode === "explicit" ? '<entity type="file" name="parser.ts"/>' : "";
    compress.mockResolvedValueOnce(`<entities><entity type="function" name="main" source_refs="2"/>${file}</entities>
      <relationships><relationship type="uses" source="main" target="parser.ts" source_refs="2"/></relationships>`);
    await call("mem::graph-extract", { observations: [observation("a", { files: ["Parser.ts"] }), observation("b", { files: ["parser.ts"] })] });
    const uses = (await kv.list<GraphEdge>(KV.graphEdges)).filter(edge => edge.type === "uses");
    expect(uses).toHaveLength(1);
    const nodes = await kv.list<GraphNode>(KV.graphNodes);
    expect(nodes.find(n => n.id === uses[0].targetNodeId)).toMatchObject({ name: "parser.ts", sourceObservationIds: ["b"] });
    expect(uses[0].sourceObservationIds).toEqual(["b"]);
  });

  it("keeps case-distinct paths separate on heuristic writes and re-extraction", async () => {
    const { kv, call } = await setup();
    vi.stubEnv("GRAPH_EXTRACTION_ENABLED", "false");
    const rows = [observation("a", { files: ["Parser.ts"] }), observation("b", { files: ["parser.ts"] })];
    for (const observations of [rows, [...rows].reverse()]) {
      await call("mem::graph-extract", { observations });
      const nodes = await kv.list<GraphNode>(KV.graphNodes);
      expect(nodes).toHaveLength(2);
      expect(Object.fromEntries(nodes.map(n => [n.name, n.sourceObservationIds]))).toEqual({ "Parser.ts": ["a"], "parser.ts": ["b"] });
    }
  });

  it.each(["toString", "constructor", "hallucinated"])("rejects unknown edge type %s before indexing", async type => {
    const { kv, call, compress } = await setup();
    const link = (kind: string) => `<relationship type="${kind}" source="main" target="x" source_refs="1"/>`;
    compress.mockResolvedValueOnce(`<entities><entity type="function" name="main" source_refs="1"/></entities>
      <relationships>${link(type)}${link("uses")}</relationships>`);
    await call("mem::graph-extract", { observations: [observation("a", { files: ["x"] })] });
    const snap = await kv.get<GraphSnapshot>(KV.graphSnapshot, "current");
    expect(snap?.stats.edgesByType).toEqual({ uses: 1 });
    expect((await kv.list<GraphEdge>(KV.graphEdges)).map(edge => edge.type)).toEqual(["uses"]);
  });

  it("excludes repeated observation IDs from both passes without renumbering valid rows", async () => {
    const { kv, call, compress } = await setup();
    compress.mockResolvedValueOnce(`<entities><entity type="function" name="bad" source_refs="1"/>
      <entity type="function" name="good" source_refs="3"/></entities>
      <relationships><relationship type="uses" source="good" target="ok.ts" source_refs="3"/></relationships>`);
    await call("mem::graph-extract", { observations: [
      observation("dup", { files: ["a.ts", "ok.ts"] }), observation("dup", { concepts: ["bad"] }),
      observation("ok", { files: ["ok.ts"] }),
    ] });
    const nodes = await kv.list<GraphNode>(KV.graphNodes);
    expect(nodes.map(n => n.name).sort()).toEqual(["good", "ok.ts"]);
    expect(nodes.every(n => n.sourceObservationIds.join() === "ok")).toBe(true);
    expect(await kv.list<GraphEdge>(KV.graphEdges)).toEqual([expect.objectContaining({ type: "uses", sourceObservationIds: ["ok"] })]);
  });

  it("does not prefer a cited function over an equally supported declared file", async () => {
    const { kv, call, compress } = await setup();
    compress.mockResolvedValueOnce(`<entities><entity type="function" name="main" source_refs="1"/>
      <entity type="function" name="auth" source_refs="1"/><entity type="file" name="auth"/></entities>
      <relationships><relationship type="uses" source="main" target="auth" source_refs="1"/></relationships>`);
    await call("mem::graph-extract", { observations: [observation("a", { files: ["auth"] }), observation("b")] });
    expect((await kv.list<GraphNode>(KV.graphNodes)).filter(n => n.name === "auth")).toHaveLength(2);
    expect((await kv.list<GraphEdge>(KV.graphEdges)).filter(e => e.type === "uses")).toEqual([]);
  });

  it("says when the LLM failed and only heuristic links were stored", async () => {
    const { call, compress } = await setup();
    compress.mockRejectedValue(new Error("context length exceeded"));
    const result = await call<GraphExtractResult>("mem::graph-extract", { observations: [observation("a", { concepts: ["one"] })] });
    expect(result).toMatchObject({ success: true, llm: false, llmFailed: "context length exceeded", failedBatches: 1 });
    expect(result.nodesAdded).toBeGreaterThan(0);
  });

  it("treats a response without entities as a failure, not as an empty graph", async () => {
    const { call, compress } = await setup();
    compress.mockResolvedValue("I could not do that.");
    const result = await call<GraphExtractResult>("mem::graph-extract", { observations: [observation("a", { files: [] })] });
    expect(result).toMatchObject({ success: false, llm: false });
    expect(result.error).toContain("<entities>");
  });

  it.each([
    ["only its reasoning holds a graph", `<think>${answer("draft")}</think>I could not extract the graph.`],
    ["it was cut off before the first entity", "<entities>\n  "],
    ["it was cut off inside the first entity", '<entities><entity type="concept" name="cut'],
    ["a draft is complete but the final answer was cut off", `${answer("draft")}\nFinal answer:\n<entities>`],
    ["a second entities block was cut off right after a complete one", `${answer("draft")}\n<entities>`],
    ["the final answer after a draft has no entities block", `${answer("draft")}\nFinal answer:\n<relationships></relationships>`],
  ])("asks again when %s", async (_, response) => {
    const { call, add, compress, kv } = await setup();
    await add("s1", [observation("a")]);
    compress.mockResolvedValueOnce(response);
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ success: true, llm: false, failedBatches: 1 });
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ success: true, llm: true, batches: 1 });
    expect((await kv.list<GraphNode>(KV.graphNodes)).map((node) => node.name)).toContain("shared");
  });

  it.each(["<entities></entities><relationships></relationships>", "<think>none</think><entities/>"])("accepts the empty answer %s", async (response) => {
    const { call, add, compress } = await setup();
    await add("s1", [observation("a")]);
    compress.mockResolvedValue(response);
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ success: true, llm: true });
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ batches: 0 });
  });

  it.each([
    ["a heading between the blocks", (entities: string, links: string) => `**Entities**\n${entities}\n\n**Relationships**\n${links}`],
    ["comments that name a tag", (entities: string, links: string) => `${entities}\n<!-- links between the <entities> above -->\n${links.replace("<relationship ", "<!-- from <entities> --><relationship ")}`],
    ["an entities block that was never closed", (entities: string, links: string) => `${entities.replace("</entities>", "")}\n${links}`],
  ])("reads the whole answer with %s", async (_, format) => {
    const { kv, call, compress } = await setup();
    compress.mockResolvedValue(format(
      '<entities><entity type="library" name="Next.js"/><entity type="library" name="React"/></entities>',
      '<relationships><relationship type="uses" source="Next.js" target="React" weight="0.9"/></relationships>',
    ));
    expect(await call("mem::graph-extract", { observations: [observation("a", { files: [] })] })).toMatchObject({ success: true, llm: true });
    expect((await kv.list<GraphNode>(KV.graphNodes)).map(({ name }) => name).sort()).toEqual(["Next.js", "React"]);
    expect(await kv.list<GraphEdge>(KV.graphEdges)).toMatchObject([{ type: "uses" }]);
  });

  it("stores one link for a pair that two batches name in opposite order", async () => {
    const { kv, call } = await setup();
    const rows = Array.from({ length: GRAPH_BATCH_MAX_OBSERVATIONS + 1 }, (_, i) => observation(`o${i}`, { files: [], concepts: [] }));
    rows[0]!.concepts = ["React", "TypeScript"];
    rows.at(-1)!.concepts = ["TypeScript", "React"];
    expect(await call("mem::graph-extract", { observations: rows })).toMatchObject({ batches: 2 });
    const edges = await kv.list<GraphEdge>(KV.graphEdges);
    expect(edges).toHaveLength(1);
    expect(edges[0]!.sourceObservationIds).toEqual(["o0", rows.at(-1)!.id]);
  });

  it("keeps the direction of links that have one", async () => {
    const { kv, call, compress } = await setup();
    const link = (source: string, target: string) => '<entities><entity type="library" name="a"/><entity type="library" name="b"/></entities>' +
      `<relationships><relationship type="uses" source="${source}" target="${target}" weight="0.5"/></relationships>`;
    compress.mockResolvedValueOnce(link("a", "b")).mockResolvedValueOnce(link("b", "a"));
    for (const id of ["x", "y"]) await call("mem::graph-extract", { observations: [observation(id, { files: [] })] });
    expect(await kv.list(KV.graphEdges)).toHaveLength(2);
  });

  it("keeps the batches that worked when another one fails, and cites only their own observations", async () => {
    const { kv, call, compress } = await setup();
    const rows = Array.from({ length: 60 }, (_, i) => observation(`o${i}`, { files: [] }));
    compress.mockResolvedValueOnce(answer("first", "2,25"))
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce(answer("third", "1,2,3,4,5,6,7,8,9,10"));
    const result = await call<GraphExtractResult>("mem::graph-extract", { observations: rows });
    expect(result).toMatchObject({ success: true, batches: 3, failedBatches: 1, llmFailed: "busy" });
    const nodes = await kv.list<GraphNode>(KV.graphNodes);
    expect(nodes.map((node) => node.name).sort()).toEqual(["first", "third"]);
    expect(nodes.find((node) => node.name === "first")!.sourceObservationIds).toEqual(["o1", "o24"]);
    expect(nodes.find((node) => node.name === "third")!.sourceObservationIds).toEqual(rows.slice(50).map((row) => row.id));
  });

  it("retries a batch with unusable citations and resolves references against the retry order", async () => {
    const { kv, call, compress, add, prompts } = await setup();
    await add("s1", [observation("a"), observation("b")]);
    compress.mockResolvedValueOnce(answer("wrong", "3")).mockResolvedValueOnce(answer("right", "2"));
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ failedBatches: 1 });
    await add("s1", [observation("fresh")]);
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ llm: true, batches: 1 });
    expect(prompts()[1]).toContain("Source reference: 2\nType: file_edit\nTitle: Edit a");
    const nodes = await kv.list<GraphNode>(KV.graphNodes);
    expect(nodes.some(node => node.name === "wrong")).toBe(false);
    expect(nodes.find(node => node.name === "right")?.sourceObservationIds).toEqual(["a"]);
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ batches: 0 });
  });

  it("ignores entities drafted before the answer", async () => {
    const { kv, call, compress } = await setup();
    compress.mockResolvedValue(`<think>${answer("drafted")}</think>\nExample: ${answer("example")}\nHere is the result:\n${answer("real")}`);
    await call("mem::graph-extract", { observations: [observation("a", { files: [] })] });
    expect((await kv.list<GraphNode>(KV.graphNodes)).map((node) => node.name)).toEqual(["real"]);
  });
});

describe("a session that stops after every turn", () => {
  it.each(["true", "false"])("defers graph writes until a manual build with LLM extraction %s", async (llm) => {
    vi.stubEnv("AGENTMEMORY_GRAPH_AUTO_EXTRACT", "false");
    vi.stubEnv("GRAPH_EXTRACTION_ENABLED", llm);
    const { kv, sdk, call, add, prompts, triggered, handlers } = await setup();
    registerEventTriggers(sdk as never, kv);
    handlers.set("mem::summarize", async () => ({ success: true }));
    await add("s1", [observation("a", { files: ["a.ts", "b.ts"] })]);
    for (const skipConsolidation of [false, true]) {
      await call("event::session::stopped", { sessionId: "s1", skipConsolidation });
    }
    expect(triggered.filter(({ id }) => id === "mem::summarize")).toHaveLength(2);
    expect(triggered.some(({ id }) => id === "mem::graph-extract")).toBe(false);
    expect(prompts()).toHaveLength(0);
    expect(await kv.get(KV.graphCoverage, "s1")).toBeNull();
    expect(await kv.list(KV.graphNodes)).toEqual([]);
    expect(await kv.list(KV.graphEdges)).toEqual([]);

    expect(await call("mem::graph-build")).toMatchObject({ success: true });
    expect((await kv.list<GraphNode>(KV.graphNodes)).map((n) => n.name)).toEqual(expect.arrayContaining(["a.ts", "b.ts"]));
    expect(await kv.list(KV.graphEdges)).toHaveLength(1);
    expect(prompts()).toHaveLength(llm === "true" ? 1 : 0);
    expect(await call("mem::graph-build")).toMatchObject({ success: true, batches: 0 });
    expect(await call("mem::graph-extract", { observations: [observation("manual")] })).toMatchObject({ success: true });
    expect((await kv.list<GraphNode>(KV.graphNodes)).some((n) => n.name === "src/manual.ts")).toBe(true);
  });

  it("sends only the session id, and each observation reaches the model once", async () => {
    const { kv, sdk, call, add, prompts, triggered, handlers } = await setup();
    registerEventTriggers(sdk as never, kv);
    handlers.set("mem::summarize", async () => ({ success: true }));
    await add("s1", [observation("a"), observation("b")]);
    await call("event::session::stopped", { sessionId: "s1", skipConsolidation: true });
    await vi.waitFor(() => expect(prompts()).toHaveLength(1));
    expect(triggered.find(({ id }) => id === "mem::graph-extract")!.payload).toEqual({ sessionId: "s1" });

    await call("mem::graph-extract", { sessionId: "s1" });
    expect(prompts()).toHaveLength(1);

    await add("s1", [observation("c")]);
    await call("mem::graph-extract", { sessionId: "s1" });
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toContain("Edit c");
    expect(prompts()[1]).not.toContain("Edit a");
  });

  it("extracts an observation again after its text changed", async () => {
    const { call, add, prompts } = await setup();
    await add("s1", [observation("a")]);
    await call("mem::graph-extract", { sessionId: "s1" });
    await add("s1", [observation("a", { narrative: "A better summary" })]);
    await call("mem::graph-extract", { sessionId: "s1" });
    expect(prompts()).toHaveLength(2);
  });

  it("retries a failed batch a few times and then leaves its heuristic links alone", async () => {
    const { call, add, compress } = await setup();
    await add("s1", [observation("a")]);
    compress.mockRejectedValue(new Error("rejected"));
    for (let i = 0; i < GRAPH_MAX_LLM_FAILURES + 3; i++) await call("mem::graph-extract", { sessionId: "s1" });
    expect(compress).toHaveBeenCalledTimes(GRAPH_MAX_LLM_FAILURES);

    // The cause can have been the key or an outage.
    compress.mockResolvedValue(answer("recovered"));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + GRAPH_LLM_RETRY_MS + 1000);
    expect(await call("mem::graph-build")).toMatchObject({ success: true, batches: 1, llm: true });
    vi.restoreAllMocks();
    await call("mem::graph-build");
    expect(compress).toHaveBeenCalledTimes(GRAPH_MAX_LLM_FAILURES + 1);
  });

  it("goes on past an imported observation with fields of the wrong type", async () => {
    const { kv, call, add, prompts } = await setup();
    await add("s1", [observation("odd", { concepts: "one" as never, files: [7, "src/odd.ts"] as never, narrative: { text: "x" } as never })]);
    await add("s2", [observation("good"), observation("also-odd", { concepts: "one" as never })]);
    expect(await call("mem::graph-build")).toMatchObject({ success: true, batches: 2, remainingSessions: 0 });
    // Its neighbours keep their file links, and nothing is sent again.
    expect((await kv.list<GraphNode>(KV.graphNodes)).map(({ name }) => name)).toEqual(expect.arrayContaining(["src/good.ts", "src/odd.ts"]));
    expect(await call("mem::graph-build")).toMatchObject({ batches: 0 });
    expect(prompts()[0]).toContain("Edit odd");
    expect((await kv.get<GraphCoverage>(KV.graphCoverage, "s2"))!.observations).toHaveProperty("good");
  });

  it("does not count calls that an open circuit breaker refused", async () => {
    const { kv, call, add, compress } = await setup();
    await add("s1", [observation("a")]);
    compress.mockRejectedValue(new Error("circuit_breaker_open"));
    for (let i = 0; i < GRAPH_MAX_LLM_FAILURES + 2; i++) await call("mem::graph-extract", { sessionId: "s1" });
    compress.mockResolvedValue(answer("recovered"));
    expect(await call("mem::graph-extract", { sessionId: "s1" })).toMatchObject({ success: true, llm: true });
    expect((await kv.list<GraphNode>(KV.graphNodes)).map((node) => node.name)).toContain("recovered");
  });

  it("sends heuristic-only observations to the model once extraction is turned on", async () => {
    const { call, add, compress } = await setup();
    await add("s1", [observation("a")]);
    vi.stubEnv("GRAPH_EXTRACTION_ENABLED", "false");
    await call("mem::graph-extract", { sessionId: "s1" });
    expect(compress).not.toHaveBeenCalled();
    vi.stubEnv("GRAPH_EXTRACTION_ENABLED", "true");
    await call("mem::graph-extract", { sessionId: "s1" });
    expect(compress).toHaveBeenCalledTimes(1);
  });

  it("drops evicted observations from its record", async () => {
    const { kv, call, add } = await setup();
    await add("s1", [observation("a")]);
    await call("mem::graph-extract", { sessionId: "s1" });
    await kv.delete(KV.observations("s1"), "a");
    await add("s1", [observation("b")]);
    await call("mem::graph-extract", { sessionId: "s1" });
    expect(Object.keys((await kv.get<GraphCoverage>(KV.graphCoverage, "s1"))!.observations)).toEqual(["b"]);
  });

  it("starts over after the graph is reset", async () => {
    const { call, add, compress } = await setup();
    await add("s1", [observation("a")]);
    await call("mem::graph-extract", { sessionId: "s1" });
    await call("mem::graph-reset");
    await call("mem::graph-extract", { sessionId: "s1" });
    expect(compress).toHaveBeenCalledTimes(2);
  });
});

describe("mem::graph-build", () => {
  it("reports the entity names it left out, across sessions", async () => {
    const { call, add, compress } = await setup();
    for (const id of ["s1", "s2"]) await add(id, [observation(`${id}-a`)]);
    compress.mockResolvedValue(answer("t_544d1c28"));
    expect(await call<GraphBuildResult>("mem::graph-build")).toMatchObject({
      success: true, sessions: 2, batches: 2, nodesRejected: { identifier: 2 },
    });
  });

  it("stops at its budget, reports what is left and continues on the next call", async () => {
    const { call, add, compress, prompts } = await setup();
    for (const id of ["s1", "s2", "s3"]) await add(id, [observation(`${id}-a`)]);
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    compress.mockImplementation(async () => {
      clock += GRAPH_BUILD_BUDGET_MS / 2 + 1;
      return answer("x");
    });
    expect(await call<GraphBuildResult>("mem::graph-build")).toMatchObject({
      success: true, sessions: 3, batches: 2, remainingSessions: 1, truncated: true, llm: true,
    });
    expect(await call<GraphBuildResult>("mem::graph-build")).toMatchObject({ batches: 1, remainingSessions: 0, truncated: false });
    expect(prompts()).toHaveLength(3);
    expect(await call<GraphBuildResult>("mem::graph-build")).toMatchObject({ batches: 0, truncated: false });
    vi.restoreAllMocks();
  });

  it("reaches the last session when reading the finished ones takes longer than a call may", async () => {
    const { kv, call, add, prompts } = await setup();
    for (const id of ["s1", "s2", "s3"]) await add(id, [observation(`${id}-a`)]);
    await call("mem::graph-build");
    await add("s4", [observation("s4-a")]);
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const list = kv.list.bind(kv);
    vi.spyOn(kv, "list").mockImplementation(async (scope: string) => {
      if (scope.startsWith("mem:obs:")) clock += 700;
      return list(scope) as never;
    });
    const cursors: Array<string | undefined> = [];
    let result: GraphBuildResult;
    do {
      result = await call<GraphBuildResult>("mem::graph-build", { budgetMs: 1000, cursor: cursors.at(-1) });
      cursors.push(result.cursor);
    } while (result.truncated && cursors.length < 10);
    // The second call reads s4 past its budget and leaves it to the third.
    expect(cursors).toEqual(["s2", "s3", undefined]);
    expect(result).toMatchObject({ batches: 1, remainingSessions: 0 });
    expect(prompts().at(-1)).toContain("Edit s4-a");
    vi.restoreAllMocks();
  });

  it("moves on to new observations when the first batch of a session keeps failing", async () => {
    const { call, add, compress, prompts } = await setup();
    await add("s1", Array.from({ length: GRAPH_BATCH_MAX_OBSERVATIONS + 1 }, (_, i) => observation(`o${i}`)));
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    compress.mockImplementation(async () => {
      clock += 2000;
      throw new Error("rejected");
    });
    for (let i = 0; i < 2; i++) {
      expect(await call<GraphBuildResult>("mem::graph-build", { budgetMs: 1000 })).toMatchObject({ batches: 1, truncated: true });
    }
    expect(prompts()[1]).toContain(`Title: Edit o${GRAPH_BATCH_MAX_OBSERVATIONS}\n`);
    vi.restoreAllMocks();
  });

  it("counts the time spent reading a session toward the budget", async () => {
    const { kv, call, add, compress } = await setup();
    await add("s1", Array.from({ length: 2 * GRAPH_BATCH_MAX_OBSERVATIONS }, (_, i) => observation(`o${i}`)));
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const list = kv.list.bind(kv);
    vi.spyOn(kv, "list").mockImplementation(async (scope: string) => {
      if (scope.startsWith("mem:obs:")) clock += 700;
      return list(scope) as never;
    });
    compress.mockImplementation(async () => { clock += 400; return answer("x"); });
    expect(await call<GraphBuildResult>("mem::graph-build", { budgetMs: 1000 })).toMatchObject({ batches: 1, truncated: true });
    vi.restoreAllMocks();
  });

  it("starts no batch for a further session once reading it used up the budget", async () => {
    const { kv, call, add, compress } = await setup();
    for (const id of ["s1", "s2"]) await add(id, [observation(`${id}-a`)]);
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const list = kv.list.bind(kv);
    vi.spyOn(kv, "list").mockImplementation(async (scope: string) => {
      if (scope.startsWith("mem:obs:")) clock += 700;
      return list(scope) as never;
    });
    const first = await call<GraphBuildResult>("mem::graph-build", { budgetMs: 1000 });
    expect(first).toMatchObject({ success: true, batches: 1, remainingSessions: 1, truncated: true, cursor: "s1" });
    expect(compress).toHaveBeenCalledTimes(1);
    expect(await call<GraphBuildResult>("mem::graph-build", { budgetMs: 1000, cursor: first.cursor })).toMatchObject({
      success: true, batches: 1, remainingSessions: 0, truncated: false,
    });
    vi.restoreAllMocks();
  });

  it("moves past a session while the circuit breaker refuses its batches", async () => {
    const { kv, call, add, compress } = await setup();
    await add("s1", Array.from({ length: 4 * GRAPH_BATCH_MAX_OBSERVATIONS }, (_, i) => observation(`o${i}`)));
    await add("s2", [observation("later")]);
    compress.mockRejectedValue(new Error("circuit_breaker_open"));
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const set = kv.set.bind(kv);
    vi.spyOn(kv, "set").mockImplementation(async (scope: string, key: string, value: unknown) => {
      if (scope === KV.graphCoverage) clock += 600;
      return set(scope, key, value) as never;
    });
    let calls = 0;
    let result: GraphBuildResult = { success: true };
    do {
      result = await call<GraphBuildResult>("mem::graph-build", { budgetMs: 1000, cursor: result.cursor });
    } while (result.truncated && ++calls < 10);
    expect(calls).toBeLessThan(4);
    expect(result).toMatchObject({ success: true, truncated: false, llmFailed: "circuit_breaker_open" });
    expect((await kv.get<GraphCoverage>(KV.graphCoverage, "s2"))!.observations).toHaveProperty("later");
    vi.restoreAllMocks();
  });

  it("counts changed observations as new work while the breaker refuses calls", async () => {
    const { kv, call, add, compress } = await setup();
    const rows = (narrative: string) => Array.from({ length: GRAPH_BATCH_MAX_OBSERVATIONS + 1 }, (_, i) => observation(`o${i}`, { narrative, files: [`src/${narrative}-${i}.ts`] }));
    await add("s1", rows("before"));
    await call("mem::graph-build");
    await add("s1", rows("after"));
    compress.mockRejectedValue(new Error("circuit_breaker_open"));
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const set = kv.set.bind(kv);
    vi.spyOn(kv, "set").mockImplementation(async (scope: string, key: string, value: unknown) => {
      if (scope === KV.graphCoverage) clock += 2000;
      return set(scope, key, value) as never;
    });
    expect(await call<GraphBuildResult>("mem::graph-build", { budgetMs: 1000 })).toMatchObject({ remainingSessions: 1, truncated: true });
    expect(await call<GraphBuildResult>("mem::graph-build", { budgetMs: 1000 })).toMatchObject({ remainingSessions: 0, truncated: false });
    expect((await kv.list<GraphNode>(KV.graphNodes)).map(({ name }) => name)).toContain(`src/after-${GRAPH_BATCH_MAX_OBSERVATIONS}.ts`);
    vi.restoreAllMocks();
  });

  it("can stop inside a long session when the model is not asked", async () => {
    vi.stubEnv("GRAPH_EXTRACTION_ENABLED", "false");
    const { kv, call, add } = await setup();
    await add("s1", Array.from({ length: GRAPH_BATCH_MAX_OBSERVATIONS + 5 }, (_, i) => observation(`o${i}`)));
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const set = kv.set.bind(kv);
    vi.spyOn(kv, "set").mockImplementation(async (scope: string, key: string, value: unknown) => {
      if (scope === KV.graphCoverage) clock += 2000;
      return set(scope, key, value) as never;
    });
    expect(await call<GraphBuildResult>("mem::graph-build", { budgetMs: 1000 })).toMatchObject({ batches: 1, truncated: true });
    expect(await call<GraphBuildResult>("mem::graph-build", { budgetMs: 1000 })).toMatchObject({ batches: 1, truncated: false });
    vi.restoreAllMocks();
  });

  it("counts a session that is already being extracted and leaves it alone", async () => {
    const { call, add, compress } = await setup();
    await add("s1", [observation("a")]);
    let release!: (value: string) => void;
    compress.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const running = call("mem::graph-extract", { sessionId: "s1" });
    await vi.waitFor(() => expect(compress).toHaveBeenCalled());
    expect(await call<GraphBuildResult>("mem::graph-build")).toMatchObject({ success: true, busySessions: 1, remainingSessions: 1, truncated: false });
    release(answer("x"));
    expect(await running).toMatchObject({ success: true });
    expect(compress).toHaveBeenCalledTimes(1);
  });

  it("refuses a second build while one is running", async () => {
    const { call, add, compress } = await setup();
    await add("s1", [observation("a")]);
    let release!: (value: string) => void;
    compress.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const first = call<GraphBuildResult>("mem::graph-build");
    await vi.waitFor(() => expect(compress).toHaveBeenCalled());
    expect(await call<GraphBuildResult>("mem::graph-build")).toMatchObject({ success: false, busy: true });
    release(answer("x"));
    expect(await first).toMatchObject({ success: true });
    expect(await call<GraphBuildResult>("mem::graph-build")).toMatchObject({ success: true });
  });

  it("abandons a model call that never answers, so the build cannot outlive its request", async () => {
    const { call, add, compress } = await setup();
    await add("s1", [observation("a")]);
    compress.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    const build = call<GraphBuildResult>("mem::graph-build", { budgetMs: 1000 });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await build).toMatchObject({ success: true, failedBatches: 1, llmFailed: "The LLM call ran past its deadline" });
  });
});

describe("a stored link from a node to itself", () => {
  it("no longer keeps a rebuilt ranking from being used, and is not shown", async () => {
    const { kv, call } = await setup();
    const at = "2026-12-22T10:00:00.000Z";
    for (const id of ["a", "b"]) {
      await kv.set(KV.graphNodes, id, { id, type: "concept", name: id, properties: {}, sourceObservationIds: [], createdAt: at });
    }
    const edge = (id: string, sourceNodeId: string, targetNodeId: string) => ({
      id, type: "related_to", sourceNodeId, targetNodeId, weight: 0.5, sourceObservationIds: [], createdAt: at,
    });
    await kv.set(KV.graphEdges, "ab", edge("ab", "a", "b"));
    await kv.set(KV.graphEdges, "aa", edge("aa", "a", "a"));
    expect(await call("mem::graph-snapshot-rebuild", { force: true })).toMatchObject({ success: true, totalEdges: 2 });
    const page = await call<GraphQueryResult>("mem::graph-query", {});
    expect(page.fromSnapshot).toBe(true);
    expect(page.edges.map(({ id }) => id)).toEqual(["ab"]);
    expect(page.degrees).toEqual({ a: 1, b: 1 });
  });

  it("does not take a place in the overview from a connected node", { timeout: 30_000 }, async () => {
    const { kv, call } = await setup();
    const at = "2026-12-22T10:00:00.000Z";
    const ids = ["loop", ...Array.from({ length: 500 }, (_, i) => `n${i}`)];
    for (const id of ids) await kv.set(KV.graphNodes, id, { id, type: "concept", name: id, properties: {}, sourceObservationIds: [], createdAt: at });
    const link = (id: string, sourceNodeId: string, targetNodeId: string) =>
      kv.set(KV.graphEdges, id, { id, type: "uses", sourceNodeId, targetNodeId, weight: 0.5, sourceObservationIds: [], createdAt: at });
    await link("self", "loop", "loop");
    for (let i = 0; i < 500; i += 2) await link(`e${i}`, `n${i}`, `n${i + 1}`);
    const overview = async () => {
      const page = await call<GraphQueryResult>("mem::graph-query", { limit: 500 });
      return { fromSnapshot: page.fromSnapshot, loop: page.nodes.some(({ id }) => id === "loop"), edges: page.edges.length };
    };
    await call("mem::graph-snapshot-rebuild", { force: true });
    expect(await overview()).toEqual({ fromSnapshot: true, loop: false, edges: 250 });
    const another = { id: "again", type: "related_to" as const, sourceNodeId: "loop", targetNodeId: "loop", weight: 0.5, sourceObservationIds: [], createdAt: at };
    await persistGraphDelta(kv, [], [another]);
    expect(await overview()).toEqual({ fromSnapshot: true, loop: false, edges: 250 });
    await persistGraphRecords(kv, [], [{ ...another, id: "restored", type: "imports" }]);
    expect(await overview()).toEqual({ fromSnapshot: true, loop: false, edges: 250 });
  });

  it("does not count toward the degree in a snapshot from an earlier version", async () => {
    const { kv, call } = await setup();
    const at = "2026-12-22T10:00:00.000Z";
    const node = (id: string) => ({ id, type: "concept" as const, name: id, properties: {}, sourceObservationIds: [], createdAt: at });
    await persistGraphRecords(kv, ["loop", "a", "b"].map(node), [["loop", "loop"], ["a", "b"]].map(([source, target], i) => ({
      id: `e${i}`, type: "uses" as const, sourceNodeId: source!, targetNodeId: target!, weight: 0.5, sourceObservationIds: [], createdAt: at,
    })));
    const stored = (await kv.get<GraphSnapshot>(KV.graphSnapshot, "current"))!;
    await kv.set(KV.graphSnapshot, "current", { ...stored, topDegrees: { loop: 2, a: 1, b: 1 }, selfLinksExcluded: undefined });
    const page = await call<GraphQueryResult>("mem::graph-query", {});
    expect(page).toMatchObject({ fromSnapshot: true, degrees: { a: 1, b: 1, loop: 0 } });
    expect(page.nodes.at(-1)!.id).toBe("loop");
  });
});
