import { readObservationSession } from "../state/obs-index.js";
import { newestFirst, persistGraphRecords, temporalStart } from "../state/graph-ingestion.js";
import { getGraphIndexStatus } from "../state/graph-retrieval-index.js";
import { backfillPromotedEdges, queryGraphIndex, type IndexedGraphQuery } from "./graph-index-query.js";
import { isLegacyGraphState, pinGraphState, refreshRestorePin, resetGraphGeneration } from "../state/graph-generation.js";
import type { IIIClient } from "iii-sdk";
import type {
  GraphNode,
  GraphEdge,
  PendingForget,
  GraphQueryResult,
  GraphSnapshot,
  CompressedObservation,
  MemoryProvider,
} from "../types.js";
import { KV, generateId } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { isKeyedLockHeld, tryWithKeyedLock, withKeyedLock } from "../state/keyed-mutex.js";
import {
  GRAPH_EXTRACTION_SYSTEM,
  buildGraphExtractionPrompt,
} from "../prompts/graph-extraction.js";
import { isGraphExtractionEnabled } from "../config.js";
import { recordAudit, safeAudit } from "./audit.js";
import { logger } from "../logger.js";
import { scrubRecord } from "./privacy.js";
const DEFAULT_GRAPH_QUERY_LIMIT = 500;

const SNAPSHOT_TOP_NODES = DEFAULT_GRAPH_QUERY_LIMIT;
const SNAPSHOT_KEY = "current";

// This deadline applies only to explicitly requested legacy snapshot rebuilds.
const LIVE_ENUMERATION_BUDGET_MS = 6000;

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error(`${label}: exceeded ${ms}ms budget`)),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (err) => {
        clearTimeout(t);
        reject(err);
      },
    );
  });
}

function emptySnapshot(): GraphSnapshot {
  return {
    version: 1,
    topNodes: [],
    topEdges: [],
    topDegrees: {},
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

function buildSnapshotFromArrays(
  nodes: GraphNode[],
  edges: GraphEdge[],
): GraphSnapshot {
  const liveNodes = nodes.filter((n) => !n.stale);
  const liveEdges = edges.filter((e) => !e.stale && e.isLatest !== false);
  // Build the global degree map once so we can both rank by it AND
  // snapshot the per-top-node values into topDegrees for synchronous
  // re-sort after incremental edge writes.
  const degree = new Map<string, number>();
  for (const e of liveEdges) {
    degree.set(e.sourceNodeId, (degree.get(e.sourceNodeId) ?? 0) + 1);
    degree.set(e.targetNodeId, (degree.get(e.targetNodeId) ?? 0) + 1);
  }
  const ranked = [...liveNodes]
    .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0))
    .slice(0, SNAPSHOT_TOP_NODES);
  const rankedIds = new Set(ranked.map((n) => n.id));
  const topEdges = liveEdges.filter(
    (e) => rankedIds.has(e.sourceNodeId) && rankedIds.has(e.targetNodeId),
  );
  const topDegrees: Record<string, number> = {};
  for (const n of ranked) {
    topDegrees[n.id] = degree.get(n.id) ?? 0;
  }
  const nodesByType: Record<string, number> = Object.create(null);
  for (const n of liveNodes) {
    nodesByType[n.type] = (nodesByType[n.type] || 0) + 1;
  }
  const edgesByType: Record<string, number> = Object.create(null);
  for (const e of liveEdges) {
    edgesByType[e.type] = (edgesByType[e.type] || 0) + 1;
  }
  return {
    version: 1,
    topNodes: ranked,
    topEdges,
    topDegrees,
    stats: {
      totalNodes: liveNodes.length,
      totalEdges: liveEdges.length,
      nodesByType,
      edgesByType,
    },
    updatedAt: new Date().toISOString(),
    dirty: false,
  };
}

const REBUILD_SAFE_NODE_CEILING = 25000;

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

// Mutates `snap` to apply a +1 (or -1) degree delta for nodeId,
// maintaining the top-N ranking. Returns the new degree. Reads /
// writes the per-node degree counter via targeted kv.get/set so we
// never enumerate. Top-N membership flips when:
//   - node's new degree > current min in topNodes AND it's not in
//     topNodes (promote, evict tail if topNodes is full)
//   - node IS in topNodes and its position needs resorting (re-sort
//     topNodes in place)
async function applyDegreeDelta(
  kv: StateKV,
  snap: GraphSnapshot,
  nodeId: string,
  delta: number,
): Promise<number> {
  const prev = (await kv.get<number>(KV.graphNodeDegree, nodeId)) ?? 0;
  const next = Math.max(0, prev + delta);
  await kv.set(KV.graphNodeDegree, nodeId, next);

  const inTop = snap.topNodes.findIndex((n) => n.id === nodeId);
  if (inTop !== -1) {
    // Cache the new degree in topDegrees so the comparator runs
    // synchronously over numbers, not async kv.get calls. Re-sort
    // descending by degree.
    snap.topDegrees[nodeId] = next;
    snap.topNodes.sort(
      (a, b) =>
        (snap.topDegrees[b.id] ?? 0) - (snap.topDegrees[a.id] ?? 0),
    );
    return next;
  }

  if (snap.topNodes.length < SNAPSHOT_TOP_NODES) {
    // Capacity available — fetch + promote.
    const node = await kv.get<GraphNode>(KV.graphNodes, nodeId);
    if (node && !node.stale) {
      snap.topNodes.push(node);
      snap.topDegrees[node.id] = next;
      snap.topNodes.sort(
        (a, b) =>
          (snap.topDegrees[b.id] ?? 0) - (snap.topDegrees[a.id] ?? 0),
      );
    }
    return next;
  }

  // topNodes is full; the cutoff is the tail's cached degree.
  const tailEntry = snap.topNodes[snap.topNodes.length - 1];
  if (!tailEntry) return next;
  const tailDegree = snap.topDegrees[tailEntry.id] ?? 0;
  if (next > tailDegree) {
    const node = await kv.get<GraphNode>(KV.graphNodes, nodeId);
    if (node && !node.stale) {
      const evicted = snap.topNodes.pop();
      if (evicted) delete snap.topDegrees[evicted.id];
      snap.topNodes.push(node);
      snap.topDegrees[node.id] = next;
      snap.topNodes.sort(
        (a, b) =>
          (snap.topDegrees[b.id] ?? 0) - (snap.topDegrees[a.id] ?? 0),
      );
    }
  }
  return next;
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
    ...completeSources(incoming, existing),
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
    ...completeSources(incoming, existing),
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

function parseGraphXml(
  xml: string,
  observationIds: string[],
): {
  nodes: GraphNode[];
  edges: GraphEdge[];
} {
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

export async function persistGraphDelta(
  kv: StateKV,
  rawNodes: GraphNode[],
  rawEdges: GraphEdge[],
  work?: ReturnType<typeof beginGraphWork>,
): Promise<{
  newNodeCount: number;
  newEdgeCount: number;
  acceptedNodeCount: number;
  acceptedEdgeCount: number;
}> {
  kv = await pinGraphState(kv);
  await retryPendingForget(kv);
  const nodes = rawNodes.map((node) => scrubRecord(node));
  const edges = rawEdges.map((edge) => scrubRecord(edge));
  return withKeyedLock("graph:persist", async () => {
    await filterGraphSources(kv, nodes, edges, work?.invalid, work?.modelStart, work?.inputs);
    const snap = (await readSnapshotStrict(kv)) ?? emptySnapshot();
    const legacyResetAt = await isLegacyGraphState(kv) ? snap.resetAt : undefined;
    const capturedAt = new Date().toISOString();
    let newNodeCount = 0;
    let newEdgeCount = 0;
    // Merge-only batches mutate cached topNodes/topEdges entries without
    // changing the counts; track that separately so the snapshot still persists.
    let snapMutated = false;
    const newEdgesForTopCheck: GraphEdge[] = [];
    const known = new Set(snap.topNodes.map(n => n.id));
    // When a freshly-minted node merges into an existing row via the name
    // index, edges in the same batch still reference the fresh id. Remap edge
    // endpoints to the persisted ids so edges never dangle and re-runs hit the
    // same edge-index key instead of duplicating.
    const idRemap = new Map<string, string>();

    for (const node of nodes) {
      const indexKey = nameIndexKey(node.type, node.name);
      const existingId = await kv.get<string>(KV.graphNameIndex, indexKey);

      let existing: GraphNode | null = null;
      if (existingId) {
        existing = await kv.get<GraphNode>(KV.graphNodes, existingId);
        if (
          existing &&
          legacyResetAt &&
          typeof existing.createdAt === "string" &&
          existing.createdAt < legacyResetAt
        ) {
          existing = null;
        }
      }

      if (existing) {
        idRemap.set(node.id, existing.id);
        const merged = mergeNode(existing, node, capturedAt);
        await kv.set(KV.graphNodes, existing.id, merged);
        // Update topNodes entry if present so a stale clone isn't
        // returned from the snapshot fast path.
        const topIdx = snap.topNodes.findIndex((n) => n.id === existing!.id);
        if (topIdx !== -1) {
          snap.topNodes[topIdx] = merged;
          snapMutated = true;
        }
      } else {
        Object.assign(node, completeSources(node));
        node.sourceObservationIds = boundSources([], node.sourceObservationIds ?? []);
        await kv.set(KV.graphNodes, node.id, node);
        await kv.set(KV.graphNameIndex, indexKey, node.id);
        await kv.set(KV.graphNodeDegree, node.id, 0);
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
      const edge: GraphEdge = {
        ...rawEdge,
        sourceNodeId: idRemap.get(rawEdge.sourceNodeId) ?? rawEdge.sourceNodeId,
        targetNodeId: idRemap.get(rawEdge.targetNodeId) ?? rawEdge.targetNodeId,
      };
      const eKey = edgeIndexKey(edge.sourceNodeId, edge.targetNodeId, edge.type);
      const existingId = await kv.get<string>(KV.graphEdgeKey, eKey);

      let existing: GraphEdge | null = null;
      if (existingId) {
        existing = await kv.get<GraphEdge>(KV.graphEdges, existingId);
        if (
          existing &&
          legacyResetAt &&
          typeof existing.createdAt === "string" &&
          existing.createdAt < legacyResetAt
        ) {
          existing = null;
        }
      }

      if (existing) {
        const merged = mergeEdge(existing, edge);
        await kv.set(KV.graphEdges, existing.id, merged);
        // Replace cached topEdges entry too if present.
        const topIdx = snap.topEdges.findIndex((e) => e.id === existing!.id);
        if (topIdx !== -1) {
          snap.topEdges[topIdx] = merged;
          snapMutated = true;
        }
      } else {
        Object.assign(edge, completeSources(edge));
        edge.sourceObservationIds = boundSources([], edge.sourceObservationIds ?? []);
        await kv.set(KV.graphEdges, edge.id, edge);
        await kv.set(KV.graphEdgeKey, eKey, edge.id);
        snap.stats.totalEdges += 1;
        snap.stats.edgesByType[edge.type] =
          (snap.stats.edgesByType[edge.type] ?? 0) + 1;
        newEdgeCount += 1;
        await applyDegreeDelta(kv, snap, edge.sourceNodeId, +1);
        await applyDegreeDelta(kv, snap, edge.targetNodeId, +1);
        newEdgesForTopCheck.push(edge);
      }
    }

    if (newEdgesForTopCheck.length) {
      const ids = new Set(snap.topNodes.map(n => n.id));
      const topEdges = new Map<string, GraphEdge>();
      for (const edge of [...snap.topEdges, ...newEdgesForTopCheck]) {
        if (ids.has(edge.sourceNodeId) && ids.has(edge.targetNodeId)) topEdges.set(edge.id, edge);
      }
      // Existing nodes entering the ranking can have links predating this batch.
      const promoted = [...ids].filter(id => !known.has(id));
      if (promoted.length && !await backfillPromotedEdges(kv, ids, promoted, topEdges).catch(() => false)) {
        snap.sampleIncomplete = true;
      }
      snap.topEdges = [...topEdges.values()];
    }

    if (newNodeCount > 0 || newEdgeCount > 0 || snapMutated) {
      snap.updatedAt = capturedAt;
      snap.dirty = false;
      await kv.set(KV.graphSnapshot, SNAPSHOT_KEY, snap);
    }

    // Accepted rows include merges but exclude forgotten or invalid sources.
    return { newNodeCount, newEdgeCount, acceptedNodeCount: nodes.length, acceptedEdgeCount: edges.length };
  });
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

export function registerGraphFunction(
  sdk: IIIClient,
  state: StateKV,
  provider: MemoryProvider,
): void {
  const kv = state;
  sdk.registerFunction("mem::graph-extract",
    async (data: { observations: CompressedObservation[] }) => {
      if (!data.observations || data.observations.length === 0) {
        return { success: false, error: "No observations provided" };
      }

      const work = beginGraphWork(data.observations);
      try {
        const kv = await pinGraphState(state);
        const obsIds = data.observations.map((o) => o.id);

        let nodes: GraphNode[] = [];
        let edges: GraphEdge[] = [];
        try {
          const heuristic = extractGraphHeuristics(data.observations);
          nodes = heuristic.nodes;
          edges = heuristic.edges;
        } catch (err) {
          logger.warn("heuristic graph extraction failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }

        const llmEnabled =
          isGraphExtractionEnabled() && !provider.name.includes("noop");
        let llmError: string | undefined;
        if (llmEnabled) {
          const prompt = buildGraphExtractionPrompt(
            data.observations.map((o) => ({
              title: o.title,
              narrative: o.narrative,
              concepts: o.concepts,
              files: o.files,
              type: o.type,
            })),
          );
          try {
            const response = await provider.compress(
              GRAPH_EXTRACTION_SYSTEM,
              prompt,
            );
            const parsed = parseGraphXml(response, obsIds);
            work.modelStart = { nodes: nodes.length, edges: edges.length };
            nodes = nodes.concat(parsed.nodes);
            edges = edges.concat(parsed.edges);
          } catch (err) {
            llmError = err instanceof Error ? err.message : String(err);
            logger.error("LLM graph extraction failed", { error: llmError });
          }
        }

        if (nodes.length === 0 && edges.length === 0) {
          return llmError
            ? { success: false, error: llmError }
            : { success: true, nodesAdded: 0, edgesAdded: 0 };
        }

        const { newNodeCount, newEdgeCount, acceptedNodeCount, acceptedEdgeCount } = await persistGraphDelta(
          kv,
          nodes,
          edges,
          work,
        );

        await recordAudit(kv, "observe", "mem::graph-extract", obsIds, {
          nodesExtracted: acceptedNodeCount,
          edgesExtracted: acceptedEdgeCount,
        });

        logger.info("Graph extraction complete", {
          nodes: acceptedNodeCount,
          edges: acceptedEdgeCount,
          newNodes: newNodeCount,
          newEdges: newEdgeCount,
          llm: llmEnabled && !llmError,
        });
        return {
          success: true,
          nodesAdded: acceptedNodeCount,
          edgesAdded: acceptedEdgeCount,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("Graph extraction failed", { error: msg });
        return { success: false, error: msg };
      } finally {
        work.finish();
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
    async (data?: { force?: boolean }) => {
      const kv = await pinGraphState(state);
      const started = Date.now();
      const forceRebuild = data?.force === true;
      try {
        const existing = await readSnapshot(kv);
        if (!existing && !forceRebuild) {
          logger.warn("Graph snapshot rebuild refused: no prior snapshot", {
            hint: "legacy corpus or empty store",
          });
          return {
            success: false,
            legacyCorpus: true,
            error:
              "No prior snapshot found. Rebuild would call kv.list on " +
              "KV.graphNodes/Edges, which heartbeat-crashes the worker " +
              "on corpora past the iii state response budget (~25K nodes). " +
              "Either (a) call POST /agentmemory/graph/reset to drop into " +
              "incremental-only mode and rebuild from new extracts, or " +
              "(b) re-send with `force: true` if you're certain the " +
              "corpus is small.",
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn("Graph snapshot pre-flight read failed", { error: msg });
        // Fall through; the user passed force=true or the snapshot
        // read itself failed (separate problem).
      }

      try {
        const outcome = await withKeyedLock("graph:persist", async () => {
          const [nodes, edges] = await withTimeout(
            Promise.all([
              collectAll<GraphNode>(kv, KV.graphNodes),
              collectAll<GraphEdge>(kv, KV.graphEdges),
            ]),
            LIVE_ENUMERATION_BUDGET_MS,
            "graph-snapshot-rebuild enumeration",
          );

          if (nodes.length > REBUILD_SAFE_NODE_CEILING) {
            return { tooLargeNodeCount: nodes.length };
          }

          const liveNodes = nodes.filter((n) => !n.stale);
          const liveEdges = edges.filter((e) => !e.stale && e.isLatest !== false);
          const degree = new Map<string, number>();
          for (const e of liveEdges) {
            degree.set(e.sourceNodeId, (degree.get(e.sourceNodeId) ?? 0) + 1);
            degree.set(e.targetNodeId, (degree.get(e.targetNodeId) ?? 0) + 1);
          }
          const BATCH_SIZE = 100;
          for (let i = 0; i < liveNodes.length; i += BATCH_SIZE) {
            const batch = liveNodes.slice(i, i + BATCH_SIZE);
            await Promise.all(
              batch.flatMap((n) => [
                kv.set(KV.graphNameIndex, nameIndexKey(n.type, n.name), n.id),
                kv.set(KV.graphNodeDegree, n.id, degree.get(n.id) ?? 0),
              ]),
            );
          }
          for (let i = 0; i < liveEdges.length; i += BATCH_SIZE) {
            const batch = liveEdges.slice(i, i + BATCH_SIZE);
            await Promise.all(
              batch.map((e) =>
                kv.set(
                  KV.graphEdgeKey,
                  edgeIndexKey(e.sourceNodeId, e.targetNodeId, e.type),
                  e.id,
                ),
              ),
            );
          }

          const rebuilt = buildSnapshotFromArrays(nodes, edges);
          await kv.set(KV.graphSnapshot, SNAPSHOT_KEY, rebuilt);
          return { snap: rebuilt };
        });

      if ("tooLargeNodeCount" in outcome) {
        const totalNodes = outcome.tooLargeNodeCount;
        logger.warn("Graph snapshot rebuild aborted: corpus too large", {
          totalNodes,
          ceiling: REBUILD_SAFE_NODE_CEILING,
        });
        return {
          success: false,
          tooLarge: true,
          totalNodes,
          ceiling: REBUILD_SAFE_NODE_CEILING,
          error:
            `Corpus has ${totalNodes} graph nodes; safe-rebuild ceiling ` +
            `is ${REBUILD_SAFE_NODE_CEILING}. Run POST /agentmemory/graph/reset ` +
            `to wipe and let future extracts rebuild incrementally.`,
        };
      }

      const { snap } = outcome;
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
        tookMs,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("Graph snapshot rebuild failed", { error: msg });
      return { success: false, error: msg };
    }
  });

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

// Only a complete, observation-only source list can prove exclusive ownership.
// Legacy rows, imports and overflow must stay conservative across later merges.
function sourceEvidence(ids: string[], complete: boolean) {
  return {
    sourceIdsComplete: complete,
    sourceIdsWitness: complete ? JSON.stringify([...new Set(ids)].sort()) : undefined,
  };
}

// Older writers spread unknown properties even when they replace or cap the IDs.
// Never use a detached flag as authority to physically delete a graph record.
function hasCompleteSources(row: GraphNode | GraphEdge): boolean {
  const ids = row.sourceObservationIds;
  return row.sourceIdsComplete === true && Array.isArray(ids)
    && ids.length <= MAX_GRAPH_SOURCE_OBSERVATIONS
    && row.sourceIdsWitness === sourceEvidence(ids, true).sourceIdsWitness;
}

export function trimmedSourceEvidence(row: GraphNode | GraphEdge, remaining: string[]) {
  return sourceEvidence(remaining, hasCompleteSources(row));
}

export function completeSources(incoming: GraphNode | GraphEdge, existing?: GraphNode | GraphEdge) {
  const ids = incoming.sourceObservationIds ?? [];
  const all = [...(existing?.sourceObservationIds ?? []), ...ids];
  return sourceEvidence(all, ids.length > 0 && incoming.sourceIdsComplete !== false
    && (!existing || hasCompleteSources(existing))
    && new Set(all).size <= MAX_GRAPH_SOURCE_OBSERVATIONS);
}

// An import can restore an ID while an older provider request is still in flight.
// Track only active requests, never persist observation text or an unbounded epoch map.
const graphWork = new Set<Set<string>>();
// The journal is durable. This hint avoids enumerating state on every extraction.
export const pendingGraphCleanup = new Set<string>();
let retryForgetScan = false;
export function deferForgetScan() { retryForgetScan = true; }

type GraphInput = Partial<Omit<CompressedObservation, "type">> & {id: string; type?: string};
function graphInputVersion(row: GraphInput) {
  return JSON.stringify([row.title, row.type, row.narrative, row.concepts ?? [], row.files ?? []]);
}

export function beginGraphWork(inputs: GraphInput[] = []) {
  const invalid = new Set<string>();
  graphWork.add(invalid);
  return { invalid, inputs, modelStart: { nodes: Infinity, edges: Infinity }, finish: () => graphWork.delete(invalid) };
}

export function invalidateGraphWork(id: string) {
  for (const work of graphWork) work.add(id);
}

// Graph traffic can refresh the quarantine without waiting on a session lock.
export async function retryPendingForget(kv: StateKV) {
  if (!retryForgetScan) return;
  const intents = await collectAll<PendingForget>(kv, KV.pendingForget);
  for (const item of intents) pendingGraphCleanup.add(item.sessionId);
  retryForgetScan = false;
}

// Pin archive writes before queueing so a reset wins over an older request.
// Keep validation and writes serialized across sessions. The forget journal
// is shared across generations, so finishSelectiveForget needs the original
// state to pin the active graph under graph:persist when detaching sources.
export async function withRestoreOwnership<T>(state: StateKV, restore: (kv: StateKV) => Promise<T>): Promise<T> {
  const kv = await pinGraphState(state);
  return withKeyedLock("restore:ownership", async () => {
    try {
      return await restore(await refreshRestorePin(kv));
    } finally {
      replacementOwners = undefined;
    }
  });
}

const restoredOwners = "mem:selective-forget:restored";

// Only one restore holds restore:ownership. Its validated writes remain
// serialized. Graph writers can still change markers under graph:persist,
// so mirror those changes for the duration of the replacement.
type Marker = { sessionId?: string };
let replacementOwners: {
  kv: StateKV;
  writes: Map<string, string>;
  markers: Map<string, Marker | null>;
  live: Map<string, string>;
} | undefined;

function mirrorMarker(id: string, marker: Marker | null) {
  if (replacementOwners?.markers.has(id)) replacementOwners.markers.set(id, marker);
  if (marker) replacementOwners?.live.delete(id);
}

// Observation-only imports need not have a session row. Either hint may
// be stale or missing, so check both buckets for an actual conflicting row.
export async function assertObservationBucket(kv: StateKV, id: string, sessionId: string) {
  const restored = await kv.get<{ sessionId: string }>(restoredOwners, id);
  const indexed = await readObservationSession(kv, id);
  for (const owner of new Set([restored?.sessionId, indexed])) {
    if (owner && owner !== sessionId && await kv.get(KV.observations(owner), id)) {
      throw Error("Ambiguous restored observation ID");
    }
  }
}

async function assertRestoreOwner(kv: StateKV, id: string, sessionId: string) {
  const marker = await kv.get<{ sessionId?: string }>(KV.forgottenObservations, id);
  if (marker?.sessionId && marker.sessionId !== sessionId) throw Error("Ambiguous restored observation ID");
  await assertObservationBucket(kv, id, sessionId);
  return marker;
}

export async function validateRestoreOwners(
  kv: StateKV, buckets: Record<string, GraphInput[]>, skip = false,
  graphRows: (GraphNode | GraphEdge)[] = [], retiredSessions?: ReadonlySet<string>,
) {
  const replace = retiredSessions !== undefined;
  const seen = new Map<string, string>();
  const writes = new Map<string, string>();
  const collisions = new Set<string>();
  for (const [sessionId, rows] of Object.entries(buckets)) {
    for (const row of rows) {
      if (row?.id == null || typeof row.id !== "string" || !row.id) continue;
      if (seen.has(row.id) && seen.get(row.id) !== sessionId) collisions.add(row.id);
      seen.set(row.id, sessionId);
      if (skip && await kv.get(KV.observations(sessionId), row.id)) continue;
      if (row.sessionId !== undefined && row.sessionId !== sessionId) throw Error("Conflicting observation owner");
      writes.set(row.id, sessionId);
    }
  }
  const cited = new Set(graphRows.flatMap(row => row.sourceObservationIds ?? []));
  if (!writes.size && !cited.size) return;
  for (const id of collisions) {
    if (writes.has(id) || cited.has(id)) throw Error("Conflicting observation owner");
  }
  if (!replace) {
    for (const session of await collectAll<{ id: string }>(kv, KV.sessions)) {
      for (const row of await collectAll<{ id: string }>(kv, KV.observations(session.id))) {
        if (!writes.has(row.id) && !cited.has(row.id)) continue;
        if (seen.has(row.id) && seen.get(row.id) !== session.id) throw Error("Ambiguous restored observation ID");
        seen.set(row.id, session.id);
      }
    }
  }
  if (!writes.size && !replace) return;
  for (const intent of await collectAll<PendingForget>(kv, KV.pendingForget)) {
    for (const id of intent.ids) {
      if (writes.has(id) && writes.get(id) !== intent.sessionId) throw Error("Observation deletion still pending");
    }
  }
  if (replace) {
    await withKeyedLock("graph:persist", async () => {
      const markers = new Map<string, Marker | null>();
      const live = new Map<string, string>();
      for (const [id, sessionId] of writes) markers.set(id, await assertRestoreOwner(kv, id, sessionId));
      for (const id of cited) {
        if (markers.has(id)) continue;
        const marker = await kv.get<Marker>(KV.forgottenObservations, id);
        markers.set(id, marker);
        // Replace deletes registered buckets only. A previous observation-only
        // restore can survive even when this archive just cites the ID.
        const owner = marker?.sessionId;
        if (!owner || retiredSessions.has(owner)) continue;
        if (!isKeyedLockHeld(`obs:${owner}`)) throw Error("Observation owner changed. Retry the import.");
        const row = await kv.get<GraphInput>(KV.observations(owner), id);
        if (row?.id === id && row.sessionId === owner) live.set(id, owner);
      }
      replacementOwners = { kv, writes, markers, live };
    });
    return;
  }
  for (const [id, sessionId] of writes) await assertRestoreOwner(kv, id, sessionId);
}

export async function trackGraphRestore(
  kv: StateKV, id: string, sessionId: string, restoringVersion?: string, journal?: ReadonlyMap<string, PendingForget>,
  mergedRow?: GraphInput, writeObservation?: () => Promise<unknown>,
) {
  for (const pending of journal?.keys() ?? pendingGraphCleanup) {
    const intent = journal ? journal.get(pending) : await kv.get<PendingForget>(KV.pendingForget, pending);
    if (!intent?.ids.includes(id)) continue;
    if (pending !== sessionId || intent.sessionId !== sessionId || !restoringVersion
      || intent.versions?.[id] !== restoringVersion) throw Error("Observation deletion still pending");
  }
  if (journal && replacementOwners?.kv === kv) {
    const marker = replacementOwners.markers.get(id);
    if (replacementOwners.writes.get(id) !== sessionId || (marker?.sessionId && marker.sessionId !== sessionId)) {
      throw Error("Ambiguous restored observation ID");
    }
  } else {
    await assertRestoreOwner(kv, id, sessionId);
  }
  // A merge may update provenance or ranking without changing either extractor's prompt.
  const prior = graphWork.size && mergedRow ? await kv.get<GraphInput>(KV.observations(sessionId), id) : null;
  const unchanged = (row?: GraphInput | null) => prior && row && prior.id === id && row.id === id
    && prior.sessionId === sessionId && row.sessionId === sessionId && prior.timestamp === row.timestamp
    && graphInputVersion(prior) === graphInputVersion(row);
  const affected = unchanged(mergedRow) ? [] : [...graphWork];
  await kv.set(restoredOwners, id, { sessionId });
  // The caller holds graph:persist. A failed write may have committed before
  // losing its acknowledgement. Preserve work only for a confirmed unchanged row.
  try {
    await writeObservation?.();
    if (journal && replacementOwners?.kv === kv) replacementOwners.live.set(id, sessionId);
  } catch (error) {
    if (affected.length && prior) {
      const live = await kv.get<GraphInput>(KV.observations(sessionId), id).catch(() => null);
      if (unchanged(live)) throw error;
    }
    for (const work of affected) work.add(id);
    throw error;
  }
  for (const work of affected) work.add(id);
}

// A failed cleanup leaves old payloads in canonical rows. Match the writer's
// name and edge aliases before allowing fresh evidence to extend those rows.
async function isolatePendingTargets(kv: StateKV, pending: Set<string>, nodes: GraphNode[], edges: GraphEdge[]) {
  const [storedNodes, storedEdges] = await Promise.all([
    collectAll<GraphNode>(kv, KV.graphNodes), collectAll<GraphEdge>(kv, KV.graphEdges),
  ]);
  const affected = (row: GraphNode | GraphEdge) => row.sourceObservationIds?.some(id => pending.has(id));
  const name = (row: GraphNode) => nameIndexKey(row.type, row.name);
  const blocked = new Set(storedNodes.filter(affected).map(row => row.id));
  const blockedNames = new Set(storedNodes.filter(affected).map(name));
  const names = new Map(storedNodes.map(row => [row.id, name(row)]));
  for (const node of nodes) {
    if (blockedNames.has(name(node))) blocked.add(node.id);
    if (!names.has(node.id)) names.set(node.id, name(node));
  }
  const key = (edge: GraphEdge) => edgeIndexKey(names.get(edge.sourceNodeId) ?? edge.sourceNodeId,
    names.get(edge.targetNodeId) ?? edge.targetNodeId, edge.type);
  const affectedEdges = storedEdges.filter(affected);
  const blockedKeys = new Set(affectedEdges.map(key));
  const blockedIds = new Set(affectedEdges.map(edge => edge.id));
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (blocked.has(nodes[i].id)) nodes.splice(i, 1);
  }
  for (let i = edges.length - 1; i >= 0; i--) {
    const edge = edges[i];
    if (blocked.has(edge.sourceNodeId) || blocked.has(edge.targetNodeId)
      || blockedIds.has(edge.id) || blockedKeys.has(key(edge))) edges.splice(i, 1);
  }
}

export type MeshVersion = Pick<GraphEdge, "createdAt" | "supersededBy" | "tvalidEnd" | "supersessionClosed"
  | "sourceNodeId" | "targetNodeId" | "type" | "version" | "tcommit" | "tvalid">;

export interface MeshGraphFilter {
  retry: boolean;
  droppedNodes: Set<string>;
  removedVersions: Map<string, MeshVersion>;
}

export async function filterGraphSources(
  kv: StateKV, nodes: GraphNode[], edges: GraphEdge[], invalid = new Set<string>(),
  modelStart = { nodes: Infinity, edges: Infinity }, inputs: GraphInput[] = [],
  { allowEmpty = false, freshGeneration = false, journal, mesh, retryOnPending = false, plannedWrites }: {
    plannedWrites?: ReadonlyMap<string, GraphInput[]>;
    retryOnPending?: boolean;
    mesh?: MeshGraphFilter;
    allowEmpty?: boolean; freshGeneration?: boolean; journal?: ReadonlyMap<string, PendingForget>;
  } = {},
) {
  // Quarantine sources from failed intents, not unrelated sessions.
  const failed = new Set<string>();
  for (const sessionId of journal?.keys() ?? pendingGraphCleanup) {
    const intent = journal ? journal.get(sessionId) : await kv.get<PendingForget>(KV.pendingForget, sessionId);
    if (!intent) continue;
    // Deferred identical restores finish after their observation writes.
    // The preview must not clean the current graph or clear durable markers.
    if (plannedWrites?.has(sessionId)) continue;
    for (const id of intent.ids) invalid.add(id);
    if (plannedWrites) continue;
    // Restores take obs before graph:persist. Never wait for obs here, or
    // mistake a deferred identical restore for a permanently absent row.
    const cleanMissing = async () => {
      const missing = new Set<string>();
      for (const id of intent.ids) {
        if (!await kv.get(KV.observations(sessionId), id)) missing.add(id);
        // A live ID may already belong to a different observation version.
        // Keep its old graph payload isolated until journal recovery checks it.
        else failed.add(id);
      }
      if (missing.size) await cleanGraphSources(kv, missing, sessionId);
    };
    const key = `obs:${sessionId}`;
    const cleanup = journal && isKeyedLockHeld(key) ? cleanMissing() : tryWithKeyedLock(key, cleanMissing);
    if (!cleanup) {
      for (const id of intent.ids) failed.add(id);
      continue;
    }
    try {
      await cleanup;
    } catch (error) {
      for (const id of intent.ids) failed.add(id);
      logger.warn("Graph sources remain quarantined", { sessionId, error: String(error) });
    }
  }
  const ids = new Set([...nodes, ...edges].flatMap(row => row.sourceObservationIds ?? []));
  // At this point invalid contains pending intents. Durable deletion markers
  // are applied below and do not, by themselves, require a mesh retry.
  const pending = mesh ? new Set(invalid) : undefined;
  if ((mesh || retryOnPending) && [...ids].some(id => invalid.has(id))) {
    if (retryOnPending) throw Error("Graph cleanup pending. Retry the import after cleanup.");
    if (mesh) mesh.retry = true;
  }
  if (plannedWrites && retryOnPending) {
    // Snapshot preview must not clear deletion markers or mutate source lists.
    // Treat unresolved targets as quarantined until recovery has finished.
    if (invalid.size) {
      const before = nodes.length + edges.length;
      await isolatePendingTargets(kv, invalid, nodes, edges);
      if (before !== nodes.length + edges.length) throw Error("Graph cleanup pending. Retry the import after cleanup.");
    }
    return;
  }
  for (const input of inputs) ids.add(input.id);
  let sessions: { id: string }[] | undefined;
  for (const id of ids) {
    const replacement = journal && replacementOwners?.kv === kv ? replacementOwners : undefined;
    const marker = replacement ? replacement.markers.get(id) : await kv.get<Marker>(KV.forgottenObservations, id);
    // Use preflight survivors and confirmed writes. A concurrent selective
    // forget evicts its ID under this lock, even after the write completed.
    if (marker && replacement) {
      const owner = replacement.live.get(id) ?? (plannedWrites && replacement.writes.get(id));
      if (!owner || (marker.sessionId && marker.sessionId !== owner) || invalid.has(id)) {
        invalid.add(id);
        continue;
      }
      if (plannedWrites) continue;
      await kv.set(restoredOwners, id, { sessionId: owner });
      await kv.delete(KV.forgottenObservations, id);
      mirrorMarker(id, null);
      continue;
    }
    if (!marker && !inputs.some(input => input.id === id)) continue;
    const ref = marker ?? await kv.get<{sessionId: string}>(restoredOwners, id);
    if (!ref) continue;
    const owners = ref.sessionId ? [{ id: ref.sessionId }]
      : (sessions ??= await collectAll<{ id: string }>(kv, KV.sessions));
    let restored = false;
    for (const owner of owners) {
      const row = await kv.get<GraphInput>(KV.observations(owner.id), id);
      if (row && inputs.some(input => input.id === id && (graphInputVersion(row) !== graphInputVersion(input)
        || (input.sessionId && input.sessionId !== row.sessionId)
        || (input.timestamp && row.timestamp !== input.timestamp)))) continue;
      if (row?.id === id && row.sessionId === owner.id) {
        if (marker) await kv.set(restoredOwners, id, { sessionId: owner.id });
        restored = true;
        break;
      }
    }
    if (!restored) invalid.add(id);
    else if (marker) {
      await kv.delete(KV.forgottenObservations, id);
      mirrorMarker(id, null);
    }
  }
  // Model rows cite the entire prompt. A surviving ID cannot vouch for any
  // particular detail. Only heuristic rows have per-observation attribution.
  const invalidated = [...ids].some(id => invalid.has(id));
  if (invalidated) {
    nodes.splice(modelStart.nodes);
    edges.splice(modelStart.edges);
  }
  const dropped = mesh?.droppedNodes ?? new Set<string>();
  for (const rows of [nodes, edges]) {
    if (rows === edges && !freshGeneration && dropped.size && edges.length) {
      // Filtering an incoming copy does not remove a live node from the current generation.
      const resetAt = await isLegacyGraphState(kv) ? (await readSnapshotStrict(kv))?.resetAt : undefined;
      const endpoints = new Set(edges.flatMap(edge => [edge.sourceNodeId, edge.targetNodeId]));
      for (const id of endpoints) {
        if (!dropped.has(id)) continue;
        const stored = await kv.get<GraphNode>(KV.graphNodes, id);
        if (stored?.id === id && !stored.stale && (!resetAt || stored.createdAt >= resetAt)) dropped.delete(id);
      }
    }
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      const sources = row.sourceObservationIds ?? [];
      const live = sources.filter(id => !invalid.has(id));
      if ((sources.length && !live.length) || ("sourceNodeId" in row
          && (dropped.has(row.sourceNodeId) || dropped.has(row.targetNodeId)))) {
        if (!("sourceNodeId" in row)) dropped.add(row.id);
        else if (mesh && sources.length && !live.length && !sources.some(id => pending?.has(id))) {
          const { createdAt, supersededBy, tvalidEnd, supersessionClosed } = row;
          const { sourceNodeId, targetNodeId, type, version, tcommit, tvalid } = row;
          mesh.removedVersions.set(row.id, { createdAt, supersededBy, tvalidEnd, supersessionClosed,
            sourceNodeId, targetNodeId, type, version, tcommit, tvalid });
        }
        rows.splice(i, 1);
      } else if (live.length !== sources.length) {
        row.sourceObservationIds = live;
      }
    }
  }
  if (!allowEmpty && invalidated && !nodes.length && !edges.length) throw new Error("Graph input was forgotten");
  // A replacement shares source restrictions but cannot merge into old canonical rows.
  if (!freshGeneration && failed.size && (nodes.length || edges.length)) {
    const before = nodes.length + edges.length;
    await isolatePendingTargets(kv, failed, nodes, edges);
    if (retryOnPending && before !== nodes.length + edges.length) throw Error("Graph cleanup pending. Retry the import after cleanup.");
    if (mesh && before !== nodes.length + edges.length) mesh.retry = true;
    if (!allowEmpty && !nodes.length && !edges.length) throw Error("Graph cleanup still pending");
  }
}

export function setTemporalSuccessor(edge: GraphEdge, id?: string, successor?: GraphEdge) {
  if (id) {
    edge.supersededBy = id;
    if (edge.supersessionClosed && successor) edge.tvalidEnd = temporalStart(successor);
  } else {
    delete edge.supersededBy;
    edge.isLatest = true;
    if (edge.supersessionClosed) delete edge.tvalidEnd;
    delete edge.supersessionClosed;
  }
}

export async function detachForgottenSources(state: StateKV, removed: Set<string>, sessionId: string) {
  await withKeyedLock("graph:persist", () => cleanGraphSources(state, removed, sessionId));
}

async function cleanGraphSources(state: StateKV, removed: Set<string>, sessionId: string) {
  const kv = await pinGraphState(state);
  for (const id of removed) {
    invalidateGraphWork(id);
    await kv.set(KV.forgottenObservations, id, { deleted: true, sessionId });
    mirrorMarker(id, { sessionId });
  }
  const snapshot = await readSnapshotStrict(kv);
  const [nodes, edges, history] = await Promise.all(
    [
      collectAll<GraphNode>(kv, KV.graphNodes),
      collectAll<GraphEdge>(kv, KV.graphEdges),
      collectAll<GraphEdge>(kv, KV.graphEdgeHistory),
    ]
  );
  const touches = (row: GraphNode | GraphEdge) => row.sourceObservationIds?.some(id => removed.has(id));
  const remaining = (row: GraphNode | GraphEdge) => row.sourceObservationIds.filter(id => !removed.has(id));
  const exclusive = (row: GraphNode | GraphEdge) => hasCompleteSources(row) && touches(row) && !remaining(row).length;
  const endpoints = new Set<string>();
  for (const edge of [...edges, ...history]) {
    if (!exclusive(edge)) {
      endpoints.add(edge.sourceNodeId);
      endpoints.add(edge.targetNodeId);
    }
  }
  // Preserve endpoints even when the last direct observation disappeared.
  const dropNode = (row: GraphNode | GraphEdge) =>
    (exclusive(row) || (hasCompleteSources(row) && !row.sourceObservationIds?.length))
    && !endpoints.has(row.id);
  const lostEdges = new Set(edges.filter(exclusive).map(row => row.id));
  const versions = new Map(edges.map(edge => [edge.id, edge]));
  // Mesh can retain multiple current IDs for the same relationship. If the
  // chain ends at a deleted row, keep history behind the latest survivor.
  const relation = (edge: GraphEdge) => JSON.stringify([edge.sourceNodeId, edge.targetNodeId, edge.type]);
  const survivors = new Map<string, GraphEdge>();
  for (const edge of edges) {
    if (edge.stale || edge.isLatest === false || lostEdges.has(edge.id)) continue;
    const key = relation(edge);
    const current = survivors.get(key);
    if (!current || newestFirst(edge, current) < 0) survivors.set(key, edge);
  }
  // A single forget can remove several adjacent versions. Bypass the whole
  // deleted run, keeping the original validity interval of surviving evidence.
  const survivingId = (edge: GraphEdge) => {
    const visited = new Set<string>();
    let id = edge.supersededBy;
    while (id && lostEdges.has(id)) {
      if (visited.has(id)) throw new Error("Cycle in forgotten temporal versions");
      visited.add(id);
      id = versions.get(id)?.supersededBy;
    }
    return id;
  };
  // If all current versions disappear together, pick a single predecessor
  // before writing either store. Both must agree even on an interrupted retry.
  const promotions = new Map<string, GraphEdge>();
  for (const edge of edges) {
    if (edge.stale || lostEdges.has(edge.id) || !edge.supersededBy || !lostEdges.has(edge.supersededBy)) continue;
    const key = relation(edge);
    if (survivors.has(key) || survivingId(edge)) continue;
    const candidate = promotions.get(key);
    if (!candidate || newestFirst(edge, candidate) < 0) promotions.set(key, edge);
  }
  const repairSuccessor = (edge: GraphEdge) => {
    const id = survivingId(edge);
    const key = relation(edge);
    const survivor = survivors.get(key) ?? promotions.get(key);
    if (!id && survivor && survivor.id !== edge.id) {
      // An older competing row still blocks promotion, but cannot supply
      // a new validity end before the historical row's own start.
      const start = temporalStart(survivor);
      setTemporalSuccessor(edge, survivor.id,
        Date.parse(start) > Date.parse(temporalStart(edge)) ? survivor : undefined);
      return;
    }
    setTemporalSuccessor(edge, id, id ? versions.get(id) : undefined);
  };
  const trimmed = <T extends GraphNode | GraphEdge>(row: T): T => {
    const copy = { ...row };
    if (touches(row)) {
      copy.sourceObservationIds = remaining(row);
      Object.assign(copy, trimmedSourceEvidence(row, copy.sourceObservationIds));
    }
    if ("supersededBy" in copy && copy.supersededBy && lostEdges.has(copy.supersededBy)) repairSuccessor(copy);
    return copy;
  };
  // Provenance-only changes do not alter degree or membership. StateKV maintains
  // retrieval indexes. Avoid re-ingesting legacy rows through the 32-ID cap.
  for (const row of nodes) {
    if (touches(row) && !dropNode(row)) await kv.set(KV.graphNodes, row.id, trimmed(row));
  }
  const reactivated: GraphEdge[] = [];
  for (const row of edges) {
    if (!exclusive(row) && (touches(row) || (row.supersededBy && lostEdges.has(row.supersededBy)))) {
      const repaired = trimmed(row);
      if (row.isLatest === false && repaired.isLatest && !row.stale) reactivated.push(repaired);
      else await kv.set(KV.graphEdges, row.id, repaired);
    }
  }
  const ns = nodes.filter(dropNode).map(row => ({ ...row, stale: true }));
  const es = edges.filter(exclusive).map(row => ({ ...row, stale: true }));
  if (ns.length || es.length) {
    // Native writes maintain name, key, membership, degree and retrieval indexes.
    // Journal the live transition before deleting successors. Retries still
    // need the stale rows' proof and the predecessors' full source lists.
    const r = await persistGraphRecords(kv, ns, [...es, ...reactivated], { localCleanup: true });
    if (r.nodesSkipped || r.edgesSkipped) throw new Error("Graph cleanup skipped records");
  }
  for (const edge of history) {
    if (exclusive(edge)) await kv.delete(KV.graphEdgeHistory, edge.id);
    else if (touches(edge) || (edge.supersededBy && lostEdges.has(edge.supersededBy))) {
      const repaired = trimmed(edge);
      if (repaired.isLatest && versions.has(edge.id) && edge.supersededBy && lostEdges.has(edge.supersededBy)) {
        await kv.delete(KV.graphEdgeHistory, edge.id);
      } else {
        await kv.set(KV.graphEdgeHistory, edge.id, repaired);
      }
    }
  }
  for (const id of lostEdges) await kv.delete(KV.graphEdges, id);
  for (const node of nodes.filter(dropNode)) {
    await kv.delete(KV.graphNodeDegree, node.id);
    await kv.delete(KV.graphNodes, node.id);
  }
  if (snapshot || ns.length || nodes.some(touches) || edges.some(touches)) {
    const [afterNodes, afterEdges] = await Promise.all(
      [collectAll<GraphNode>(kv, KV.graphNodes), collectAll<GraphEdge>(kv, KV.graphEdges)]
    );
    if (afterNodes.some(touches) || afterEdges.some(touches)) throw new Error("Incomplete source removal");
    const next = buildSnapshotFromArrays(afterNodes, afterEdges);
    if (snapshot?.resetAt) next.resetAt = snapshot.resetAt;
    // The 8 MiB mutation journal contains both snapshots plus record writes.
    // Keep the global counts even when dense or unusually large samples shrink.
    if (next.topEdges.length > 2000) {
      next.topEdges = next.topEdges.slice(-2000);
      next.sampleIncomplete = true;
    }
    while (Buffer.byteLength(JSON.stringify(next)) > 2 * 1024 * 1024) {
      next.sampleIncomplete = true;
      if (next.topEdges.length) {
        next.topEdges.splice(0, Math.ceil(next.topEdges.length / 2));
      } else if (next.topNodes.length) {
        for (const node of next.topNodes.splice(Math.floor(next.topNodes.length / 2))) {
          delete next.topDegrees[node.id];
        }
      } else {
        throw new Error("Graph snapshot metadata exceeds journal budget");
      }
    }
    await kv.set(KV.graphSnapshot, "current", next);
  }
}
