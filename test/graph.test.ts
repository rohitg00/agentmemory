import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { getGraphIndexStatus, initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { KV } from "../src/state/schema.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { persistGraphDelta, registerGraphFunction } from "../src/functions/graph.js";
import { queryAudit } from "../src/functions/audit.js";
import { pinGraphState } from "../src/state/graph-generation.js";
import type {
  CompressedObservation,
  GraphNode,
  GraphEdge,
  GraphQueryResult,
} from "../src/types.js";

function mockKV() { return createGraphIndexState().kv; }

function mockSdk() {
  const functions = new Map<string, Function>();
  return {
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (idOrInput: string | { function_id: string; payload: unknown }, data?: unknown) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = functions.get(id);
      if (!fn) throw new Error(`No function: ${id}`);
      return fn(payload);
    },
  };
}

const mockProvider = {
  name: "test",
  compress: vi.fn().mockResolvedValue(`<entities>
<entity type="file" name="src/index.ts"><property key="path">src/index.ts</property></entity>
<entity type="function" name="main"><property key="lang">typescript</property></entity>
</entities>
<relationships>
<relationship type="uses" source="src/index.ts" target="main" weight="0.9"/>
</relationships>`),
  summarize: vi.fn(),
};

// Structured fields stay empty so the deterministic heuristic pass
// contributes nothing and these tests keep exercising the LLM XML
// parse + persist path in isolation.
const testObs: CompressedObservation = {
  id: "obs_1",
  sessionId: "ses_1",
  timestamp: "2026-02-01T10:00:00Z",
  type: "file_edit",
  title: "Edit index file",
  facts: ["Modified main function"],
  narrative: "Updated index.ts with main function",
  concepts: [],
  files: [],
  importance: 7,
};

describe("Graph Functions", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;
  const ORIG_GRAPH_FLAG = process.env["GRAPH_EXTRACTION_ENABLED"];

  beforeEach(async () => {
    sdk = mockSdk();
    kv = mockKV();
    await initializeGraphIndex(kv, { status: "ready" });
    vi.clearAllMocks();
    process.env["GRAPH_EXTRACTION_ENABLED"] = "true";
    registerGraphFunction(sdk as never, kv as never, mockProvider as never);
  });

  afterEach(() => {
    if (ORIG_GRAPH_FLAG === undefined) delete process.env["GRAPH_EXTRACTION_ENABLED"];
    else process.env["GRAPH_EXTRACTION_ENABLED"] = ORIG_GRAPH_FLAG;
  });

  it("graph-extract creates nodes and edges from XML response", async () => {
    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [testObs],
    })) as { success: boolean; nodesAdded: number; edgesAdded: number };

    expect(result.success).toBe(true);
    expect(result.nodesAdded).toBe(2);
    expect(result.edgesAdded).toBe(1);

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(nodes.length).toBe(2);
    expect(nodes.find((n) => n.name === "src/index.ts")).toBeDefined();
    expect(nodes.find((n) => n.name === "main")).toBeDefined();

    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    expect(edges.length).toBe(1);
    expect(edges[0].type).toBe("uses");
  });

  it.each([
    { scenario: "known source", files: ["src/index.ts"], name: "src/index.ts", type: "file", refs: "1", reverse: true, keep: true },
    { scenario: "known target", files: ["src/index.ts"], name: "src/index.ts", type: "file", refs: "1", keep: true },
    { scenario: "unknown type", concepts: ["auth"], name: "auth", type: "class", refs: "1" },
    { scenario: "wrong type", concepts: ["auth"], name: "auth", type: "function", refs: "1" },
    { scenario: "unique typed match", files: ["auth"], concepts: ["auth"], name: "auth", type: "file", refs: "1", keep: true },
    { scenario: "ambiguous name", files: ["auth"], concepts: ["auth"], name: "auth", refs: "1" },
    { scenario: "unrelated observation", files: ["src/index.ts"], name: "src/index.ts", type: "file", refs: "2" },
    { scenario: "shared file", files: ["src/index.ts"], shared: true, name: "src/index.ts", type: "file", refs: "1,2", keep: true },
  ])("resolves cited heuristic endpoints: $scenario", async ({
    name, type, files = [], concepts = [], shared, refs, reverse, keep,
  }) => {
    const observations = [
      { ...testObs, files, concepts },
      { ...testObs, id: "obs_2", files: shared ? [name] : ["other.ts"] },
    ];
    const [source, target] = reverse ? [name, "main"] : ["main", name];
    // A valid sibling guards against passing rejection cases by discarding every edge.
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="function" name="main" source_refs="1,2"/>
${type ? `<entity type="${type}" name="${name}"/>` : ""}
</entities><relationships>
<relationship type="uses" source="${source}" target="${target}" source_refs="${refs}"/>
${keep ? "" : '<relationship type="uses" source="main" target="other.ts" source_refs="2"/>'}
</relationships>`);

    expect(await sdk.trigger("mem::graph-extract", { observations })).toMatchObject({ success: true });
    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    const main = nodes.find(n => n.name === "main")!;
    const file = nodes.find(n => n.type === "file" && n.name === (keep ? name : "other.ts"))!;
    expect(edges.filter(edge => edge.type === "uses")).toEqual([expect.objectContaining({
      sourceNodeId: reverse ? file.id : main.id,
      targetNodeId: reverse ? main.id : file.id,
      sourceObservationIds: !keep ? ["obs_2"] : shared ? ["obs_1", "obs_2"] : ["obs_1"],
    })]);
  });

  it.each([
    {
      scenario: "same name in another observation",
      files: ["auth"], name: "auth", refs: "1", expected: "file",
      entities: '<entity type="concept" name="auth" source_refs="2"/><entity type="file" name="auth"/>',
    },
    {
      scenario: "second model node with the same name",
      files: [], name: "foo", refs: "2", expected: "concept",
      entities: '<entity type="function" name="foo" source_refs="1"/><entity type="concept" name="foo" source_refs="2"/>',
    },
    {
      scenario: "ambiguous model nodes even with a unique file",
      files: ["auth"], name: "auth", refs: "1", expected: null,
      entities: '<entity type="function" name="auth" source_refs="1"/><entity type="concept" name="auth" source_refs="1"/>',
    },
    {
      scenario: "a function cannot fall back to a file",
      files: ["auth"], name: "auth", refs: "1", expected: null,
      entities: '<entity type="function" name="auth" source_refs="2"/>',
    },
    {
      scenario: "a file declaration cannot fall back to a concept",
      files: [], concepts: ["auth"], name: "auth", refs: "2", expected: null,
      entities: '<entity type="file" name="auth" source_refs="1"/>',
    },
    {
      scenario: "conflicting uncited types even with just one heuristic match",
      files: ["auth"], name: "auth", refs: "1", expected: null,
      entities: '<entity type="file" name="auth"/><entity type="concept" name="auth"/>',
    },
    {
      scenario: "an invalid citation without a type cannot select a file",
      files: ["auth"], name: "auth", refs: "1", expected: null,
      entities: '<entity name="auth" source_refs="99"/>',
    },
    {
      scenario: "an invalid citation alone cannot select a file",
      files: ["auth"], name: "auth", refs: "1", expected: null,
      entities: '<entity type="file" name="auth" source_refs="99"/>',
    },
    {
      scenario: "a bad citation cannot override a compatible file declaration",
      files: ["auth"], name: "auth", refs: "1", expected: "file", allSources: true,
      entities: '<entity type="file" name="auth" source_refs="2"/><entity type="concept" name="auth" source_refs="99"/>',
    },
    {
      scenario: "the declared type also matches a file in the cited observation",
      files: ["auth"], name: "auth", refs: "1", expected: "file", allSources: true,
      entities: '<entity type="file" name="auth" source_refs="2"/>',
    },
  ])("resolves cited model endpoints: $scenario", async ({
    files, concepts = [], name, refs, expected, entities, allSources,
  }) => {
    const observations = [
      { ...testObs, files },
      { ...testObs, id: "obs_2", concepts },
    ];
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="function" name="main" source_refs="1,2"/>${entities}
</entities><relationships>
<relationship type="uses" source="main" target="${name}" source_refs="${refs}"/>
</relationships>`);

    expect(await sdk.trigger("mem::graph-extract", { observations })).toMatchObject({ success: true });
    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    const uses = edges.filter(edge => edge.type === "uses");
    expect(uses).toHaveLength(expected ? 1 : 0);
    if (expected) {
      const ids = [observations[Number(refs) - 1].id];
      expect(uses[0].sourceObservationIds).toEqual(ids);
      expect(nodes.find(node => node.id === uses[0].targetNodeId)).toMatchObject({
        type: expected, name, sourceObservationIds: allSources ? ["obs_1", "obs_2"] : ids,
      });
    }
  });

  it.each(['source_refs="99"', 'source_refs=""', 'source_observation_ids="obs_1"'])(
    "does not infer a type from an invalid citation (%s)",
    async (invalid) => {
      const observations = [{ ...testObs, concepts: ["auth"] }, { ...testObs, id: "obs_2" }];
      mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="function" name="main" source_refs="1,2"/>
<entity type="function" name="auth" source_refs="2"/>
<entity type="concept" name="auth" ${invalid}/>
</entities><relationships>
<relationship type="uses" source="main" target="auth" source_refs="1"/>
<relationship type="uses" source="main" target="auth" source_refs="2"/>
</relationships>`);

      await sdk.trigger("mem::graph-extract", { observations });
      const nodes = await kv.list<GraphNode>("mem:graph:nodes");
      const edges = await kv.list<GraphEdge>("mem:graph:edges");
      const auth = nodes.find(n => n.type === "function" && n.name === "auth")!;
      expect(nodes.some(n => n.type === "concept" && n.name === "auth")).toBe(true);
      expect(edges.filter(e => e.type === "uses")).toEqual([
        expect.objectContaining({ targetNodeId: auth.id, sourceObservationIds: ["obs_2"] }),
      ]);
    },
  );

  it.each([
    { main: "3", refs: "1,2,3", expected: [] },
    { main: "2,3", refs: "3,2,1", expected: ["obs_2"] },
    { main: "2,3", refs: "1,3", expected: [] },
    { main: "2,3", refs: "3,2,1", file: true, expected: ["obs_3", "obs_2"] },
  ])("requires both endpoints in each cited source: %j", async ({ main, refs, file, expected }) => {
    const observations = [
      testObs,
      { ...testObs, id: "obs_2" },
      { ...testObs, id: "obs_3", files: file ? ["SharedLedger"] : [] },
    ];
    const type = file ? "file" : "library";
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="function" name="main" source_refs="${main}"/>
<entity type="${type}" name="SharedLedger" source_refs="1"/>
<entity type="${type}" name="SharedLedger" source_refs="2"/>
</entities><relationships>
<relationship type="uses" source="main" target="SharedLedger" source_refs="${refs}"/>
<relationship type="uses" source="SharedLedger" target="main" source_refs="${refs}"/>
</relationships>`);

    expect(await sdk.trigger("mem::graph-extract", { observations })).toMatchObject({ success: true });
    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    const uses = edges.filter(edge => edge.type === "uses");
    expect(uses.map(edge => edge.sourceObservationIds)).toEqual(expected.length ? [expected, expected] : []);
  });

  it.each([
    { first: "Parser.ts", refs: "2,3", expected: ["obs_2", "obs_3"] },
    { first: "parser.ts", refs: "1,2,3", expected: ["obs_1", "obs_2"] },
    { first: "Parser.ts", refs: "3", expected: ["obs_3"] },
    { first: "parser.ts", refs: "3", expected: [] },
    { first: "Parser.ts", refs: "2,3", entity: " parser.ts ", target: " parser.ts ", expected: ["obs_2", "obs_3"] },
    { first: "Parser.ts", refs: "2,3", entity: " parser.ts ", expected: ["obs_2", "obs_3"] },
    { first: "Parser.ts", refs: "2,3", target: " parser.ts ", expected: ["obs_2", "obs_3"] },
    { first: "Parser.ts", refs: "2,3", source: " main ", expected: ["obs_2", "obs_3"] },
  ])("keeps exact path evidence before display deduplication: %j", async ({
    first, refs, expected, entity = "parser.ts", target = "parser.ts", source = "main",
  }) => {
    const last = first === "Parser.ts" ? "parser.ts" : "Parser.ts";
    const observations = [first, "parser.ts", last].map((file, i) => ({
      ...testObs, id: `obs_${i + 1}`, files: [` ${file} `],
    }));
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="function" name="main" source_refs="1,2,3"/>
<entity type="file" name="${entity}" source_refs="2"/>
</entities><relationships>
<relationship type="uses" source="${source}" target="${target}" source_refs="${refs}"/>
</relationships>`);

    expect(await sdk.trigger("mem::graph-extract", { observations })).toMatchObject({ success: true });
    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    const file = nodes.find(n => n.type === "file" && n.name === "parser.ts")!;
    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    expect(edges.filter(e => e.type === "uses")).toEqual(expected.length
      ? [expect.objectContaining({ targetNodeId: file.id, sourceObservationIds: expected })]
      : []);
  });

  it.each([
    { files: ["Parser.ts", null], concepts: [1, "auth"] },
    { files: [false, "Parser.ts"], concepts: ["auth", null] },
    { files: "Parser.ts", concepts: { name: "auth" } },
  ])("isolates malformed imported metadata from valid citations: %j", async (metadata) => {
    const observations = [
      { ...testObs, ...metadata },
      { ...testObs, id: "obs_2", files: ["App.ts"] },
    ];
    const before = structuredClone(observations);
    const compress = vi.fn().mockResolvedValue(`<entities>
<entity type="function" name="main" source_refs="2"/>
<entity type="file" name="App.ts" source_refs="2"/>
</entities><relationships>
<relationship type="uses" source="main" target="App.ts" source_refs="2"/>
</relationships>`);

    const local = mockSdk();
    registerGraphFunction(local as never, kv as never, { ...mockProvider, compress } as never);
    expect(await local.trigger("mem::graph-extract", { observations })).toMatchObject({ success: true });
    expect(observations).toEqual(before);
    expect(compress.mock.calls[0][1]).toContain("Source reference: 2");
    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    expect(nodes.filter(n => n.sourceObservationIds.includes("obs_1")).map(n => n.name).sort())
      .toEqual(Array.isArray(metadata.files) ? ["Parser.ts", "auth"] : []);
    expect(edges.filter(e => e.type === "uses")).toEqual([
      expect.objectContaining({ sourceObservationIds: ["obs_2"] }),
    ]);
  });

  it("keeps both directions when repeated declarations identify one node", async () => {
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="function" name="main" source_refs="1,2"/>
<entity type="library" name="SharedLedger" source_refs="1"/>
<entity type="library" name="SharedLedger" source_refs="2"/>
</entities><relationships>
<relationship type="uses" source="main" target="SharedLedger" source_refs="1,2"/>
<relationship type="uses" source="SharedLedger" target="main" source_refs="1,2"/>
</relationships>`);

    const observations = [testObs, { ...testObs, id: "obs_2" }];
    expect(await sdk.trigger("mem::graph-extract", { observations })).toMatchObject({ success: true });
    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    const main = nodes.find(node => node.name === "main")!;
    const ledger = nodes.filter(node => node.name === "SharedLedger");
    expect(ledger).toHaveLength(1);
    const sourceObservationIds = ["obs_1", "obs_2"];
    expect(ledger[0]).toMatchObject({ type: "library", sourceObservationIds });
    expect(edges).toEqual([
      expect.objectContaining({ sourceNodeId: main.id, targetNodeId: ledger[0].id, sourceObservationIds }),
      expect.objectContaining({ sourceNodeId: ledger[0].id, targetNodeId: main.id, sourceObservationIds }),
    ]);
  });

  it("stores each graph record with only its cited observations", async () => {
    const second = { ...testObs, id: "obs_2", narrative: "HarborMorrow imports MangoWeir. SharedBeacon uses SharedLedger." };
    const first = { ...testObs, narrative: "Lumicairn uses QuartzRelay. SharedBeacon uses SharedLedger." };
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="function" name="Lumicairn" source_refs="1"/>
<entity type="library" name="QuartzRelay" source_refs="1"/>
<entity type="function" name="HarborMorrow" source_refs="2"/>
<entity type="library" name="MangoWeir" source_refs="2"/>
<entity type="function" name="SharedBeacon" source_refs="1,2"/>
<entity type="library" name="SharedLedger" source_refs="1, 2, 1"><property key="usage">Shared</property></entity>
<entity type="concept" name="Uncited"/>
<entity type="concept" name="Foreign" source_refs="77"/>
<entity type="concept" name="Mixed" source_refs="1,77"/>
<entity type="concept" name="Empty" source_refs=""/>
</entities>
<relationships>
<relationship type="uses" source="Lumicairn" target="QuartzRelay" source_refs="1"/>
<relationship type="imports" source="HarborMorrow" target="MangoWeir" source_refs="2"/>
<relationship type="uses" source="SharedBeacon" target="SharedLedger" source_refs="1,2"/>
<relationship type="uses" source="Lumicairn" target="SharedLedger"/>
<relationship type="related_to" source="HarborMorrow" target="SharedLedger" source_refs="2,77"/>
<relationship type="related_to" source="SharedLedger" target="Foreign" source_refs="1"/>
</relationships>`);

    expect(await sdk.trigger("mem::graph-extract", { observations: [first, second] }))
      .toMatchObject({ success: true, nodesAdded: 6, edgesAdded: 3 });
    expect(mockProvider.compress.mock.calls[0][1]).toContain("Source reference: 1");
    expect(mockProvider.compress.mock.calls[0][1]).toContain("Source reference: 2");
    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(Object.fromEntries(nodes.map(node => [node.name, node.sourceObservationIds]))).toEqual({
      Lumicairn: ["obs_1"],
      QuartzRelay: ["obs_1"],
      HarborMorrow: ["obs_2"],
      MangoWeir: ["obs_2"],
      SharedBeacon: ["obs_1", "obs_2"],
      SharedLedger: ["obs_1", "obs_2"],
    });
    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    const names = new Map(nodes.map(node => [node.id, node.name]));
    expect(Object.fromEntries(edges.map(edge => [
      `${names.get(edge.sourceNodeId)}→${names.get(edge.targetNodeId)}`,
      edge.sourceObservationIds,
    ]))).toEqual({
      "Lumicairn→QuartzRelay": ["obs_1"],
      "HarborMorrow→MangoWeir": ["obs_2"],
      "SharedBeacon→SharedLedger": ["obs_1", "obs_2"],
    });
  });

  it("infers an omitted citation only for a single input, and rejects explicit invalid references", async () => {
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="function" name="main"/>
<entity type="file" name="src/index.ts" source_refs = '1'/>
<entity type="concept" name="Foreign" source_refs = '2'/>
<entity type="concept" name="Malformed" source_refs=2/>
<entity type="concept" name="LegacyCitation" source_observation_ids="obs_other"/>
<entity type="concept" name="Duplicate" source_refs="2" source_refs="1"/>
</entities>
<relationships>
<relationship type="uses" source="main" target="src/index.ts"/>
<relationship type="related_to" source="main" target="src/index.ts" source_refs="77"/>
</relationships>`);

    expect(await sdk.trigger("mem::graph-extract", { observations: [testObs] }))
      .toMatchObject({ success: true, nodesAdded: 2, edgesAdded: 1 });
    for (const node of await kv.list<GraphNode>("mem:graph:nodes")) {
      expect(node.sourceObservationIds).toEqual(["obs_1"]);
    }
    const [edge] = await kv.list<GraphEdge>("mem:graph:edges");
    expect(edge.sourceObservationIds).toEqual(["obs_1"]);
  });
  it("keeps comma and whitespace IDs distinct when resolving node and edge sources", async () => {
    const observations = ["obs_A", "obs_B", "obs_A,obs_B", "obs_X", " obs_X ", "obs_duplicate", "obs_duplicate"]
      .map((id, index) => ({ ...testObs, id, sessionId: "session_" + index }));
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="function" name="CommaRecord" source_refs="3"/>
<entity type="function" name="JointRecord" source_refs="1,2"/>
<entity type="function" name="PlainRecord" source_refs="4"/>
<entity type="function" name="SpaceRecord" source_refs="5"/>
<entity type="library" name="Target" source_refs="1,2,3,4,5"/>
<entity type="concept" name="Ambiguous" source_refs="6"/>
<entity type="concept" name="MixedAmbiguous" source_refs="1,7"/>
<entity type="concept" name="Noncanonical" source_refs="01"/>
</entities><relationships>
<relationship type="uses" source="CommaRecord" target="Target" source_refs="3"/>
<relationship type="uses" source="JointRecord" target="Target" source_refs="1,2"/>
<relationship type="uses" source="PlainRecord" target="Target" source_refs="4"/>
<relationship type="uses" source="SpaceRecord" target="Target" source_refs="5"/>
<relationship type="related_to" source="PlainRecord" target="Target" source_refs="6"/>
<relationship type="fixes" source="CommaRecord" target="Target" source_observation_ids="obs_A,obs_B"/>
</relationships>`);

    expect(await sdk.trigger("mem::graph-extract", { observations }))
      .toMatchObject({ success: true, nodesAdded: 5, edgesAdded: 4 });
    const prompt = mockProvider.compress.mock.calls[0][1];
    expect(prompt).toContain("Source reference: 3");
    expect(prompt).toContain("Source reference: 5");
    expect(prompt).not.toContain("obs_A,obs_B");

    const expected = {
      CommaRecord: ["obs_A,obs_B"],
      JointRecord: ["obs_A", "obs_B"],
      PlainRecord: ["obs_X"],
      SpaceRecord: [" obs_X "],
    };
    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    const names = new Map(nodes.map(node => [node.id, node.name]));
    expect(Object.fromEntries(nodes.map(node => [node.name, node.sourceObservationIds]))).toEqual({
      ...expected,
      Target: ["obs_A", "obs_B", "obs_A,obs_B", "obs_X", " obs_X "],
    });
    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    expect(Object.fromEntries(edges.map(edge => [names.get(edge.sourceNodeId), edge.sourceObservationIds])))
      .toEqual(expected);
  });
  it("graph-extract accepts self-closing entity tags", async () => {
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="file" name="src/index.ts"/>
<entity type="function" name="main"><property key="lang">typescript</property></entity>
</entities>
<relationships>
<relationship type="uses" source="src/index.ts" target="main" weight="0.9"/>
</relationships>`);

    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [testObs],
    })) as { success: boolean; nodesAdded: number; edgesAdded: number };

    expect(result.success).toBe(true);
    expect(result.nodesAdded).toBe(2);
    expect(result.edgesAdded).toBe(1);

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(nodes.some((n) => n.name === "src/index.ts")).toBe(true);
    expect(nodes.some((n) => n.name === "main")).toBe(true);

    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    expect(edges).toHaveLength(1);
    expect(edges[0].type).toBe("uses");
  });

  it("graph-extract drops identifier-shaped LLM entities and their relationships", async () => {
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="file" name="src/index.ts"/>
<entity type="concept" name="t_544d1c28"/>
<entity type="concept" name="[SILENT]"/>
</entities>
<relationships>
<relationship type="related_to" source="t_544d1c28" target="src/index.ts" weight="0.9"/>
</relationships>`);

    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [testObs],
    })) as {
      success: boolean;
      nodesAdded: number;
      edgesAdded: number;
      nodesRejected: Record<string, number>;
    };

    expect(result.success).toBe(true);
    expect(result.nodesAdded).toBe(1);
    expect(result.edgesAdded).toBe(0);
    expect(result.nodesRejected).toEqual({ identifier: 1, sentinel: 1 });

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(nodes.map((n) => n.name)).toEqual(["src/index.ts"]);
    expect(await kv.list<GraphEdge>("mem:graph:edges")).toHaveLength(0);
  });

  it("graph-extract audits a batch whose entities were all rejected", async () => {
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="concept" name="t_544d1c28"/>
</entities>`);

    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [{ ...testObs, files: [], concepts: ["mem_mu1x3tmb"] }],
    })) as { success: boolean; nodesAdded: number; nodesRejected: Record<string, number> };

    expect(result).toMatchObject({ success: true, nodesAdded: 0 });
    expect(result.nodesRejected).toEqual({ identifier: 2 });
    expect(await kv.list<GraphNode>("mem:graph:nodes")).toHaveLength(0);
    const { entries } = await queryAudit(kv as never, { operation: "observe" });
    expect(entries.map((e) => e.details)).toContainEqual({
      nodesExtracted: 0,
      edgesExtracted: 0,
      nodesRejected: { identifier: 2 },
    });
  });

  it("graph-extract takes a cut-off answer whose whole entities were all rejected as an answer", async () => {
    // The block ends without </entities>, but it already holds a whole entity, left out for its name.
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="concept" name="t_544d1c28"/>
`);

    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [{ ...testObs, files: [], concepts: [] }],
    })) as { success: boolean; failedBatches: number; nodesRejected: Record<string, number> };

    expect(result).toMatchObject({ success: true, failedBatches: 0 });
    expect(result.nodesRejected).toEqual({ identifier: 1 });

    // A mid-entity cut-off still records the rejected whole entity while flagging the malformed tail for retry.
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity type="concept" name="t_544d1c28"/>
<entity type="concept" name="cut`);

    const partial = (await sdk.trigger("mem::graph-extract", {
      observations: [{ ...testObs, files: [], concepts: [] }],
    })) as { success: boolean; failedBatches: number; nodesRejected: Record<string, number> };

    expect(partial).toMatchObject({ success: false, failedBatches: 1 });
    expect(partial.nodesRejected).toEqual({ identifier: 1 });
  });

  it("graph-extract tolerates reordered attributes", async () => {
    // Codex CLI's LLM tends to emit attribute order name→type and
    // source→target→type rather than the hard-coded type-first /
    // type/source/target/weight sequence the old parser required.
    mockProvider.compress.mockResolvedValueOnce(`<entities>
<entity name="src/index.ts" type="file"/>
<entity name="main" type="function"><property key="lang">typescript</property></entity>
</entities>
<relationships>
<relationship source="src/index.ts" target="main" type="uses" weight="0.9"/>
</relationships>`);

    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [testObs],
    })) as { success: boolean; nodesAdded: number; edgesAdded: number };

    expect(result.success).toBe(true);
    expect(result.nodesAdded).toBe(2);
    expect(result.edgesAdded).toBe(1);

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    expect(nodes.find((n) => n.name === "src/index.ts")?.type).toBe("file");
    expect(nodes.find((n) => n.name === "main")?.type).toBe("function");

    const edges = await kv.list<GraphEdge>("mem:graph:edges");
    expect(edges).toHaveLength(1);
    expect(edges[0].type).toBe("uses");
    expect(edges[0].weight).toBeCloseTo(0.9, 5);
  });

  it("graph-query with search returns matching nodes", async () => {
    await sdk.trigger("mem::graph-extract", { observations: [testObs] });

    const result = (await sdk.trigger("mem::graph-query", {
      query: "index",
    })) as GraphQueryResult;

    expect(result.nodes.length).toBeGreaterThanOrEqual(1);
    expect(result.nodes.some((n) => n.name.includes("index"))).toBe(true);
  });

  it("graph-query with startNodeId does BFS traversal", async () => {
    await sdk.trigger("mem::graph-extract", { observations: [testObs] });

    const nodes = await kv.list<GraphNode>("mem:graph:nodes");
    const fileNode = nodes.find((n) => n.name === "src/index.ts")!;

    const result = (await sdk.trigger("mem::graph-query", {
      startNodeId: fileNode.id,
      maxDepth: 2,
    })) as GraphQueryResult;

    expect(result.nodes.length).toBeGreaterThanOrEqual(1);
    expect(result.edges.length).toBeGreaterThanOrEqual(1);
    expect(result.depth).toBe(2);
  });

  it("graph-stats returns counts by type", async () => {
    await sdk.trigger("mem::graph-extract", { observations: [testObs] });

    const result = (await sdk.trigger("mem::graph-stats", {})) as {
      totalNodes: number;
      totalEdges: number;
      nodesByType: Record<string, number>;
      edgesByType: Record<string, number>;
    };

    expect(result.totalNodes).toBe(2);
    expect(result.totalEdges).toBe(1);
    expect(result.nodesByType.file).toBe(1);
    expect(result.nodesByType.function).toBe(1);
    expect(result.edgesByType.uses).toBe(1);
  });

  it("graph-extract returns error for empty observations", async () => {
    const result = (await sdk.trigger("mem::graph-extract", {
      observations: [],
    })) as { success: boolean; error: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("No observations");
  });

  it("caps an unbounded graph-query body to a default page and reports totals", async () => {
    // Seed a graph with more nodes than the default page size.
    const NODE_COUNT = 1200;
    for (let i = 0; i < NODE_COUNT; i++) {
      const node: GraphNode = {
        id: `n_${i.toString().padStart(4, "0")}`,
        type: "concept",
        name: `node-${i}`,
        properties: {},
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
      } as GraphNode;
      await kv.set("mem:graph:nodes", node.id, node);
    }
    // A few edges among the first 50 nodes so high-degree ranking has
    // something to grade.
    for (let i = 0; i < 50; i++) {
      const edge: GraphEdge = {
        id: `e_${i}`,
        type: "related_to",
        sourceNodeId: `n_${i.toString().padStart(4, "0")}`,
        targetNodeId: `n_${((i + 1) % 50).toString().padStart(4, "0")}`,
        weight: 1,
        evidence: [],
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
      } as GraphEdge;
      await kv.set("mem:graph:edges", edge.id, edge);
    }

    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const unbounded = (await sdk.trigger(
      "mem::graph-query",
      {},
    )) as GraphQueryResult;

    expect(unbounded.totalNodes).toBe(NODE_COUNT);
    expect(unbounded.nodes.length).toBe(500);
    expect(unbounded.truncated).toBe(true);
    expect(unbounded.limit).toBe(500);
    expect(unbounded.offset).toBe(0);
    expect(new Set(unbounded.nodes.map(node => node.id)).size).toBe(500);
  });

  it("honors limit and offset for paged graph-query traversal", async () => {
    for (let i = 0; i < 50; i++) {
      const node: GraphNode = {
        id: `p_${i.toString().padStart(3, "0")}`,
        type: "concept",
        name: `node-${i}`,
        properties: {},
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
      } as GraphNode;
      await kv.set("mem:graph:nodes", node.id, node);
    }

    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const page1 = (await sdk.trigger("mem::graph-query", {
      limit: 10,
      offset: 0,
    })) as GraphQueryResult;
    const page2 = (await sdk.trigger("mem::graph-query", {
      limit: 10,
      offset: 10,
    })) as GraphQueryResult;

    expect(page1.nodes.length).toBe(10);
    expect(page2.nodes.length).toBe(10);
    expect(page1.totalNodes).toBe(50);
    expect(page2.totalNodes).toBe(50);
    expect(page1.truncated).toBe(true);
    // The two pages must not overlap.
    const overlap = page1.nodes.filter((n) =>
      page2.nodes.some((p) => p.id === n.id),
    );
    expect(overlap.length).toBe(0);
  });

  it("clamps an explicit limit above the cap to the cap value", async () => {
    for (let i = 0; i < 10; i++) {
      await kv.set("mem:graph:nodes", `c_${i}`, {
        id: `c_${i}`,
        type: "concept",
        name: `n-${i}`,
        properties: {},
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
      });
    }

    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const huge = (await sdk.trigger("mem::graph-query", {
      limit: 999999,
    })) as GraphQueryResult;
    expect(huge.limit).toBe(500);
    expect(huge.nodes.length).toBe(10);
    expect(huge.truncated).toBe(false);
  });

  it("paginate excludes edges whose endpoints fall outside the page", async () => {
    for (let i = 0; i < 60; i++) {
      await kv.set("mem:graph:nodes", `x_${i.toString().padStart(3, "0")}`, {
        id: `x_${i.toString().padStart(3, "0")}`,
        type: "concept",
        name: i < 10 ? `cluster-${i}` : `isolated-${i}`,
        properties: {},
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
      });
    }
    // Make the first 10 nodes a tightly connected cluster so they
    // rank highest by degree and land on the page deterministically.
    for (let i = 0; i < 10; i++) {
      const next = (i + 1) % 10;
      await kv.set("mem:graph:edges", `cluster_${i}`, {
        id: `cluster_${i}`,
        type: "related_to",
        sourceNodeId: `x_${i.toString().padStart(3, "0")}`,
        targetNodeId: `x_${next.toString().padStart(3, "0")}`,
        weight: 1,
        evidence: [],
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
      });
    }
    // Cross-page edge: source in the high-degree cluster (on page),
    // target is an isolated node (degree 1; cluster nodes have
    // degree 2 so the target ranks below the cap).
    await kv.set("mem:graph:edges", "cross", {
      id: "cross",
      type: "related_to",
      sourceNodeId: "x_005",
      targetNodeId: "x_055",
      weight: 1,
      evidence: [],
      createdAt: "2026-01-01T00:00:00Z",
      lastSeen: "2026-01-01T00:00:00Z",
    });

    await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

    const page = (await sdk.trigger("mem::graph-query", {
      query: "cluster",
      limit: 10,
      offset: 0,
    })) as GraphQueryResult;
    // The cross-page edge should not appear in the page response —
    // otherwise the viewer renders a dangling line to a node it
    // doesn't have.
    expect(page.edges.find((e) => e.id === "cross")).toBeUndefined();
    // Cluster edges among page nodes ARE present.
    expect(page.edges.filter((e) => e.id.startsWith("cluster_")).length).toBe(10);
    // totalEdges counts every edge in the full result universe.
    expect(page.totalEdges).toBe(10);
  });

  describe("snapshot cache", () => {
    async function seed(nodeCount: number, edgeCount: number) {
      for (let i = 0; i < nodeCount; i++) {
        await kv.set("mem:graph:nodes", `n_${i}`, {
          id: `n_${i}`,
          type: i % 3 === 0 ? "file" : "function",
          name: `node-${i}`,
          properties: {},
          sourceObservationIds: [`obs_${i}`],
          createdAt: "2026-01-01T00:00:00Z",
          lastSeen: "2026-01-01T00:00:00Z",
          observationCount: 1,
          stale: false,
        });
      }
      for (let i = 0; i < edgeCount; i++) {
        const src = `n_${i % nodeCount}`;
        const dst = `n_${(i + 1) % nodeCount}`;
        await kv.set("mem:graph:edges", `e_${i}`, {
          id: `e_${i}`,
          type: i % 2 === 0 ? "uses" : "imports",
          sourceNodeId: src,
          targetNodeId: dst,
          weight: 1,
          evidence: [],
          sourceObservationIds: [`obs_${i}`],
          createdAt: "2026-01-01T00:00:00Z",
          lastSeen: "2026-01-01T00:00:00Z",
          stale: false,
        });
      }
    }

    it("finishes a snapshot when a graph row takes longer than six seconds to read", async () => {
      const state = createGraphIndexState();
      registerGraphFunction(sdk as never, state.kv, mockProvider as never);
      await initializeGraphIndex(state.kv, { status: "ready" });
      await state.kv.set("mem:graph:nodes", "a", { id: "a", name: "a", type: "file" });
      let delayed = false;
      state.intercept(async (id, { scope }) => {
        if (!delayed && id === "state::get" && scope === "mem:graph:nodes") {
          delayed = true;
          await new Promise(resolve => setTimeout(resolve, 7_000));
        }
      });

      vi.useFakeTimers();
      try {
        const rebuild = sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
        await vi.advanceTimersByTimeAsync(7_000);
        expect(delayed).toBe(true);
        expect(await rebuild).toMatchObject({ success: true, totalNodes: 1 });
        expect(await state.kv.get("mem:graph:snapshot", "current")).toMatchObject({ topNodes: [{ id: "a" }] });
      } finally {
        vi.useRealTimers();
      }
    });

    it("snapshot-rebuild persists top-degree subgraph + aggregate stats", async () => {
      await seed(50, 100);
      const result = (await sdk.trigger("mem::graph-snapshot-rebuild", { force: true })) as {
        success: boolean;
        totalNodes: number;
        totalEdges: number;
        topNodes: number;
        topEdges: number;
      };
      expect(result.success).toBe(true);
      expect(result.totalNodes).toBe(50);
      expect(result.totalEdges).toBe(100);
      // 50 nodes is below the SNAPSHOT_TOP_NODES cap, so every node
      // lands in the snapshot.
      expect(result.topNodes).toBe(50);

      const snap = await kv.get<{
        version: number;
        topNodes: unknown[];
        stats: { totalNodes: number; nodesByType: Record<string, number> };
      }>("mem:graph:snapshot", "current");
      expect(snap).not.toBeNull();
      expect(snap!.version).toBe(1);
      expect(snap!.stats.totalNodes).toBe(50);
      // nodesByType reflects every type seen.
      expect(snap!.stats.nodesByType["file"]).toBeGreaterThan(0);
      expect(snap!.stats.nodesByType["function"]).toBeGreaterThan(0);
    });

    it("graph-query serves an unfiltered overview from the current ranked snapshot", async () => {
      await seed(20, 30);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

      const result = (await sdk.trigger("mem::graph-query", {})) as GraphQueryResult;
      expect(result.fromSnapshot).toBe(true);
      expect(result.totalNodes).toBe(20);
      expect(result.totalEdges).toBe(30);
    });

    it("graph-query nodeType filter counts the complete small indexed result", async () => {
      await seed(30, 0);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

      const fileQuery = (await sdk.trigger("mem::graph-query", {
        nodeType: "file",
      })) as GraphQueryResult;
      expect(fileQuery.fromSnapshot).toBe(false);
      // 30 nodes, every 3rd is "file" → 10 files.
      expect(fileQuery.totalNodes).toBe(10);
      for (const n of fileQuery.nodes) {
        expect(n.type).toBe("file");
      }
    });

    it("graph-stats returns indexed counts independently of the snapshot", async () => {
      await seed(15, 25);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });

      const stats = (await sdk.trigger("mem::graph-stats", {})) as {
        totalNodes: number;
        totalEdges: number;
        fromSnapshot: boolean;
        fromIndex: boolean;
      };
      expect(stats.fromSnapshot).toBe(false);
      expect(stats.fromIndex).toBe(true);
      expect(stats.totalNodes).toBe(15);
      expect(stats.totalEdges).toBe(25);
    });

    it("graph-extract updates snapshot inline (no kv.list, dirty stays false)", async () => {
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });

      const snap = await kv.get<{
        dirty: boolean;
        stats: { totalNodes: number };
      }>("mem:graph:snapshot", "current");
      expect(snap?.dirty).toBe(false);
      // testObs produces 2 nodes (src/index.ts, main) + 1 edge.
      expect(snap?.stats.totalNodes).toBeGreaterThanOrEqual(1);
    });

    it("graph-extract maintains name-index for O(1) dedup on re-extract", async () => {
      // First extract creates nodes.
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });
      const nameIndex = await kv.get<string>(
        "mem:graph:name-index",
        "file|src/index.ts",
      );
      expect(typeof nameIndex).toBe("string");

      // Re-extract the same observation. With name-index lookup the
      // existing node merges; no duplicates.
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });
      const nodes = await kv.list<{ name: string; type: string }>(
        "mem:graph:nodes",
      );
      const fileNodes = nodes.filter(
        (n) => n.name === "src/index.ts" && n.type === "file",
      );
      expect(fileNodes.length).toBe(1);
    });

    it("graph-stats returns current indexed counts when no snapshot exists", async () => {
      await seed(5, 5);

      const stats = (await sdk.trigger("mem::graph-stats", {})) as {
        totalNodes: number;
        totalEdges: number;
        fromSnapshot: boolean;
        warning?: string;
      };
      expect(stats.fromSnapshot).toBe(false);
      expect(stats.totalNodes).toBe(5);
      expect(stats.totalEdges).toBe(5);
      expect(stats.warning).toBeUndefined();
    });

    it("graph-stats reports unknown coverage for an unindexed legacy store", async () => {
      const legacy = mockKV();
      const legacySdk = mockSdk();
      await legacy.set("mem:graph:nodes", "legacy", { id: "legacy", name: "legacy", type: "concept" });
      registerGraphFunction(legacySdk as never, legacy as never, mockProvider as never);
      expect(await legacySdk.trigger("mem::graph-stats", {})).toMatchObject({
        available: false, coverage: "unknown", totalNodes: null, totalEdges: null,
      });
    });

    it("graph-stats tracks direct type updates, stale records and historical edges", async () => {
      await seed(2, 2);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
      await kv.update("mem:graph:nodes", "n_0", [{ type: "set", path: "type", value: "concept" }]);
      await kv.update("mem:graph:nodes", "n_1", [{ type: "set", path: "stale", value: true }]);
      await kv.update("mem:graph:edges", "e_0", [{ type: "set", path: "isLatest", value: false }]);
      await kv.delete("mem:graph:edges", "e_1");
      expect(await sdk.trigger("mem::graph-stats", {})).toMatchObject({
        available: true, totalNodes: 1, totalEdges: 0,
        nodesByType: { concept: 1 }, edgesByType: {},
      });
    });

    it("graph-reset clears state and writes empty snapshot", async () => {
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });
      const result = (await sdk.trigger("mem::graph-reset", {})) as {
        success: boolean;
        cleared: Record<string, number>;
      };
      expect(result.success).toBe(true);

      const snap = await (await pinGraphState(kv as never)).get<{
        stats: { totalNodes: number };
      }>("mem:graph:snapshot", "current");
      expect(snap?.stats.totalNodes).toBe(0);
    });

    it("graph-reset writes empty snapshot; legacy rows stay as orphans", async () => {
      await sdk.trigger("mem::graph-extract", { observations: [testObs] });
      // Index entries exist after the extract.
      const nameBefore = await kv.get(
        "mem:graph:name-index",
        "file|src/index.ts",
      );
      expect(nameBefore).not.toBeNull();

      await sdk.trigger("mem::graph-reset", {});

      const snap = await (await pinGraphState(kv as never)).get<{
        stats: { totalNodes: number; totalEdges: number };
      }>("mem:graph:snapshot", "current");
      expect(snap?.stats.totalNodes).toBe(0);
      expect(snap?.stats.totalEdges).toBe(0);
    });
  });

  // CodeRabbit feedback: cover the timeout-budget fallback path and
  // the oversized-corpus rebuild refusal. The hot path never enumerates
  // any more, but the rebuild endpoint AND the BFS / query branches
  // still call kv.list — both need explicit failure-mode tests.
  describe("snapshot write must not fail open", () => {
    async function seedSnapshot(totalNodes: number) {
      await kv.set("mem:graph:snapshot", "current", {
        version: 1,
        topNodes: [],
        topEdges: [],
        topDegrees: {},
        stats: { totalNodes, totalEdges: 0, nodesByType: {}, edgesByType: {} },
        updatedAt: "2026-01-01T00:00:00Z",
        dirty: false,
      });
    }

    async function extractWithFlakySnapshot(kvImpl: ReturnType<typeof mockKV>) {
      registerGraphFunction(sdk as never, kvImpl as never, mockProvider as never);
      return (await sdk.trigger("mem::graph-extract", {
        observations: [testObs],
      })) as { success: boolean; error?: string; nodesAdded?: number };
    }

    function flakyKV(failures: number) {
      let reads = 0;
      const realGet = kv.get.bind(kv);
      return {
        ...kv,
        get: async <T>(scope: string, key: string): Promise<T | null> => {
          if (scope === "mem:graph:snapshot" && reads++ < failures) {
            throw new Error("Invocation timeout after 180000ms: state::get");
          }
          return realGet<T>(scope, key);
        },
      };
    }

    it("a persistent read failure aborts the delta instead of zeroing the snapshot", async () => {
      await seedSnapshot(40000);

      const result = await extractWithFlakySnapshot(flakyKV(Number.POSITIVE_INFINITY));

      expect(result.success).toBe(false);
      expect(result.error).toContain("Invocation timeout");

      const snap = await kv.get<{ stats: { totalNodes: number } }>(
        "mem:graph:snapshot",
        "current",
      );
      expect(snap!.stats.totalNodes).toBe(40000);
    });

    it("retries a transient read failure once and then merges onto the real snapshot", async () => {
      await seedSnapshot(40000);

      const result = await extractWithFlakySnapshot(flakyKV(1));

      expect(result.success).toBe(true);
      const snap = await kv.get<{ stats: { totalNodes: number } }>(
        "mem:graph:snapshot",
        "current",
      );
      expect(snap!.stats.totalNodes).toBeGreaterThan(39999);
    });

    it("a snapshot under an unknown schema version aborts instead of reading as empty", async () => {
      await kv.set("mem:graph:snapshot", "current", {
        version: 2,
        stats: { totalNodes: 40000, totalEdges: 0, nodesByType: {}, edgesByType: {} },
      });

      const result = await extractWithFlakySnapshot(kv);

      expect(result.success).toBe(false);
      expect(result.error).toContain("unknown schema version");

      const snap = await kv.get<{ version: number }>("mem:graph:snapshot", "current");
      expect(snap!.version).toBe(2);
    });

    it("an absent snapshot is still a clean first run", async () => {
      const result = await extractWithFlakySnapshot(kv);

      expect(result.success).toBe(true);
      const snap = await kv.get<{ version: number; stats: { totalNodes: number } }>(
        "mem:graph:snapshot",
        "current",
      );
      expect(snap).not.toBeNull();
      expect(snap!.stats.totalNodes).toBe(2);
    });
  });

  describe("obsolete viewer snapshots cannot repopulate the retrieval index", () => {
    function seedSnapshot(
      stats: { totalNodes: number; nodesByType: Record<string, number> },
      topNodeCount: number,
    ) {
      const topNodes = Array.from({ length: topNodeCount }, (_, i) => ({
        id: `n_${i}`,
        type: "file",
        name: `node-${i}`,
        properties: {},
        sourceObservationIds: [`obs_${i}`],
        createdAt: "2026-01-01T00:00:00Z",
        lastSeen: "2026-01-01T00:00:00Z",
        observationCount: 1,
        stale: false,
      }));
      return kv.set("mem:graph:snapshot", "current", {
        version: 1,
        topNodes,
        topEdges: [],
        topDegrees: {},
        stats: {
          totalNodes: stats.totalNodes,
          totalEdges: 0,
          nodesByType: stats.nodesByType,
          edgesByType: {},
        },
        updatedAt: "2026-01-01T00:00:00Z",
        dirty: false,
      });
    }

    it("ignores a legacy snapshot whose low count disagrees with its cached rows", async () => {
      await seedSnapshot({ totalNodes: 101, nodesByType: { file: 101 } }, 343);

      const result = (await sdk.trigger("mem::graph-query", {})) as GraphQueryResult;

      expect(result.nodes).toEqual([]);
      expect(result.totalNodes).toBe(0);
      expect(result.truncated).toBe(false);
    });

    it("ignores even a large legacy count when the active index is empty", async () => {
      await seedSnapshot({ totalNodes: 40000, nodesByType: { file: 40000 } }, 343);

      const result = (await sdk.trigger("mem::graph-query", {})) as GraphQueryResult;

      expect(result.nodes).toEqual([]);
      expect(result.totalNodes).toBe(0);
      expect(result.truncated).toBe(false);
    });

    it("does not return stale cached rows through a type filter", async () => {
      await seedSnapshot({ totalNodes: 101, nodesByType: { file: 101 } }, 343);

      const result = (await sdk.trigger("mem::graph-query", {
        nodeType: "file",
      })) as GraphQueryResult;

      expect(result.nodes).toEqual([]);
      expect(result.totalNodes).toBe(0);
      expect(result.truncated).toBe(false);
    });
  });

  describe("graph read budgets and snapshot recovery", () => {
    function slowKV(delayMs: number) {
      const base = mockKV();
      return {
        ...base,
        list: async <T>(scope: string): Promise<T[]> => {
          await new Promise((r) => setTimeout(r, delayMs));
          return base.list<T>(scope);
        },
      };
    }

    it("graph-query requires explicit migration instead of beginning a slow enumeration", async () => {
      const slow = slowKV(7000); // > LIVE_ENUMERATION_BUDGET_MS (6000ms)
      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, slow as never, mockProvider as never);

      const result = (await localSdk.trigger("mem::graph-query", {
        startNodeId: "n_missing",
      })) as GraphQueryResult;

      expect(result.warning).toBeTruthy();
      expect(result.warning).toMatch(/explicit migration/i);
    }, 10000);

    // CodeRabbit raised that slowKV(setTimeout) doesn't simulate a
    // blocked event loop. The real production failure is iii rejecting
    // the trigger with "Invocation stopped" after the worker dies
    // (heartbeat starvation). A rejecting kv.list mock covers that
    // catch-path directly without introducing a busy-wait that would
    // also starve the budget timer and produce a flaky test.
    function rejectingKV() {
      const base = mockKV();
      return {
        ...base,
        list: async <T>(_scope: string): Promise<T[]> => {
          throw new Error("Invocation stopped");
        },
      };
    }

    it("graph-query rejects-from-engine path returns warning envelope (worker-death simulation)", async () => {
      const rejector = rejectingKV();
      const localSdk = mockSdk();
      registerGraphFunction(
        localSdk as never,
        rejector as never,
        mockProvider as never,
      );

      const result = (await localSdk.trigger("mem::graph-query", {
        startNodeId: "n_missing",
      })) as GraphQueryResult;

      expect(result.warning).toBeTruthy();
      expect(result.nodes).toEqual([]);
    });

    it("restores the ranked overview above 25k nodes without listing payloads or rewriting indexes", async () => {
      const { kv, store, calls } = createGraphIndexState();
      registerGraphFunction(sdk as never, kv, mockProvider as never);
      const control = await initializeGraphIndex(kv, { status: "ready" });
      const count = 26_000;
      const nodeId = (i: number) => `n${String(i).padStart(5, "0")}`;
      const hub = nodeId(count - 1);
      const common = { type: "concept", properties: {}, sourceObservationIds: [], createdAt: "2026-01-01T00:00:00Z" };
      // Seed canonical rows and counts directly. Only the final write needs to
      // run the live index mutation path to invalidate the existing snapshot.
      const nodes = new Map<string, unknown>();
      for (let i = 0; i < count; i++) nodes.set(nodeId(i), { ...common, id: nodeId(i), name: nodeId(i) });
      store.set(KV.graphNodes, nodes);
      const edge = (i: number) => ({ ...common, id: `e${i}`, type: "uses", weight: 1, sourceNodeId: hub, targetNodeId: nodeId(i) });
      store.set(KV.graphEdges, new Map(Array.from({ length: 499 }, (_, i) => [`e${i}`, edge(i)])));
      await kv.set(KV.graphRetrievalControl, "current", {
        ...control, nodes: count, nodesByType: { concept: count }, edges: 499, edgesByType: { uses: 499 },
      });
      await kv.set(KV.graphSnapshot, "current", { version: 1, dirty: false });
      await kv.set(KV.graphEdges, "e499", edge(499));
      expect((await getGraphIndexStatus(kv))?.snapshotStale).toBe(true);
      calls.length = 0;

      expect(await sdk.trigger("mem::graph-snapshot-rebuild", {})).toMatchObject({
        success: true, totalNodes: count, totalEdges: 500, topNodes: 500, topEdges: 499,
        nodesByType: { concept: count }, edgesByType: { uses: 500 },
      });
      expect(calls.some(call => call.id === "state::list")).toBe(false);
      expect(calls.filter(call => call.id === "state::set").map(call => call.scope))
        .toEqual([KV.graphSnapshot, KV.graphRetrievalControl]);
      expect((await getGraphIndexStatus(kv))?.snapshotStale).toBeUndefined();
      const page = await sdk.trigger("mem::graph-query", { overview: true }) as GraphQueryResult;
      expect(page.fromSnapshot).toBe(true);
      expect(page.nodes.map(n => n.id)).toEqual([hub, ...Array.from({ length: 499 }, (_, i) => nodeId(i))]);
      expect(page.degrees?.[hub]).toBe(500);
      expect(page.edges).toHaveLength(499);
      expect(page.edges.some(e => e.id === "e499")).toBe(false);
    }, 30_000);

    it("extends rebuilt degrees instead of reintroducing stale auxiliary counters", async () => {
      const common = { sourceObservationIds: [], createdAt: "2026-01-01T00:00:00Z" };
      const nodes = ["a", "b", "c"].map(id => ({ ...common, id, name: id, type: "file" as const, properties: {} }));
      const edge = (id: string): GraphEdge => ({
        ...common, id, sourceNodeId: id[0], targetNodeId: id[1], type: "uses", weight: 1,
      });
      await persistGraphDelta(kv, nodes, [edge("ab")]);
      await kv.set(KV.graphNodeDegree, "a", 99);
      await kv.set(KV.graphNodeDegree, "c", 99);
      expect(await sdk.trigger("mem::graph-snapshot-rebuild", {})).toMatchObject({ success: true });
      expect(await kv.get(KV.graphNodeDegree, "a")).toBe(99);
      await persistGraphDelta(kv, [], [edge("ac")]);
      expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({ topDegrees: { a: 2, b: 1, c: 1 } });
      expect(await kv.get(KV.graphNodeDegree, "a")).toBe(2);
      expect(await kv.get(KV.graphNodeDegree, "c")).toBe(1);
    });

    it("leaves room for the reader to verify a near-limit overview", async () => {
      const common = { sourceObservationIds: [], createdAt: "2026-01-01T00:00:00Z" };
      for (const id of ["a", "b"]) {
        await kv.set(KV.graphNodes, id, { ...common, id, name: id, type: "file", properties: {} });
      }
      const edge = { ...common, id: "ab", sourceNodeId: "a", targetNodeId: "b", type: "uses", weight: 1, evidence: "" };
      await kv.set(KV.graphEdges, "ab", edge);
      await sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
      const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
      const control = await getGraphIndexStatus(kv);
      const snapshot = await kv.get(KV.graphSnapshot, "current");
      const padding = 4 * 1024 * 1024 - size(snapshot) - size(control) - 64;
      await kv.set(KV.graphEdges, "ab", { ...edge, evidence: "x".repeat(padding) });
      const previous = { ...snapshot as object, topEdges: [{ ...edge, evidence: "x".repeat(padding) }] };
      await kv.set(KV.graphSnapshot, "current", previous);
      const oldPage = await sdk.trigger("mem::graph-query", { overview: true }) as GraphQueryResult;
      expect(oldPage.nodes).toHaveLength(2);
      const result = await sdk.trigger("mem::graph-snapshot-rebuild", {});
      const page = await sdk.trigger("mem::graph-query", { overview: true }) as GraphQueryResult;
      expect(page.nodes).toHaveLength(2);
      expect(page.edges.map(e => e.id)).toEqual(["ab"]);
      expect(result).toMatchObject({ success: true, sampleIncomplete: true, totalEdges: 1 });
    });

    it("only repairs auxiliary keys on request, using live rows and excluding self-links from degrees", async () => {
      for (const id of ["a", "b", "c", "old"]) {
        await kv.set(KV.graphNodes, id, { id, type: "file", name: id, stale: id === "old" });
      }
      for (const [id, flags] of Object.entries({ ab: {}, aa: {}, ac: { stale: true }, bc: { isLatest: false } })) {
        await kv.set(KV.graphEdges, id, { id, type: "uses", sourceNodeId: id[0], targetNodeId: id[1], ...flags });
      }
      await kv.set(KV.graphNodeDegree, "c", 999);
      const result = { success: true, totalNodes: 3, totalEdges: 2, topNodes: 3, topEdges: 2 };
      expect(await sdk.trigger("mem::graph-snapshot-rebuild", { force: true })).toMatchObject(result);
      expect(await kv.get(KV.graphNodeDegree, "c")).toBe(999);
      expect(await kv.listKeys(KV.graphNameIndex)).toEqual([]);
      expect(await kv.listKeys(KV.graphEdgeKey)).toEqual([]);
      expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({ topDegrees: { a: 1, b: 1, c: 0 } });
      for (let retry = 0; retry < 2; retry++) {
        expect(await sdk.trigger("mem::graph-snapshot-rebuild", { repairIndexes: true })).toMatchObject(result);
        expect(await kv.getMany(KV.graphNodeDegree, ["a", "b", "c", "old"])).toEqual([1, 1, 0, null]);
        expect(await kv.getMany(KV.graphNameIndex, ["file|a", "file|b", "file|c", "file|old"])).toEqual(["a", "b", "c", null]);
        expect(await kv.getMany(KV.graphEdgeKey, ["a|b|uses", "a|a|uses", "a|c|uses", "b|c|uses"])).toEqual(["ab", "aa", null, null]);
      }
    });

    it("marks an oversized edge sample incomplete but still finishes requested index repair", async () => {
      const { kv, store } = createGraphIndexState();
      registerGraphFunction(sdk as never, kv, mockProvider as never);
      await kv.set(KV.graphNodes, "a", { id: "a", name: "a", type: "file" });
      await kv.set(KV.graphNodes, "b", { id: "b", name: "b", type: "file" });
      const evidence = ["x".repeat(64 * 1024)];
      const edges = new Map<string, unknown>();
      for (let i = 0; i < 70; i++) {
        edges.set(String(i), { id: String(i), sourceNodeId: "a", targetNodeId: "b", type: `t${i}`, evidence });
      }
      store.set(KV.graphEdges, edges);
      expect(await sdk.trigger("mem::graph-snapshot-rebuild", { force: true, repairIndexes: true }))
        .toMatchObject({ success: true, sampleIncomplete: true, totalEdges: 70 });
      expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({ sampleIncomplete: true, topDegrees: { a: 70, b: 70 } });
      expect(await kv.get(KV.graphEdgeKey, "a|b|t69")).toBe("69");
    });

    it("does not clear an invalidation from a direct canonical write racing the scan", async () => {
      const { kv, intercept } = createGraphIndexState();
      registerGraphFunction(sdk as never, kv, mockProvider as never);
      await initializeGraphIndex(kv, { status: "ready" });
      const node = { id: "a", name: "before", type: "file", properties: {}, sourceObservationIds: [], createdAt: "t" };
      await kv.set(KV.graphNodes, "a", node);
      let entered!: () => void, release!: () => void;
      const reading = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      intercept(async (id, { scope }) => {
        if (id === "state::get" && scope === KV.graphNodes) {
          entered();
          await gate;
        }
      });
      const rebuild = sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
      await reading;
      const rename = kv.set(KV.graphNodes, "a", { ...node, name: "after" });
      await new Promise(resolve => setImmediate(resolve));
      release();
      expect(await rebuild).toMatchObject({ success: true });
      await rename;
      expect((await getGraphIndexStatus(kv))?.snapshotStale).toBe(true);
      expect(await sdk.trigger("mem::graph-snapshot-rebuild", {})).toMatchObject({ success: true });
      expect(await sdk.trigger("mem::graph-query", {})).toMatchObject({ fromSnapshot: true, nodes: [{ name: "after" }] });
    });

    it("stops after the timed-out read batch and never publishes a late snapshot", async () => {
      const { kv, store, calls, intercept } = createGraphIndexState();
      registerGraphFunction(sdk as never, kv, mockProvider as never);
      const nodes = new Map<string, unknown>();
      for (let i = 0; i < 300; i++) nodes.set(String(i), { id: String(i), name: String(i), type: "file" });
      store.set(KV.graphNodes, nodes);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      intercept(async (id, { scope }) => {
        if (id === "state::get" && scope === KV.graphNodes) await gate;
      });
      vi.useFakeTimers();
      try {
        const rebuild = sdk.trigger("mem::graph-snapshot-rebuild", { force: true });
        await vi.advanceTimersByTimeAsync(60_001);
        expect(await rebuild).toMatchObject({ success: false, error: expect.stringContaining("budget") });
        const reads = () => calls.filter(call => call.id === "state::get" && call.scope === KV.graphNodes).length;
        const pending = reads();
        expect(pending).toBeGreaterThan(0);
        expect(pending).toBeLessThanOrEqual(64);
        release();
        await vi.runAllTimersAsync();
        expect(reads()).toBe(pending);
        expect(await kv.get(KV.graphSnapshot, "current")).toBeNull();
      } finally {
        release();
        vi.useRealTimers();
      }
    });

    it("graph-snapshot-rebuild refuses on legacy corpus (no snapshot) without force", async () => {
      const localKv = mockKV();
      await localKv.set("mem:graph:nodes", "legacy_n", {
        id: "legacy_n",
        type: "concept",
        name: "legacy",
        properties: {},
        sourceObservationIds: [],
        createdAt: "2026-01-01T00:00:00Z",
        stale: false,
      });
      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, localKv as never, mockProvider as never);

      const result = (await localSdk.trigger(
        "mem::graph-snapshot-rebuild",
        {},
      )) as { success: boolean; legacyCorpus?: boolean; error?: string };
      expect(result.success).toBe(false);
      expect(result.legacyCorpus).toBe(true);
      expect(result.error).toMatch(/force/);
      expect(result.error).not.toContain("graph/reset");
    });

    it("graph-reset is enumeration-free (does not call kv.list)", async () => {
      // Wrap the mock kv.list with a counter; assert it stays at 0
      // across a full reset cycle.
      const localKv = mockKV();
      let listCalls = 0;
      const baseList = localKv.list;
      localKv.list = async <T,>(scope: string): Promise<T[]> => {
        listCalls += 1;
        return baseList.call(localKv, scope) as Promise<T[]>;
      };
      const localSdk = mockSdk();
      registerGraphFunction(localSdk as never, localKv as never, mockProvider as never);

      const result = (await localSdk.trigger("mem::graph-reset", {})) as {
        success: boolean;
      };
      expect(result.success).toBe(true);
      expect(listCalls).toBe(0);
    });
  });
});
