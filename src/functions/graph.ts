import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { getGraphIndexStatus, graphSnapshotReaderOverhead, withGraphSnapshotRebuild } from "../state/graph-retrieval-index.js";
import { readUnrankedAdjacency, queryGraphIndex, GRAPH_OVERVIEW_BYTES, type IndexedGraphQuery } from "./graph-index-query.js";
import { getGraphGeneration, isLegacyGraphState, pinGraphState, resetGraphGeneration } from "../state/graph-generation.js";
import { GraphJournalSizeError, graphVisibility, graphWriteBatch } from "../state/graph-ingestion.js";
import type { IIIClient } from "iii-sdk";
import type {
  GraphNode,
  GraphEdge,
  GraphQueryResult,
  GraphSnapshot,
  CompressedObservation,
  MemoryProvider,
  Session,
} from "../types.js";
import { KV, generateId } from "../state/schema.js";
import { payloadByteLength } from "../state/frame-guard.js";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { GRAPH_EXTRACTION_SYSTEM } from "../prompts/graph-extraction.js";
import { answerBlocks, answerText, blankComments } from "../prompts/xml.js";
import { withinDeadline, withLlmDeadline } from "../providers/_fetch.js";
import {
  batchForGraphPrompt,
  batchWithoutPrompt,
  graphWork,
  markGraphCoverage,
  withCleanFields,
  type GraphPassOutcome,
} from "./graph-extraction.js";
import { isGraphExtractionEnabled } from "../config.js";
import { recordAudit, safeAudit } from "./audit.js";
import { logger } from "../logger.js";
import { scrubRecord } from "./privacy.js";
const DEFAULT_GRAPH_QUERY_LIMIT = 500;

const SNAPSHOT_TOP_NODES = DEFAULT_GRAPH_QUERY_LIMIT;
const SNAPSHOT_KEY = "current";

const LIVE_ENUMERATION_BUDGET_MS = 60_000;
// Optional repair interleaves writes with the reads. Leave headroom within
// the 180 s invocation timeout for the last batch and snapshot publication.
const REBUILD_WITH_REPAIR_BUDGET_MS = 150_000;
const REBUILD_BATCH_SIZE = 64;
// Each record in an indexed graph can require many engine round trips.
// Commit regularly enough to check a caller's deadline between journals.
const MAX_DELTA_RECORDS = 512;
// Publishing an indexed journal makes many state calls per record and cannot be
// interrupted. Leave room to seal the snapshot and save the resume point.
const MAX_INDEXED_IMPORT_RECORDS = 64;
// On slow stores, commit a shorter prefix instead of spending the request
// resolving endpoint IDs that would be lost again on the next retry.
const ENDPOINT_SLICE_MS = 5_000;

export const GRAPH_BUILD_BUDGET_MS = 90_000;
// A batch started within the budget may run this long past it.
const GRAPH_BATCH_GRACE_MS = 60_000;

async function readBefore<T>(deadline: number, read: () => Promise<T>): Promise<T> {
  const remaining = deadline - Date.now();
  const timeout = () => new Error("graph-snapshot-rebuild enumeration exceeded its time budget");
  if (remaining <= 0) throw timeout();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeout()), remaining); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function emptySnapshot(): GraphSnapshot {
  return {
    version: 1,
    topNodes: [],
    topEdges: [],
    topDegrees: {},
    selfLinksExcluded: true,
    stats: {
      totalNodes: 0,
      totalEdges: 0,
      nodesByType: {},
      edgesByType: {},
    },
    updatedAt: new Date(0).toISOString(),
    dirty: true,
  };
}

async function readSnapshot(kv: StateKV): Promise<GraphSnapshot | null> {
  try {
    const snap = await kv.get<GraphSnapshot>(KV.graphSnapshot, SNAPSHOT_KEY);
    if (snap && typeof snap === "object" && snap.version === 1) {
      return snap;
    }
    return null;
  } catch (err) {
    logger.warn("Graph snapshot read failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function readSnapshotStrict(kv: StateKV): Promise<GraphSnapshot | null> {
  let raw: unknown;
  try {
    raw = await kv.get<unknown>(KV.graphSnapshot, SNAPSHOT_KEY);
  } catch (err) {
    logger.warn("Graph snapshot read failed, retrying once", {
      error: err instanceof Error ? err.message : String(err),
    });
    raw = await kv.get<unknown>(KV.graphSnapshot, SNAPSHOT_KEY);
  }
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "object" && (raw as { version?: unknown }).version === 1) {
    return raw as GraphSnapshot;
  }
  throw new Error(
    `Graph snapshot has unknown schema version: ${JSON.stringify(
      (raw as { version?: unknown }).version,
    )}`,
  );
}

// Time out individual reads, never the loop or a write. A late response cannot
// schedule another batch or publish a snapshot after the graph lock is released.
async function* snapshotPages<T extends GraphNode | GraphEdge>(kv: StateKV, scope: string, deadline: number) {
  const keys = await readBefore(deadline, () => kv.listKeys(scope));
  for (let i = 0; i < keys.length; i += REBUILD_BATCH_SIZE) {
    if (i && i % 1024 === 0) await yieldToEventLoop();
    const batch = keys.slice(i, i + REBUILD_BATCH_SIZE);
    const rows = await readBefore(deadline, () =>
      kv.getMany<T>(scope, batch, { concurrency: REBUILD_BATCH_SIZE }),
    );
    yield rows.filter((row, index): row is T => {
      if (row == null) return false;
      if (row.id !== batch[index]) throw new Error("Graph record ID does not match its storage key");
      return true;
    });
  }
}

async function finishRepairs(writes: Promise<unknown>[]) {
  // Do not release the lock on the first failure while sibling writes are in flight.
  const results = await Promise.allSettled(writes);
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

async function rebuildSnapshot(kv: StateKV, repairIndexes: boolean, resetAt?: string): Promise<GraphSnapshot> {
  const deadline = Date.now() + (repairIndexes ? REBUILD_WITH_REPAIR_BUDGET_MS : LIVE_ENUMERATION_BUDGET_MS);
  const snap = emptySnapshot();
  if (resetAt) snap.resetAt = resetAt;
  const legacyResetAt = resetAt && await isLegacyGraphState(kv) ? resetAt : undefined;
  const current = graphVisibility(legacyResetAt);
  const { stats } = snap;
  const degree = new Map<string, number>();
  const live = (edge: GraphEdge) => current(edge) && edge.isLatest !== false;

  // The degree index can itself be stale. Keep counters, not edge payloads,
  // then revisit the edges once the final top 500 are known.
  for await (const edges of snapshotPages<GraphEdge>(kv, KV.graphEdges, deadline)) {
    for (const edge of edges) {
      if (!live(edge)) continue;
      stats.totalEdges++;
      stats.edgesByType[edge.type] = (stats.edgesByType[edge.type] ?? 0) + 1;
      if (edge.sourceNodeId === edge.targetNodeId) continue;
      for (const id of [edge.sourceNodeId, edge.targetNodeId]) degree.set(id, (degree.get(id) ?? 0) + 1);
    }
  }

  const count = (node: GraphNode) => degree.get(node.id) ?? 0;
  for await (const page of snapshotPages<GraphNode>(kv, KV.graphNodes, deadline)) {
    const nodes = page.filter(current);
    stats.totalNodes += nodes.length;
    for (const node of nodes) stats.nodesByType[node.type] = (stats.nodesByType[node.type] ?? 0) + 1;
    snap.topNodes.push(...nodes);
    snap.topNodes.sort((a, b) => count(b) - count(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (snap.topNodes.length > SNAPSHOT_TOP_NODES) snap.topNodes.length = SNAPSHOT_TOP_NODES;
    if (repairIndexes) {
      await finishRepairs(nodes.flatMap(node => [
        kv.set(KV.graphNameIndex, nameIndexKey(node.type, node.name), node.id),
        kv.set(KV.graphNodeDegree, node.id, count(node)),
      ]));
    }
  }
  snap.topDegrees = Object.fromEntries(snap.topNodes.map(node => [node.id, count(node)]));
  snap.countsFromCanonicalRows = true;
  const ids = new Set(snap.topNodes.map(node => node.id));
  // A dense induced subgraph can be larger than the viewer's entire read
  // budget. Never silently publish a truncated set of edges as a complete one.
  snap.dirty = false;
  const overhead = await readBefore(deadline, () => graphSnapshotReaderOverhead(kv));
  let remaining = GRAPH_OVERVIEW_BYTES - overhead - payloadByteLength(snap);
  if (remaining < 0) throw new Error("Ranked nodes exceed the graph overview byte budget. Inspect large records before rebuilding.");
  for await (const page of snapshotPages<GraphEdge>(kv, KV.graphEdges, deadline)) {
    const edges = page.filter(live);
    for (const edge of edges) {
      if (snap.sampleIncomplete) break;
      if (!ids.has(edge.sourceNodeId) || !ids.has(edge.targetNodeId)) continue;
      remaining -= payloadByteLength(edge) + (snap.topEdges.length ? 1 : 0);
      if (remaining < 0) {
        snap.sampleIncomplete = true;
        // An unusable partial sample would consume the indexed fallback's read budget.
        snap.topEdges = [];
        break;
      }
      snap.topEdges.push(edge);
    }
    if (snap.sampleIncomplete && !repairIndexes) break;
    if (repairIndexes) {
      await finishRepairs(edges.map(edge =>
        kv.set(KV.graphEdgeKey, edgeIndexKey(edge.sourceNodeId, edge.targetNodeId, edge.type), edge.id),
      ));
    }
  }
  snap.updatedAt = new Date().toISOString();
  await kv.set(KV.graphSnapshot, SNAPSHOT_KEY, snap);
  return snap;
}

function nameIndexKey(type: string, name: string): string {
  return `${type}|${name}`;
}

function edgeIndexKey(
  sourceNodeId: string,
  targetNodeId: string,
  type: string,
): string {
  return `${sourceNodeId}|${targetNodeId}|${type}`;
}

async function applyDegreeDeltas(
  kv: StateKV,
  batch: ReturnType<typeof graphWriteBatch>,
  snap: GraphSnapshot,
  known: Set<string>,
  added: GraphEdge[],
  current: ReturnType<typeof graphVisibility>,
) {
  // A rebuild corrects the ranking without rewriting auxiliary counters.
  // Keep the starting degrees until every endpoint in this batch is counted.
  const degrees = new Map<string, number>();
  const unranked = new Set<string>();
  for (const edge of added) {
    if (snap.selfLinksExcluded && edge.sourceNodeId === edge.targetNodeId) continue;
    for (const id of [edge.sourceNodeId, edge.targetNodeId]) {
      if (!known.has(id)) unranked.add(id);
      const previous = Object.hasOwn(snap.topDegrees, id) ? snap.topDegrees[id]! : 0;
      degrees.set(id, (degrees.get(id) ?? previous) + 1);
    }
  }

  // The staged links are not in the index yet. Count all prior neighbors before
  // deciding promotions, then reuse the same bounded read to restore old links.
  const edges = new Map(snap.topEdges.map(edge => [edge.id, edge]));
  if (unranked.size) {
    const adjacent = await readUnrankedAdjacency(kv, unranked).catch(() => null);
    if (!adjacent) {
      snap.sampleIncomplete = true;
      // The sample is uncertified, but later imports still rely on the counters.
      for (const id of unranked) {
        const prior = await batch.get<number>(KV.graphNodeDegree, id) ?? 0;
        batch.set(KV.graphNodeDegree, id, prior + degrees.get(id)!);
        degrees.delete(id);
      }
    }
    for (const edge of adjacent?.values() ?? []) {
      if (!current(edge)) continue;
      edges.set(edge.id, batch.staged<GraphEdge>(KV.graphEdges, edge.id) ?? edge);
      if (snap.selfLinksExcluded && edge.sourceNodeId === edge.targetNodeId) continue;
      for (const id of [edge.sourceNodeId, edge.targetNodeId]) {
        if (unranked.has(id)) degrees.set(id, (degrees.get(id) ?? 0) + 1);
      }
    }
  }

  const tail = snap.topNodes[SNAPSHOT_TOP_NODES - 1];
  const cutoff = tail ? snap.topDegrees[tail.id]! : -1;
  for (const [id, degree] of degrees) {
    batch.set(KV.graphNodeDegree, id, degree);
    if (Object.hasOwn(snap.topDegrees, id) || degree <= cutoff) continue;
    const node = await batch.get<GraphNode>(KV.graphNodes, id);
    if (node && current(node)) snap.topNodes.push(node);
  }
  const count = (node: GraphNode) => degrees.get(node.id) ?? snap.topDegrees[node.id] ?? 0;
  snap.topNodes.sort((a, b) => count(b) - count(a));
  snap.topNodes = snap.topNodes.slice(0, SNAPSHOT_TOP_NODES);
  snap.topDegrees = Object.fromEntries(snap.topNodes.map(node => [node.id, count(node)]));
  const ids = new Set(snap.topNodes.map(node => node.id));
  for (const edge of added) edges.set(edge.id, batch.staged<GraphEdge>(KV.graphEdges, edge.id) ?? edge);
  snap.topEdges = [...edges.values()].filter(edge => ids.has(edge.sourceNodeId) && ids.has(edge.targetNodeId));
}

export const MAX_GRAPH_SOURCE_OBSERVATIONS = 32;

export function boundSources(existing: string[], incoming: string[]): string[] {
  const merged = new Set(existing);
  for (const id of incoming) {
    merged.delete(id);
    merged.add(id);
  }
  return [...merged].slice(-MAX_GRAPH_SOURCE_OBSERVATIONS);
}

export function boundRecordSources<R extends object>(record: R): R {
  const sources = (record as { sourceObservationIds?: unknown } | null)?.sourceObservationIds;
  if (!Array.isArray(sources) || sources.length <= MAX_GRAPH_SOURCE_OBSERVATIONS) return record;
  return { ...record, sourceObservationIds: boundSources([], sources as string[]) };
}

function mergeNode(
  existing: GraphNode,
  incoming: GraphNode,
  capturedAt: string,
): GraphNode {
  return {
    ...existing,
    sourceObservationIds: boundSources(
      existing.sourceObservationIds ?? [],
      incoming.sourceObservationIds ?? [],
    ),
    properties: { ...existing.properties, ...incoming.properties },
    updatedAt: capturedAt,
  };
}

function mergeEdge(existing: GraphEdge, incoming: GraphEdge): GraphEdge {
  return {
    ...existing,
    sourceObservationIds: boundSources(
      existing.sourceObservationIds ?? [],
      incoming.sourceObservationIds ?? [],
    ),
  };
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([A-Za-z_][\w:-]*)="([^"]*)"/g;
  let m;
  while ((m = attrRegex.exec(raw)) !== null) {
    attrs[m[1]] = m[2];
  }
  return attrs;
}

// Every graph write costs a round trip per posting it touches, so a repeated
// mention that changes nothing, not even the order that trimming relies on, is
// left alone.
function addsNothing(
  existing: { sourceObservationIds?: string[]; properties?: Record<string, unknown> },
  incoming: { sourceObservationIds?: string[]; properties?: Record<string, unknown> },
): boolean {
  const sources = existing.sourceObservationIds ?? [];
  const merged = boundSources(sources, incoming.sourceObservationIds ?? []);
  return merged.length === sources.length && merged.every((id, index) => id === sources[index]) &&
    Object.entries(incoming.properties ?? {}).every(([key, value]) => existing.properties?.[key] === value);
}

function parseGraphXml(
  response: string,
  observationIds: string[],
): {
  nodes: GraphNode[];
  edges: GraphEdge[];
} {
  const xml = answerText(response, "entities", "relationships");
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const now = new Date().toISOString();

  const entitySelfClose = /<entity\b([^>]*?)\/>/g;
  const entityWithBody = /<entity\b([^>]*[^/])>([\s\S]*?)<\/entity>/g;

  const addEntity = (rawAttrs: string, propsBlock = ""): void => {
    const attrs = parseAttrs(rawAttrs);
    const type = attrs["type"] as GraphNode["type"] | undefined;
    const name = attrs["name"];
    if (!type || !name) return;
    const properties: Record<string, string> = {};
    const propRegex = /<property\s+key="([^"]+)">([^<]*)<\/property>/g;
    let propMatch;
    while ((propMatch = propRegex.exec(propsBlock)) !== null) {
      properties[propMatch[1]] = propMatch[2];
    }
    nodes.push({
      id: generateId("gn"),
      type,
      name,
      properties,
      sourceObservationIds: observationIds,
      createdAt: now,
    });
  };

  let match;
  while ((match = entitySelfClose.exec(xml)) !== null) {
    addEntity(match[1]);
  }
  while ((match = entityWithBody.exec(xml)) !== null) {
    addEntity(match[1], match[2]);
  }

  const relRegex = /<relationship\b([^>]*?)\/>/g;
  while ((match = relRegex.exec(xml)) !== null) {
    const attrs = parseAttrs(match[1]);
    const type = attrs["type"] as GraphEdge["type"] | undefined;
    const sourceName = attrs["source"];
    const targetName = attrs["target"];
    if (!type || !sourceName || !targetName) continue;
    const parsedWeight = parseFloat(attrs["weight"] ?? "");
    const weight = Number.isFinite(parsedWeight) ? parsedWeight : 0.5;

    const sourceNode = nodes.find((n) => n.name === sourceName);
    const targetNode = nodes.find((n) => n.name === targetName);
    if (!sourceNode || !targetNode) continue;
    edges.push({
      id: generateId("ge"),
      type,
      sourceNodeId: sourceNode.id,
      targetNodeId: targetNode.id,
      weight: Math.max(0, Math.min(1, weight)),
      sourceObservationIds: observationIds,
      createdAt: now,
    });
  }

  return { nodes, edges };
}

const HEURISTIC_EDGE_WEIGHT = 0.4;
const MAX_HEURISTIC_EDGES_PER_OBS = 12;

export function extractGraphHeuristics(
  observations: CompressedObservation[],
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const now = new Date().toISOString();
  const nodes: GraphNode[] = [];
  const nodeByKey = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const edgeByPair = new Map<string, GraphEdge>();

  const nodeFor = (
    type: GraphNode["type"],
    name: string,
    obsId: string,
  ): GraphNode | null => {
    const trimmed = name.trim();
    if (!trimmed) return null;
    const key = `${type}\u0000${trimmed.toLowerCase()}`;
    let node = nodeByKey.get(key);
    if (!node) {
      node = {
        id: generateId("gn"),
        type,
        name: trimmed,
        properties: {},
        sourceObservationIds: [obsId],
        createdAt: now,
      };
      nodeByKey.set(key, node);
      nodes.push(node);
    } else if (!node.sourceObservationIds.includes(obsId)) {
      node.sourceObservationIds.push(obsId);
    }
    return node;
  };

  for (const obs of observations) {
    let budget = MAX_HEURISTIC_EDGES_PER_OBS;
    const link = (a: GraphNode | null, b: GraphNode | null): void => {
      if (!a || !b || a.id === b.id) return;
      const pair = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
      const existing = edgeByPair.get(pair);
      if (existing) {
        if (!existing.sourceObservationIds.includes(obs.id)) {
          existing.sourceObservationIds.push(obs.id);
        }
        return;
      }
      if (budget <= 0) return;
      budget -= 1;
      const edge: GraphEdge = {
        id: generateId("ge"),
        type: "related_to",
        sourceNodeId: a.id,
        targetNodeId: b.id,
        weight: HEURISTIC_EDGE_WEIGHT,
        sourceObservationIds: [obs.id],
        createdAt: now,
      };
      edgeByPair.set(pair, edge);
      edges.push(edge);
    };

    const fileNodes = (obs.files ?? []).map((f) =>
      nodeFor("file", f, obs.id),
    );
    const conceptNodes = (obs.concepts ?? []).map((c) =>
      nodeFor("concept", c, obs.id),
    );

    for (const concept of conceptNodes) {
      for (const file of fileNodes) link(concept, file);
    }
    for (let i = 0; i + 1 < conceptNodes.length; i++) {
      link(conceptNodes[i], conceptNodes[i + 1]);
    }
    for (let i = 0; i + 1 < fileNodes.length; i++) {
      link(fileNodes[i], fileNodes[i + 1]);
    }
  }

  return { nodes, edges };
}

const GRAPHIFY_CHECKPOINT = "graphify-resume-v1";
type ImportCheckpoint = { offset: number; stamp: string };

// Keep one bounded cursor. Changed input, limits, generation, snapshot or
// retrieval index make the old prefix unsafe to skip.
async function importStamp(kv: StateKV, importKey: string, offset: number) {
  const snapshot = await readSnapshotStrict(kv);
  const control = await getGraphIndexStatus(kv);
  if (snapshot?.pendingMutation || control?.pending || control?.batchPending) return null;
  const generation = await getGraphGeneration(kv);
  return createHash("sha256").update(JSON.stringify([importKey, offset, generation, snapshot,
    control?.buildId, control?.revision, control?.status])).digest("hex");
}

function isNameOwner(row: GraphNode, id: string, key: string): boolean {
  return row.id === id && !row.stale && nameIndexKey(row.type, row.name) === key;
}

// Each parse produces fresh IDs. Resolve only the endpoints this batch uses,
// so restoring a cursor never requires replaying the entire node prefix.
async function restoreEndpoints(
  kv: StateKV, earlier: ReadonlyMap<string, GraphNode>, remap: Map<string, string>, edges: GraphEdge[], deadline: number,
  resetAt?: string,
) {
  const current = graphVisibility(resetAt);
  const sliceEnd = Date.now() + ENDPOINT_SLICE_MS;
  for (const [index, edge] of edges.entries()) {
    if (index > 0 && Date.now() >= sliceEnd) return index;
    for (const id of [edge.sourceNodeId, edge.targetNodeId]) {
      const node = earlier.get(id);
      if (!node || remap.has(id)) continue;
      if (Date.now() >= deadline) return index;
      const key = nameIndexKey(node.type, node.name);
      const owner = await kv.get<string>(KV.graphNameIndex, key);
      if (Date.now() >= deadline) return index;
      const row = owner && await kv.get<GraphNode>(KV.graphNodes, owner);
      if (!owner || !row || !current(row) || !isNameOwner(row, owner, key)) {
        await kv.delete(KV.graphControl, GRAPHIFY_CHECKPOINT);
        throw new Error("Graph endpoint changed during import. Repeat the import to reconcile the file.");
      }
      remap.set(id, row.id);
    }
  }
  return edges.length;
}

export async function persistGraphDelta(
  kv: StateKV,
  rawNodes: GraphNode[],
  rawEdges: GraphEdge[],
  options: { deadline?: number; importKey?: string } = {},
): Promise<{ newNodeCount: number; newEdgeCount: number; pausedAt?: number }> {
  kv = await pinGraphState(kv);
  const nodes = rawNodes.map((node) => scrubRecord(node));
  const edges = rawEdges.map((edge) => scrubRecord(edge));
  return withKeyedLock("graph:persist", async () => {
    const capturedAt = new Date().toISOString();
    const idRemap = new Map<string, string>();
    let newNodeCount = 0;
    let newEdgeCount = 0;
    // Treat nodes followed by links as a single ordered sequence: all names
    // and endpoint remaps have been resolved by the time a link is persisted.
    const total = nodes.length + edges.length;
    const { importKey, deadline = Infinity } = options;
    const chunkSize = importKey && await getGraphIndexStatus(kv)
      ? MAX_INDEXED_IMPORT_RECORDS : MAX_DELTA_RECORDS;
    const saved = importKey ? await kv.get<ImportCheckpoint>(KV.graphControl, GRAPHIFY_CHECKPOINT) : null;
    let completed = 0;
    if (importKey && saved && Number.isSafeInteger(saved.offset) && saved.offset > 0 && saved.offset < total &&
        typeof saved.stamp === "string" && saved.stamp === await importStamp(kv, importKey, saved.offset)) {
      completed = saved.offset;
    }
    const resetAt = completed && await isLegacyGraphState(kv) ? (await readSnapshotStrict(kv))?.resetAt : undefined;
    const earlier = new Map(nodes.slice(0, completed).map(node => [node.id, node]));
    const apply = async (start: number, end: number): Promise<void> => {
      if (Date.now() >= deadline) return;
      const chunkNodes = nodes.slice(start, end);
      const chunkEdges = edges.slice(Math.max(0, start - nodes.length), Math.max(0, end - nodes.length));
      try {
        const result = await persistGraphChunk(kv, chunkNodes, chunkEdges, idRemap, capturedAt, deadline);
        newNodeCount += result.newNodeCount;
        newEdgeCount += result.newEdgeCount;
        completed = start + result.processed;
      } catch (error) {
        // Only the pre-write size check is safe to retry. A failed write must
        // leave its journal intact for recovery.
        if (!(error instanceof GraphJournalSizeError) || end - start < 2) throw error;
        const mid = Math.floor((start + end) / 2);
        await apply(start, mid);
        if (completed === mid) await apply(mid, end);
      }
    };
    while (completed < total && Date.now() < deadline) {
      let end = Math.min(total, completed + chunkSize);
      if (earlier.size && end > nodes.length) {
        const first = Math.max(nodes.length, completed);
        const links = edges.slice(first - nodes.length, end - nodes.length);
        end = first + await restoreEndpoints(kv, earlier, idRemap, links, deadline, resetAt);
      }
      if (end === completed) break;
      await apply(completed, end);
      if (completed < end) break;
    }
    if (completed < total) {
      if (importKey && completed) {
        const stamp = await importStamp(kv, importKey, completed);
        if (stamp) await kv.set(KV.graphControl, GRAPHIFY_CHECKPOINT, { offset: completed, stamp });
      }
      return { newNodeCount, newEdgeCount, pausedAt: completed };
    }
    if (saved) await kv.delete(KV.graphControl, GRAPHIFY_CHECKPOINT);
    return { newNodeCount, newEdgeCount };
  });
}

async function snapshotForDelta(kv: StateKV): Promise<GraphSnapshot> {
  const saved = await readSnapshotStrict(kv);
  const index = await getGraphIndexStatus(kv);
  if (!index?.snapshotStale || index.status !== "ready" || index.pending || index.batchPending || index.incompleteRecords) {
    return structuredClone(saved) ?? emptySnapshot();
  }

  // Cascades can retire nodes outside the snapshot journal. Use the live
  // counts and leave ranking to indexed reads until a rebuild certifies it.
  const snap = emptySnapshot();
  if (saved?.resetAt) snap.resetAt = saved.resetAt;
  snap.countsFromCanonicalRows = true;
  snap.stats = {
    totalNodes: index.nodes, totalEdges: index.edges,
    nodesByType: { ...index.nodesByType }, edgesByType: { ...index.edgesByType },
  };
  if (index.nodes || index.edges) snap.sampleIncomplete = true;
  return snap;
}

async function persistGraphChunk(
  kv: StateKV, nodes: GraphNode[], edges: GraphEdge[], idRemap: Map<string, string>, capturedAt: string, deadline: number,
) {
  const snap = await snapshotForDelta(kv);
  const legacyResetAt = snap.resetAt && await isLegacyGraphState(kv) ? snap.resetAt : undefined;
  const current = graphVisibility(legacyResetAt);
  let newNodeCount = 0;
  let newEdgeCount = 0;
  const batch = graphWriteBatch(kv);
  const addedEdges: GraphEdge[] = [];
  const known = new Set(snap.topNodes.map(n => n.id));
  // Replayed records also count toward the committed prefix, even when
  // their lookups result in no new writes.
  let processed = 0;
  for (const node of nodes) {
    if (Date.now() >= deadline) break;
    processed++;
    if (legacyResetAt && !current(node)) continue;
    const indexKey = nameIndexKey(node.type, node.name);
    const existingId = await batch.get<string>(KV.graphNameIndex, indexKey);

    let existing: GraphNode | null = null;
    if (existingId) {
      const row = await batch.get<GraphNode>(KV.graphNodes, existingId);
      if (row && isNameOwner(row, existingId, indexKey) && current(row)) {
        existing = row;
      }
    }

    if (existing) {
      idRemap.set(node.id, existing.id);
      if (addsNothing(existing, node)) continue;
      const merged = mergeNode(existing, node, capturedAt);
      batch.set(KV.graphNodes, existing.id, merged);
      // Update topNodes entry if present so a stale clone isn't
      // returned from the snapshot fast path.
      const topIdx = snap.topNodes.findIndex((n) => n.id === existing!.id);
      if (topIdx !== -1) snap.topNodes[topIdx] = merged;
    } else {
      node.sourceObservationIds = boundSources([], node.sourceObservationIds ?? []);
      batch.set(KV.graphNodes, node.id, node);
      batch.set(KV.graphNameIndex, indexKey, node.id);
      batch.set(KV.graphNodeDegree, node.id, 0);
      snap.stats.totalNodes += 1;
      snap.stats.nodesByType[node.type] =
        (snap.stats.nodesByType[node.type] ?? 0) + 1;
      newNodeCount += 1;
      known.add(node.id);
      if (snap.topNodes.length < SNAPSHOT_TOP_NODES) {
        // Degree 0 still beats an empty slot — sit at the tail
        // until edges arrive and promote.
        snap.topNodes.push(node);
        snap.topDegrees[node.id] = 0;
      }
    }
  }

  for (const rawEdge of edges) {
    if (processed < nodes.length || Date.now() >= deadline) break;
    processed++;
    if (legacyResetAt && !current(rawEdge)) continue;
    const edge: GraphEdge = {
      ...rawEdge,
      sourceNodeId: idRemap.get(rawEdge.sourceNodeId) ?? rawEdge.sourceNodeId,
      targetNodeId: idRemap.get(rawEdge.targetNodeId) ?? rawEdge.targetNodeId,
    };
    const eKey = edgeIndexKey(edge.sourceNodeId, edge.targetNodeId, edge.type);
    const keys = [eKey];
    if (edge.type === "related_to" && edge.sourceNodeId !== edge.targetNodeId) {
      keys.push(edgeIndexKey(edge.targetNodeId, edge.sourceNodeId, edge.type));
    }

    // A direct update can retire a row without clearing its lookup key.
    // A bad forward key must not hide a live undirected edge in reverse.
    let existing: GraphEdge | null = null;
    for (const key of keys) {
      const id = await batch.get<string>(KV.graphEdgeKey, key);
      if (!id) continue;
      const row = await batch.get<GraphEdge>(KV.graphEdges, id);
      if (!row || row.id !== id || !current(row) || row.isLatest === false || row.type !== edge.type) continue;
      const direct = row.sourceNodeId === edge.sourceNodeId && row.targetNodeId === edge.targetNodeId;
      const reverse = edge.type === "related_to" &&
        row.sourceNodeId === edge.targetNodeId && row.targetNodeId === edge.sourceNodeId;
      if (!direct && !reverse) continue;
      existing = row;
      break;
    }

    if (existing) {
      if (addsNothing(existing, edge)) continue;
      const merged = mergeEdge(existing, edge);
      batch.set(KV.graphEdges, existing.id, merged);
      // Replace cached topEdges entry too if present.
      const topIdx = snap.topEdges.findIndex((e) => e.id === existing!.id);
      if (topIdx !== -1) snap.topEdges[topIdx] = merged;
    } else {
      edge.sourceObservationIds = boundSources([], edge.sourceObservationIds ?? []);
      batch.set(KV.graphEdges, edge.id, edge);
      batch.set(KV.graphEdgeKey, eKey, edge.id);
      snap.stats.totalEdges += 1;
      snap.stats.edgesByType[edge.type] =
        (snap.stats.edgesByType[edge.type] ?? 0) + 1;
      newEdgeCount += 1;
      addedEdges.push(edge);
    }
  }

  if (addedEdges.length) await applyDegreeDeltas(kv, batch, snap, known, addedEdges, current);

  if (batch.size) {
    snap.updatedAt = capturedAt;
    snap.dirty = false;
    if (payloadByteLength(snap) > GRAPH_OVERVIEW_BYTES) {
      snap.sampleIncomplete = true;
      snap.topEdges = [];
      if (payloadByteLength(snap) > GRAPH_OVERVIEW_BYTES) {
        snap.topNodes = [];
        snap.topDegrees = {};
      }
    }
    // Recovery needs only the staged writes and final snapshot. Avoid storing
    // the previous 4 MiB sample a second time in the journal.
    await batch.commit(emptySnapshot(), snap);
  }

  return { newNodeCount, newEdgeCount, processed };
}

export interface GraphCompactResult {
  nodesScanned: number;
  nodesTrimmed: number;
  edgesScanned: number;
  edgesTrimmed: number;
  historyScanned: number;
  historyTrimmed: number;
  idsRemoved: number;
  snapshotTrimmed: boolean;
  total?: number;
  nextOffset: number | null;
}

export type GraphCompactScope = "nodes" | "edges" | "history" | "snapshot";

export interface GraphCompactOptions {
  scope?: GraphCompactScope;
  offset?: number;
  limit?: number;
  dryRun?: boolean;
}

export const COMPACT_SCOPES: readonly GraphCompactScope[] = ["nodes", "edges", "history", "snapshot"];

export async function compactGraphProvenance(
  kv: StateKV,
  opts: GraphCompactOptions = {},
): Promise<GraphCompactResult> {
  kv = await pinGraphState(kv);
  const { scope } = opts;
  if (scope !== undefined && !COMPACT_SCOPES.includes(scope)) {
    throw new Error(`unknown compact scope: ${String(scope)}`);
  }
  const offset = opts.offset ?? 0;
  const dryRun = opts.dryRun === true;
  const limit = opts.limit ?? Number.POSITIVE_INFINITY;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error(`compact offset must be a non-negative integer: ${String(opts.offset)}`);
  }
  if (!(limit === Number.POSITIVE_INFINITY || (Number.isInteger(limit) && limit > 0))) {
    throw new Error(`compact limit must be a positive integer: ${String(opts.limit)}`);
  }

  const result: GraphCompactResult = {
    nodesScanned: 0,
    nodesTrimmed: 0,
    edgesScanned: 0,
    edgesTrimmed: 0,
    historyScanned: 0,
    historyTrimmed: 0,
    idsRemoved: 0,
    snapshotTrimmed: false,
    nextOffset: null,
  };

  const trimScope = async <R extends { sourceObservationIds: string[] }>(
    listIds: () => Promise<unknown[]>,
    recordScope: string,
  ): Promise<{ scanned: number; trimmed: number }> => {
    const allIds = [...new Set(await listIds())]
      .filter((id): id is string => typeof id === "string")
      .sort();
    const end = Math.min(allIds.length, offset + limit);
    result.total = allIds.length;
    result.nextOffset = end < allIds.length ? end : null;
    let scanned = 0;
    let trimmed = 0;
    for (const id of allIds.slice(offset, end)) {
      await withKeyedLock("graph:persist", async () => {
        const record = await kv.get<R>(recordScope, id);
        if (!record) return;
        scanned += 1;
        const sources = record.sourceObservationIds ?? [];
        if (sources.length <= MAX_GRAPH_SOURCE_OBSERVATIONS) return;
        const bounded = boundSources([], sources);
        result.idsRemoved += sources.length - bounded.length;
        if (!dryRun) await kv.set(recordScope, id, { ...record, sourceObservationIds: bounded });
        trimmed += 1;
      });
    }
    return { scanned, trimmed };
  };

  const trimSnapshot = () =>
    withKeyedLock("graph:persist", async () => {
      const snap = await readSnapshot(kv);
      if (!snap) return;
      const trimList = <R extends { sourceObservationIds: string[] }>(list: R[]) =>
        list.map((r) => {
          const sources = r.sourceObservationIds ?? [];
          if (sources.length <= MAX_GRAPH_SOURCE_OBSERVATIONS) return r;
          result.snapshotTrimmed = true;
          return { ...r, sourceObservationIds: boundSources([], sources) };
        });
      const topNodes = trimList(snap.topNodes);
      const topEdges = trimList(snap.topEdges);
      if (result.snapshotTrimmed && !dryRun) {
        await kv.set(KV.graphSnapshot, SNAPSHOT_KEY, { ...snap, topNodes, topEdges });
      }
    });

  if (scope === undefined || scope === "nodes") {
    const n = await trimScope<GraphNode>(() => kv.list<string>(KV.graphNameIndex), KV.graphNodes);
    result.nodesScanned = n.scanned;
    result.nodesTrimmed = n.trimmed;
  }
  if (scope === undefined || scope === "edges") {
    const e = await trimScope<GraphEdge>(() => kv.list<string>(KV.graphEdgeKey), KV.graphEdges);
    result.edgesScanned = e.scanned;
    result.edgesTrimmed = e.trimmed;
  }
  if (scope === undefined || scope === "history") {
    const h = await trimScope<GraphEdge>(
      async () => (await collectAll<GraphEdge>(kv, KV.graphEdgeHistory)).map((r) => r?.id),
      KV.graphEdgeHistory,
    );
    result.historyScanned = h.scanned;
    result.historyTrimmed = h.trimmed;
  }
  if (scope === undefined || scope === "snapshot") {
    await trimSnapshot();
  }
  if (scope === undefined) {
    delete result.total;
    result.nextOffset = null;
  }
  return result;
}

interface GraphExtractOptions {
  batchSize?: number;
  // After this time only the first batch starts, and not even that one when the
  // caller has made progress elsewhere (`mayStopFirst`).
  deadline?: number;
  mayStopFirst?: boolean;
  // How many of the observations, from the first, were never tried. All when absent.
  fresh?: number;
}

interface GraphBatchResult {
  nodes: number;
  edges: number;
  newNodes: number;
  newEdges: number;
  outcome: GraphPassOutcome;
  llmError?: string;
}

export interface GraphExtractResult {
  success: boolean;
  error?: string;
  nodesAdded: number;
  edgesAdded: number;
  // False when the counts come from file and concept links alone.
  llm: boolean;
  llmFailed?: string;
  batches: number;
  failedBatches: number;
  remaining: number;
}

export interface GraphBuildResult {
  success: boolean;
  busy?: boolean;
  error?: string;
  sessions?: number;
  batches?: number;
  nodes?: number;
  edges?: number;
  failedBatches?: number;
  // Sessions that this build did not finish, including the busy ones.
  remainingSessions?: number;
  // Sessions skipped because their own extraction was already running.
  busySessions?: number;
  // True when the budget ended first. Pass `cursor`, when there is one, to go on
  // from there instead of reading the finished sessions again.
  truncated?: boolean;
  cursor?: string;
  llm?: boolean;
  llmFailed?: string;
}

export function registerGraphFunction(
  sdk: IIIClient,
  state: StateKV,
  provider: MemoryProvider,
): void {
  const kv = state;
  const llmPassEnabled = () =>
    isGraphExtractionEnabled() && !provider.name.includes("noop");

  async function llmPass(prompt: string, obsIds: string[], hardDeadline?: number) {
    const call = () => provider.compress(GRAPH_EXTRACTION_SYSTEM, prompt);
    const response = blankComments(hardDeadline === undefined
      ? await call()
      : await withinDeadline(withLlmDeadline(hardDeadline, call), hardDeadline));
    // An empty block is an answer. A refusal, or a block cut off before its first
    // whole entity, is not, and must not mark the batch as done.
    const parsed = parseGraphXml(response, obsIds);
    const blocks = answerBlocks(response, "entities", "relationships");
    const last = blocks.filter(({ name }) => name === "entities").at(-1);
    const answered = last
      ? last.complete || parseGraphXml(last.content, obsIds).nodes.length > 0
      : blocks.length === 0 && parsed.nodes.length > 0;
    if (!answered) throw new Error("The response has no <entities> block");
    return parsed;
  }

  async function extractBatch(
    kv: StateKV,
    observations: CompressedObservation[],
    prompt: string | undefined,
    hardDeadline?: number,
  ): Promise<GraphBatchResult> {
    const obsIds = observations.map((o) => o.id);
    let nodes: GraphNode[] = [];
    let edges: GraphEdge[] = [];
    try {
      ({ nodes, edges } = extractGraphHeuristics(observations));
    } catch (err) {
      logger.warn("heuristic graph extraction failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    let outcome: GraphPassOutcome = "heuristic";
    let llmError: string | undefined;
    if (prompt !== undefined) {
      try {
        const parsed = await llmPass(prompt, obsIds, hardDeadline);
        nodes = nodes.concat(parsed.nodes);
        edges = edges.concat(parsed.edges);
        outcome = "llm";
      } catch (err) {
        llmError = (err instanceof Error ? err.message : String(err)) || "LLM graph extraction failed";
        // An open breaker refused the call before the provider saw this batch.
        outcome = llmError === "circuit_breaker_open" ? "unavailable" : "failed";
        logger.error("LLM graph extraction failed", { error: llmError, observations: obsIds.length });
      }
    }

    const counts = { nodes: nodes.length, edges: edges.length };
    if (counts.nodes === 0 && counts.edges === 0) return { ...counts, newNodes: 0, newEdges: 0, outcome, llmError };
    const { newNodeCount, newEdgeCount } = await persistGraphDelta(kv, nodes, edges);
    await recordAudit(kv, "observe", "mem::graph-extract", obsIds, {
      nodesExtracted: counts.nodes,
      edgesExtracted: counts.edges,
    });
    return { ...counts, newNodes: newNodeCount, newEdges: newEdgeCount, outcome, llmError };
  }

  // Each batch is stored before the next one starts, so a run that stops early
  // keeps what it has.
  async function extractAll(
    kv: StateKV,
    observations: CompressedObservation[],
    options: GraphExtractOptions,
    onStored?: (batch: CompressedObservation[], outcome: GraphPassOutcome) => Promise<void>,
  ): Promise<GraphExtractResult> {
    const llmEnabled = llmPassEnabled();
    const batches = llmEnabled
      ? batchForGraphPrompt(observations, options.batchSize)
      : batchWithoutPrompt(observations, options.batchSize);
    const { deadline, mayStopFirst = false } = options;
    // A first batch that has to run gets the full grace even when reading the
    // session used up the budget.
    const hardDeadline = deadline === undefined ? undefined : Math.max(deadline, Date.now()) + GRAPH_BATCH_GRACE_MS;
    const total = { nodes: 0, edges: 0, newNodes: 0, newEdges: 0 };
    let done = 0;
    let handled = 0;
    let failedBatches = 0;
    let llmFailed: string | undefined;
    let error: string | undefined;
    let refused = false;
    for (const batch of batches) {
      if ((done > 0 || mayStopFirst) && deadline !== undefined && Date.now() >= deadline) break;
      try {
        const result = await extractBatch(kv, batch.observations, batch.prompt, hardDeadline);
        for (const key of ["nodes", "edges", "newNodes", "newEdges"] as const) total[key] += result[key];
        if (result.llmError) {
          failedBatches++;
          llmFailed ??= result.llmError;
        }
        refused ||= result.outcome === "unavailable";
        await onStored?.(batch.observations, result.outcome);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        logger.error("Graph extraction failed", { error });
        break;
      }
      done++;
      handled += batch.observations.length;
    }
    if (error === undefined && llmFailed && total.nodes === 0 && total.edges === 0) error = llmFailed;
    const summary = {
      nodesAdded: total.nodes,
      edgesAdded: total.edges,
      llm: llmEnabled && !llmFailed,
      ...(llmFailed ? { llmFailed } : {}),
      batches: done,
      failedBatches,
      // While the breaker refuses calls, asking again for tried observations would only
      // hold up the sessions that follow.
      remaining: Math.max(0, (refused ? options.fresh ?? observations.length : observations.length) - handled),
    };
    logger.info("Graph extraction complete", { ...summary, newNodes: total.newNodes, newEdges: total.newEdges });
    return error === undefined ? { success: true, ...summary } : { success: false, error, ...summary };
  }

  const extracting = new Set<string>();

  function extractSession(sessionId: string, options: GraphExtractOptions): Promise<GraphExtractResult> {
    return withKeyedLock(`graph:extract:${sessionId}`, async () => {
      extracting.add(sessionId);
      try {
        const kv = await pinGraphState(state);
        const { known, pending, fresh } = await graphWork(kv, sessionId, llmPassEnabled());
        if (pending.length === 0) {
          return { success: true, nodesAdded: 0, edgesAdded: 0, llm: llmPassEnabled(), batches: 0, failedBatches: 0, remaining: 0 };
        }
        return await extractAll(kv, pending, { ...options, fresh }, (batch, outcome) =>
          markGraphCoverage(kv, sessionId, known, batch, outcome),
        );
      } finally {
        extracting.delete(sessionId);
      }
    });
  }

  sdk.registerFunction("mem::graph-extract",
    async (data: { observations?: CompressedObservation[]; sessionId?: string }) => {
      if (Array.isArray(data?.observations) && data.observations.length > 0) {
        return extractAll(await pinGraphState(state), data.observations.map(withCleanFields), {});
      }
      if (typeof data?.sessionId === "string" && data.sessionId) return extractSession(data.sessionId, {});
      return { success: false, error: "No observations provided" };
    },
  );

  let building = false;
  // Runs until its budget ends and then reports what is left. Sessions are
  // visited in ID order and every call finishes a session or a batch, so a caller
  // that passes the cursor back always reaches the end.
  sdk.registerFunction("mem::graph-build",
    async (data?: { batchSize?: number; budgetMs?: number; cursor?: string }): Promise<GraphBuildResult> => {
      if (building) {
        return { success: false, busy: true, error: "A graph build is already running. Retry when it has finished." };
      }
      building = true;
      try {
        const budgetMs = Math.min(GRAPH_BUILD_BUDGET_MS, data?.budgetMs ?? GRAPH_BUILD_BUDGET_MS);
        const deadline = Date.now() + budgetMs;
        const sessions = (await state.list<Session>(KV.sessions))
          .map((session) => session?.id)
          .filter((id) => typeof id === "string" && id.length > 0)
          .sort();
        const after = data?.cursor;
        const first = after === undefined ? 0 : sessions.filter((id) => id <= after).length;
        let next = first;
        const total = { batches: 0, nodes: 0, edges: 0, failedBatches: 0, busySessions: 0 };
        let llmFailed: string | undefined;
        let error: string | undefined;
        for (; next < sessions.length; next++) {
          if (Date.now() >= deadline && next > first) break;
          const sessionId = sessions[next]!;
          if (extracting.has(sessionId)) {
            total.busySessions++;
            continue;
          }
          const result = await extractSession(sessionId, {
            batchSize: data?.batchSize, deadline, mayStopFirst: next > first,
          });
          total.batches += result.batches;
          total.nodes += result.nodesAdded;
          total.edges += result.edgesAdded;
          total.failedBatches += result.failedBatches;
          llmFailed ??= result.llmFailed;
          // Anything but a provider failure means that the store is in trouble.
          if (!result.success && result.error !== result.llmFailed) error = result.error;
          if (error !== undefined || result.remaining > 0) break;
        }
        const truncated = next < sessions.length;
        const summary = {
          sessions: sessions.length,
          ...total,
          remainingSessions: sessions.length - next + total.busySessions,
          truncated,
          ...(truncated && next > 0 ? { cursor: sessions[next - 1] } : {}),
          llm: llmPassEnabled() && !llmFailed,
          ...(llmFailed ? { llmFailed } : {}),
        };
        return error === undefined ? { success: true, ...summary } : { success: false, error, ...summary };
      } finally {
        building = false;
      }
    },
  );

  sdk.registerFunction("mem::graph-query",
    async (data: IndexedGraphQuery): Promise<GraphQueryResult> => {
      return queryGraphIndex(state, data);
    },
  );

  sdk.registerFunction("mem::graph-stats", async () => {
    const kv = await pinGraphState(state);
    const index = await getGraphIndexStatus(kv);
    if (!index || index.status !== "ready" || index.pending || index.batchPending) {
      return {
        totalNodes: null, totalEdges: null, nodesByType: {}, edgesByType: {},
        fromSnapshot: false, fromIndex: false, available: false, coverage: "unknown",
        warning: "Graph index counts are unavailable. Run agentmemory graph-index status; legacy stores require an explicit migration.",
      };
    }
    return {
      totalNodes: index.nodes, totalEdges: index.edges,
      nodesByType: index.nodesByType, edgesByType: index.edgesByType,
      fromSnapshot: false, fromIndex: true, available: true,
      coverage: index.incompleteRecords ? "partial" : "complete",
      updatedAt: index.updatedAt,
      ...(index.incompleteRecords || index.otherTypes ? {
        warning: "Counts describe indexed live records; oversized projections may be incomplete and unrecognized types are grouped under other.",
      } : {}),
    };
  });

  sdk.registerFunction(
    "mem::graph-snapshot-rebuild",
    async (data?: { force?: boolean; repairIndexes?: boolean }) => {
      const started = Date.now();
      try {
        const kv = await pinGraphState(state);
        const snap = await withGraphSnapshotRebuild(kv, async () => {
          const existing = await readSnapshotStrict(kv);
          if (!existing && data?.force !== true) return null;
          return rebuildSnapshot(kv, data?.repairIndexes === true, existing?.resetAt);
        });
        if (!snap) {
          return {
            success: false,
            legacyCorpus: true,
            error: "No prior snapshot found. Re-send with `force: true` to build one from the existing graph.",
          };
        }
        const tookMs = Date.now() - started;
        logger.info("Graph snapshot rebuilt", {
          totalNodes: snap.stats.totalNodes,
          totalEdges: snap.stats.totalEdges,
          topNodes: snap.topNodes.length,
          topEdges: snap.topEdges.length,
          tookMs,
        });
        return {
          success: true,
          ...snap.stats,
          topNodes: snap.topNodes.length,
          topEdges: snap.topEdges.length,
          updatedAt: snap.updatedAt,
          ...(snap.sampleIncomplete ? { sampleIncomplete: true } : {}),
          tookMs,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("Graph snapshot rebuild failed", { error: msg });
        return { success: false, error: msg };
      }
    },
  );

  sdk.registerFunction("mem::graph-compact", async (data?: GraphCompactOptions) => {
    const kv = await pinGraphState(state);
    const started = Date.now();
    try {
      const result = await compactGraphProvenance(kv, data ?? {});
      const tookMs = Date.now() - started;
      logger.info("Graph provenance compacted", { ...result, tookMs });
      if (result.idsRemoved > 0) {
        await safeAudit(kv, "graph_compact", "mem::graph-compact", [], {
          scope: data?.scope ?? "all",
          offset: data?.offset,
          limit: data?.limit,
          nodesTrimmed: result.nodesTrimmed,
          edgesTrimmed: result.edgesTrimmed,
          historyTrimmed: result.historyTrimmed,
          idsRemoved: result.idsRemoved,
          snapshotTrimmed: result.snapshotTrimmed,
        });
      }
      return { success: true, ...result, tookMs };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("Graph provenance compaction failed", { error: msg });
      return { success: false, error: msg };
    }
  });

  sdk.registerFunction("mem::graph-reset", async () => {
    const started = Date.now();
    // Publish a fresh namespace without enumerating or deleting the old graph.
    const resetSnapshot: GraphSnapshot = {
      ...emptySnapshot(),
      resetAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      dirty: false,
    };
    await withKeyedLock("graph:persist", () =>
      resetGraphGeneration(kv, resetSnapshot),
    );
    const counts: Record<string, number> = {
      [KV.graphSnapshot]: 1,
    };
    const tookMs = Date.now() - started;
    logger.info("Graph state reset", { counts, tookMs });
    return {
      success: true,
      cleared: counts,
      resetMode: "generation",
      physicalStorageRetained: true,
      message: "The active graph is empty. Previous graph storage is retained; this operation does not reclaim disk space.",
      tookMs,
    };
  });
}
