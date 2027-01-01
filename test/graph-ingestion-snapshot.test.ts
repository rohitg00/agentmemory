import { persistGraphRecords } from "../src/state/graph-ingestion.js";
import { expandSources, storeSources, digest } from "../src/state/graph-provenance.js";
import { collectGraphRows, projectGraph } from "../src/state/graph-project.js";
import { initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createImporter } from "../src/functions/export-import.js";
import { registerSnapshotFunction } from "../src/functions/snapshot.js";
import { persistGraphDelta, registerGraphFunction } from "../src/functions/graph.js";
import { incrementImageRef } from "../src/functions/image-refs.js";
import { readIndexedEntity } from "../src/functions/graph-index-temporal.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { registerRoutinesFunction } from "../src/functions/routines.js";
import { registerSlotsFunctions } from "../src/functions/slots.js";
import { registerVisionSearchFunctions } from "../src/functions/vision-search.js";
import { IMAGES_DIR, saveImageToDisk } from "../src/utils/image-store.js";
import { getSearchIndex, indexRecords, setEmbeddingProvider, setIndexPersistence, setVectorIndex } from "../src/functions/search.js";
import { SAFE_PAYLOAD_BYTES } from "../src/state/frame-guard.js";
import { StateKV } from "../src/state/kv.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { watchSemanticStore } from "../src/state/semantic-progress.js";
import { KV } from "../src/state/schema.js";
import { SearchIndex } from "../src/state/search-index.js";
import { VectorIndex } from "../src/state/vector-index.js";
import { setGraphGenerationListener } from "../src/state/graph-generation.js";
import type { CompressedObservation, GraphEdge, GraphNode, Memory } from "../src/types.js";
import { VERSION } from "../src/version.js";

// The image store lives in the home directory, which is read when it is imported.
const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "am-snapshot-home-"));
  process.env.HOME = process.env.USERPROFILE = dir;
  return dir;
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const timestamp = "2026-10-12T12:00:00.000Z";
const node = (id: string, name = id): GraphNode => ({ id, name, type: "concept", properties: {}, sourceObservationIds: [], createdAt: timestamp });
const edge = (id: string, sourceNodeId: string, targetNodeId: string): GraphEdge => ({ id, sourceNodeId, targetNodeId, type: "related_to", weight: 0.8, sourceObservationIds: [], createdAt: timestamp });
const memory = (id: string, marker: string, extra: Partial<Memory> = {}): Memory => ({ id, title: marker, content: marker, type: "fact", concepts: [], files: [], sessionIds: [], strength: 5, version: 1, isLatest: true, createdAt: timestamp, updatedAt: timestamp, ...extra });
const observation = (id: string, marker: string): CompressedObservation => ({ id, sessionId: "session", timestamp, type: "discovery", title: marker, narrative: marker, concepts: [], files: [], facts: [], importance: 5 });
const dirs: string[] = [];

async function setup() {
  const dir = mkdtempSync(join(process.cwd(), ".graph-ingestion-snapshot-test-"));
  dirs.push(dir);
  const store = new Map<string, Map<string, unknown>>();
  const handlers = new Map<string, (data?: any) => Promise<any>>();
  let intercept: ((id: string, payload: any) => Promise<void>) | undefined;
  const sdk = {
    registerFunction: (id: string, fn: (data?: any) => Promise<any>) => handlers.set(id, fn),
    registerTrigger: vi.fn(),
    trigger: async ({ function_id: id, payload }: { function_id: string; payload: any }): Promise<any> => {
      if (!id.startsWith("state::")) return handlers.get(id)!(payload);
      await intercept?.(id, payload);
      const rows = store.get(payload.scope) ?? new Map<string, unknown>();
      if (id === "state::get") return structuredClone(rows.get(payload.key) ?? null);
      if (id === "state::list") return structuredClone([...rows.values()]);
      if (id === "state::list_keys") return { keys: [...rows.keys()] };
      if (id === "state::delete") { rows.delete(payload.key); return; }
      if (id === "state::set") {
        rows.set(payload.key, structuredClone(payload.value));
        store.set(payload.scope, rows);
        return structuredClone(payload.value);
      }
      throw new Error(`unexpected state call ${id}`);
    },
  };
  const kv = new StateKV(sdk as never);
  await initializeGraphIndex(kv, { status: "ready" });
  registerGraphFunction(sdk as never, kv, { name: "noop" } as never);
  registerSnapshotFunction(sdk as never, kv, dir);
  const call = (id: string, payload: any = {}) => sdk.trigger({ function_id: id, payload });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const archive = (data: unknown) => {
    git("init"); git("config", "user.email", "agentmemory@local"); git("config", "user.name", "agentmemory");
    writeFileSync(join(dir, "state.json"), JSON.stringify(data));
    git("add", "state.json"); git("commit", "-m", "Synthetic snapshot fixture");
    return git("rev-parse", "HEAD");
  };
  return { kv, sdk, call, dir, git, archive, intercept: (fn?: typeof intercept) => { intercept = fn; } };
}

beforeEach(() => {
  getSearchIndex().clear();
  setEmbeddingProvider(null);
  setVectorIndex(null);
  setIndexPersistence(null);
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  setGraphGenerationListener(null);
  setIndexPersistence(null);
  setEmbeddingProvider(null);
  setVectorIndex(null);
  getSearchIndex().clear();
});

describe("Git snapshot ingestion", () => {
  it("restores a snapshot using the full SHA-256 hash from snapshot-list", async () => {
    const r = await setup();
    r.git("init", "--object-format=sha256");
    r.git("config", "user.email", "agentmemory@local");
    r.git("config", "user.name", "agentmemory");
    const saved = memory("mem_sha256", "sha256 snapshot");
    await r.kv.set(KV.memories, saved.id, saved);

    expect(await r.call("mem::snapshot-create")).toMatchObject({ success: true });
    const { snapshots: [snapshot] } = await r.call("mem::snapshot-list");
    expect(snapshot.commitHash).toMatch(/^[0-9a-f]{64}$/);
    await r.kv.delete(KV.memories, saved.id);

    const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash });
    expect(restored, restored.error).toMatchObject({
      success: true, commitHash: snapshot.commitHash,
    });
    expect(await r.kv.get(KV.memories, saved.id)).toEqual(saved);
  });

  it("R1 encodes partitioned graphs so a flat merge reader refuses before writing", async () => {
    const r = await setup();
    try {
      vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
      await persistGraphRecords(r.kv, [{ ...node("same"), project: "p" }, { ...node("same"), project: "q" }], []);
      const { snapshot } = await r.call("mem::snapshot-create");
      const raw = JSON.parse(r.git("show", snapshot.commitHash + ":state.json"));
      const { validateGraphRecords } = await import("../src/state/graph-ingestion.js");
      expect(() => validateGraphRecords(raw.graphNodes ?? [], raw.graphEdges ?? [])).toThrow(/arrays/);
      expect((await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash })).success).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  });

  it("merges a pre-cutover snapshot into global scope alongside the same project id", async () => {
    const r = await setup();
    try {
      await persistGraphRecords(r.kv, [node("root")], []);
      const { snapshot } = await r.call("mem::snapshot-create");
      vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
      await persistGraphRecords(r.kv, [{ ...node("root"), project: "p" }], []);
      expect((await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash })).success).toBe(true);
      expect(await collectGraphRows(r.kv, KV.graphNodes)).toHaveLength(2);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["bounded", "all"])("R17 C5 protects global %s snapshots from legacy truncation", async mode => {
    const r = await setup();
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", mode);
    try {
      const ids = Array.from({ length: mode === "all" ? 40 : 2 }, (_, i) => String(i));
      await persistGraphRecords(r.kv, [{ ...node("a"), sourceObservationIds: ids }], []);
      const { snapshot } = await r.call("mem::snapshot-create");
      const raw = JSON.parse(r.git("show", snapshot.commitHash + ":state.json"));
      expect(raw.schemaVersion).toBe(mode === "all" ? 3 : 2);
      expect(Array.isArray(raw.graphNodes)).toBe(mode !== "all");
      if (mode === "all") expect(raw.graphProvenance).toBe("all");
      const result = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(result.success, result.error).toBe(true);
      const saved = (await r.kv.get<GraphNode>(KV.graphNodes, "a"))!;
      expect((await expandSources(r.kv, saved)).sourceObservationIds).toEqual(ids);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["write", "readback"])("R17 C6 refuses publication after a staged history %s failure", async failure => {
    try {
      const r = await historyFixture();
      await r.partition.set(KV.graphEdgeHistory, "old", r.historical);
      const { snapshot } = await r.call("mem::snapshot-create");
      await persistGraphRecords(r.kv, [{ ...node("live"), project: "p" }], []);
      const before = await r.kv.get(KV.graphControl, "generation");
      let written = false, injected = false;
      r.intercept(async (fn, p) => {
        if (!p.scope.startsWith(KV.graphEdgeHistory) || p.key !== "old" || injected) return;
        if (fn === "state::set") written = true;
        if (written && fn === (failure === "write" ? "state::set" : "state::get")) {
          injected = true;
          throw Error("history fault");
        }
      });
      const result = await r.call("mem::snapshot-restore", { mode: "replace", commitHash: snapshot.commitHash });
      expect(injected, result.error).toBe(true);
      expect(result.success).toBe(false);
      expect(await r.kv.get(KV.graphControl, "generation")).toEqual(before);
      expect(await (await projectGraph(r.kv, "p")).get(KV.graphNodes, "live")).toBeTruthy();
    } finally { vi.unstubAllEnvs(); }
  });

  async function historyFixture() {
    const r = await setup();
    vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
    vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
    await persistGraphRecords(r.kv, ["a", "b"].map(id => ({ ...node(id), project: "p" })), []);
    const partition = await projectGraph(r.kv, "p");
    const historical = { ...edge("old", "a", "b"), project: "p", sourceObservationIds: ["original"] };
    const restore = (extra = {}) => r.call("mem::snapshot-restore", { mode: "merge", commitHash: r.archive({
      schemaVersion: 3, graphScope: "project", graphNodes: { partitions: [] }, graphEdges: { partitions: [] },
      projectEdgeHistory: [historical], counts: { projectEdgeHistory: 1 }, ...extra,
    }) });
    return { ...r, partition, historical, restore };
  }

  it("FIX-1 pins shared sources through history publication during a concurrent graph write", async () => {
    try {
      const r = await historyFixture();
      await persistGraphRecords(r.kv, [], [r.historical]);
      let begin!: () => void;
      const start = new Promise<void>(resolve => { begin = resolve; });
      // Register outside the restore's async lock context, as a separate writer.
      const writer = start.then(() => persistGraphRecords(r.kv, [], [{ ...r.historical, sourceObservationIds: ["later"] }]));
      const set = r.kv.set.bind(r.kv);
      vi.spyOn(r.kv, "set").mockImplementation(async (scope, key, value) => {
        if (scope.startsWith(KV.graphEdgeHistory)) {
          begin();
          // The in-memory writer drains its microtasks here unless queued behind restore.
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        return set(scope, key, value);
      });
      const result = await r.restore();
      await writer;
      expect(result.success, result.error).toBe(true);
      for (const [scope, expected] of [[KV.graphEdges, ["original", "later"]], [KV.graphEdgeHistory, ["original"]]] as const) {
        const row = (await r.partition.get<GraphEdge>(scope, "old"))!;
        expect((await expandSources(r.partition, row)).sourceObservationIds).toEqual(expected);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([false, true])("FIX-1 rolls back a failed history readback with previous=%s", async exists => {
    try {
      const r = await historyFixture();
      const previous = exists ? await storeSources(r.partition, { ...r.historical, sourceObservationIds: ["previous"] }) : null;
      if (previous) await r.partition.set(KV.graphEdgeHistory, "old", previous);
      let written = false;
      r.intercept(async (fn, p) => {
        if (!p.scope.startsWith(KV.graphEdgeHistory)) return;
        if (fn === "state::set") written = true;
        if (written && fn === "state::get") {
          r.intercept();
          throw Error("verification unavailable");
        }
      });
      expect(await r.restore()).toMatchObject({ success: false });
      expect(await r.partition.get(KV.graphEdgeHistory, "old")).toEqual(previous);
    } finally { vi.unstubAllEnvs(); }
  });

  it("FIX-2 refuses protected historical owners before changing unrelated records", async () => {
    try {
      const r = await historyFixture();
      const saved = await storeSources(r.partition, { ...r.historical, sourceObservationIds: ["protected"] });
      await r.partition.set(KV.graphEdgeHistory, "old", saved);
      expect(await r.partition.get(KV.graphEdges, "old")).toBeNull();
      vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "bounded");
      const result = await r.restore({ memories: [memory("m", "new")], sessions: [{ id: "session" }],
        observations: { session: [observation("o", "new")] } });
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/protected graph provenance/i) });
      for (const scope of [KV.sessions, KV.memories, KV.observations("session")]) expect.soft(await r.kv.listKeys(scope)).toEqual([]);
      expect(await r.partition.get(KV.graphEdgeHistory, "old")).toEqual(saved);
    } finally { vi.unstubAllEnvs(); }
  });

  it("FIX-3 archives the migrated canonical edge after temporal supersession", async () => {
    const r = await setup();
    const { registerTemporalGraphFunctions } = await import("../src/functions/temporal-graph.js");
    try {
      vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
      const ids = Array.from({ length: 129 }, (_, i) => "obs_" + i);
      const address = digest(["", "edge", "old"]);
      const generation = digest(ids);
      const last = { ids: ids.slice(128), next: "" };
      const first = { ids: ids.slice(0, 128), next: digest(last) };
      const key = (index: number) => [address, generation, index].join(":");
      await r.kv.set(KV.graphSources, key(0), first);
      await r.kv.set(KV.graphSources, key(1), last);
      await persistGraphRecords(r.kv, [node("a", "Alice"), node("b", "Acme")], []);
      await r.kv.set(KV.graphEdges, "old", { ...edge("old", "a", "b"), type: "uses", isLatest: true, version: 1,
        sourceRef: { address, generation, total: ids.length, pages: 2, hash: digest(first) } });
      registerTemporalGraphFunctions(r.sdk as never, r.kv, { name: "test", summarize: async () => "",
        compress: async () => '<temporal_graph><entities><entity type="concept" name="Alice"></entity><entity type="concept" name="Acme"></entity></entities><relationships><relationship type="uses" source="Alice" target="Acme" weight="0.8"><reasoning>updated</reasoning></relationship></relationships></temporal_graph>' });
      const extraction = await r.call("mem::temporal-graph-extract", { observations: [observation("new", "latest")] });
      expect.soft(extraction.success, extraction.error).toBe(true);
      const history = (await r.kv.get<GraphEdge>(KV.graphEdgeHistory, "old"))!;
      expect.soft(history?.sourceRef?.tree).toBe(true);
      for (const i of [0, 1]) expect(await r.kv.get(KV.graphSources, key(i))).toBeNull();
      expect.soft(await r.call("mem::snapshot-create")).toMatchObject({ success: true });
      expect((await expandSources(r.kv, history)).sourceObservationIds).toEqual(ids);
    } finally { vi.unstubAllEnvs(); }
  });

  it("F4 preserves independent historical evidence on scoped merge, replace and undo", async () => {
    const r = await setup();
    try {
      const { projectGraph } = await import("../src/state/graph-project.js");
      const { pinGraphState } = await import("../src/state/graph-generation.js");
      const ids = Array.from({ length: 140 }, (_, i) => "s" + i);
      const base: GraphEdge = { id: "same", type: "uses", sourceNodeId: "a", targetNodeId: "b",
        createdAt: "2026-01-01", weight: 1, sourceObservationIds: ["legacy"] };
      await r.kv.set(KV.graphEdgeHistory, "same", base);
      vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
      vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
      await persistGraphRecords(r.kv, ["a", "b"].map(id => ({ ...node(id), project: "p" })),
        [{ ...base, project: "p", sourceObservationIds: ids }]);
      const partition = await projectGraph(r.kv, "p");
      await partition.set(KV.graphEdgeHistory, "same", await partition.get(KV.graphEdges, "same"));
      const { snapshot } = await r.call("mem::snapshot-create");
      const read = async () => {
        const root = await pinGraphState(r.kv);
        expect(await root.get(KV.graphEdgeHistory, "same")).toMatchObject(base);
        const rows = await collectGraphRows<GraphEdge>(root, KV.graphEdgeHistory);
        return rows.find(row => row.project === "p")?.sourceObservationIds;
      };
      await partition.delete(KV.graphEdgeHistory, "same");
      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash })).toMatchObject({ success: true });
      expect.soft(await read()).toEqual(ids);
      await partition.set(KV.graphEdgeHistory, "same", { ...base, project: "p", sourceObservationIds: ["later"] });
      const replace = (commitHash: string) => r.call("mem::snapshot-restore", { commitHash, mode: "replace" });
      const restored = await replace(snapshot.commitHash);
      expect(restored.success).toBe(true);
      expect.soft(await read()).toEqual(ids);
      expect((await replace(restored.previousCommit)).success).toBe(true);
      expect(await read()).toEqual(["later"]);
    } finally { vi.unstubAllEnvs(); }
  });

  it("F4 rejects unmarked partition history before applying a legacy overlay", async () => {
    const r = await setup();
    const commitHash = r.archive({ projectEdgeHistory: [{ ...edge("h", "a", "b"), project: "p" }] });
    expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: false });
    expect(await r.kv.get(KV.graphEdgeHistory, "h")).toBeNull();
  });

  it("F7 normalizes legacy global rows on default scoped merge", async () => {
    const r = await setup();
    try {
      const commitHash = r.archive({ graphNodes: [node("legacy")] });
      vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
      expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: true });
      expect(await collectGraphRows(r.kv, KV.graphNodes)).toContainEqual(expect.objectContaining({ id: "legacy", globalGraph: true }));
    } finally { vi.unstubAllEnvs(); }
  });

  it("can restore a pre-cutover global snapshot and undo the replacement", async () => {
    const r = await setup();
    try {
      await persistGraphRecords(r.kv, [node("root")], []);
      const { snapshot } = await r.call("mem::snapshot-create");
      vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
      await persistGraphRecords(r.kv, [{ ...node("named"), project: "p" }], []);
      const restore = (commitHash: string) => r.call("mem::snapshot-restore", { commitHash, mode: "replace" });
      const result = await restore(snapshot.commitHash);
      expect(result.success).toBe(true);
      expect(await collectGraphRows(r.kv, KV.graphNodes)).toEqual([expect.objectContaining({ id: "root", globalGraph: true })]);
      expect((await restore(result.previousCommit)).success).toBe(true);
      expect(await collectGraphRows(r.kv, KV.graphNodes)).toHaveLength(2);
    } finally { vi.unstubAllEnvs(); }
  });

  it("refuses a global snapshot replacement that would discard a project graph", async () => {
    const r = await setup();
    try {
      vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "global");
      await persistGraphRecords(r.kv, [node("root")], []);
      const { snapshot } = await r.call("mem::snapshot-create");
      vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
      const saved = { ...node("named"), project: "p" };
      await persistGraphRecords(r.kv, [saved], []);
      vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "global");
      await persistGraphRecords(r.kv, [node("later")], []);
      const result = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect.soft(result).toMatchObject({ success: false, error: expect.stringMatching(/project/i) });
      vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
      const partition = await projectGraph(r.kv, saved.project);
      expect(await partition.get(KV.graphNodes, saved.id)).toMatchObject(saved);
    } finally { vi.unstubAllEnvs(); }
  });

  it("refuses replacement in bounded mode when a protected partition exists outside the target snapshot", async () => {
    const r = await setup();
    try {
      vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
      await persistGraphRecords(r.kv, [{ ...node("old"), project: "a" }], []);
      const { snapshot } = await r.call("mem::snapshot-create");
      vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "all");
      const ids = Array.from({ length: 48 }, (_, i) => "obs_" + i);
      await persistGraphRecords(r.kv, [{ ...node("new"), project: "b", sourceObservationIds: ids }], []);
      vi.stubEnv("AGENTMEMORY_GRAPH_PROVENANCE", "bounded");
      const result = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(result.success).toBe(false);
      expect(await collectGraphRows(r.kv, KV.graphNodes)).toContainEqual(expect.objectContaining({ sourceObservationIds: ids }));
    } finally { vi.unstubAllEnvs(); }
  });

  it("replaces and undoes a scoped graph without losing the global namespace", async () => {
    const r = await setup();
    try {
      await persistGraphRecords(r.kv, [node("same")], []);
      vi.stubEnv("AGENTMEMORY_GRAPH_SCOPE", "project");
      await persistGraphRecords(r.kv, [{ ...node("same"), project: "a" }], []);
      const { snapshot } = await r.call("mem::snapshot-create");
      await persistGraphRecords(r.kv, [{ ...node("same"), project: "b" }], []);
      const restore = (commitHash: string) => r.call("mem::snapshot-restore", { commitHash, mode: "replace" });
      const saved = await restore(snapshot.commitHash);
      expect(saved).toMatchObject({ success: true });
      const projects = async () => (await collectGraphRows<GraphNode>(r.kv, KV.graphNodes)).map(n => n.project ?? "_").sort();
      expect(await projects()).toEqual(["_", "a"]);
      expect(await restore(saved.previousCommit)).toMatchObject({ success: true });
      expect(await projects()).toEqual(["_", "a", "b"]);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["merge", "replace"])("preserves CRLF turn bytes under Git text attributes on %s", async mode => {
    const r = await setup();
    r.archive({});
    writeFileSync(join(r.dir, ".gitattributes"), "* text=auto eol=lf\n*.txt text\n");
    r.git("add", "--", ".gitattributes");
    r.git("commit", "-m", "Normalize text files");
    const info = join(r.dir, ".git", "info", "attributes");
    writeFileSync(info, mode === "replace" ? "*.txt text eol=lf\n" : "# existing rules\n");
    const { writeTurnText, readTurnText } = await import("../src/functions/observation-source.js");
    await r.kv.set(KV.sessions, "s", { id: "s", project: "p", startedAt: "2026-01-01" });
    const row = { id: "obs_turn_blob", sessionId: "s", title: "Blob", narrative: "Test", concepts: [], facts: [], files: [], timestamp: "2026-01-01" };
    const text = "  one\r\ntwo\n  ";
    await writeTurnText(r.kv, row, text);
    await r.kv.set(KV.observations("s"), row.id, row);
    const first = await r.call("mem::snapshot-create");
    expect(first.success).toBe(true);
    const hash = first.snapshot.commitHash;
    const state = JSON.parse(r.git("show", hash + ":state.json"));
    expect(state.turnTextStorage).toBe("blobs");
    expect(state.turnTextData).toBeUndefined();
    const file = "turn-text/" + state.observations.s[0].turnText.sha256 + ".txt";
    expect(r.git("ls-tree", "-r", "--name-only", hash)).toContain(file);
    const stored = execFileSync("git", ["show", hash + ":" + file, "--"], { cwd: r.dir });
    expect(stored).toEqual(Buffer.from(text));
    expect(r.git("show", hash + ":turn-text/.gitattributes", "--")).toContain("*.txt -text -filter -diff");
    expect(readFileSync(info, "utf8")).toContain("turn-text/*.txt -text -filter -diff");
    expect(readFileSync(info, "utf8")).toContain(mode === "replace" ? "*.txt text eol=lf" : "# existing rules");
    await r.kv.delete(KV.observations("s"), row.id);
    const next = await r.call("mem::snapshot-create");
    expect(next.success, next.error).toBe(true);
    expect(r.git("ls-tree", "-r", "--name-only", next.snapshot.commitHash).split("\n")).toEqual([
      ".gitattributes", "state.json", "turn-text/.gitattributes",
    ]);
    const result = await r.call("mem::snapshot-restore", { commitHash: hash, mode, force: true });
    expect(result.success, result.error).toBe(true);
    const restored = await r.kv.get<typeof row>(KV.observations("s"), row.id);
    expect(await readTurnText(r.kv, restored!)).toBe(text);
  });
  it("commits only state.json and preserves unrelated staged changes beside capture receipts", async () => {
    const r = await setup();
    r.archive({});
    mkdirSync(join(r.dir, "capture-vectors"));
    writeFileSync(join(r.dir, "capture-vectors", "receipt.vec"), "local receipt");
    const draft = join(r.dir, "draft.txt");
    writeFileSync(draft, "staged");
    r.git("add", "--", "draft.txt");
    writeFileSync(draft, "working");

    const created = await r.call("mem::snapshot-create");
    expect(created.success).toBe(true);
    expect(r.git("ls-tree", "-r", "--name-only", created.snapshot.commitHash)).toBe("state.json");
    expect(r.git("ls-files", "--", "capture-vectors")).toBe("");
    expect(r.git("show", ":draft.txt")).toBe("staged");
    expect(readFileSync(draft, "utf8")).toBe("working");
  });

  it("round-trips graph edges and makes a restore after reset immediately queryable and deduplicated", async () => {
    const r = await setup();
    await persistGraphDelta(r.kv, [node("a", "alpha"), node("b", "beta")], [edge("ab", "a", "b")]);
    const created = await r.call("mem::snapshot-create");
    expect(created.success).toBe(true);
    expect(JSON.parse(r.git("show", `${created.snapshot.commitHash}:state.json`)).graphEdges).toHaveLength(1);
    await r.call("mem::graph-reset");
    expect((await r.call("mem::graph-stats")).totalNodes).toBe(0);
    expect(await r.call("mem::snapshot-restore", { commitHash: created.snapshot.commitHash })).toMatchObject({ success: true });
    expect(await r.call("mem::graph-stats")).toMatchObject({ totalNodes: 2, totalEdges: 1 });
    const graph = await r.call("mem::graph-query");
    expect(graph.nodes.map((n: GraphNode) => n.id).sort()).toEqual(["a", "b"]);
    expect(graph.edges.map((e: GraphEdge) => e.id)).toEqual(["ab"]);
    await persistGraphDelta(r.kv, [node("duplicate", "alpha")], []);
    expect((await r.kv.list(KV.graphNodes)).length).toBe(2);
  });

  it("restores legacy nodes-only archives as an overlay without changing the Git worktree", async () => {
    const r = await setup();
    await persistGraphDelta(r.kv, [node("existing")], []);
    const commitHash = r.archive({ graphNodes: [node("legacy")] });
    const uncommitted = '{"uncommitted":"preserve me"}';
    writeFileSync(join(r.dir, "state.json"), uncommitted);
    const statusBefore = r.git("status", "--porcelain");
    expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: true });
    expect((await r.call("mem::graph-query")).nodes.map((n: GraphNode) => n.id).sort()).toEqual(["existing", "legacy"]);
    expect(readFileSync(join(r.dir, "state.json"), "utf8")).toBe(uncommitted);
    expect(r.git("status", "--porcelain")).toBe(statusBefore);
  });

  it("replaces warm keyword terms and stale vectors while preserving unrelated indexed rows", async () => {
    const r = await setup();
    const oldMemory = memory("mem_restore", "olduniquememory"), oldObs = observation("obs_restore", "olduniqueobservation");
    const unrelated = memory("mem_keep", "unrelatedmarker");
    await indexRecords([oldObs], [oldMemory, unrelated]);
    const vectors = new VectorIndex();
    vectors.add(oldMemory.id, "memory", new Float32Array([1, 0]));
    vectors.add(oldObs.id, "session", new Float32Array([1, 0]));
    vectors.add(unrelated.id, "memory", new Float32Array([1, 0]));
    setVectorIndex(vectors);
    let persisted = "";
    const save = vi.fn(async () => { persisted = getSearchIndex().serialize(); });
    setIndexPersistence({ scheduleSave: vi.fn(), save });
    const commitHash = r.archive({ memories: [memory(oldMemory.id, "newuniquememory")], observations: { session: [observation(oldObs.id, "newuniqueobservation")] } });
    expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: true });
    expect(getSearchIndex().search("olduniquememory olduniqueobservation")).toEqual([]);
    expect(getSearchIndex().search("newuniquememory").map(x => x.obsId)).toEqual([oldMemory.id]);
    expect(getSearchIndex().search("newuniqueobservation").map(x => x.obsId)).toEqual([oldObs.id]);
    expect(getSearchIndex().has(unrelated.id)).toBe(true);
    expect(vectors.has(oldMemory.id)).toBe(false);
    expect(vectors.has(oldObs.id)).toBe(false);
    expect(vectors.has(unrelated.id)).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(SearchIndex.deserialize(persisted).search("newuniquememory").map(x => x.obsId)).toEqual([oldMemory.id]);
    expect(SearchIndex.deserialize(persisted).search("olduniquememory")).toEqual([]);
  });

  it("removes old keyword and vector entries for raw observations and nonlatest memories", async () => {
    const r = await setup();
    const oldMemory = memory("mem_raw", "oldmemory"), oldObs = observation("obs_raw", "oldobservation");
    await indexRecords([oldObs], [oldMemory]);
    const vectors = new VectorIndex();
    for (const id of [oldMemory.id, oldObs.id]) vectors.add(id, "session", new Float32Array([1, 0]));
    setVectorIndex(vectors);
    const save = vi.fn(async () => {});
    setIndexPersistence({ scheduleSave: vi.fn(), save });
    const raw = { id: oldObs.id, sessionId: "session", timestamp, toolName: "Read", toolInput: {}, toolOutput: "raw evidence" };
    const commitHash = r.archive({ memories: [memory(oldMemory.id, "nonlatest", { isLatest: false })], observations: { session: [raw] } });
    expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: true });
    expect(getSearchIndex().size).toBe(0);
    expect(vectors.size).toBe(0);
    expect(await r.kv.get(KV.observations("session"), oldObs.id)).toEqual(raw);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("rejects corrupt graph rows before restoring any memory records", async () => {
    const r = await setup();
    const original = memory("mem_preflight", "originalmarker");
    await r.kv.set(KV.memories, original.id, original);
    await indexRecords([], [original]);
    const commitHash = r.archive({ memories: [memory(original.id, "invalidarchivemarker")], graphNodes: [{ id: "invalid" }] });
    expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: false });
    expect(await r.kv.get(KV.memories, original.id)).toEqual(original);
    expect(getSearchIndex().search("originalmarker").map(x => x.obsId)).toEqual([original.id]);
    expect(getSearchIndex().search("invalidarchivemarker")).toEqual([]);
  });

  it("reconciles committed records when a later restore write fails", async () => {
    const r = await setup();
    const untouched = memory("mem_failed", "untouchedmarker");
    await r.kv.set(KV.memories, untouched.id, untouched);
    await indexRecords([], [untouched]);
    const save = vi.fn(async () => {});
    setIndexPersistence({ scheduleSave: vi.fn(), save });
    const commitHash = r.archive({ memories: [memory("mem_committed", "committedmarker"), memory(untouched.id, "rejectedmarker")] });
    r.intercept(async (id, p) => { if (id === "state::set" && p.key === untouched.id) throw new Error("synthetic state write failure"); });
    expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: false, error: "synthetic state write failure" });
    expect(getSearchIndex().search("committedmarker").map(x => x.obsId)).toEqual(["mem_committed"]);
    expect(getSearchIndex().search("untouchedmarker").map(x => x.obsId)).toEqual([untouched.id]);
    expect(getSearchIndex().search("rejectedmarker")).toEqual([]);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("reconciles committed search rows when graph ingestion fails", async () => {
    const r = await setup();
    const commitHash = r.archive({ memories: [memory("mem_before_graph", "beforegraphmarker")], graphNodes: [node("graph_failure")] });
    r.intercept(async (id, p) => { if (id === "state::set" && p.key === "graph_failure") throw new Error("synthetic graph write failure"); });
    expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: false });
    expect(getSearchIndex().search("beforegraphmarker").map(x => x.obsId)).toEqual(["mem_before_graph"]);
  });

  it("indexes the current committed row if another writer replaced it during restore", async () => {
    const r = await setup();
    const commitHash = r.archive({ memories: [memory("mem_race", "snapshotmarker")], graphNodes: [node("gate")] });
    r.intercept(async (id, p) => {
      if (id === "state::set" && p.key === "gate") {
        r.intercept();
        await r.kv.set(KV.memories, "mem_race", memory("mem_race", "newerwriter"));
      }
    });
    expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: true });
    expect(getSearchIndex().search("snapshotmarker")).toEqual([]);
    expect(getSearchIndex().search("newerwriter").map(x => x.obsId)).toEqual(["mem_race"]);
  });

  it("preserves a newer first record while reconciliation waits for a second record", async () => {
    const r = await setup();
    const first = memory("mem_first", "firstsnapshotmarker");
    const second = memory("mem_second", "secondsnapshotmarker");
    const commitHash = r.archive({ memories: [first, second] });
    const vectors = new VectorIndex();
    setVectorIndex(vectors);
    setEmbeddingProvider({
      name: "synthetic", dimensions: 2, embed: async () => new Float32Array([1, 0]),
      embedBatch: async (texts) => texts.map((text) => new Float32Array(text.includes("newerfirstmarker") ? [0, 1] : [1, 0])),
    });
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    r.intercept(async (id, p) => {
      if (id === "state::get" && p.scope === KV.memories && p.key === second.id) {
        entered();
        await blocked;
      }
    });
    const restoring = r.call("mem::snapshot-restore", { commitHash });
    await reading;
    const newer = memory(first.id, "newerfirstmarker");
    await r.kv.set(KV.memories, first.id, newer);
    await indexRecords([], [newer]);
    release();
    expect(await restoring).toMatchObject({ success: true });
    expect(getSearchIndex().search("firstsnapshotmarker")).toEqual([]);
    expect(getSearchIndex().search("newerfirstmarker").map((hit) => hit.obsId)).toEqual([first.id]);
    expect(getSearchIndex().search("secondsnapshotmarker").map((hit) => hit.obsId)).toEqual([second.id]);
    expect(vectors.get(first.id)?.embedding).toEqual(new Float32Array([0, 1]));
  });

  it("reads snapshots larger than execFile's default output buffer", async () => {
    const r = await setup();
    const large = memory("mem_large", "largemarker", { content: "largemarker " + "x".repeat(1_100_000) });
    const commitHash = r.archive({ memories: [large] });
    expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: true });
    expect((await r.kv.get<Memory>(KV.memories, large.id))?.content.length).toBe(large.content.length);
    expect(getSearchIndex().has(large.id)).toBe(true);
  });

  it("reports index reconciliation failures, flushes stale-entry removals, and permits retry", async () => {
    const r = await setup();
    await indexRecords([], [memory("mem_retry", "obsoletekeyword")]);
    const save = vi.fn(async () => {});
    setIndexPersistence({ scheduleSave: vi.fn(), save });
    const commitHash = r.archive({ memories: [memory("mem_retry", "restoredkeyword")] });
    r.intercept(async (id, p) => {
      if (id === "state::get" && p.scope === KV.memories && p.key === "mem_retry") throw new Error("synthetic index read failure");
    });
    expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: false, error: "synthetic index read failure" });
    expect(getSearchIndex().has("mem_retry")).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    r.intercept();
    expect((await r.kv.get<Memory>(KV.memories, "mem_retry"))?.content).toBe("restoredkeyword");
    expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: true });
    expect(getSearchIndex().search("restoredkeyword").map(x => x.obsId)).toEqual(["mem_retry"]);
  });

  it("embeds replacement records using their restored text", async () => {
    const r = await setup();
    const vectors = new VectorIndex();
    vectors.add("mem_vector", "memory", new Float32Array([1, 0]));
    setVectorIndex(vectors);
    const embedBatch = vi.fn(async (texts: string[]) => texts.map(() => new Float32Array([0, 1])));
    setEmbeddingProvider({ name: "synthetic", dimensions: 2, embed: async () => new Float32Array([0, 1]), embedBatch });
    const commitHash = r.archive({ memories: [memory("mem_vector", "restoredvector")] });
    expect(await r.call("mem::snapshot-restore", { commitHash })).toMatchObject({ success: true });
    expect(embedBatch).toHaveBeenCalledWith(["restoredvector restoredvector"]);
    expect(Array.from(vectors.get("mem_vector")!.embedding)).toEqual([0, 1]);
  });

  // Every test runs git several times, which is slow on Windows.
  describe("replace mode", { timeout: 30_000 }, () => {
    const clip = { name: "clip", dimensions: 2, embed: async () => new Float32Array([1, 0]), embedImage: async () => new Float32Array([1, 0]) };
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const seed = async (kv: StateKV) => {
      await kv.set(KV.sessions, "session", { id: "session", project: "p", cwd: "/p", startedAt: at, status: "completed", observationCount: 1 });
      await kv.set(KV.observations("session"), "obs-old", observation("obs-old", "kept"));
      await kv.set(KV.memories, "mem-old", memory("mem-old", "kept memory"));
      await kv.set(KV.summaries, "session", { sessionId: "session", project: "p", title: "Kept", narrative: "", keyDecisions: [], filesModified: [], concepts: [], createdAt: at, observationCount: 1 });
      await kv.set(KV.lessons, "les-old", { id: "les-old", content: "Kept lesson", context: "", confidence: 0.5, reinforcements: 0, source: "manual", sourceIds: [], tags: [], createdAt: at, updatedAt: at, decayRate: 0.05 });
      await kv.set(KV.slots, "persona", { label: "persona", content: "before" });
      await kv.set(KV.graphCoverage, "session", { sessionId: "session", observations: { "obs-old": { text: "t", llm: true } }, updatedAt: at });
      await persistGraphDelta(kv, [node("a"), node("b")], [edge("ab", "a", "b")]);
    };

    it("returns every store to the snapshot and keeps the replaced state as a commit", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.set(KV.memories, "mem-new", memory("mem-new", "made later"));
      await r.kv.set(KV.lessons, "les-old", { ...(await r.kv.get<object>(KV.lessons, "les-old")), content: "Changed later" });
      await r.kv.delete(KV.summaries, "session");
      await r.kv.set(KV.slots, "persona", { label: "persona", content: "after" });
      await r.kv.set(KV.slots, "extra", { label: "extra", content: "made later" });
      await persistGraphDelta(r.kv, [node("c")], []);

      const result = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(result).toMatchObject({ success: true, mode: "replace", counts: { memories: 1, lessons: 1, summaries: 1, graphNodes: 2 } });
      expect((await r.kv.list<Memory>(KV.memories)).map(({ id }) => id)).toEqual(["mem-old"]);
      expect(await r.kv.list(KV.lessons)).toMatchObject([{ content: "Kept lesson" }]);
      expect(await r.kv.get(KV.summaries, "session")).toMatchObject({ title: "Kept" });
      expect(await r.kv.list(KV.slots)).toEqual([{ label: "persona", content: "before" }]);
      expect((await r.kv.list<GraphNode>(KV.graphNodes)).map(({ name }) => name).sort()).toEqual(["a", "b"]);
      expect(getSearchIndex().search("later", 5)).toEqual([]);
      expect(await r.kv.get(KV.graphCoverage, "session")).toMatchObject({ observations: { "obs-old": { llm: true } } });

      const undone = JSON.parse(r.git("show", `${result.previousCommit}:state.json`));
      expect(undone.memories.map(({ id }: Memory) => id).sort()).toEqual(["mem-new", "mem-old"]);
    });

    it("can undo a restore that replaced more records than an import accepts", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      const summary = await r.kv.get<object>(KV.summaries, "session");
      for (let i = 0; i < 10_000; i++) await r.kv.set(KV.summaries, `later-${i}`, { ...summary, sessionId: `later-${i}` });

      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(restored).toMatchObject({ success: true, counts: { summaries: 1 } });
      expect(await r.call("mem::snapshot-restore", { commitHash: restored.previousCommit, mode: "replace" }))
        .toMatchObject({ success: true, counts: { summaries: 10_001 } });
      expect(await r.kv.count(KV.summaries)).toBe(10_001);
    });

    it("deletes nothing when the current state could not be restored from its own commit", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.set(KV.lessons, "broken", { content: "A row without an id" });
      const result = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(result).toMatchObject({ success: false, previousCommit: expect.any(String), error: expect.stringContaining("lessons[1]") });
      expect(await r.kv.list(KV.lessons)).toHaveLength(2);
      expect(await r.kv.list(KV.memories)).toHaveLength(1);
    });

    it("returns routine runs, superseded links, reflection records and image vectors with the rest", async () => {
      const r = await setup();
      await seed(r.kv);
      registerRoutinesFunction(r.sdk as never, r.kv);
      registerVisionSearchFunctions(r.sdk as never, r.kv, clip as never);
      const path = (id: string) => join(IMAGES_DIR, `${id}.png`);
      const addImage = async (id: string) => {
        await r.kv.set(KV.observations("session"), id, { ...observation(id, id), imageRef: path(id) });
        await r.kv.set(KV.imageRefs, path(id), 1);
        await r.kv.set(KV.imageEmbeddings, path(id), image(id));
      };
      const image = (id: string) => ({ imageRef: path(id), vector: [1, 0], modelName: "clip", dimensions: 2, updatedAt: at, sessionId: "session", observationId: id });
      const images = async () => (await r.call("mem::vision-search", { queryText: "x" })).results.map((row: { observationId: string }) => row.observationId);
      const history = async () => {
        const found = await readIndexedEntity(r.kv, "a");
        return "error" in found ? found.error : found.entityHistory.map(({ id }) => id);
      };
      const { routine } = await r.call("mem::routine-create", { name: "Release", steps: [{ title: "Tag" }] });
      const before = await r.call("mem::routine-run", { routineId: routine.id });
      await r.kv.set(KV.graphEdgeHistory, "old", { ...edge("old", "a", "b"), isLatest: false });
      await r.kv.set(KV.reflectClusters, "c", { id: "c", evidence: "before" });
      await addImage("obs-old");
      const { snapshot } = await r.call("mem::snapshot-create");

      const after = await r.call("mem::routine-run", { routineId: routine.id });
      await r.kv.set(KV.reflectClusters, "c", { id: "c", evidence: "after" });
      await addImage("obs-new");

      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(restored).toMatchObject({ success: true });
      expect(await r.call("mem::routine-status", { runId: before.run.id })).toMatchObject({ success: true });
      expect(await r.call("mem::routine-status", { runId: after.run.id })).toMatchObject({ success: false });
      expect(await history()).toEqual(["old"]);
      expect(await r.kv.get(KV.reflectClusters, "c")).toMatchObject({ evidence: "before" });
      expect(await images()).toEqual(["obs-old"]);
      expect(await r.kv.listKeys(KV.imageRefs)).toEqual([path("obs-old")]);

      expect(await r.call("mem::snapshot-restore", { commitHash: restored.previousCommit, mode: "replace" })).toMatchObject({ success: true });
      expect(await r.call("mem::routine-status", { runId: after.run.id })).toMatchObject({ success: true });
      expect(await history()).toEqual(["old"]);
      expect((await images()).sort()).toEqual(["obs-new", "obs-old"]);
    });

    it("makes images searchable again when the undo commit is merged instead", async () => {
      const r = await setup();
      await seed(r.kv);
      registerVisionSearchFunctions(r.sdk as never, r.kv, clip as never);
      expect(IMAGES_DIR.startsWith(home)).toBe(true);
      const capture = async (id: string, text: string) => {
        const { filePath } = await saveImageToDisk(Buffer.from(text).toString("base64"));
        await r.kv.set(KV.observations("session"), id, { ...observation(id, id), imageData: filePath, imageRef: filePath });
        await incrementImageRef(r.kv, filePath);
        await r.call("mem::vision-embed", { imageRef: filePath, sessionId: "session", observationId: id });
        return filePath;
      };
      const found = async () => (await r.call("mem::vision-search", { queryText: "x" })).results.map((row: { observationId: string }) => row.observationId).sort();
      const { snapshot } = await r.call("mem::snapshot-create");
      const lost = await capture("obs-lost", "lost");
      const shared = await capture("obs-shared", "shared");
      const gone = await capture("obs-gone", "gone");
      const { previousCommit } = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(await found()).toEqual([]);
      await capture("obs-newer", "shared");
      rmSync(gone);

      for (let merges = 0; merges < 2; merges++) {
        expect(await r.call("mem::snapshot-restore", { commitHash: previousCommit })).toMatchObject({ success: true, mode: "merge" });
        expect(await found()).toEqual(["obs-lost", "obs-newer"]);
        expect(await r.call("mem::vision-search", { queryImageRef: lost })).toMatchObject({ success: true });
        expect(await Promise.all([lost, shared, gone].map((ref) => r.kv.get(KV.imageRefs, ref)))).toEqual([1, 2, 1]);
      }
      // The same screenshot, taken again, writes the missing file for both observations.
      await capture("obs-again", "gone");
      await r.call("mem::snapshot-restore", { commitHash: previousCommit });
      expect(await r.kv.get(KV.imageRefs, gone)).toBe(2);
    });

    it("finds a restored capture again when another session still uses its image", async () => {
      const r = await setup();
      await seed(r.kv);
      registerRememberFunction(r.sdk as never, r.kv);
      registerVisionSearchFunctions(r.sdk as never, r.kv, clip as never);
      const { filePath } = await saveImageToDisk(Buffer.from("two sessions").toString("base64"));
      const capture = async (sessionId: string, id: string) => {
        await r.kv.set(KV.sessions, sessionId, { id: sessionId, project: "p", cwd: "/p", startedAt: at, status: "completed", observationCount: 1 });
        await r.kv.set(KV.observations(sessionId), id, { ...observation(id, id), sessionId, imageRef: filePath });
        await incrementImageRef(r.kv, filePath);
        await r.call("mem::vision-embed", { imageRef: filePath, sessionId, observationId: id });
      };
      const found = async (sessionId: string) => (await r.call("mem::vision-search", { queryText: "x", sessionId })).results.map((row: { observationId: string }) => row.observationId);
      await capture("first", "obs-first");
      await capture("second", "obs-second");
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.call("mem::forget", { sessionId: "first" });
      expect([await found("first"), await found("second")]).toEqual([[], ["obs-second"]]);

      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash })).toMatchObject({ success: true });
      expect([await found("first"), await found("second")]).toEqual([["obs-first"], ["obs-second"]]);
      expect(await r.kv.get(KV.imageRefs, filePath)).toBe(2);
    });

    it("leaves out an image that the quota cleanup deletes during the merge", async () => {
      const r = await setup();
      await seed(r.kv);
      registerVisionSearchFunctions(r.sdk as never, r.kv, clip as never);
      const { snapshot } = await r.call("mem::snapshot-create");
      const { filePath } = await saveImageToDisk(Buffer.from("evicted").toString("base64"));
      await r.kv.set(KV.observations("session"), "obs-image", { ...observation("obs-image", "image"), imageRef: filePath });
      await incrementImageRef(r.kv, filePath);
      await r.call("mem::vision-embed", { imageRef: filePath, sessionId: "session", observationId: "obs-image" });
      const { previousCommit } = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });

      r.intercept(async (id, payload) => {
        if (id === "state::get" && payload.key === "obs-image") rmSync(filePath, { force: true });
      });
      expect(await r.call("mem::snapshot-restore", { commitHash: previousCommit })).toMatchObject({ success: true });
      r.intercept();
      expect(existsSync(filePath)).toBe(false);
      expect((await r.call("mem::vision-search", { queryText: "x" })).results).toEqual([]);
    });

    it("returns the semantic read progress with the facts it stands for", async () => {
      const r = await setup();
      await seed(r.kv);
      const saved = { marks: { session: "summary_before" }, retryTurn: false };
      await r.kv.set(KV.semanticProgress, "state", saved);
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.set(KV.semanticProgress, "state", { marks: { session: "summary_after" }, retryTurn: false });

      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" })).toMatchObject({ success: true });
      expect(await r.kv.get(KV.semanticProgress, "state")).toEqual(saved);
    });

    it("discards a consolidation run that overlaps the keyed records being restored", async () => {
      const r = await setup();
      await seed(r.kv);
      await r.kv.set(KV.semanticProgress, "state", { marks: {}, retryTurn: false });
      const { snapshot } = await r.call("mem::snapshot-create");
      let unchanged: (() => boolean) | undefined;
      let resets = 0;
      r.intercept(async (id, payload) => {
        if (payload?.scope !== KV.semanticProgress) return;
        if (id === "state::delete" || id === "state::set") resets++;
        if (resets === 2 && !unchanged) unchanged = watchSemanticStore();
      });

      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" })).toMatchObject({ success: true });
      expect(unchanged).toBeDefined();
      expect(unchanged!()).toBe(false);
    });

    it.each([
      ["has read progress", { marks: {}, retryTurn: false }],
      ["has none", null],
    ])("returns to no read progress from a snapshot taken before any run, when the store %s", async (_label, current) => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      if (current) await r.kv.set(KV.semanticProgress, "state", current);

      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" })).toMatchObject({ success: true });
      expect(await r.kv.get(KV.semanticProgress, "state")).toBeNull();
    });

    it("still replaces from a snapshot taken before read progress was saved", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      const file = join(r.dir, "state.json");
      const archive = JSON.parse(r.git("show", `${snapshot.commitHash}:state.json`));
      delete archive.keyed[KV.semanticProgress];
      delete archive.counts[KV.semanticProgress];
      writeFileSync(file, JSON.stringify(archive));
      r.git("commit", "-am", "older snapshot");
      const older = r.git("rev-parse", "HEAD").trim();
      await r.kv.set(KV.semanticProgress, "state", { marks: {}, retryTurn: false });

      expect(await r.call("mem::snapshot-restore", { commitHash: older, mode: "replace" })).toMatchObject({ success: true });
      expect(await r.kv.get(KV.semanticProgress, "state")).toEqual({ marks: {}, retryTurn: false });
    });

    it("does not claim graph work that finished while the snapshot was being read", async () => {
      const r = await setup();
      await seed(r.kv);
      await r.kv.delete(KV.graphCoverage, "session");
      let finished = false;
      r.intercept(async (id, payload) => {
        if (finished || id !== "state::list" || payload.scope !== KV.accessLog) return;
        finished = true;
        await r.kv.set(KV.graphCoverage, "session", { sessionId: "session", observations: { "obs-old": { text: "t", llm: true } }, updatedAt: at });
        await r.kv.set(KV.reflectClusters, "late", { id: "late" });
      });
      const { snapshot } = await r.call("mem::snapshot-create");
      r.intercept();
      expect(finished).toBe(true);
      const { keyed } = JSON.parse(r.git("show", `${snapshot.commitHash}:state.json`));
      expect([keyed[KV.graphCoverage], keyed[KV.reflectClusters]]).toEqual([{}, {}]);
    });

    it.each([
      ["observations", KV.observations("session"), "obs-late", observation("obs-late", "late")],
      ["sessions", KV.sessions, "late", { id: "late", project: "p", cwd: "/p", startedAt: at, status: "active", observationCount: 0 }],
      ["memories", KV.memories, "mem-late", memory("mem-late", "late")],
      ["profiles", KV.profiles, "late", { project: "late", updatedAt: at }],
      ["graphNodes", KV.graphNodes, "late", node("late")],
      ["observations", KV.observations("session"), "obs-old", { ...observation("obs-old", "kept"), narrative: "compressed late", compressedAt: at }],
    ])("deletes nothing when %s are saved or changed after the undo commit (%s, %s)", async (name, scope, key, row) => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.set(KV.memories, "mem-new", memory("mem-new", "made later"));
      const restore = () => r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace", force: true });
      let listed = 0;
      r.intercept(async (id, payload) => {
        // The snapshot lists the sessions first, then the import does.
        if (id === "state::list" && payload.scope === KV.sessions && ++listed === 2) await r.kv.set(scope, key, row);
      });
      const stopped = await restore();
      r.intercept();
      expect(stopped).toMatchObject({ success: false, error: expect.stringContaining(`records (${name})`) });
      expect(await r.kv.get(scope, key)).toEqual(row);
      expect(await r.kv.get(KV.memories, "mem-new")).not.toBeNull();

      const { success, previousCommit } = await restore();
      expect(success).toBe(true);
      expect(await r.kv.get(scope, key)).not.toEqual(row);
      expect(r.git("show", `${previousCommit}:state.json`)).toContain(`"${key}"`);
    });

    it.each([false, true])("keeps the image count of a session that starts during the replace (its image was forgotten just before: %s)", async (forgotten) => {
      const r = await setup();
      await seed(r.kv);
      const shared = join(IMAGES_DIR, "shared.png");
      await r.kv.set(KV.observations("session"), "obs-image", { ...observation("obs-image", "image"), imageRef: shared });
      await r.kv.set(KV.imageRefs, shared, 1);
      const { snapshot } = await r.call("mem::snapshot-create");
      let listed = 0;
      let captured = false;
      r.intercept(async (id, payload) => {
        // The snapshot lists the sessions first, then the import does.
        if (forgotten && id === "state::list" && payload.scope === KV.sessions && ++listed === 2) {
          await r.kv.delete(KV.observations("session"), "obs-image");
          await r.kv.set(KV.imageRefs, shared, (await r.kv.get<number>(KV.imageRefs, shared))! - 1);
        }
        if (captured || id !== "state::delete" || payload.scope !== KV.memories) return;
        captured = true;
        await incrementImageRef(r.kv, shared);
        await r.kv.set(KV.sessions, "late", { id: "late", project: "p", cwd: "/p", startedAt: at, status: "active", observationCount: 1 });
        await r.kv.set(KV.observations("late"), "obs-late", { ...observation("obs-late", "late"), sessionId: "late", imageRef: shared });
      });
      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace", force: true })).toMatchObject({ success: true });
      r.intercept();
      expect(captured).toBe(true);
      if (forgotten) expect(listed).toBeGreaterThanOrEqual(2);
      expect(await r.kv.get(KV.observations("late"), "obs-late")).not.toBeNull();
      expect(await r.kv.get(KV.imageRefs, shared)).toBe(2);
    });

    it("counts an image once for a memory that is forgotten during the replace", async () => {
      const r = await setup();
      await seed(r.kv);
      registerRememberFunction(r.sdk as never, r.kv);
      const shared = join(IMAGES_DIR, "shared.png");
      await r.kv.set(KV.memories, "mem-image", memory("mem-image", "image", { imageRef: shared }));
      await r.kv.set(KV.imageRefs, shared, 1);
      const { snapshot } = await r.call("mem::snapshot-create");
      let forgotten: Promise<unknown> | undefined;
      r.intercept(async (id, payload) => {
        // The import has read the memories and still deletes the observations.
        if (forgotten || id !== "state::delete" || payload.scope !== KV.observations("session")) return;
        forgotten = r.call("mem::forget", { memoryId: "mem-image" });
        await Promise.race([forgotten, new Promise((resolve) => setTimeout(resolve, 50))]);
        await incrementImageRef(r.kv, shared);
        await r.kv.set(KV.sessions, "late", { id: "late", project: "p", cwd: "/p", startedAt: at, status: "active", observationCount: 1 });
        await r.kv.set(KV.observations("late"), "obs-late", { ...observation("obs-late", "late"), sessionId: "late", imageRef: shared });
      });
      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace", force: true })).toMatchObject({ success: true });
      r.intercept();
      expect(forgotten).toBeDefined();
      await forgotten;
      const kept = await r.kv.get(KV.memories, "mem-image") ? 1 : 0;
      expect(await r.kv.get(KV.imageRefs, shared)).toBe(1 + kept);
    });

    it("refuses an undo archive whose observations are too large to be written back", async () => {
      const r = await setup();
      const huge = { ...observation("obs-huge", "huge"), narrative: "x".repeat(SAFE_PAYLOAD_BYTES) };
      const exportData = { version: VERSION, exportedAt: at, sessions: [], memories: [], summaries: [], observations: { session: [huge] } };
      const check = (undo: unknown) => createImporter(r.kv, { checkOnly: true })({ exportData: undo as never, strategy: "replace" });
      expect(await check(exportData)).toMatchObject({ success: false });
      expect(await check({ ...exportData, observations: {} })).toEqual({ success: true });
    });

    it("keeps a slot written after the undo commit", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      let written = false;
      r.intercept(async (id, payload) => {
        if (written || id !== "state::delete" || payload.scope !== KV.memories) return;
        written = true;
        await r.kv.set(KV.slots, "late", { label: "late" });
      });
      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" })).toMatchObject({ success: true });
      r.intercept();
      expect(written).toBe(true);
      expect(await r.kv.listKeys(KV.slots)).toEqual(["persona", "late"]);
    });

    function delayWriteReply({ kv, sdk }: Awaited<ReturnType<typeof setup>>, sdkOperation?: "state::set" | "state::delete") {
      let committed!: () => void;
      let release!: () => void;
      const visible = new Promise<void>(resolve => { committed = resolve; });
      const reply = new Promise<void>(resolve => { release = resolve; });
      if (sdkOperation) {
        const trigger = sdk.trigger.bind(sdk);
        vi.spyOn(sdk, "trigger").mockImplementation(async input => {
          const result = await trigger(input);
          if (input.function_id === sdkOperation && input.payload.scope === KV.slots && input.payload.key === "extra") {
            committed();
            await reply;
          }
          return result;
        });
      } else {
        const set = kv.set.bind(kv);
        vi.spyOn(kv, "set").mockImplementationOnce(async (scope, key, value) => {
          const result = await set(scope, key, value);
          committed();
          await reply;
          return result;
        });
      }
      return { visible, release };
    }

    it.each(["undo capture", "replacement"])("removes a pre-restore slot whose creation reply arrives during %s", async (phase) => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      const { visible, release } = delayWriteReply(r);
      const creation = r.call("mem::slot-create", { label: "extra", content: "before restore" });
      await visible;
      r.intercept(async (id, payload) => {
        if (payload.scope !== KV.slots) return;
        if (phase === "undo capture" ? id === "state::list_keys" : id === "state::set" && payload.key === "persona") {
          r.intercept();
          release();
          await creation;
        }
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(await creation).toMatchObject({ success: true });
      expect(await r.kv.get(KV.slots, "extra")).toBeNull();
      expect(restored).toMatchObject({ success: true });
      expect(JSON.parse(r.git("show", `${restored.previousCommit}:state.json`)).keyed[KV.slots].extra.content).toBe("before restore");
    });

    it.each([
      ["create", "get"], ["delete", "get"], ["create", "list"], ["delete", "list"],
      ["create", "snapshot"], ["delete", "snapshot"],
    ])("replaces a slot after a %s observed by %s before restore despite a pending SDK reply", async (action, read) => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      const slot = { label: "extra", content: "visible" };
      const deleting = action === "delete";
      if (deleting) expect(await r.call("mem::slot-create", slot)).toMatchObject({ success: true });
      const { snapshot } = await r.call("mem::snapshot-create");
      const { visible, release } = delayWriteReply(r, deleting ? "state::delete" : "state::set");
      const mutation = r.call(`mem::slot-${action}`, slot);
      await visible;
      let observed;
      if (read === "snapshot") {
        const saved = await r.call("mem::snapshot-create");
        expect(saved.success).toBe(true);
        observed = JSON.parse(r.git("show", `${saved.snapshot.commitHash}:state.json`)).keyed[KV.slots][slot.label] ?? null;
      } else if (read === "get") {
        observed = await r.kv.get(KV.slots, slot.label);
      } else {
        observed = (await r.call("mem::slot-list")).slots.find((row: { label: string }) => row.label === slot.label) ?? null;
      }
      if (deleting) expect(observed).toBeNull();
      else expect(observed).toMatchObject(slot);
      r.intercept(async (id, payload) => {
        if (id !== "state::list_keys" || payload.scope !== KV.slots) return;
        r.intercept();
        release();
        await mutation;
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(await mutation).toMatchObject({ success: true });
      expect(restored).toMatchObject({ success: true });
      const current = await r.kv.get(KV.slots, slot.label);
      if (deleting) expect(current).toMatchObject(slot);
      else expect(current).toBeNull();
    });

    it.each(["undo capture", "undo capture with delayed SDK reply", "replacement"])("keeps an append to an extra slot started during %s", async (phase) => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      expect(await r.call("mem::slot-create", { label: "extra", content: "before" })).toMatchObject({ success: true });
      const append = () => r.call("mem::slot-append", { label: "extra", text: "live" });
      let delayed: ReturnType<typeof delayWriteReply> | undefined;
      let pending: Promise<unknown> | undefined;
      r.intercept(async (id, payload) => {
        if (payload.scope !== KV.slots) return;
        if (phase !== "replacement" && id === "state::list_keys" && !delayed) {
          delayed = delayWriteReply(r, phase === "undo capture with delayed SDK reply" ? "state::set" : undefined);
          pending = append();
          await delayed.visible;
        }
        if (id === "state::set" && payload.key === "persona") {
          r.intercept();
          delayed?.release();
          expect(await (pending ?? append())).toMatchObject({ success: true });
        }
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(restored).toMatchObject({ success: true });
      const undo = JSON.parse(r.git("show", `${restored.previousCommit}:state.json`));
      expect(undo.keyed[KV.slots].extra.content).toBe(phase === "replacement" ? "before" : "before\nlive");
      expect(await r.kv.get(KV.slots, "extra")).toMatchObject({ content: "before\nlive" });
    });

    it("keeps a slot started during one restore and saved during the next restore's undo capture", async () => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      const restore = () => r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      let started!: () => void;
      let release!: () => void;
      const writing = new Promise<void>(resolve => { started = resolve; });
      const persist = new Promise<void>(resolve => { release = resolve; });
      let creation: Promise<unknown> | undefined;
      r.intercept(async (id, payload) => {
        if (id !== "state::set" || payload.scope !== KV.slots || payload.key !== "persona") return;
        r.intercept(async (id, payload) => {
          if (id !== "state::set" || payload.scope !== KV.slots || payload.key !== "extra") return;
          started();
          await persist;
        });
        creation = r.call("mem::slot-create", { label: "extra", content: "live" });
        await writing;
      });
      expect(await restore()).toMatchObject({ success: true });
      expect(await r.kv.get(KV.slots, "extra")).toBeNull();
      r.intercept(async (id, payload) => {
        if (id !== "state::list_keys" || payload.scope !== KV.slots) return;
        r.intercept();
        release();
        expect(await creation).toMatchObject({ success: true });
      });
      const restored = await restore();
      expect(restored).toMatchObject({ success: true });
      expect(JSON.parse(r.git("show", `${restored.previousCommit}:state.json`)).keyed[KV.slots].extra.content).toBe("live");
      expect(await r.kv.get(KV.slots, "extra")).toMatchObject({ content: "live" });
    });

    it("keeps a slot deleted while Git is reading the target archive", async () => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      const restore = () => r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      const restoring = restore();
      // Both the busy check and the in-memory delete finish before Git can deliver its I/O callback.
      expect(await restore()).toMatchObject({ success: false, error: expect.stringContaining("Another restore is running") });
      expect(await r.call("mem::slot-delete", { label: "persona" })).toMatchObject({ success: true });
      const restored = await restoring;
      expect(restored).toMatchObject({ success: true });
      expect(JSON.parse(r.git("show", `${restored.previousCommit}:state.json`)).keyed[KV.slots]).not.toHaveProperty("persona");
      expect(await r.kv.get(KV.slots, "persona")).toBeNull();
    });

    it("keeps a pending slot delete that commits during the first restore read", async () => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      let started!: () => void;
      let release!: () => void;
      let committed!: () => void;
      const pending = new Promise<void>(resolve => { started = resolve; });
      const persist = new Promise<void>(resolve => { release = resolve; });
      const visible = new Promise<void>(resolve => { committed = resolve; });
      const remove = r.kv.delete.bind(r.kv);
      vi.spyOn(r.kv, "delete").mockImplementationOnce(async (scope, key) => {
        started();
        await persist;
        await remove(scope, key);
        committed();
      });
      const deletion = r.call("mem::slot-delete", { label: "persona" });
      await pending;
      r.intercept(async (id, payload) => {
        const slotRead = id === "state::get" && payload.scope === KV.slots && payload.key === "persona";
        if (!slotRead && !(id === "state::list" && payload.scope === KV.sessions)) return;
        r.intercept();
        release();
        await visible;
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(await deletion).toMatchObject({ success: true });
      expect(restored).toMatchObject({ success: true });
      expect(await r.kv.get(KV.slots, "persona")).toBeNull();
    });

    it("restores a slot deleted before restore even if the caller receives its reply during undo capture", async () => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      let committed!: () => void;
      let release!: () => void;
      const visible = new Promise<void>(resolve => { committed = resolve; });
      const reply = new Promise<void>(resolve => { release = resolve; });
      const remove = r.kv.delete.bind(r.kv);
      vi.spyOn(r.kv, "delete").mockImplementationOnce(async (scope, key) => {
        await remove(scope, key);
        committed();
        await reply;
      });
      const deletion = r.call("mem::slot-delete", { label: "persona" });
      await visible;
      expect(await r.kv.get(KV.slots, "persona")).toBeNull();
      r.intercept(async (id, payload) => {
        if (id !== "state::list_keys" || payload.scope !== KV.slots) return;
        r.intercept();
        release();
        await deletion;
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(await deletion).toMatchObject({ success: true });
      expect(restored).toMatchObject({ success: true });
      expect(await r.kv.get(KV.slots, "persona")).toMatchObject({ content: "before" });
    });

    it("keeps slot deletes during undo capture while restoring slots already absent at the start", async () => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      await r.kv.set(KV.globalSlots, "shared", { label: "shared", content: "global" });
      await r.kv.set(KV.slots, "archived", { label: "archived", content: "restore me" });
      const { snapshot } = await r.call("mem::snapshot-create");
      expect(await r.call("mem::slot-delete", { label: "archived" })).toMatchObject({ success: true });
      r.intercept(async (id, payload) => {
        if (id !== "state::list_keys" || payload.scope !== KV.slots) return;
        r.intercept();
        for (const label of ["persona", "shared"]) {
          expect(await r.call("mem::slot-delete", { label })).toMatchObject({ success: true });
        }
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(restored).toMatchObject({ success: true });
      expect(await r.kv.get(KV.slots, "persona")).toBeNull();
      expect(await r.kv.get(KV.globalSlots, "shared")).toBeNull();
      expect(await r.kv.get(KV.slots, "archived")).toMatchObject({ content: "restore me" });
    });

    it.each([false, true])("keeps edits and recreations made before undo capture reads the slots (lost recreation: %s)", async (lost) => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      for (const label of ["edited", "appended", "recreated"]) {
        expect(await r.call("mem::slot-create", { label, content: "saved" })).toMatchObject({ success: true });
      }
      const { snapshot } = await r.call("mem::snapshot-create");
      r.intercept(async (id, payload) => {
        if (id !== "state::list_keys" || payload.scope !== KV.slots) return;
        r.intercept();
        expect(await r.call("mem::slot-replace", { label: "edited", content: "live" })).toMatchObject({ success: true });
        expect(await r.call("mem::slot-append", { label: "appended", text: "live" })).toMatchObject({ success: true });
        expect(await r.call("mem::slot-delete", { label: "recreated" })).toMatchObject({ success: true });
        expect(await r.call("mem::slot-create", { label: "recreated", content: "new" })).toMatchObject({ success: true });
        expect(await r.call("mem::slot-create", { label: "fresh", content: "new" })).toMatchObject({ success: true });
        if (lost) {
          r.intercept(async (id, payload) => {
            if (id === "state::set" && payload.scope === KV.slots && payload.key === "persona") {
              await r.kv.delete(KV.slots, "recreated");
            }
          });
        }
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      if (lost) {
        expect(restored).toMatchObject({ success: false, error: expect.stringContaining(KV.slots) });
        return;
      }
      expect(restored).toMatchObject({ success: true });
      expect(await r.kv.get(KV.slots, "recreated")).toMatchObject({ content: "new" });
      expect(await r.kv.get(KV.slots, "edited")).toMatchObject({ content: "live" });
      expect(await r.kv.get(KV.slots, "appended")).toMatchObject({ content: "saved\nlive" });
      expect(await r.kv.get(KV.slots, "fresh")).toMatchObject({ content: "new" });
    });

    it("keeps a slot deleted between undo capture and slot replacement even if it was absent in the undo commit", async () => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      expect(await r.call("mem::slot-delete", { label: "persona" })).toMatchObject({ success: true });
      r.intercept(async (id, payload) => {
        if (id !== "state::set" || payload.scope !== KV.memories) return;
        r.intercept();
        expect(await r.call("mem::slot-create", { label: "persona", content: "live" })).toMatchObject({ success: true });
        expect(await r.call("mem::slot-delete", { label: "persona" })).toMatchObject({ success: true });
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(restored).toMatchObject({ success: true });
      expect(await r.kv.get(KV.slots, "persona")).toBeNull();
    });

    it("keeps slots deleted during indexing but restores slots deleted before the undo commit", async () => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      await r.kv.set(KV.globalSlots, "shared", { label: "shared", content: "global" });
      await r.kv.set(KV.slots, "archived", { label: "archived", content: "restore me" });
      const { snapshot } = await r.call("mem::snapshot-create");
      expect(await r.call("mem::slot-delete", { label: "archived" })).toMatchObject({ success: true });
      await r.kv.set(KV.slots, "persona", { label: "persona", content: "newer" });
      r.intercept(async (id, payload) => {
        if (id !== "state::set" || payload.scope !== KV.memories) return;
        r.intercept();
        for (const label of ["persona", "shared"]) {
          expect(await r.call("mem::slot-delete", { label })).toMatchObject({ success: true });
        }
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(restored).toMatchObject({ success: true });
      expect(await r.kv.get(KV.slots, "persona")).toBeNull();
      expect(await r.kv.get(KV.globalSlots, "shared")).toBeNull();
      expect(await r.kv.get(KV.slots, "archived")).toMatchObject({ content: "restore me" });

      expect(await r.call("mem::snapshot-restore", { commitHash: restored.previousCommit, mode: "replace" })).toMatchObject({ success: true });
      expect(await r.kv.get(KV.slots, "persona")).toMatchObject({ content: "newer" });
      expect(await r.kv.get(KV.globalSlots, "shared")).toMatchObject({ content: "global" });
      expect(await r.kv.get(KV.slots, "archived")).toBeNull();
    });

    it.each([false, true])("keeps a slot deleted after its restore write (earlier deletion: %s)", async (earlyDelete) => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      await r.kv.set(KV.slots, "second", { label: "second", content: "saved" });
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.delete(KV.slots, "second");
      let written = false;
      r.intercept(async (id, payload) => {
        if (earlyDelete && id === "state::set" && payload.scope === KV.memories) {
          expect(await r.call("mem::slot-delete", { label: "persona" })).toMatchObject({ success: true });
        }
        if (id === "state::set" && payload.scope === KV.slots && payload.key === "second") written = true;
        if (written && id === "state::list_keys" && payload.scope === KV.slots) {
          r.intercept();
          expect(await r.call("mem::slot-delete", { label: "second" })).toMatchObject({ success: true });
        }
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(restored).toMatchObject({ success: true });
      expect(written).toBe(true);
      expect(await r.kv.get(KV.slots, "second")).toBeNull();
      expect(await r.kv.get(KV.slots, "persona")).toEqual(earlyDelete ? null : { label: "persona", content: "before" });
    });

    it("waits for a committed slot delete's reply without waiting for its audit", async () => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      let written = false;
      let deletion: Promise<unknown> | undefined;
      let auditPending = false;
      r.intercept(async (id, payload) => {
        if (payload.scope !== KV.slots) return;
        if (id === "state::set" && payload.key === "persona") written = true;
        if (!written || id !== "state::list_keys") return;
        r.intercept(async (id, payload) => {
          if (id !== "state::set" || payload.value?.functionId !== "mem::slot-delete") return;
          auditPending = true;
          await new Promise<void>((resolve) => setImmediate(resolve));
          auditPending = false;
        });
        const remove = r.kv.delete.bind(r.kv);
        let committed!: () => void;
        const visible = new Promise<void>((resolve) => { committed = resolve; });
        vi.spyOn(r.kv, "delete").mockImplementationOnce(async (scope, key) => {
          await remove(scope, key);
          committed();
          await new Promise<void>((resolve) => setImmediate(resolve));
        });
        deletion = r.call("mem::slot-delete", { label: "persona" });
        await visible;
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      const restoredDuringAudit = auditPending;
      expect(await deletion).toMatchObject({ success: true });
      expect(auditPending).toBe(false);
      expect(restoredDuringAudit).toBe(true);
      expect(await r.kv.get(KV.slots, "persona")).toBeNull();
      expect(restored).toMatchObject({ success: true });
    });

    it("reports a failed delete audit to the caller after removing the slot", async () => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      r.intercept(async (id, payload) => {
        if (id === "state::set" && payload.value?.functionId === "mem::slot-delete") throw new Error("audit unavailable");
      });
      await expect(r.call("mem::slot-delete", { label: "persona" })).rejects.toThrow("audit unavailable");
      expect(await r.kv.get(KV.slots, "persona")).toBeNull();
    });

    it("detects a lost restore write after a temporary slot with the same label was deleted", async () => {
      const r = await setup();
      registerSlotsFunctions(r.sdk as never, r.kv);
      await seed(r.kv);
      await r.kv.set(KV.slots, "archived", { label: "archived", content: "restore me" });
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.delete(KV.slots, "archived");
      let written = false;
      r.intercept(async (id, payload) => {
        if (payload.scope !== KV.slots) return;
        if (id === "state::set" && payload.key === "persona") {
          expect(await r.call("mem::slot-create", { label: "archived", content: "temporary" })).toMatchObject({ success: true });
          expect(await r.call("mem::slot-delete", { label: "archived" })).toMatchObject({ success: true });
        }
        if (id === "state::set" && payload.value.content === "restore me") written = true;
        if (written && id === "state::list_keys") await r.kv.delete(KV.slots, "archived");
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(written).toBe(true);
      expect(restored).toMatchObject({ success: false, previousCommit: expect.any(String), error: expect.stringContaining(KV.slots) });
    });

    it.each([false, true])("checks individual slots if the final listing fails (lost write: %s)", async (lost) => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      let written = false;
      let checked = false;
      r.intercept(async (id, payload) => {
        if (payload.scope !== KV.slots) return;
        if (id === "state::set" && payload.key === "persona") written = true;
        if (written && id === "state::list_keys") {
          if (lost) {
            await r.kv.delete(KV.slots, "persona");
            await r.kv.set(KV.slots, "unrelated", { label: "unrelated" });
          }
          throw new Error("listing unavailable");
        }
        if (written && id === "state::get" && payload.key === "persona") checked = true;
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(restored).toMatchObject(lost ? { success: false, error: expect.stringContaining(KV.slots) } : { success: true });
      expect(checked).toBe(true);
    });

    it("detects a missing slot even when another slot was deleted and a new one was added", async () => {
      const r = await setup();
      await seed(r.kv);
      const separate = await setup();
      registerSlotsFunctions(separate.sdk as never, separate.kv);
      await separate.kv.set(KV.slots, "other", { label: "other", content: "unrelated" });
      await r.kv.set(KV.slots, "other", { label: "other", content: "restore me" });
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.delete(KV.slots, "other");
      r.intercept(async (id, payload) => {
        if (id === "state::set" && payload.scope === KV.memories) {
          await r.kv.delete(KV.slots, "persona");
          await r.kv.set(KV.slots, "late", { label: "late" });
        }
        // A delete in a different store must not excuse a lost write here.
        if (id === "state::list_keys" && payload.scope === KV.slots && await r.kv.get(KV.slots, "other")) {
          expect(await separate.call("mem::slot-delete", { label: "other" })).toMatchObject({ success: true });
          await r.kv.delete(KV.slots, "other");
        }
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(restored).toMatchObject({ success: false, previousCommit: expect.any(String), error: expect.stringContaining(KV.slots) });
      expect(await separate.kv.get(KV.slots, "other")).toBeNull();
    });

    it("keeps a slot that changes while the records are indexed", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.set(KV.slots, "persona", { label: "persona", content: "newer" });
      let edited = false;
      r.intercept(async (id, payload) => {
        if (edited || id !== "state::set" || payload.scope !== KV.memories) return;
        edited = true;
        await r.kv.set(KV.slots, "persona", { label: "persona", content: "edited meanwhile" });
      });
      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" })).toMatchObject({ success: true });
      r.intercept();
      expect(edited).toBe(true);
      expect(await r.kv.get(KV.slots, "persona")).toMatchObject({ content: "edited meanwhile" });
    });

    it("lets no snapshot, other restore or image cleanup in while it runs", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      const commits = () => Number(r.git("rev-list", "--count", "HEAD"));
      let seen: { snapshot: unknown; restore: unknown; commits: number } | undefined;
      let cleaned = false;
      let cleanup: Promise<unknown> | undefined;
      r.intercept(async (id, payload) => {
        if (seen || id !== "state::delete" || payload.scope !== KV.memories) return;
        seen = { snapshot: null, restore: null, commits: commits() };
        seen.snapshot = await r.call("mem::snapshot-create");
        seen.restore = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash });
        cleanup = withKeyedLock("system:cleanupLock", async () => { cleaned = true; });
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(cleaned).toBe(false);
      });
      await r.kv.set(KV.memories, "mem-new", memory("mem-new", "made later"));
      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" })).toMatchObject({ success: true });
      r.intercept();
      await cleanup;
      expect(seen).toMatchObject({
        snapshot: { success: true, message: "Snapshot already in progress" },
        restore: { success: false, error: expect.stringContaining("Another restore is running") },
      });
      expect(commits()).toBe(seen!.commits);
      expect(cleaned).toBe(true);
      expect(await r.call("mem::snapshot-create")).toHaveProperty("snapshot");
    });

    it("changes nothing while another snapshot is being taken", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.set(KV.memories, "mem-new", memory("mem-new", "made later"));
      let refused: { success: boolean } | undefined;
      r.intercept(async (id, payload) => {
        if (refused || id !== "state::list" || payload.scope !== KV.accessLog) return;
        refused = { success: true };
        refused = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      });
      await r.call("mem::snapshot-create");
      r.intercept();
      expect(refused).toMatchObject({ success: false, error: expect.stringContaining("nothing was changed") });
      expect(await r.kv.get(KV.memories, "mem-new")).not.toBeNull();
    });

    it("succeeds, and can be undone, with an access log whose record was forgotten", async () => {
      const r = await setup();
      await seed(r.kv);
      const log = (memoryId: string) => ({ memoryId, count: 1, lastAt: at, recent: [1] });
      for (const id of ["mem-old", "obs-forgotten"]) await r.kv.set(KV.accessLog, id, log(id));
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.set(KV.memories, "mem-new", memory("mem-new", "made later"));
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(restored).toMatchObject({ success: true });
      expect(await r.kv.listKeys(KV.accessLog)).toEqual(["mem-old"]);
      expect(await r.call("mem::snapshot-restore", { commitHash: restored.previousCommit, mode: "replace" })).toMatchObject({ success: true });
      expect(await r.kv.get(KV.memories, "mem-new")).not.toBeNull();
    });

    it("counts the images of the records it saved, not of the store a moment later", async () => {
      const r = await setup();
      await seed(r.kv);
      const shared = join(IMAGES_DIR, "shared.png");
      for (const id of ["obs-a", "obs-b"]) await r.kv.set(KV.observations("session"), id, { ...observation(id, id), imageData: shared, imageRef: shared });
      await r.kv.set(KV.imageRefs, shared, 2);
      let forgotten = false;
      r.intercept(async (id, payload) => {
        // Observations are read by now.
        if (forgotten || id !== "state::list_keys" || payload.scope !== KV.summaries) return;
        forgotten = true;
        await r.kv.delete(KV.observations("session"), "obs-a");
        await r.kv.set(KV.imageRefs, shared, 1);
      });
      const { snapshot } = await r.call("mem::snapshot-create");
      r.intercept();
      expect(forgotten).toBe(true);
      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" })).toMatchObject({ success: true });
      expect(await r.kv.list(KV.observations("session"))).toHaveLength(3);
      expect(await r.kv.get(KV.imageRefs, shared)).toBe(2);
    });

    it.each(["lessons", "profiles", "accessLogs", KV.commits])("refuses a snapshot that has no %s and no count for them", async (name) => {
      const r = await setup();
      await seed(r.kv);
      await r.call("mem::snapshot-create");
      const partial = JSON.parse(readFileSync(join(r.dir, "state.json"), "utf8"));
      for (const part of [partial, partial.keyed, partial.counts]) delete part[name];
      const commitHash = r.archive(partial);
      expect(await r.call("mem::snapshot-restore", { commitHash, mode: "replace" })).toMatchObject({ success: false, error: expect.stringContaining(name) });
      expect(await r.kv.list(KV.lessons)).toHaveLength(1);
    });

    it("restores every store when the import cannot write its audit entry", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.set(KV.slots, "persona", { label: "persona", content: "after" });
      r.intercept(async (id, payload) => {
        if (id === "state::set" && payload.value?.functionId === "mem::import") throw new Error("audit unavailable");
      });
      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" })).toMatchObject({ success: true });
      r.intercept();
      expect(await r.kv.get(KV.slots, "persona")).toMatchObject({ content: "before" });
    });

    it("never leaves a restored image without a count, not even when it is interrupted or refused", async () => {
      const r = await setup();
      await seed(r.kv);
      const path = join(IMAGES_DIR, "kept.png");
      await r.kv.set(KV.observations("session"), "obs-image", { ...observation("obs-image", "image"), imageRef: path });
      await r.kv.set(KV.imageRefs, path, 1);
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.delete(KV.observations("session"), "obs-image");
      await r.kv.delete(KV.imageRefs, path);
      const restore = () => r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace", force: true });

      let listed = 0;
      r.intercept(async (id, payload) => {
        // The snapshot lists the sessions first, then the import does.
        if (id === "state::list" && payload.scope === KV.sessions && ++listed === 2) await r.kv.set(KV.memories, "late", memory("late", "late"));
      });
      expect(await restore()).toMatchObject({ success: false, error: expect.stringContaining("Nothing was changed") });
      expect(await r.kv.get(KV.imageRefs, path)).toBeNull();

      r.intercept(async (id, payload) => {
        if (id === "state::set" && payload.scope === KV.summaries) throw new Error("store unavailable");
      });
      expect(await restore()).toMatchObject({ success: false, previousCommit: expect.any(String) });
      expect(await r.kv.get(KV.observations("session"), "obs-image")).not.toBeNull();
      expect(await r.kv.get<number>(KV.imageRefs, path)).toBeGreaterThanOrEqual(1);
      r.intercept();
    });

    it("returns the undo commit when only the audit entry cannot be written", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      let refused = 0;
      r.intercept(async (id, payload) => {
        if (id !== "state::set" || payload.value?.functionId !== "mem::snapshot-restore") return;
        refused++;
        throw new Error("audit unavailable");
      });
      const restored = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(refused).toBeGreaterThan(0);
      expect(restored).toMatchObject({ success: true, previousCommit: expect.any(String) });
    });

    it("returns the undo commit when a write fails halfway", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.set(KV.memories, "mem-new", memory("mem-new", "made later"));
      let armed = true;
      r.intercept(async (id, payload) => {
        if (armed && id === "state::set" && payload.scope === KV.slots) throw new Error("disk full");
      });
      const failed = await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace" });
      expect(failed).toMatchObject({ success: false, previousCommit: expect.any(String), error: "The restore stopped: disk full" });
      armed = false;
      expect(await r.call("mem::snapshot-restore", { commitHash: failed.previousCommit, mode: "replace" })).toMatchObject({ success: true });
      expect((await r.kv.list<Memory>(KV.memories)).map(({ id }) => id).sort()).toEqual(["mem-new", "mem-old"]);
    });

    it("refuses a snapshot that lost some of its keyed records", async () => {
      const r = await setup();
      await seed(r.kv);
      await r.call("mem::snapshot-create");
      const damaged = JSON.parse(readFileSync(join(r.dir, "state.json"), "utf8"));
      delete damaged.keyed[KV.slots];
      const commitHash = r.archive(damaged);
      expect(await r.call("mem::snapshot-restore", { commitHash, mode: "replace" })).toMatchObject({ success: false, error: expect.stringContaining(KV.slots) });
      expect(await r.kv.get(KV.slots, "persona")).toMatchObject({ content: "before" });
    });

    it("refuses a snapshot from an older version, which would delete stores it never held", async () => {
      const r = await setup();
      await seed(r.kv);
      const commitHash = r.archive({ version: "0.9.39", sessions: [], memories: [], observations: {} });
      expect(await r.call("mem::snapshot-restore", { commitHash, mode: "replace" })).toMatchObject({ success: false, error: expect.stringContaining("merge") });
      expect(await r.kv.list(KV.memories)).toHaveLength(1);
    });

    it("refuses a snapshot whose records do not match its counts", async () => {
      const r = await setup();
      await seed(r.kv);
      await r.call("mem::snapshot-create");
      const damaged = JSON.parse(readFileSync(join(r.dir, "state.json"), "utf8"));
      damaged.memories = [];
      const commitHash = r.archive(damaged);
      expect(await r.call("mem::snapshot-restore", { commitHash, mode: "replace" })).toMatchObject({ success: false, error: expect.stringContaining("memories") });
      expect(await r.kv.list(KV.memories)).toHaveLength(1);
    });

    it("waits for sessions in use unless forced", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.set(KV.sessions, "live", { id: "live", project: "p", cwd: "/p", startedAt: new Date().toISOString(), status: "active", observationCount: 0 });
      const restore = (force?: boolean) => r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash, mode: "replace", force });
      expect(await restore()).toMatchObject({ success: false, activeSessions: 1 });
      expect(await r.kv.get(KV.sessions, "live")).not.toBeNull();
      expect(await restore(true)).toMatchObject({ success: true });
      expect(await r.kv.get(KV.sessions, "live")).toBeNull();
    });

    it("stays a merge by default and says what that leaves in place", async () => {
      const r = await setup();
      await seed(r.kv);
      const { snapshot } = await r.call("mem::snapshot-create");
      await r.kv.set(KV.memories, "mem-new", memory("mem-new", "made later"));
      expect(await r.call("mem::snapshot-restore", { commitHash: snapshot.commitHash })).toMatchObject({ success: true, mode: "merge", note: expect.stringContaining("replace") });
      expect(await r.kv.list(KV.memories)).toHaveLength(2);
    });
  });
});
