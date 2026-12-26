import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateKV } from "../src/state/kv.js";
import { KV } from "../src/state/schema.js";
import { resetGraphGeneration } from "../src/state/graph-generation.js";
import {
  GRAPH_INDEX_MANIFEST_MAX_BYTES, GRAPH_INDEX_MANIFEST_MAX_IDS, GRAPH_INDEX_MIGRATION_KEY,
  GraphIndexMigrationController, getGraphIndexMigrationStatus, graphIndexManifestKey,
  type GraphIndexManifestPage, type GraphIndexMigration,
} from "../src/state/graph-index-migration.js";
import { createGraphIndexReader, getGraphIndexStatus, initializeGraphIndex } from "../src/state/graph-retrieval-index.js";
import type { GraphNode } from "../src/types.js";
import { createHash, randomUUID } from "node:crypto";

const now = "2026-10-14T00:00:00.000Z";
const node = (id: string): GraphNode => ({ id, name: id, type: "concept", properties: {}, sourceObservationIds: ["observation"], createdAt: now });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const hexDigest = (value: string) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const keyPrefix = (buildId: string) => createHash("sha256").update(JSON.stringify(buildId)).digest("base64url").slice(0, 10);

async function legacyIndex(kv: StateKV, rows: Map<string, Map<string, unknown>>, schema: 2 | 3 | 4 | 5) {
  const control = await initializeGraphIndex(kv, { status: "ready" });
  rows.get(KV.graphRetrievalControl)!.set("current", { ...control, schema });
  await kv.set(KV.graphNodes, "a", node("a"));
  await kv.set(KV.graphNodes, "b", node("b"));
  await kv.set(KV.graphNodes, "stale", { ...node("stale"), stale: true });
  await kv.set(KV.graphNodes, "gone", node("gone"));
  await kv.set(KV.graphNodes, "emptied", { ...node("emptied"), sourceObservationIds: ["only-emptied"] });
  await kv.set(KV.graphNodes, "emptied", { ...node("emptied"), stale: true });
  await kv.set(KV.graphEdges, "e", { id: "e", type: "uses", sourceNodeId: "a", targetNodeId: "b", weight: 1, sourceObservationIds: ["observation"], createdAt: now });
  const indexed = (await getGraphIndexStatus(kv))!;
  rows.get(KV.graphNodes)!.delete("gone");
  expect(indexed).toMatchObject({ schema, status: "ready", nodes: 3, edges: 1 });
  expect(oldKeys(rows, schema === 5 ? keyPrefix(control.buildId) : control.buildId).length).toBeGreaterThan(20);
  return indexed;
}

function oldKeys(rows: Map<string, Map<string, unknown>>, prefix: string): string[] {
  return [...rows].filter(([scope]) => scope.startsWith(KV.graphRetrievalData)).flatMap(([, keys]) => [...keys.keys()].filter((key) => key.startsWith(`${prefix}:`)));
}

function setup() {
  const rows = new Map<string, Map<string, unknown>>();
  const calls: Array<{ fn: string; scope: string; key?: string; value?: unknown }> = [];
  let intercept: ((fn: string, payload: any) => Promise<void> | void) | undefined;
  const sdk = { trigger: async ({ function_id: fn, payload }: any) => {
    calls.push({ fn, ...structuredClone(payload) });
    await intercept?.(fn, payload);
    const scope = rows.get(payload.scope) ?? new Map<string, unknown>();
    if (fn === "state::get") return structuredClone(scope.get(payload.key) ?? null);
    if (fn === "state::list") return structuredClone([...scope.values()]);
    if (fn === "state::list_keys") return { keys: [...scope.keys()] };
    if (fn === "state::set") { scope.set(payload.key, structuredClone(payload.value)); rows.set(payload.scope, scope); return payload.value; }
    if (fn === "state::delete") { scope.delete(payload.key); return; }
    throw new Error(`Unexpected ${fn}`);
  } };
  const kv = new StateKV(sdk as never);
  return { kv, rows, calls, sdk, controller: new GraphIndexMigrationController(kv), intercept: (f?: typeof intercept) => { intercept = f; } };
}

describe("explicit graph index migration", () => {
  it("keeps legacy status and boot read-only without a snapshot or graph listing", async () => {
    const { kv, controller, calls, rows } = setup();
    rows.set(KV.graphNodes, new Map([["old", node("old")]]));
    expect(await controller.status()).toMatchObject({ state: "needs-migration", ready: false, coverage: "unknown" });
    await controller.resumeOnBoot();
    expect(calls.some((call) => call.fn.startsWith("state::list") || call.fn === "state::set" || call.scope === KV.graphSnapshot)).toBe(false);
    await expect(controller.start()).rejects.toThrow("allowLegacyScan");
    expect(calls.some((call) => call.fn.startsWith("state::list") || call.fn === "state::set")).toBe(false);
    expect(await getGraphIndexMigrationStatus(kv)).toHaveProperty("ready", false);
  });

  it("writes intent before discovery, returns promptly and joins duplicate requests", async () => {
    const { controller, rows, calls, intercept } = setup();
    rows.set(KV.graphNodes, new Map([["old", node("old")]]));
    const entered = deferred(); const release = deferred();
    intercept(async (fn, payload) => {
      if (fn === "state::list_keys" && payload.scope === KV.graphNodes) { entered.resolve(); await release.promise; }
    });
    const first = await controller.start({ allowLegacyScan: true });
    await entered.promise;
    expect(first).toMatchObject({ state: "discovering", sealed: false });
    expect((await controller.start({ allowLegacyScan: true })).jobId).toBe(first.jobId);
    expect((await controller.start({ resume: true })).jobId).toBe(first.jobId);
    const intent = calls.findIndex((call) => call.fn === "state::set" && call.scope === KV.graphIndexMigration);
    const scan = calls.findIndex((call) => call.fn.startsWith("state::list") && call.scope === KV.graphNodes);
    expect(intent).toBeGreaterThanOrEqual(0); expect(intent).toBeLessThan(scan);
    release.resolve(); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: true, processed: 1, total: 1, coverage: "complete" });
    expect(calls.filter((call) => call.fn.startsWith("state::list")).map((call) => call.scope)).toEqual([KV.graphNodes, KV.graphEdges, KV.graphEdgeHistory]);
  });

  it("indexes empty scopes and history without changing the canonical generation or rows", async () => {
    const { controller, kv, rows } = setup();
    rows.set(KV.graphEdgeHistory, new Map([["past", { id: "past", sourceNodeId: "missing-a", targetNodeId: "missing-b", type: "uses", weight: 1, sourceObservationIds: [], createdAt: now, isLatest: false }]]));
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: true, total: 1, historyEdges: 1, nodes: 0, edges: 0 });
    expect(await kv.get(KV.graphControl, "generation")).toBeNull();
    expect(rows.get(KV.graphEdgeHistory)?.size).toBe(1);
  });

  it.each(["discovering", "building"] as const)("keeps %s status during a normal per-record pending write", async (state) => {
    const { controller, rows, calls } = setup();
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    const control = rows.get(KV.graphRetrievalControl)!.get("current") as object;
    const job = rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration;
    rows.get(KV.graphRetrievalControl)!.set("current", { ...control, status: "building", pending: { kind: "node", id: "a" } });
    rows.get(KV.graphIndexMigration)!.set(GRAPH_INDEX_MIGRATION_KEY, { ...job, state, sealed: state === "building" });
    calls.length = 0;
    const status = await controller.status();
    expect(status).toMatchObject({ state, ready: false, coverage: "unknown" });
    expect(status.action).toContain("in progress");
    if (state === "building") expect(status.action).not.toContain("resume");
    else expect(status.action).toContain("If it was interrupted");
    expect(calls.every((call) => call.fn === "state::get")).toBe(true);
  });

  it("leaves interrupted unsealed discovery read-only at boot with an explicit consent hint", async () => {
    const { controller, rows, calls, sdk } = setup();
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    const control = rows.get(KV.graphRetrievalControl)!.get("current") as object;
    const job = rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration;
    rows.get(KV.graphRetrievalControl)!.set("current", { ...control, status: "building" });
    rows.get(KV.graphIndexMigration)!.set(GRAPH_INDEX_MIGRATION_KEY, { ...job, state: "discovering", sealed: false });
    calls.length = 0;
    const restarted = new GraphIndexMigrationController(new StateKV(sdk as never));
    await restarted.resumeOnBoot();
    const status = await restarted.status();
    expect(status).toMatchObject({ state: "discovering", ready: false, sealed: false });
    expect(status.action).toContain("resume --allow-legacy-scan during maintenance");
    expect(calls.every((call) => call.fn === "state::get")).toBe(true);
    await expect(restarted.start({ resume: true })).rejects.toThrow("authorize another complete legacy scan");
  });

  it.each(["control-paused", "batch-pending", "job-error"])("keeps %s fail-closed even when a matching job says building", async (failure) => {
    const { controller, rows } = setup();
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    const control = rows.get(KV.graphRetrievalControl)!.get("current") as object;
    const job = rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration;
    rows.get(KV.graphRetrievalControl)!.set("current", {
      ...control, status: failure === "control-paused" ? "paused" : "building", pending: { kind: "node", id: "a" },
      ...(failure === "batch-pending" ? { batchPending: true } : {}),
    });
    rows.get(KV.graphIndexMigration)!.set(GRAPH_INDEX_MIGRATION_KEY, { ...job, state: "building", ...(failure === "job-error" ? { error: "Storage unavailable" } : {}) });
    expect(await controller.status()).toMatchObject({ state: "paused", ready: false, coverage: "unknown" });
    expect((await controller.status()).action).not.toContain("in progress");
  });

  it("reports and resumes a failed final migration checkpoint after index publication", async () => {
    const { controller, intercept } = setup();
    intercept((fn, payload) => {
      if (fn === "state::set" && payload.scope === KV.graphIndexMigration && payload.value.state === "ready") throw new Error("final checkpoint unavailable");
    });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ state: "paused", ready: false, error: expect.any(String) });
    intercept();
    await controller.start({ resume: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ state: "ready", ready: true, coverage: "complete" });
    expect((await controller.status()).error).toBeUndefined();
  });

  it("bounds manifests by entry count and UTF-8 bytes and cleans them up when ready", async () => {
    const { controller, rows, calls } = setup();
    const ids = Array.from({ length: 300 }, (_, i) => `${i}:` + "界".repeat(300));
    rows.set(KV.graphNodes, new Map(ids.map((id) => [id, node(id)])));
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    const pages = calls
      .filter((call) => call.fn === "state::set" && call.scope === KV.graphIndexManifest)
      .map((call) => call.value as GraphIndexManifestPage);
    expect(pages.length).toBeGreaterThan(3);
    for (const page of pages) {
      expect(page.ids.length).toBeLessThanOrEqual(GRAPH_INDEX_MANIFEST_MAX_IDS);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(GRAPH_INDEX_MANIFEST_MAX_BYTES);
    }
    expect(await controller.status()).toMatchObject({ ready: true, processed: 300 });
    expect(rows.get(KV.graphIndexManifest)?.size ?? 0).toBe(0);
  });

  it("requires renewed consent after an interrupted discovery and never scans at boot", async () => {
    const { controller, kv, calls, rows, intercept, sdk } = setup();
    rows.set(KV.graphNodes, new Map([["old", node("old")]]));
    intercept((fn, payload) => { if (fn === "state::list_keys" && payload.scope === KV.graphEdges) throw new Error("offline"); });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ state: "paused", sealed: false });
    intercept(); calls.length = 0;
    const restarted = new GraphIndexMigrationController(new StateKV(sdk as never));
    await restarted.resumeOnBoot();
    await expect(restarted.start({ resume: true })).rejects.toThrow("authorize another complete legacy scan");
    expect(calls.some((call) => call.fn.startsWith("state::list"))).toBe(false);
    await restarted.start({ resume: true, allowLegacyScan: true }); await restarted.waitForIdle();
    expect(await restarted.status()).toHaveProperty("ready", true);
    expect(await kv.get(KV.graphControl, "generation")).toBeNull();
  });

  it("resumes a sealed manifest after restart without a full scan and rereads current rows", async () => {
    const { controller, rows, calls, intercept, sdk } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")], ["b", node("b")]]));
    let pause = true;
    intercept((fn, payload) => { if (pause && fn === "state::get" && payload.scope === KV.graphNodes && payload.key === "b") throw new Error("crash"); });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ state: "paused", sealed: true, processed: 1 });
    rows.get(KV.graphNodes)!.delete("b");
    pause = false; calls.length = 0;
    const restarted = new GraphIndexMigrationController(new StateKV(sdk as never));
    await restarted.resumeOnBoot(); await restarted.waitForIdle();
    expect(await restarted.status()).toMatchObject({ ready: true, nodes: 1, processed: 2 });
    expect(calls.some((call) => call.fn.startsWith("state::list") || call.scope === KV.graphSnapshot)).toBe(false);
  });

  it("keeps current writer updates, deletes and late inserts while discovery is running", async () => {
    const { controller, kv, rows, intercept } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")], ["b", node("b")]]));
    const entered = deferred(); const release = deferred();
    intercept(async (fn, payload) => {
      if (fn === "state::list_keys" && payload.scope === KV.graphEdgeHistory) { entered.resolve(); await release.promise; }
    });
    await controller.start({ allowLegacyScan: true }); await entered.promise;
    await kv.set(KV.graphNodes, "a", { ...node("a"), name: "current" });
    await kv.delete(KV.graphNodes, "b");
    await kv.set(KV.graphNodes, "late", node("late"));
    release.resolve(); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: true, nodes: 2, total: 2 });
    const reader = (await createGraphIndexReader(kv))!;
    expect(await reader.getNode("a")).toHaveProperty("name", "current");
    expect(await reader.getNode("b")).toBeNull();
    expect(await reader.getNode("late")).toHaveProperty("id", "late");
  });

  it("retries an interrupted build initialization only with renewed discovery consent", async () => {
    const { controller, kv, rows, calls, intercept, sdk } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")]]));
    intercept((fn, payload) => { if (fn === "state::set" && payload.scope === KV.graphRetrievalControl) throw new Error("initialize failure"); });
    await expect(controller.start({ allowLegacyScan: true })).rejects.toThrow("initialize failure");
    expect(await kv.get(KV.graphIndexMigration, GRAPH_INDEX_MIGRATION_KEY)).toMatchObject({ sealed: false });
    intercept(); calls.length = 0;
    const restarted = new GraphIndexMigrationController(new StateKV(sdk as never));
    await restarted.resumeOnBoot();
    await expect(restarted.start({ resume: true })).rejects.toThrow("authorize another complete legacy scan");
    expect(calls.some((call) => call.fn.startsWith("state::list"))).toBe(false);
    await restarted.start({ resume: true, allowLegacyScan: true }); await restarted.waitForIdle();
    expect(await restarted.status()).toMatchObject({ ready: true, nodes: 1 });
  });

  it("replays an unacknowledged cursor idempotently", async () => {
    const { controller, kv, rows, intercept, sdk } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")], ["b", node("b")]]));
    intercept((fn, payload) => {
      if (fn === "state::set" && payload.scope === KV.graphIndexMigration && payload.value.processed > 0) throw new Error("progress not persisted");
    });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    expect(await kv.get<GraphIndexMigration>(KV.graphIndexMigration, GRAPH_INDEX_MIGRATION_KEY)).toMatchObject({ sealed: true, processed: 0 });
    intercept();
    const restarted = new GraphIndexMigrationController(new StateKV(sdk as never));
    await restarted.start({ resume: true }); await restarted.waitForIdle();
    expect(await restarted.status()).toMatchObject({ ready: true, nodes: 2, processed: 2 });
  });

  it.each(["missing", "checksum", "oversized"])("pauses a %s sealed manifest instead of publishing incomplete coverage", async (corruption) => {
    const { controller, kv, rows, intercept } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")]]));
    intercept((fn, payload) => { if (fn === "state::get" && payload.scope === KV.graphIndexManifest) throw new Error("interrupt"); });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    intercept();
    const job = (await kv.get<GraphIndexMigration>(KV.graphIndexMigration, GRAPH_INDEX_MIGRATION_KEY))!;
    const key = graphIndexManifestKey(job.jobId, "nodes", 0);
    if (corruption === "missing") rows.get(KV.graphIndexManifest)!.delete(key);
    else {
      const page = rows.get(KV.graphIndexManifest)!.get(key) as GraphIndexManifestPage;
      if (corruption === "checksum") page.ids[0] = "different";
      else page.ids = Array.from({ length: 129 }, () => "a");
    }
    await controller.start({ resume: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: false, state: "paused", error: expect.stringContaining("manifest") });
    expect((await getGraphIndexStatus(kv))?.status).toBe("building");
  });

  it("keeps late discovery out of a reset generation", async () => {
    const { controller, kv, rows, intercept } = setup();
    rows.set(KV.graphNodes, new Map([["old", node("old")]]));
    const entered = deferred(); const release = deferred();
    intercept(async (fn, payload) => { if (fn === "state::list_keys" && payload.scope === KV.graphNodes) { entered.resolve(); await release.promise; } });
    await controller.start({ allowLegacyScan: true }); await entered.promise;
    await resetGraphGeneration(kv, { version: 1, topNodes: [], topEdges: [], topDegrees: {}, stats: { totalNodes: 0, totalEdges: 0, nodesByType: {}, edgesByType: {} }, updatedAt: now, dirty: false });
    release.resolve(); await controller.waitForIdle();
    expect(rows.get(KV.graphIndexMigration)?.get(GRAPH_INDEX_MIGRATION_KEY)).toMatchObject({ state: "superseded" });
    expect((await controller.status()).jobId).toBeUndefined();
    expect((await controller.status()).nodes ?? 0).toBe(0);
  });

  it("defers sealed legacy journal recovery at boot and permits an explicit replacement build", async () => {
    const { controller, kv, rows, calls, intercept, sdk } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")]]));
    intercept((fn, payload) => { if (fn === "state::get" && payload.scope === KV.graphIndexManifest) throw new Error("interrupt"); });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    intercept();
    const original = (await controller.status()).jobId;
    const control = (await getGraphIndexStatus(kv))!;
    rows.get(KV.graphRetrievalControl)!.set("current", { ...control, batchPending: true });
    rows.set(KV.graphSnapshot, new Map([["current", { version: 1, dirty: true }]]));
    calls.length = 0;
    const restarted = new GraphIndexMigrationController(new StateKV(sdk as never));
    await restarted.resumeOnBoot(); await restarted.waitForIdle();
    expect(await restarted.status()).toMatchObject({ state: "paused", ready: false, error: expect.stringContaining("explicit") });
    expect(calls.some((call) => call.fn.startsWith("state::list") || call.scope === KV.graphSnapshot)).toBe(false);
    await restarted.start({ resume: true }); await restarted.waitForIdle();
    expect(await restarted.status()).toMatchObject({ ready: false, action: expect.stringContaining("migrate --allow-legacy-scan"), error: expect.stringContaining("new build") });
    await restarted.start({ allowLegacyScan: true }); await restarted.waitForIdle();
    expect(await restarted.status()).toMatchObject({ ready: true, nodes: 1 });
    expect((await restarted.status()).jobId).not.toBe(original);
  });

  it.each([4, 3, 2] as const)("upgrades a ready schema %i index on boot and removes every key of the old build", async (schema) => {
    const { controller, kv, rows, calls, sdk } = setup();
    const old = await legacyIndex(kv, rows, schema);
    expect(await controller.status()).toMatchObject({ ready: true, schema, action: expect.stringMatching(/^This index uses an older layout.*rebuilds it in the current layout when it starts.*#index-size-and-memory-use$/) });
    calls.length = 0;
    await controller.resumeOnBoot(); await controller.waitForIdle();
    const upgraded = await controller.status();
    expect(upgraded).toMatchObject({ ready: true, schema: 5, nodes: 2, edges: 1, coverage: "complete" });
    expect(upgraded).not.toHaveProperty("action");
    const listings = calls.flatMap((call, index) => call.fn.startsWith("state::list") && call.scope.startsWith(KV.graphRetrievalData) ? [index] : []);
    const lastLinkedDelete = calls.findLastIndex((call) => call.fn === "state::delete" && String(call.key).startsWith(`${old.buildId}:entry:`));
    expect(listings).toHaveLength(schema === 2 ? 1 : schema === 3 ? 64 : 0);
    expect(listings.every((index) => index > lastLinkedDelete)).toBe(true);
    expect(oldKeys(rows, old.buildId)).toEqual([]);
    expect(rows.get(KV.graphRetrievalControl)?.has(`journal:${old.buildId}`)).toBe(false);
    expect((rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration)).not.toHaveProperty("previous");
    const reader = (await createGraphIndexReader(kv))!;
    expect((await reader.posting("nodes")).ids.sort()).toEqual(["a", "b"]);
    expect((await reader.posting("adjacency", "a")).ids).toEqual(["e"]);
    expect(await reader.getNode("stale")).toBeNull();
    expect(await reader.finish()).toBe(true);
    await new GraphIndexMigrationController(new StateKV(sdk as never)).resumeOnBoot();
    expect((await controller.status()).buildId).toBe(upgraded.buildId);
  });

  it.each(["discovery", "removal", "inventory", "build"] as const)("resumes an upgrade interrupted during %s on the next boot without consent", async (stage) => {
    const { controller, kv, rows, intercept, sdk } = setup();
    const old = await legacyIndex(kv, rows, 3);
    let interrupted = false;
    intercept((fn, payload) => {
      if (interrupted) return;
      const hit = stage === "discovery" ? fn === "state::list_keys" && payload.scope === KV.graphEdges
        : stage === "removal" ? fn === "state::delete" && String(payload.key).startsWith(`${old.buildId}:entry:`)
        : stage === "inventory" ? fn === "state::delete" && String(payload.key).startsWith(`${old.buildId}:entry:${hexDigest("nodes\0")}:`)
        : fn === "state::get" && payload.scope === KV.graphNodes && payload.key === "b";
      if (hit) { interrupted = true; throw new Error("power loss"); }
    });
    await controller.resumeOnBoot(); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: false, state: "paused", error: expect.stringContaining("power loss") });
    const restarted = new GraphIndexMigrationController(new StateKV(sdk as never));
    await restarted.resumeOnBoot(); await restarted.waitForIdle();
    expect(await restarted.status()).toMatchObject({ ready: true, schema: 5, nodes: 2, edges: 1, coverage: "complete" });
    expect(oldKeys(rows, old.buildId)).toEqual([]);
    expect((await (await createGraphIndexReader(kv))!.posting("observation", "observation")).ids.sort()).toEqual(["a", "b"]);
  });

  it("finishes a pending write of the old build before it replaces the control, so none of its entries are left", async () => {
    const { controller, kv, rows, intercept } = setup();
    const old = await legacyIndex(kv, rows, 3);
    let writes = 0;
    intercept((fn, payload) => { if (fn === "state::set" && payload.scope.startsWith(KV.graphRetrievalData) && ++writes === 3) throw new Error("crash"); });
    await expect(kv.set(KV.graphNodes, "late", node("late"))).rejects.toThrow("crash");
    intercept();
    expect(await getGraphIndexStatus(kv)).toMatchObject({ schema: 3, pending: { kind: "node", id: "late" } });
    await controller.resumeOnBoot(); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: true, schema: 5, nodes: 3 });
    expect(oldKeys(rows, old.buildId)).toEqual([]);
  });

  it.each([4, 5] as const)("lists the data scopes of a schema %i build whose half-done write cannot be finished, after an explicit migration", async (schema) => {
    const { controller, kv, rows, intercept } = setup();
    const old = await legacyIndex(kv, rows, schema);
    const prefix = schema === 5 ? keyPrefix(old.buildId) : old.buildId;
    let writes = 0;
    intercept((fn, payload) => { if (fn === "state::set" && payload.scope.startsWith(KV.graphRetrievalData) && ++writes === 3) throw new Error("crash"); });
    await expect(kv.set(KV.graphNodes, "late", node("late"))).rejects.toThrow("crash");
    intercept();
    const journal = rows.get(KV.graphRetrievalControl)!.get(`journal:${old.buildId}`) as { writes: Array<{ key: string }> };
    journal.writes[0]!.key = "not-this-build";
    await expect(controller.resumeOnBoot()).rejects.toThrow("recovery write");
    expect(await getGraphIndexStatus(kv)).toMatchObject({ schema, buildId: old.buildId, pending: { id: "late" } });
    expect(oldKeys(rows, prefix).length).toBeGreaterThan(0);
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    const rebuilt = await controller.status();
    expect(rebuilt).toMatchObject({ ready: true, schema: 5 });
    expect(rebuilt.buildId).not.toBe(old.buildId);
    expect(oldKeys(rows, prefix)).toEqual([]);
  });

  it("finishes an interrupted index write of a current index at startup so graph retrieval is available again", async () => {
    const { controller, kv, rows, intercept } = setup();
    const current = await legacyIndex(kv, rows, 5);
    let writes = 0;
    intercept((fn, payload) => { if (fn === "state::set" && payload.scope.startsWith(KV.graphRetrievalData) && ++writes === 3) throw new Error("crash"); });
    await expect(kv.set(KV.graphNodes, "late", node("late"))).rejects.toThrow("crash");
    intercept();
    expect(await createGraphIndexReader(kv)).toBeNull();
    await controller.resumeOnBoot(); await controller.waitForIdle();
    expect(await getGraphIndexStatus(kv)).toMatchObject({ buildId: current.buildId, status: "ready", nodes: 4 });
    expect(await getGraphIndexStatus(kv)).not.toHaveProperty("pending");
    expect((await (await createGraphIndexReader(kv))!.posting("nodes")).ids).toContain("late");
  });

  it("keeps every replaced build that still holds data until it is removed", async () => {
    const { controller, kv, rows, intercept } = setup();
    const old = await legacyIndex(kv, rows, 3);
    for (let round = 0; round < 6; round++) {
      let interrupted = false;
      intercept((fn, payload) => {
        if (!interrupted && fn === "state::delete" && String(payload.key).startsWith(`${old.buildId}:entry:`)) { interrupted = true; throw new Error("stop"); }
      });
      await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
      expect(await controller.status()).toMatchObject({ state: "paused", error: expect.stringContaining("stop") });
      rows.get(KV.graphRetrievalControl)!.set("current", { ...(await getGraphIndexStatus(kv))!, status: "paused" });
    }
    intercept();
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: true, schema: 5, nodes: 2 });
    expect(oldKeys(rows, old.buildId)).toEqual([]);
  });

  it("removes the journal of every replaced build even after more than 32 replacements", async () => {
    const { controller, kv, rows, intercept } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")], ["b", node("b")]]));
    for (let round = 0; round < 34; round++) {
      intercept((fn, payload) => { if (fn === "state::get" && payload.scope === KV.graphNodes && payload.key === "b") throw new Error("stop"); });
      await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
      expect(await controller.status()).toMatchObject({ state: "paused", processed: 1 });
      rows.get(KV.graphRetrievalControl)!.set("current", { ...(await getGraphIndexStatus(kv))!, status: "paused" });
    }
    intercept();
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    const ready = await controller.status();
    expect(ready).toMatchObject({ ready: true, nodes: 2 });
    expect([...rows.get(KV.graphRetrievalControl)!.keys()].filter((key) => key.startsWith("journal:") && key !== `journal:${ready.buildId}`)).toEqual([]);
    const prefixes = new Set([...rows].filter(([scope]) => scope.startsWith(KV.graphRetrievalData)).flatMap(([, keys]) => [...keys.keys()].map((key) => key.split(":")[0])));
    expect([...prefixes]).toEqual([keyPrefix(ready.buildId!)]);
  });

  it("runs deferred work once the rebuilt index is ready", async () => {
    const { kv, rows } = setup();
    await legacyIndex(kv, rows, 3);
    const ready: string[] = [];
    const controller = new GraphIndexMigrationController(kv, async () => { ready.push((await getGraphIndexStatus(kv))!.status); });
    await controller.resumeOnBoot(); await controller.waitForIdle();
    expect(ready).toEqual(["ready"]);
  });

  it("removes an abandoned build when an explicit migration replaces it", async () => {
    const { controller, kv, rows, intercept } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")], ["b", node("b")]]));
    intercept((fn, payload) => { if (fn === "state::get" && payload.scope === KV.graphNodes && payload.key === "b") throw new Error("interrupt"); });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    const abandoned = await controller.status();
    expect(abandoned).toMatchObject({ state: "paused", processed: 1 });
    expect(oldKeys(rows, keyPrefix(abandoned.buildId!)).length).toBeGreaterThan(0);
    intercept();
    rows.get(KV.graphRetrievalControl)!.set("current", { ...(await getGraphIndexStatus(kv))!, status: "paused" });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    const rebuilt = await controller.status();
    expect(rebuilt).toMatchObject({ ready: true, nodes: 2 });
    expect(oldKeys(rows, keyPrefix(abandoned.buildId!))).toEqual([]);
    expect(oldKeys(rows, keyPrefix(rebuilt.buildId!)).length).toBeGreaterThan(0);
  });

  it("reports the file size of a single-scope index and empties that scope after the boot upgrade", async () => {
    const { controller, kv, rows } = setup();
    const old = await legacyIndex(kv, rows, 2);
    const dataDir = mkdtempSync(join(tmpdir(), "graph-index-size-"));
    const previous = process.env["AGENTMEMORY_DATA_DIR"];
    process.env["AGENTMEMORY_DATA_DIR"] = dataDir;
    try {
      expect(await controller.status()).not.toHaveProperty("singleScopeBytes");
      mkdirSync(join(dataDir, "state_store.db"));
      writeFileSync(join(dataDir, "state_store.db", "mem%3Agraph%3Aretrieval-data.bin"), Buffer.alloc(4096));
      expect(await controller.status()).toMatchObject({ ready: true, singleScopeBytes: 4096 });
      await controller.resumeOnBoot(); await controller.waitForIdle();
      const rebuilt = await controller.status();
      expect(rebuilt).toMatchObject({ ready: true, schema: 5, nodes: 2 });
      expect(rebuilt).not.toHaveProperty("singleScopeBytes");
      expect(rebuilt.buildId).not.toBe(old.buildId);
      expect(rows.get(KV.graphRetrievalData)?.size ?? 0).toBe(0);
    } finally {
      if (previous === undefined) delete process.env["AGENTMEMORY_DATA_DIR"];
      else process.env["AGENTMEMORY_DATA_DIR"] = previous;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("does no discovery when durable intent cannot be written", async () => {
    const { controller, calls, intercept } = setup();
    intercept((fn, payload) => { if (fn === "state::set" && payload.scope === KV.graphIndexMigration) throw new Error("disk failure"); });
    await expect(controller.start({ allowLegacyScan: true })).rejects.toThrow("disk failure");
    expect(calls.some((call) => call.fn.startsWith("state::list"))).toBe(false);
  });

  it("never reuses orphaned journals when a sealed build loses its control", async () => {
    const { controller, kv, rows, calls, intercept, sdk } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")], ["b", node("b")]]));
    intercept((fn, payload) => { if (fn === "state::get" && payload.scope === KV.graphNodes && payload.key === "b") throw new Error("interrupt"); });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    const old = await controller.status();
    expect(old).toMatchObject({ sealed: true, processed: 1 });
    rows.get(KV.graphRetrievalControl)!.delete("current");
    intercept(); calls.length = 0;
    const restarted = new GraphIndexMigrationController(new StateKV(sdk as never));
    await expect(restarted.resumeOnBoot()).rejects.toThrow("sealed build control is missing");
    await expect(restarted.start({ resume: true, allowLegacyScan: true })).rejects.toThrow("sealed build control is missing");
    await expect(restarted.start()).rejects.toThrow("allowLegacyScan");
    expect(calls.some((call) => call.fn === "state::set" || call.fn.startsWith("state::list"))).toBe(false);
    await restarted.start({ allowLegacyScan: true }); await restarted.waitForIdle();
    const ready = await restarted.status();
    expect(ready).toMatchObject({ ready: true, nodes: 2, processed: 2, coverage: "complete" });
    expect(ready.buildId).not.toBe(old.buildId); expect(ready.jobId).not.toBe(old.jobId);
    const reader = (await createGraphIndexReader(kv))!;
    expect((await reader.posting("nodes", "")).ids.sort()).toEqual(["a", "b"]);
    expect(await reader.finish()).toBe(true);
  });

  it.each(["corrupt", "older-schema"])("repairs %s derived control only through an explicit new migration", async (kind) => {
    const { controller, rows, calls, intercept } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")]]));
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    const old = (await controller.status()).jobId;
    const control = rows.get(KV.graphRetrievalControl)!.get("current") as object;
    rows.get(KV.graphRetrievalControl)!.set("current", kind === "corrupt" ? { schema: 999 } : { ...control, schema: 1 });
    calls.length = 0;
    expect(await controller.status()).toMatchObject({
      state: "unavailable", ready: false,
      error: "Invalid graph retrieval index control; run explicit graph-index migration",
    });
    await expect(controller.start({ resume: true })).rejects.toThrow();
    await expect(controller.start()).rejects.toThrow();
    expect(calls.every((call) => call.fn === "state::get")).toBe(true);
    calls.length = 0;
    intercept((fn, payload) => { if (fn === "state::get" && payload.scope === KV.graphRetrievalControl) throw new Error("storage offline"); });
    expect(await controller.status()).toMatchObject({
      state: "unavailable", ready: false,
      error: "Graph index migration stopped after a storage failure. Check the server and resume when storage is available. (storage offline)",
    });
    await expect(controller.start({ allowLegacyScan: true })).rejects.toThrow("storage offline");
    expect(calls.some((call) => call.fn === "state::set" || call.fn.startsWith("state::list"))).toBe(false);
    intercept();
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: true, nodes: 1 });
    expect((await controller.status()).jobId).not.toBe(old);
  });

  it("appends the underlying storage error code and message, truncated to 300 chars", async () => {
    const { controller, intercept } = setup();
    const transportError = Object.assign(new Error("Serialized JSON envelope is too large"), { code: "payload_too_large" });
    intercept((fn, payload) => { if (fn === "state::get" && payload.scope === KV.graphRetrievalControl) throw transportError; });
    const status = await controller.status();
    expect(status).toMatchObject({ state: "unavailable", ready: false });
    expect(status.error).toContain("resume when storage is available. (payload_too_large: Serialized JSON envelope is too large)");
    intercept((fn, payload) => { if (fn === "state::get" && payload.scope === KV.graphRetrievalControl) throw Object.assign(new Error("x".repeat(500)), { code: "boom" }); });
    const truncated = await controller.status();
    expect(truncated.error).toContain("boom: ");
    expect(truncated.error!.length).toBeLessThanOrEqual("Graph index migration stopped after a storage failure. Check the server and resume when storage is available. ()".length + 300);
    expect(truncated.error).not.toContain("x".repeat(301));
  });

  it("fails closed for corrupt descriptors and oversized legacy IDs", async () => {
    const { controller, rows, calls } = setup();
    rows.set(KV.graphIndexMigration, new Map([[GRAPH_INDEX_MIGRATION_KEY, { schema: 999 }]]));
    expect(await controller.status()).toMatchObject({ state: "unavailable", ready: false });
    await expect(controller.start({ allowLegacyScan: true })).rejects.toThrow("state is invalid");
    expect(calls.some((call) => call.fn.startsWith("state::list"))).toBe(false);
    rows.delete(KV.graphIndexMigration);
    const id = "x".repeat(1025); rows.set(KV.graphNodes, new Map([[id, node(id)]]));
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ state: "paused", sealed: false, error: expect.stringContaining("oversized ID") });
  });

  it("checkpoints per page, skips swept builds during build, and purges prior job manifest pages", async () => {
    const { controller, kv, rows, calls, intercept } = setup();
    const old = await legacyIndex(kv, rows, 3);
    const ids = Array.from({ length: 10 }, (_, i) => `extra-${i}`);
    for (const id of ids) rows.get(KV.graphNodes)!.set(id, node(id));
    intercept((fn, payload) => {
      if (fn === "state::get" && payload.scope === KV.graphNodes && payload.key === "extra-5") throw new Error("interrupt");
    });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    const abandoned = await controller.status();
    expect(abandoned.state).toBe("paused");
    expect(rows.get(KV.graphIndexManifest)?.size ?? 0).toBeGreaterThan(0);

    intercept();
    calls.length = 0;
    rows.get(KV.graphRetrievalControl)!.set("current", { ...(await getGraphIndexStatus(kv))!, status: "paused" });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: true });
    expect(rows.get(KV.graphIndexManifest)?.size ?? 0).toBe(0);

    // Checkpoints happen at page/phase/ready transitions, not once per record.
    const buildingSaves = calls.filter(
      (call) => call.fn === "state::set" && call.scope === KV.graphIndexMigration && (call.value as GraphIndexMigration).state === "building",
    );
    expect(buildingSaves.length).toBeLessThan(8);

    // Swept schema < 4 build is not re-probed inside the per-record reconciliation loop.
    const firstManifestGet = calls.findIndex((call) => call.fn === "state::get" && call.scope === KV.graphIndexManifest);
    const oldDataReadsAfterManifest = calls.slice(firstManifestGet).filter(
      (call) => call.fn === "state::get" && call.scope.startsWith(KV.graphRetrievalData) && String(call.key).startsWith(`${old.buildId}:record:`),
    );
    expect(oldDataReadsAfterManifest).toEqual([]);
    expect(oldKeys(rows, old.buildId)).toEqual([]);
  });

  it("falls back to per-record cleanup when a replaced schema < 4 build has unlisted leftover scopes", async () => {
    const { controller, kv, rows, calls, intercept } = setup();
    const old = await legacyIndex(kv, rows, 3);
    intercept((fn, payload) => {
      if ((fn === "state::list" || fn === "state::list_keys") && payload.scope.startsWith(KV.graphRetrievalData)) {
        throw new Error("listing unavailable");
      }
    });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    const status = await controller.status();
    expect(status).toMatchObject({ ready: true });
    expect(status.action).toContain("could not be listed");

    const firstManifestGet = calls.findIndex((call) => call.fn === "state::get" && call.scope === KV.graphIndexManifest);
    const fallbackRecordOps = calls.slice(firstManifestGet).filter(
      (call) => call.scope.startsWith(KV.graphRetrievalData) && String(call.key).startsWith(`${old.buildId}:record:`),
    );
    expect(fallbackRecordOps.length).toBeGreaterThan(0);
    expect(oldKeys(rows, old.buildId).filter((key) => key.startsWith(`${old.buildId}:record:`))).toEqual([]);
  });

  it("cleans high-water manifest pages when a resumed discovery pass writes fewer pages", async () => {
    const { controller, rows, intercept } = setup();
    for (let i = 0; i < 300; i++) {
      rows.set(KV.graphNodes, (rows.get(KV.graphNodes) ?? new Map()).set(`n-${i}`, node(`n-${i}`)));
    }
    intercept((fn, payload) => {
      if ((fn === "state::list" || fn === "state::list_keys") && payload.scope === KV.graphEdges) {
        throw new Error("edge discovery interrupted");
      }
    });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ state: "paused", sealed: false });
    expect(rows.get(KV.graphIndexManifest)?.size).toBe(3);

    for (let i = 50; i < 300; i++) rows.get(KV.graphNodes)!.delete(`n-${i}`);
    intercept();
    await controller.start({ resume: true, allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: true, processed: 50 });
    expect(rows.get(KV.graphIndexManifest)?.size ?? 0).toBe(0);
  });

  it("retains failed manifest cleanups and drains them on resumeOnBoot without rerunning migration", async () => {
    const { controller, kv, rows, calls, intercept } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")]]));
    intercept((fn, payload) => {
      if (fn === "state::delete" && payload.scope === KV.graphIndexManifest) throw new Error("manifest delete failed");
    });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: true });
    expect(rows.get(KV.graphIndexManifest)?.size ?? 0).toBeGreaterThan(0);
    expect((rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration).cleanupManifests?.length).toBeGreaterThan(0);

    intercept();
    calls.length = 0;
    const restarted = new GraphIndexMigrationController(kv);
    await restarted.resumeOnBoot();
    expect(rows.get(KV.graphIndexManifest)?.size ?? 0).toBe(0);
    expect(rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration).not.toHaveProperty("cleanupManifests");
    expect(calls.some((call) => call.fn.startsWith("state::list"))).toBe(false);
    expect(calls.some((call) => call.fn === "state::set" && call.scope.startsWith(KV.graphRetrievalData))).toBe(false);
  });

  it("rejects new migration work rather than dropping pending manifest cleanups when the queue is full", async () => {
    const { controller, kv, rows, intercept } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")]]));
    intercept((fn, payload) => {
      if (fn === "state::delete" && payload.scope === KV.graphIndexManifest) throw new Error("manifest delete failed");
    });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();

    const saved = rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration;
    const queued = Array.from({ length: 31 }, () => ({ jobId: randomUUID(), pages: { nodes: 1, edges: 0, history: 0 } }));
    rows.get(KV.graphIndexMigration)!.set(GRAPH_INDEX_MIGRATION_KEY, { ...saved, cleanupManifests: queued });
    rows.get(KV.graphRetrievalControl)!.set("current", { ...(await getGraphIndexStatus(kv))!, status: "paused" });

    // 31 prior entries + saved.pages would leave zero capacity for a replacement build's own manifest.
    await expect(controller.start({ allowLegacyScan: true })).rejects.toThrow("Too many replaced migration manifests");
    expect((rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration).cleanupManifests).toEqual(queued);

    intercept();
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: true });
    expect(rows.get(KV.graphIndexManifest)?.size ?? 0).toBe(0);
  });

  it("drains older cleanup entries on explicit same-job resume so recovery does not need a restart", async () => {
    const { controller, kv, rows, intercept } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")]]));
    intercept((fn, payload) => {
      if ((fn === "state::list" || fn === "state::list_keys") && payload.scope === KV.graphEdges) throw new Error("interrupt discovery");
    });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();

    const paused = rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration;
    const olderQueued = Array.from({ length: 32 }, () => ({ jobId: randomUUID(), pages: { nodes: 1, edges: 0, history: 0 } }));
    const staleManifestKey = graphIndexManifestKey(olderQueued[0]!.jobId, "nodes", 0);
    rows.get(KV.graphIndexManifest)!.set(staleManifestKey, { schema: 1, jobId: olderQueued[0]!.jobId, phase: "nodes", page: 0, ids: ["stale"], checksum: hexDigest("x") });
    rows.get(KV.graphIndexMigration)!.set(GRAPH_INDEX_MIGRATION_KEY, {
      ...paused,
      pages: { nodes: 0, edges: 0, history: 0 },
      cleanupManifests: olderQueued,
    });

    intercept((fn, payload) => {
      if (fn === "state::delete" && payload.scope === KV.graphIndexManifest) throw new Error("manifest delete failed");
    });
    await expect(controller.start({ resume: true, allowLegacyScan: true })).rejects.toThrow("Too many replaced migration manifests");
    expect((rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration).cleanupManifests).toEqual(olderQueued);

    // Once deletes recover, the same controller drains the older queue during explicit resume and finishes.
    intercept();
    await controller.start({ resume: true, allowLegacyScan: true }); await controller.waitForIdle();
    expect(await controller.status()).toMatchObject({ ready: true, processed: 1 });
    expect(rows.get(KV.graphIndexManifest)?.has(staleManifestKey)).toBe(false);
    expect(rows.get(KV.graphIndexManifest)?.size ?? 0).toBe(0);
    expect(await getGraphIndexStatus(kv)).toMatchObject({ status: "ready", nodes: 1 });
  });

  it("backfills and drains leaked manifests from previously completed ready jobs without repeating deletes", async () => {
    const { controller, kv, rows, calls } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")]]));
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();

    const readyJob = rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration;
    delete readyJob.manifestsCleaned;
    delete readyJob.cleanupManifests;
    const legacyManifestKey = graphIndexManifestKey(readyJob.jobId, "nodes", 0);
    rows.get(KV.graphIndexManifest)!.set(legacyManifestKey, { schema: 1, jobId: readyJob.jobId, phase: "nodes", page: 0, ids: ["a"], checksum: hexDigest("legacy") });

    calls.length = 0;
    const restarted = new GraphIndexMigrationController(kv);
    await restarted.resumeOnBoot();
    expect(rows.get(KV.graphIndexManifest)?.has(legacyManifestKey)).toBe(false);
    expect((rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration).manifestsCleaned).toBe(true);

    calls.length = 0;
    await restarted.resumeOnBoot();
    await restarted.start();
    expect(calls.some((call) => call.fn === "state::delete" || call.fn === "state::set")).toBe(false);
  });

  it("serializes boot manifest cleanup acknowledgment without rolling back live discovery progress", async () => {
    const { controller, kv, rows, intercept } = setup();
    for (let i = 0; i < 130; i++) {
      rows.set(KV.graphNodes, (rows.get(KV.graphNodes) ?? new Map()).set(`n-${i}`, node(`n-${i}`)));
    }
    const oldJobId = randomUUID();
    const oldManifestKey = graphIndexManifestKey(oldJobId, "nodes", 0);
    rows.set(KV.graphIndexManifest, (rows.get(KV.graphIndexManifest) ?? new Map()).set(oldManifestKey, { schema: 1, jobId: oldJobId, phase: "nodes", page: 0, ids: ["old"], checksum: hexDigest("old") }));

    intercept((fn, payload) => {
      if ((fn === "state::list" || fn === "state::list_keys") && payload.scope === KV.graphEdges) throw new Error("interrupt discovery");
    });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();

    const paused = rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration;
    rows.get(KV.graphIndexMigration)!.set(GRAPH_INDEX_MIGRATION_KEY, {
      ...paused,
      cleanupManifests: [
        { jobId: oldJobId, pages: { nodes: 1, edges: 0, history: 0 } },
        ...(paused.cleanupManifests ?? []),
      ],
    });

    const bootDeleting = deferred();
    const releaseBootDelete = deferred();
    let pausedBootDelete = false;
    intercept(async (fn, payload) => {
      if (fn === "state::delete" && payload.scope === KV.graphIndexManifest && payload.key === oldManifestKey && !pausedBootDelete) {
        pausedBootDelete = true;
        bootDeleting.resolve();
        await releaseBootDelete.promise;
      }
      if (fn === "state::set" && payload.scope === KV.graphIndexManifest) {
        releaseBootDelete.resolve();
      }
    });

    const bootController = new GraphIndexMigrationController(kv);
    const bootPromise = bootController.resumeOnBoot();
    await bootDeleting.promise;

    await controller.start({ resume: true, allowLegacyScan: true });
    await controller.waitForIdle();
    releaseBootDelete.resolve();
    await bootPromise;

    const finalJob = rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration;
    expect(finalJob.state).toBe("ready");
    expect(finalJob.processed).toBe(130);
    expect(finalJob.cleanupManifests).toBeUndefined();
    expect(rows.get(KV.graphIndexManifest)?.size ?? 0).toBe(0);
  });

  it("queues and drains manifest pages on resumeOnBoot when stopped after finishGraphIndexBuild before ready save", async () => {
    const { controller, kv, rows, intercept } = setup();
    rows.set(KV.graphNodes, new Map([["a", node("a")]]));
    intercept((fn, payload) => {
      if (fn === "state::set" && payload.scope === KV.graphIndexMigration && payload.value.state === "ready") {
        throw new Error("lost ready checkpoint");
      }
    });
    await controller.start({ allowLegacyScan: true }); await controller.waitForIdle();

    const pausedAfterFinish = rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration;
    expect((await getGraphIndexStatus(kv))?.status).toBe("ready");
    expect(rows.get(KV.graphIndexManifest)?.size ?? 0).toBeGreaterThan(0);

    // Simulate a pre-ready-save crash state ("building" with no error) missing cleanupManifests as well.
    const crashSaved: GraphIndexMigration = { ...pausedAfterFinish, state: "building" };
    delete crashSaved.error;
    delete crashSaved.cleanupManifests;
    rows.get(KV.graphIndexMigration)!.set(GRAPH_INDEX_MIGRATION_KEY, crashSaved);

    intercept();
    const restarted = new GraphIndexMigrationController(kv);
    await restarted.resumeOnBoot();
    expect(rows.get(KV.graphIndexManifest)?.size ?? 0).toBe(0);
    expect((rows.get(KV.graphIndexMigration)!.get(GRAPH_INDEX_MIGRATION_KEY) as GraphIndexMigration).manifestsCleaned).toBe(true);
    expect(await restarted.status()).toMatchObject({ ready: true });
  });
});
