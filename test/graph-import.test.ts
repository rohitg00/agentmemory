import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  bootLog: vi.fn(),
}));

import { parseGraphifyGraph, registerGraphImportFunction, type GraphifyImportResult } from "../src/functions/graph-import.js";
import { KV } from "../src/state/schema.js";
import type { GraphNode, GraphEdge, GraphSnapshot } from "../src/types.js";
import { logger } from "../src/logger.js";
import { createGraphIndexState } from "./helpers/graph-index-state.js";
import { GraphIndexError, initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { GraphIndexMigrationController } from "../src/state/graph-index-migration.js";
import { queryGraphIndex } from "../src/functions/graph-index-query.js";

// graphify's clustered graph.json is NetworkX node_link: nodes carry
// label/source_file/community/file_type, links carry
// source/target/relation/confidence. --no-cluster output stores the edge
// array under "edges" instead of "links".
const FIXTURE = {
  nodes: [
    { id: "n1", label: "extract", source_file: "extract.py", community: 0, file_type: "code" },
    { id: "n2", label: "cluster.py", source_file: "cluster.py", community: 0, file_type: "code" },
    { id: "n3", label: "retry rationale", community: 1, file_type: "rationale" },
    { id: "n4", label: "architecture overview", file_type: "document" },
  ],
  links: [
    { source: "n1", target: "n2", relation: "imports", confidence: "EXTRACTED" },
    { source: "n1", target: "n3", relation: "references", confidence: "INFERRED" },
    { source: "n2", target: "zz-missing", relation: "calls", confidence: "EXTRACTED" },
  ],
};

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    get: async <T>(scope: string, key: string): Promise<T | null> =>
      (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> =>
      Array.from(store.get(scope)?.values() ?? []) as T[],
    _store: store,
  };
}

type MockSdk = {
  registerFunction: (id: string, handler: Function) => void;
  registerTrigger: () => void;
  trigger: (input: { function_id: string; payload?: unknown }) => Promise<unknown>;
};

function mockSdk(): MockSdk {
  const fns = new Map<string, Function>();
  return {
    registerFunction: (id: string, handler: Function) => {
      fns.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (input: { function_id: string; payload?: unknown }) => {
      const fn = fns.get(input.function_id);
      if (!fn) throw new Error(`missing handler: ${input.function_id}`);
      return fn(input.payload);
    },
  };
}

const LIMIT_KEYS = ["AGENTMEMORY_GRAPH_IMPORT_MAX_NODES", "AGENTMEMORY_GRAPH_IMPORT_MAX_EDGES"];
const savedLimits: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of LIMIT_KEYS) {
    savedLimits[key] = process.env[key];
    process.env[key] = "";
  }
});

afterEach(() => {
  for (const key of LIMIT_KEYS) {
    if (savedLimits[key] === undefined) delete process.env[key];
    else process.env[key] = savedLimits[key];
  }
});

describe("parseGraphifyGraph", () => {
  it("maps nodes with file_type-aware types and provenance", () => {
    const parsed = parseGraphifyGraph(JSON.stringify(FIXTURE));
    expect(parsed.nodesRead).toBe(4);
    const byName = new Map(parsed.nodes.map((n) => [n.name, n]));
    // code symbol without extension -> function; with extension -> file
    expect(byName.get("extract")!.type).toBe("function");
    expect(byName.get("cluster.py")!.type).toBe("file");
    // rationale -> decision, document -> concept
    expect(byName.get("retry rationale")!.type).toBe("decision");
    expect(byName.get("architecture overview")!.type).toBe("concept");
    // provenance kept on every imported node
    for (const n of parsed.nodes) {
      expect(n.properties.source).toBe("graphify");
    }
    expect(byName.get("extract")!.properties.sourceFile).toBe("extract.py");
  });

  it("maps relations to memory edge types and confidence to weight", () => {
    const parsed = parseGraphifyGraph(JSON.stringify(FIXTURE));
    // the edge to a missing endpoint is skipped and counted, never guessed
    expect(parsed.edges).toHaveLength(2);
    expect(parsed.skippedEdges).toBe(1);
    const types = parsed.edges.map((e) => e.type).sort();
    expect(types).toEqual(["imports", "related_to"]);
    const weights = parsed.edges.map((e) => e.weight).sort((a, b) => a - b);
    expect(weights).toEqual([0.6, 0.9]);
  });

  it("maps AMBIGUOUS confidence and unknown file_type defaults", () => {
    const fixture = {
      nodes: [
        { id: "a", label: "mystery" },
        { id: "b", label: "helper.rs", file_type: "wat" },
      ],
      links: [{ source: "a", target: "b", relation: "calls", confidence: "AMBIGUOUS" }],
    };
    const parsed = parseGraphifyGraph(JSON.stringify(fixture));
    const byName = new Map(parsed.nodes.map((n) => [n.name, n]));
    // no/unknown file_type: extension-looking labels are files, rest concepts
    expect(byName.get("mystery")!.type).toBe("concept");
    expect(byName.get("helper.rs")!.type).toBe("file");
    expect(parsed.edges[0].weight).toBe(0.3);
  });

  it("accepts the --no-cluster shape where edges live under `edges`", () => {
    const noCluster = { nodes: FIXTURE.nodes, edges: FIXTURE.links };
    const parsed = parseGraphifyGraph(JSON.stringify(noCluster));
    expect(parsed.edges).toHaveLength(2);
    expect(parsed.edgesRead).toBe(3);
  });

  it("reports truncation loudly instead of silently capping", () => {
    const big = {
      nodes: Array.from({ length: 5010 }, (_, i) => ({ id: `n${i}`, label: `sym${i}` })),
      links: [],
    };
    const parsed = parseGraphifyGraph(JSON.stringify(big));
    expect(parsed.nodes).toHaveLength(5000);
    expect(parsed.droppedNodes).toBe(10);
    expect(parsed.droppedEdges).toBe(0);
  });

  it("counts edges lost to the caps apart from dangling edges", () => {
    const fixture = {
      nodes: [{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }],
      links: [
        { source: "a", target: "b" },
        { source: "a", target: "c" },
        { source: "a", target: "ghost" },
        { source: "b", target: "a" },
      ],
    };
    const parsed = parseGraphifyGraph(JSON.stringify(fixture), { maxNodes: 2, maxEdges: 3 });
    expect(parsed.nodes.map((n) => n.name)).toEqual(["a", "b"]);
    expect(parsed.edges).toHaveLength(1);
    expect(parsed.droppedNodes).toBe(1);
    expect(parsed.droppedEdges).toBe(2);
    expect(parsed.skippedEdges).toBe(1);
  });
});

describe("mem::graph::import-graphify limits, paths and index visibility", () => {
  let tmp: string;
  const saved: Record<string, string | undefined> = {};
  const envKeys = ["AGENTMEMORY_IMPORT_ROOT", "HOME", "USERPROFILE"];

  beforeEach(() => {
    for (const key of envKeys) saved[key] = process.env[key];
    tmp = mkdtempSync(join(tmpdir(), "am-graphify-"));
    process.env.AGENTMEMORY_IMPORT_ROOT = tmp;
    mkdirSync(join(tmp, "graphify-out"), { recursive: true });
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify(FIXTURE));
    vi.mocked(logger.warn).mockClear();
  });

  afterEach(() => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  async function runImport(kv: unknown, payload: Record<string, unknown>): Promise<GraphifyImportResult> {
    const sdk = mockSdk();
    registerGraphImportFunction(sdk as never, kv as never);
    return (await sdk.trigger({
      function_id: "mem::graph::import-graphify",
      payload,
    })) as GraphifyImportResult;
  }

  it("explains an interrupted index journal without authorizing a scan or duplicating records", async () => {
    const { kv, store, intercept, calls } = createGraphIndexState();
    const original = new GraphIndexMigrationController(kv);
    await original.start({ allowLegacyScan: true });
    await original.waitForIdle();
    expect(await original.status()).toMatchObject({ ready: true, sealed: true });
    calls.length = 0;
    const interrupt = async (id: string, { scope }: { scope: string }) => {
      const snapshot = store.get(KV.graphSnapshot)?.get("current") as GraphSnapshot | undefined;
      if (snapshot?.pendingMutation && id === "state::get" && scope.startsWith(KV.graphRetrievalData)) {
        throw new GraphIndexError("Missing graph posting head");
      }
    };
    intercept(interrupt);
    const result = await runImport(kv, { cwd: tmp });
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("Missing graph posting head"),
      graphIndex: { ready: false, state: "paused", action: expect.stringContaining("graph-index resume") },
    });
    expect(result.error).toContain("graph-index status");
    expect(store.get(KV.graphSnapshot)?.get("current")).toHaveProperty("pendingMutation");
    expect(calls.some(call => call.id.startsWith("state::list"))).toBe(false);

    const restarted = createGraphIndexState(store);
    const controller = new GraphIndexMigrationController(restarted.kv);
    restarted.intercept(async (id, { scope }) => {
      if (id === "state::get" && scope === KV.graphSnapshot) throw new Error("storage offline");
    });
    await controller.start({ resume: true });
    await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({
      ready: false, state: "paused", action: expect.stringContaining("graph-index resume"),
    });

    restarted.intercept(interrupt);
    await controller.start({ resume: true });
    await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({
      ready: false, state: "paused", action: expect.stringContaining("graph-index migrate --allow-legacy-scan"),
    });
    expect(restarted.calls.some(call => call.id.startsWith("state::list"))).toBe(false);

    const rebooted = new GraphIndexMigrationController(restarted.kv);
    await rebooted.resumeOnBoot();
    await rebooted.waitForIdle();
    expect((await rebooted.status()).action).toContain("graph-index migrate --allow-legacy-scan");
    await expect(controller.start({ resume: true })).rejects.toThrow("requires a new build");
    await expect(controller.start()).rejects.toThrow("allowLegacyScan");
    restarted.intercept();
    await controller.start({ allowLegacyScan: true });
    await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: true, nodes: 4, edges: 2 });
    expect(await runImport(restarted.kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0, newEdges: 0 });
    expect(store.get(KV.graphSnapshot)?.get("current")).not.toHaveProperty("pendingMutation");
  });

  it("imports and replays the default Graphify limits in bounded journals", async () => {
    const graph = {
      nodes: Array.from({ length: 5000 }, (_, id) => ({ id, label: id + ".ts", file_type: "code" })),
      links: Array.from({ length: 20000 }, (_, i) => ({
        source: i % 5000, target: (i + 1 + Math.floor(i / 5000)) % 5000, relation: "imports",
      })),
    };
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify(graph));
    const kv = mockKV();
    const sizes: number[] = [];
    const set = kv.set;
    kv.set = async (scope, key, value) => {
      if (scope === KV.graphSnapshot && (value as { pendingMutation?: unknown }).pendingMutation) {
        sizes.push(Buffer.byteLength(JSON.stringify(value)));
      }
      return set(scope, key, value);
    };
    const first = await runImport(kv, { cwd: tmp });
    expect(first, first.error).toMatchObject({ success: true, newNodes: 5000, newEdges: 20000, truncated: false });
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0, newEdges: 0 });
    expect(await kv.list(KV.graphNodes)).toHaveLength(5000);
    expect(await kv.list(KV.graphEdges)).toHaveLength(20000);
    expect(new Set(await kv.list(KV.graphNodeDegree))).toEqual(new Set([8]));
  }, 30_000);

  it("retries a partially committed import without dangling endpoints or duplicate counts", async () => {
    const input = {
      nodes: Array.from({ length: 4200 }, (_, id) => ({ id, label: id + ".ts", file_type: "code" })),
      links: [{ source: 0, target: 4199, relation: "imports" }],
    };
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify(input));
    const kv = mockKV();
    const set = kv.set;
    let journals = 0;
    kv.set = async (scope, key, value) => {
      if (scope === KV.graphSnapshot && (value as { pendingMutation?: unknown }).pendingMutation && ++journals === 2) {
        throw new Error("second journal unavailable");
      }
      return set(scope, key, value);
    };
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: false });
    const before = await kv.list(KV.graphNodes);
    expect(before.length).toBeGreaterThan(0);
    const resumed = await runImport(kv, { cwd: tmp });
    expect(resumed).toMatchObject({ success: true, newNodes: 4200 - before.length, newEdges: 1 });
    const [edge] = await kv.list<GraphEdge>(KV.graphEdges);
    expect(await kv.get(KV.graphNodes, edge.sourceNodeId)).toMatchObject({ name: "0.ts" });
    expect(await kv.get(KV.graphNodes, edge.targetNodeId)).toMatchObject({ name: "4199.ts" });
    expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({ stats: { totalNodes: 4200, totalEdges: 1 } });
  }, 15_000);

  function numberedNodes(length: number) {
    return Array.from({ length }, (_, id) => ({ id, label: id + ".ts", file_type: "code" }));
  }

  async function pauseAfterCommit(kv: ReturnType<typeof mockKV>) {
    const start = Date.now();
    const time = vi.spyOn(Date, "now").mockReturnValue(start);
    const set = kv.set;
    kv.set = async (scope, key, value) => {
      const out = await set(scope, key, value);
      if (scope === KV.graphSnapshot && (value as { dirty?: boolean }).dirty === false) {
        time.mockReturnValue(start + 180_000);
      }
      return out;
    };
    try {
      return await runImport(kv, { cwd: tmp });
    } finally {
      time.mockRestore();
      kv.set = set;
    }
  }

  it("reports only committed work at the time limit and completes on replay", async () => {
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({
      nodes: numberedNodes(1100),
      links: [{ source: 0, target: 1099, relation: "imports" }],
    }));
    const kv = mockKV();
    const first = await pauseAfterCommit(kv);
    const done = (await kv.list(KV.graphNodes)).length;
    expect(done).toBeGreaterThan(0);
    expect(done).toBeLessThan(1100);
    expect(first).toMatchObject({
      success: false, paused: true, error: expect.stringContaining("same file"),
      nodesRead: 1100, nodesImported: done, newNodes: done, edgesImported: 0, newEdges: 0,
    });
    expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({ dirty: false, stats: { totalNodes: done } });
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({
      success: true, nodesImported: 1100, edgesImported: 1, newNodes: 1100 - done, newEdges: 1,
    });
    expect(await kv.list(KV.graphNodes)).toHaveLength(1100);
    expect(await kv.list(KV.graphEdges)).toHaveLength(1);
  });

  it.each(["nodes", "links"] as const)("checkpoints slow %s within a single journal", async kind => {
    const nodes = numberedNodes(513);
    const links = nodes.slice(1).map(({ id }) => ({ source: 0, target: id, relation: "imports" }));
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({ nodes, links }));
    const kv = mockKV();
    const get = kv.get;
    const start = Date.now();
    let elapsed = 0;
    const time = vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);
    kv.get = async <T>(scope: string, key: string) => {
      if (scope === (kind === "nodes" ? KV.graphNameIndex : KV.graphEdgeKey)) elapsed += 400;
      return get<T>(scope, key);
    };
    let first: GraphifyImportResult;
    try {
      first = await runImport(kv, { cwd: tmp });
    } finally {
      time.mockRestore();
      kv.get = get;
    }
    expect(elapsed).toBe(90_000);
    expect(first).toMatchObject({ paused: true, success: false });
    expect(first.nodesImported).toBe(kind === "nodes" ? 225 : nodes.length);
    expect(first.edgesImported).toBe(kind === "nodes" ? 0 : 225);
    expect(await kv.list(KV.graphNodes)).toHaveLength(first.nodesImported!);
    expect(await kv.list(KV.graphEdges)).toHaveLength(first.edgesImported!);
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({
      success: true, newNodes: nodes.length - first.nodesImported!, newEdges: links.length - first.edgesImported!,
    });
    expect(await kv.list(KV.graphNodes)).toHaveLength(nodes.length);
    expect(await kv.list(KV.graphEdges)).toHaveLength(links.length);
    expect(await kv.list(KV.graphControl)).toEqual([]);
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0, newEdges: 0 });
  });

  it("advances on every retry even when rereading the committed prefix would exhaust the budget", async () => {
    const nodes = numberedNodes(1100);
    const links = Array.from({ length: 1040 }, (_, i) => ({ source: i, target: 1099, relation: "imports" }));
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({ nodes, links }));
    const kv = mockKV();
    const get = kv.get;
    let elapsed = Date.now();
    const time = vi.spyOn(Date, "now").mockImplementation(() => elapsed);
    kv.get = async <T>(scope: string, key: string) => {
      if (scope === KV.graphNameIndex || scope === KV.graphEdgeKey) elapsed += 200;
      return get<T>(scope, key);
    };
    let total = 0;
    try {
      // More than 630 seconds of lookups need eight 90-second requests.
      for (let attempt = 0; attempt < 8; attempt++) {
        const start = elapsed;
        const result = await runImport(kv, { cwd: tmp });
        expect(elapsed - start).toBeLessThanOrEqual(90_000);
        const processed = result.nodesImported! + result.edgesImported!;
        expect(processed).toBeGreaterThan(total);
        total = processed;
        if (result.success) break;
        expect(result.paused).toBe(true);
      }
    } finally {
      time.mockRestore();
      kv.get = get;
    }
    expect(total).toBe(nodes.length + links.length);
    const saved = await kv.list<GraphNode>(KV.graphNodes);
    const ids = new Map(saved.map(n => [n.id, n.name]));
    const edges = await kv.list<GraphEdge>(KV.graphEdges);
    expect(edges.map(e => [ids.get(e.sourceNodeId), ids.get(e.targetNodeId)])).toEqual(links.map(l => [l.source + ".ts", "1099.ts"]));
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0, newEdges: 0 });
    expect(await kv.list(KV.graphControl)).toEqual([]);
  }, 15000);

  it.each(["file", "limits", "generation", "snapshot", "offset"])("discards a stale resume point after changing the %s", async change => {
    const nodes = numberedNodes(540);
    const path = join(tmp, "graphify-out", "graph.json");
    writeFileSync(path, JSON.stringify({ nodes, links: [] }));
    const kv = mockKV();
    expect(await pauseAfterCommit(kv)).toMatchObject({ success: false, paused: true, nodesImported: 512 });
    const previous = process.env.AGENTMEMORY_GRAPH_IMPORT_MAX_NODES;
    try {
      if (change === "file") {
        nodes[0].label = "changed.ts";
        writeFileSync(path, JSON.stringify({ nodes, links: [] }));
      }
      if (change === "limits") process.env.AGENTMEMORY_GRAPH_IMPORT_MAX_NODES = "535";
      if (change === "generation") await kv.set(KV.graphControl, "generation", "5cfec058-135c-4674-aedb-5a403c875aaf");
      if (change === "snapshot") {
        const before = await kv.get<object>(KV.graphSnapshot, "current");
        await kv.set(KV.graphSnapshot, "current", { ...before, updatedAt: "2030-01-01T00:00:00.000Z" });
      }
      if (change === "offset") {
        const progress = kv._store.get(KV.graphControl)!;
        const [key, row] = [...progress.entries()][0];
        await kv.set(KV.graphControl, key, { ...row as object, offset: 539 });
      }
      const get = vi.spyOn(kv, "get");
      const done = await runImport(kv, { cwd: tmp });
      expect(done.success).toBe(true);
      expect(get.mock.calls.some(([scope,key]) => scope.startsWith(KV.graphNameIndex) && key.endsWith("|" + nodes[0].label))).toBe(true);
      if (change === "generation") expect(done.newNodes).toBe(540);
      if (change === "file") expect(done.newNodes).toBe(29);
      if (change === "limits") expect(done.nodesImported).toBe(535);
    } finally {
      if (previous === undefined) delete process.env.AGENTMEMORY_GRAPH_IMPORT_MAX_NODES;
      else process.env.AGENTMEMORY_GRAPH_IMPORT_MAX_NODES = previous;
    }
  });

  it("commits link prefixes within the response window when restoring distinct endpoints is slow", async () => {
    const nodes = numberedNodes(1024);
    const links = Array.from({ length: 512 }, (_, i) => ({ source: i, target: i + 512, relation: "imports" }));
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({ nodes, links }));
    const kv = mockKV();
    for (const nodesImported of [512, 1024]) {
      expect(await pauseAfterCommit(kv)).toMatchObject({ paused: true, nodesImported, edgesImported: 0 });
    }
    const get = kv.get;
    let elapsed = Date.now();
    const time = vi.spyOn(Date, "now").mockImplementation(() => elapsed);
    kv.get = async <T>(scope: string, key: string) => {
      if (scope === KV.graphNameIndex || scope === KV.graphNodes || scope === KV.graphEdgeKey) elapsed += 200;
      return get<T>(scope, key);
    };
    let committed = 0;
    try {
      for (let attempt = 0; attempt < 10; attempt++) {
        const start = elapsed;
        const result = await runImport(kv, { cwd: tmp });
        expect(elapsed - start).toBeLessThan(180_000);
        expect(result.edgesImported).toBeGreaterThan(committed);
        expect(result.newEdges).toBe(result.edgesImported! - committed);
        committed = result.edgesImported!;
        if (result.success) break;
        expect(result.paused).toBe(true);
        expect(await kv.list(KV.graphEdges)).toHaveLength(committed);
      }
    } finally {
      time.mockRestore();
      kv.get = get;
    }
    expect(committed).toBe(links.length);
    expect(await kv.list(KV.graphControl)).toEqual([]);
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0, newEdges: 0 });
  }, 15000);

  it("leaves a valid checkpoint if the deadline passes during endpoint lookup", async () => {
    const nodes = numberedNodes(512);
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({
      nodes, links: [{ source: 0, target: 511, relation: "imports" }],
    }));
    const kv = mockKV();
    expect(await pauseAfterCommit(kv)).toMatchObject({ paused: true, nodesImported: 512 });
    const get = kv.get;
    const start = Date.now();
    const time = vi.spyOn(Date, "now").mockReturnValue(start);
    let lookups = 0;
    kv.get = async <T>(scope: string, key: string) => {
      if (scope === KV.graphNameIndex || scope === KV.graphNodes) {
        lookups++;
        time.mockReturnValue(start + 90_000);
      }
      return get<T>(scope, key);
    };
    try {
      expect(await runImport(kv, { cwd: tmp })).toMatchObject({ paused: true, nodesImported: 512, edgesImported: 0 });
      expect(lookups).toBe(1);
    } finally {
      time.mockRestore();
      kv.get = get;
    }
    expect(await kv.list(KV.graphEdges)).toEqual([]);
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0, newEdges: 1 });
  });

  it.each([1, 3])("keeps live snapshot counts when replacing a stale owner among %i nodes", async count => {
    const { kv } = createGraphIndexState();
    await initializeGraphIndex(kv, { status: "ready" });
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({
      nodes: numberedNodes(count), links: [],
    }));
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: count });
    const old = await kv.get<string>(KV.graphNameIndex, "file|0.ts");
    expect(old).toBeTruthy();
    await kv.update(KV.graphNodes, old!, [{ type: "set", path: "stale", value: true }]);

    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 1 });
    const replacement = await kv.get<string>(KV.graphNameIndex, "file|0.ts");
    expect(replacement).toBeTruthy();
    expect(replacement).not.toBe(old);
    expect(await kv.get(KV.graphNodes, old!)).toMatchObject({ stale: true });
    const snapshot = await kv.get<GraphSnapshot>(KV.graphSnapshot, "current");
    expect(snapshot?.stats).toMatchObject({ totalNodes: count, nodesByType: { file: count } });
    expect(snapshot?.topNodes.map(n => n.id)).not.toContain(old);
    expect(snapshot?.topDegrees).not.toHaveProperty(old!);
    const visible = (await queryGraphIndex(kv, { limit: 500 })).nodes.map(n => n.id);
    expect(visible).toHaveLength(count);
    expect(visible).toContain(replacement);
    expect(visible).not.toContain(old);
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0 });
  });

  it("keeps sampleIncomplete when replacing a stale owner under incomplete index coverage", async () => {
    const { kv } = createGraphIndexState();
    await initializeGraphIndex(kv, { status: "ready" });
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({
      nodes: numberedNodes(2), links: [],
    }));
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 2 });
    const old = await kv.get<string>(KV.graphNameIndex, "file|0.ts");
    await kv.update(KV.graphNodes, old!, [{ type: "set", path: "stale", value: true }]);
    const control = (await kv.get<Record<string, unknown>>(KV.graphRetrievalControl, "current"))!;
    await kv.set(KV.graphRetrievalControl, "current", { ...control, incompleteRecords: 1, snapshotStale: true });

    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 1 });
    const snapshot = await kv.get<GraphSnapshot>(KV.graphSnapshot, "current");
    expect(snapshot?.sampleIncomplete).toBe(true);
    expect(snapshot?.topNodes.map(n => n.id)).not.toContain(old);
  });

  it("commits an oversized prefix instead of stalling when the deadline expires mid-chunk", async () => {
    const pad = "x".repeat(3800);
    const nodes = Array.from({ length: 512 }, (_, i) => ({
      id: i,
      label: `file-${i}-${pad}.ts`,
      file_type: "file",
      source_file: `src/${i}/${pad}.ts`,
    }));
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({ nodes, links: [] }));
    const kv = mockKV();
    const get = kv.get;
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    let lookupsInCall = 0;
    kv.get = async <T>(scope: string, key: string) => {
      if (scope === KV.graphNameIndex && ++lookupsInCall === 450) {
        now += 90_000;
      }
      return get<T>(scope, key);
    };
    let imported = 0;
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        lookupsInCall = 0;
        const result = await runImport(kv, { cwd: tmp });
        expect(result.nodesImported!).toBeGreaterThan(imported);
        imported = result.nodesImported!;
        if (result.success) break;
        expect(result.paused).toBe(true);
      }
    } finally {
      clock.mockRestore();
      kv.get = get;
    }
    expect(imported).toBe(nodes.length);
    expect(await kv.list(KV.graphNodes)).toHaveLength(nodes.length);
    expect(await kv.list(KV.graphControl)).toEqual([]);
  }, 15_000);

  it("drops retired edge counts when a new delta follows a direct update", async () => {
    const { kv } = createGraphIndexState();
    await initializeGraphIndex(kv, { status: "ready" });
    const file = join(tmp, "graphify-out", "graph.json");
    writeFileSync(file, JSON.stringify({
      nodes: numberedNodes(2), links: [{ source: 0, target: 1, relation: "imports" }],
    }));
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newEdges: 1 });
    const before = await kv.get<GraphSnapshot>(KV.graphSnapshot, "current");
    const [edge] = before!.topEdges;
    await kv.update(KV.graphEdges, edge.id, [{ type: "set", path: "stale", value: true }]);

    writeFileSync(file, JSON.stringify({ nodes: numberedNodes(3), links: [] }));
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 1 });
    expect(await kv.get(KV.graphSnapshot, "current")).toMatchObject({
      stats: { totalNodes: 3, totalEdges: 0, nodesByType: { file: 3 } },
      topEdges: [], sampleIncomplete: true,
    });
    expect(await queryGraphIndex(kv, { limit: 500 })).toMatchObject({ edges: [] });
  });

  it.each(["stale", "superseded"])("keeps a %s edge for history and imports a live replacement", async reason => {
    const { kv } = createGraphIndexState();
    await initializeGraphIndex(kv, { status: "ready" });
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({
      nodes: numberedNodes(2), links: [{ source: 0, target: 1, relation: "imports" }],
    }));
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newEdges: 1 });
    const [old] = (await queryGraphIndex(kv, { limit: 500 })).edges;
    const path = reason === "stale" ? "stale" : "isLatest";
    await kv.update(KV.graphEdges, old.id, [{ type: "set", path, value: reason === "stale" }]);

    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newEdges: 1 });
    expect(await kv.get(KV.graphEdges, old.id)).toMatchObject({ [path]: reason === "stale" });
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newEdges: 0 });
    const { edges } = await queryGraphIndex(kv, { limit: 500 });
    expect(edges).toHaveLength(1);
    expect(edges[0].id).not.toBe(old.id);
    const snap = await kv.get<GraphSnapshot>(KV.graphSnapshot, "current");
    expect(snap?.stats).toMatchObject({ totalEdges: 1, edgesByType: { imports: 1 } });
  });

  it.each([
    { relation: "imports", reverse: true, added: 1 },
    { relation: "related_to", reverse: true, added: 0 },
    { relation: "related_to", reverse: false, added: 1 },
  ])("checks the $relation owner with a reverse link present: $reverse", async ({ relation, reverse, added }) => {
    const { kv } = createGraphIndexState();
    await initializeGraphIndex(kv, { status: "ready" });
    const file = join(tmp, "graphify-out", "graph.json");
    const nodes = numberedNodes(3);
    const links = [{ source: 1, target: 2, relation }];
    if (reverse) links.push({ source: 0, target: 1, relation });
    writeFileSync(file, JSON.stringify({ nodes, links }));
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newEdges: links.length });
    const [a, b, c] = await Promise.all([0, 1, 2].map(i => kv.get<string>(KV.graphNameIndex, "file|" + i + ".ts")));
    const unrelated = await kv.get<string>(KV.graphEdgeKey, [b, c, relation].join("|"));
    expect(unrelated).toBeTruthy();
    await kv.set(KV.graphEdgeKey, [b, a, relation].join("|"), unrelated);

    writeFileSync(file, JSON.stringify({ nodes, links: [{ source: 1, target: 0, relation }] }));
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newEdges: added });
    expect((await queryGraphIndex(kv, { limit: 500 })).edges).toHaveLength(links.length + added);
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newEdges: 0 });
  });

  it.each(["stale", "wrong name", "wrong ID"])("replaces a %s index owner before resuming at a link", async damage => {
    const nodes = numberedNodes(512);
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({
      nodes, links: [{ source: 0, target: 511, relation: "imports" }],
    }));
    const kv = mockKV();
    const key = "file|0.ts";
    const historical = {
      id: damage === "wrong ID" ? "another" : "past",
      name: damage === "wrong name" ? "other.ts" : "0.ts",
      type: "file", stale: damage === "stale", properties: { source: "graphify" },
      aliases: [], sourceObservationIds: [], createdAt: "2025-01-01",
    };
    await kv.set(KV.graphNameIndex, key, "past");
    await kv.set(KV.graphNodes, "past", historical);

    expect(await pauseAfterCommit(kv)).toMatchObject({ paused: true, newNodes: 512 });
    const owner = await kv.get<string>(KV.graphNameIndex, key);
    expect(owner).toBeTruthy();
    expect(owner).not.toBe("past");
    expect(await kv.get(KV.graphNodes, "past")).toEqual(historical);
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0, newEdges: 1 });
    expect(await kv.list(KV.graphEdges)).toMatchObject([{ sourceNodeId: owner }]);
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0, newEdges: 0 });
  });

  it("does not link to a missing owner and drops the checkpoint for a clean retry", async () => {
    const nodes = numberedNodes(512);
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({
      nodes, links: [{ source: 0, target: 511, relation: "imports" }],
    }));
    const kv = mockKV();
    expect(await pauseAfterCommit(kv)).toMatchObject({ success: false, paused: true, nodesImported: 512 });
    const key = "file|0.ts";
    const id = await kv.get<string>(KV.graphNameIndex, key);
    expect(id).toBeTruthy();
    await kv.delete(KV.graphNameIndex, key);
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: false, error: expect.stringContaining("endpoint") });
    expect(await kv.list(KV.graphEdges)).toEqual([]);
    expect(await kv.list(KV.graphControl)).toEqual([]);
    await kv.set(KV.graphNameIndex, key, id);
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0, newEdges: 1 });
  });

  it("returns a committed checkpoint before slow indexed writes exhaust the HTTP deadline", async () => {
    const nodes = numberedNodes(240);
    const links = nodes.slice(1).map(({ id }) => ({ source: 0, target: id, relation: "imports" }));
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({ nodes, links }));
    const { kv, store } = createGraphIndexState();
    await initializeGraphIndex(kv, { status: "ready" });
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    let committed = 0;
    try {
      for (let request = 0; request < 5; request++) {
        const state = createGraphIndexState(store);
        state.intercept(async (id, { scope }) => {
          if (id === "state::set" && (scope === KV.graphNodes || scope === KV.graphEdges)) now += 500;
        });
        const start = now;
        const result = await runImport(state.kv, { cwd: tmp });
        expect(now - start).toBeLessThan(180_000);
        expect(result.nodesImported! + result.edgesImported!).toBeGreaterThan(committed);
        committed += result.newNodes! + result.newEdges!;
        expect(result.nodesImported! + result.edgesImported!).toBe(committed);
        if (result.success) break;
        expect(result).toMatchObject({ paused: true, graphIndex: { ready: true } });
        expect(await state.kv.get(KV.graphSnapshot, "current")).toMatchObject({ dirty: false });
      }
    } finally {
      clock.mockRestore();
    }
    expect(committed).toBe(nodes.length + links.length);
    expect(await kv.list(KV.graphControl)).toEqual([]);
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0, newEdges: 0 });
  }, 20_000);

  it.each([1, 512])("resumes a read-only pass at %i after reopening unless the revision changed", async offset => {
    const nodes = numberedNodes(540);
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify({ nodes, links: [] }));
    const { kv, store } = createGraphIndexState();
    await initializeGraphIndex(kv, { status: "ready" });
    expect(await runImport(kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: nodes.length });
    const pause = async () => {
      const state = createGraphIndexState(store);
      const start = Date.now();
      const time = vi.spyOn(Date, "now").mockReturnValue(start);
      let lookups = 0;
      state.intercept(async (id, arg) => {
        if (id === "state::get" && arg.scope === KV.graphNameIndex && ++lookups === offset) {
          time.mockReturnValue(start + 90_000);
        }
      });
      try {
        expect(await runImport(state.kv, { cwd: tmp })).toMatchObject({ paused: true, nodesImported: offset, newNodes: 0 });
        expect(lookups).toBe(offset);
      } finally {
        time.mockRestore();
      }
      const checkpoints = await kv.list(KV.graphControl);
      expect(checkpoints).toHaveLength(1);
      expect(JSON.stringify(checkpoints).length).toBeLessThan(200);
    };
    await pause();
    const resumed = createGraphIndexState(store);
    expect(await runImport(resumed.kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0 });
    const reads = (calls: typeof resumed.calls) => calls.filter(c => c.scope === KV.graphNameIndex && c.id === "state::get");
    expect(reads(resumed.calls)).toHaveLength(nodes.length - offset);
    await pause();
    const control = (await kv.get<{ revision: number }>(KV.graphRetrievalControl, "current"))!;
    await kv.set(KV.graphRetrievalControl, "current", { ...control, revision: control.revision + 1 });
    const changed = createGraphIndexState(store);
    expect(await runImport(changed.kv, { cwd: tmp })).toMatchObject({ success: true, newNodes: 0 });
    expect(reads(changed.calls)).toHaveLength(540);
  }, 15000);

  it("reports truncation with limits, dropped counts and a logged warning", async () => {
    process.env.AGENTMEMORY_GRAPH_IMPORT_MAX_NODES = "2";
    process.env.AGENTMEMORY_GRAPH_IMPORT_MAX_EDGES = "100";
    const result = await runImport(mockKV(), { cwd: tmp });
    expect(result.success).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.limits).toEqual({ nodes: 2, edges: 100 });
    expect(result.nodesRead).toBe(4);
    expect(result.nodesImported).toBe(2);
    expect(result.droppedNodes).toBe(2);
    expect(result.droppedEdges).toBe(1);
    expect((result.warnings ?? []).join(" ")).toContain("AGENTMEMORY_GRAPH_IMPORT_MAX_NODES");
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith("graphify import truncated", expect.objectContaining({ droppedNodes: 2 }));
  });

  it("reports no truncation under the default limits", async () => {
    const result = await runImport(mockKV(), { cwd: tmp });
    expect(result.truncated).toBe(false);
    expect(result.limits).toEqual({ nodes: 5000, edges: 20000 });
    expect(result.droppedNodes).toBe(0);
    expect(result.droppedEdges).toBe(0);
  });

  it("expands a leading ~ in AGENTMEMORY_IMPORT_ROOT and in cwd", async () => {
    process.env.HOME = tmp;
    process.env.USERPROFILE = tmp;
    process.env.AGENTMEMORY_IMPORT_ROOT = "~";
    const result = await runImport(mockKV(), { cwd: "~" });
    expect(result.success).toBe(true);
    expect(result.path).toBe(join(tmp, "graphify-out", "graph.json"));
    expect(result.nodesImported).toBe(4);
  });

  it("keeps root confinement when ~ points outside the allowed roots", async () => {
    const home = mkdtempSync(join(tmpdir(), "am-graphify-home-"));
    try {
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      process.env.AGENTMEMORY_IMPORT_ROOT = tmp;
      const result = await runImport(mockKV(), { path: "~/graph.json" });
      expect(result.success).toBe(false);
      expect(result.error).toContain("outside the allowed roots");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("makes imported nodes visible to the indexed graph query the viewer uses", async () => {
    const { kv } = createGraphIndexState();
    await initializeGraphIndex(kv, { status: "ready" });
    const result = await runImport(kv, { cwd: tmp });
    expect(result.success).toBe(true);
    expect(result.graphIndex).toMatchObject({ state: "ready", ready: true });
    expect(result.warnings).toBeUndefined();
    const query = await queryGraphIndex(kv, { limit: 500 });
    expect(query.nodes.map((n) => n.name).sort()).toEqual(["architecture overview", "cluster.py", "extract", "retry rationale"]);
    expect(query.edges).toHaveLength(2);
  });

  it("warns when the store has no graph index, since the viewer cannot show the import", async () => {
    const { kv } = createGraphIndexState();
    const result = await runImport(kv, { cwd: tmp });
    expect(result.success).toBe(true);
    expect(result.newNodes).toBe(4);
    expect(result.graphIndex).toMatchObject({ state: "needs-migration", ready: false });
    expect((result.warnings ?? []).join(" ")).toContain("graph-index migrate");
    expect((await queryGraphIndex(kv, { limit: 500 })).nodes).toHaveLength(0);
  });

  it("reports merged counts when a re-import finds every node already present", async () => {
    const kv = mockKV();
    await runImport(kv, { cwd: tmp });
    const second = await runImport(kv, { cwd: tmp });
    expect(second.newNodes).toBe(0);
    expect(second.mergedNodes).toBe(4);
    expect(second.mergedEdges).toBe(2);
  });
});

describe("mem::graph::import-graphify", () => {
  let tmp: string;
  let kv: ReturnType<typeof mockKV>;
  let sdk: ReturnType<typeof mockSdk>;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "am-graphify-"));
    process.env.AGENTMEMORY_IMPORT_ROOT = tmp;
    mkdirSync(join(tmp, "graphify-out"), { recursive: true });
    writeFileSync(join(tmp, "graphify-out", "graph.json"), JSON.stringify(FIXTURE));
    kv = mockKV();
    sdk = mockSdk();
    registerGraphImportFunction(sdk as never, kv as never);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("imports nodes and edges into the memory graph", async () => {
    const result = (await (sdk as any).trigger({
      function_id: "mem::graph::import-graphify",
      payload: { cwd: tmp },
    })) as { success: boolean; newNodes: number; newEdges: number; skippedEdges: number };

    expect(result.success).toBe(true);
    expect(result.newNodes).toBe(4);
    expect(result.newEdges).toBe(2);
    expect(result.skippedEdges).toBe(1);

    const nodes = await kv.list<GraphNode>(KV.graphNodes);
    const edges = await kv.list<GraphEdge>(KV.graphEdges);
    expect(nodes).toHaveLength(4);
    expect(edges).toHaveLength(2);
  });

  it("re-import is idempotent: second run merges instead of duplicating", async () => {
    await (sdk as any).trigger({ function_id: "mem::graph::import-graphify", payload: { cwd: tmp } });
    const second = (await (sdk as any).trigger({
      function_id: "mem::graph::import-graphify",
      payload: { cwd: tmp },
    })) as { success: boolean; newNodes: number; newEdges: number };

    expect(second.success).toBe(true);
    // Everything resolves through the (type, name) index and merges.
    expect(second.newNodes).toBe(0);
    expect(second.newEdges).toBe(0);
    expect(await kv.list(KV.graphNodes)).toHaveLength(4);
    expect(await kv.list(KV.graphEdges)).toHaveLength(2);

    // A merge-only run mutates cached snapshot entries even with zero new
    // counts; the persisted snapshot must still reflect current graph data.
    const snap = await kv.get<{
      stats: { totalNodes: number; totalEdges: number };
      topNodes: unknown[];
    }>("mem:graph:snapshot", "current");
    expect(snap).not.toBeNull();
    expect(snap!.stats.totalNodes).toBe(4);
    expect(snap!.stats.totalEdges).toBe(2);
    expect(snap!.topNodes.length).toBeGreaterThan(0);
  });

  it("fails cleanly with a pointer when graph.json is absent", async () => {
    const result = (await (sdk as any).trigger({
      function_id: "mem::graph::import-graphify",
      payload: { cwd: join(tmp, "nowhere") },
    })) as { success: boolean; error: string };
    expect(result.success).toBe(false);
    expect(result.error).toContain("Run graphify first");
  });

  it("accepts an explicit path", async () => {
    const alt = join(tmp, "custom.json");
    writeFileSync(alt, JSON.stringify(FIXTURE));
    const result = (await (sdk as any).trigger({
      function_id: "mem::graph::import-graphify",
      payload: { path: alt },
    })) as { success: boolean; nodesImported: number };
    expect(result.success).toBe(true);
    expect(result.nodesImported).toBe(4);
  });

  it("rejects malformed JSON without writing anything", async () => {
    writeFileSync(join(tmp, "graphify-out", "graph.json"), "{not json");
    const result = (await (sdk as any).trigger({
      function_id: "mem::graph::import-graphify",
      payload: { cwd: tmp },
    })) as { success: boolean };
    expect(result.success).toBe(false);
    expect(await kv.list(KV.graphNodes)).toHaveLength(0);
  });
});
