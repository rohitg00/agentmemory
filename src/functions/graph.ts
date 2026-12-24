import { getGraphIndexStatus } from "../state/graph-retrieval-index.js";
import { backfillPromotedEdges, queryGraphIndex, type IndexedGraphQuery } from "./graph-index-query.js";
import { isLegacyGraphState, pinGraphState, resetGraphGeneration } from "../state/graph-generation.js";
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

// This deadline applies only to explicitly requested snapshot rebuilds. It leaves
// room for the writes that follow inside the 180 s invocation timeout.
const LIVE_ENUMERATION_BUDGET_MS = 60_000;

export const GRAPH_BUILD_BUDGET_MS = 90_000;
// A batch started within the budget may run this long past it.
const GRAPH_BATCH_GRACE_MS = 60_000;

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

// Links from a node to itself are never shown, so they do not help a node into the
// top list.
function degreesOf(liveEdges: GraphEdge[]): Map<string, number> {
  const degree = new Map<string, number>();
  for (const e of liveEdges) {
    if (e.sourceNodeId === e.targetNodeId) continue;
    degree.set(e.sourceNodeId, (degree.get(e.sourceNodeId) ?? 0) + 1);
    degree.set(e.targetNodeId, (degree.get(e.targetNodeId) ?? 0) + 1);
  }
  return degree;
}

function buildSnapshotFromArrays(
  nodes: GraphNode[],
  edges: GraphEdge[],
): GraphSnapshot {
  const liveNodes = nodes.filter((n) => !n.stale);
  const liveEdges = edges.filter((e) => !e.stale && e.isLatest !== false);
  // topDegrees keeps the per-top-node values for a synchronous re-sort after
  // incremental edge writes.
  const degree = degreesOf(liveEdges);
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
  const nodesByType: Record<string, number> = {};
  for (const n of liveNodes) {
    nodesByType[n.type] = (nodesByType[n.type] || 0) + 1;
  }
  const edgesByType: Record<string, number> = {};
  for (const e of liveEdges) {
    edgesByType[e.type] = (edgesByType[e.type] || 0) + 1;
  }
  return {
    version: 1,
    topNodes: ranked,
    topEdges,
    topDegrees,
    selfLinksExcluded: true,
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

function parseAttrs(raw: string): Record<string, string> | null {
  const attrs: Record<string, string> = {};
  const attrRegex = /([A-Za-z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let offset = 0;
  for (const match of raw.matchAll(attrRegex)) {
    const [, key, doubleQuoted, singleQuoted] = match;
    if (raw.slice(offset, match.index).trim() || Object.hasOwn(attrs, key)) return null;
    attrs[key] = doubleQuoted ?? singleQuoted;
    offset = match.index + match[0].length;
  }
  return raw.slice(offset).trim() ? null : attrs;
}

const graphNodeTypes = new Set<GraphNode["type"]>([
  "file", "function", "concept", "error", "decision", "pattern", "library",
  "person", "project", "preference", "location", "organization", "event",
]);

const graphEdgeTypes = new Set<GraphEdge["type"]>([
  "uses", "imports", "modifies", "causes", "fixes", "depends_on", "related_to",
  "works_at", "prefers", "blocked_by", "caused_by", "optimizes_for", "rejected",
  "avoids", "located_in", "succeeded_by",
]);

// Sources persist without a session address. A repeated ID cannot identify either input.
function repeatedIds(observations: readonly CompressedObservation[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { id } of observations) {
    if (seen.has(id)) repeated.add(id);
    seen.add(id);
  }
  return repeated;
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
  heuristicNodes: readonly GraphNode[] = [],
): {
  nodes: GraphNode[];
  edges: GraphEdge[];
  rejected: boolean;
} {
  const xml = answerText(response, "entities", "relationships");
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const now = new Date().toISOString();
  const idByRef = new Map(observationIds.map((id, index) => [String(index + 1), id]));
  let records = 0;

  const citedSources = (attrs: Record<string, string>): string[] => {
    // Stored IDs may contain CSV delimiters or whitespace. Only split the batch-local references.
    if (attrs.source_observation_ids !== undefined) return [];
    // Legacy single-observation responses have only one possible input source.
    const citation = attrs.source_refs ?? (observationIds.length === 1 ? "1" : "");

    const ids = new Set<string>();
    for (const ref of citation.split(",")) {
      const id = idByRef.get(ref.trim());
      if (typeof id !== "string" || id.length === 0) return [];
      ids.add(id);
    }
    return [...ids];
  };


  const uncitedTypes = new Map<string, Set<string>>();
  const invalidCitations = new Set<string>();
  const addEntity = (rawAttrs: string, propsBlock = ""): void => {
    const attrs = parseAttrs(rawAttrs);
    if (!attrs) return;
    const type = attrs["type"] as GraphNode["type"] | undefined;
    const name = attrs["name"]?.trim();
    if (!name) return;
    const sourceObservationIds = citedSources(attrs);
    const hasCitation = attrs.source_refs !== undefined || attrs.source_observation_ids !== undefined;
    if (hasCitation && !sourceObservationIds.length) {
      invalidCitations.add(name);
      return;
    }
    if (!type) return;
    if (!graphNodeTypes.has(type) || !sourceObservationIds.length) {
      const types = uncitedTypes.get(name) ?? new Set<string>();
      uncitedTypes.set(name, types.add(type));
      return;
    }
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
      sourceObservationIds,
      createdAt: now,
    });
  };

  // Count attributed start tags even when the model forgot the closing tag.
  // A bare tag in prose ("No <entity> found") does not describe a record.
  const entityBody = /((?:[^<]|<(?!\/?(?:entity|relationship)\b))*)<\/entity\s*>/y;
  for (const match of xml.matchAll(/<entity\b([^<>]*?)(\/?>)/g)) {
    if (match[2] === "/>") {
      records++;
      addEntity(match[1]);
      continue;
    }
    entityBody.lastIndex = match.index + match[0].length;
    const body = entityBody.exec(xml);
    if (body || match[1].trim()) records++;
    if (body) addEntity(match[1], body[1]);
  }

  // Use the same identity as persistence, without changing any node's own citations.
  const sourcesByNode = new Map<string, Set<string>>();
  const candidates = new Map<string, GraphNode>();
  const addSource = (key: string, id: string) => {
    const sources = sourcesByNode.get(key) ?? new Set<string>();
    sources.add(id);
    sourcesByNode.set(key, sources);
  };
  for (const node of [...heuristicNodes, ...nodes]) {
    const key = nameIndexKey(node.type, node.name);
    candidates.set(key, node);
    for (const id of node.sourceObservationIds) addSource(key, id);
  }

  const relationshipEnd = /\s*<\/relationship\s*>/y;
  for (const match of xml.matchAll(/<relationship\b([^<>]*?)(\/?>)/g)) {
    if (match[2] === ">") {
      relationshipEnd.lastIndex = match.index + match[0].length;
      if (!relationshipEnd.test(xml)) {
        if (match[1].trim()) records++;
        continue;
      }
    }
    records++;
    const attrs = parseAttrs(match[1]);
    if (!attrs) continue;
    const type = attrs["type"] as GraphEdge["type"] | undefined;
    const sourceName = attrs["source"]?.trim();
    const targetName = attrs["target"]?.trim();
    const sourceObservationIds = citedSources(attrs);
    if (!type || !graphEdgeTypes.has(type) || !sourceName || !targetName || sourceObservationIds.length === 0) continue;
    const parsedWeight = parseFloat(attrs["weight"] ?? "");
    const weight = Number.isFinite(parsedWeight) ? parsedWeight : 0.5;

    const endpoint = (name: string) => {
      const overlaps = (node: GraphNode) =>
        node.name === name &&
        node.sourceObservationIds.some((id) => sourceObservationIds.includes(id));
      const cited = nodes.filter(overlaps);
      // Persistence merges repeated declarations with the same name and type.
      if (cited.length) {
        const type = cited[0].type;
        if (cited.some(node => node.type !== type)) return undefined;
        const other = heuristicNodes.some(node => node.type !== type &&
          uncitedTypes.get(name)?.has(node.type) && overlaps(node));
        return other ? undefined : cited[0];
      }

      // A missing citation can identify the intended type separately from a
      // namesake in another observation. Otherwise respect the declared types.
      const types = uncitedTypes.get(name) ??
        new Set(nodes.filter(node => node.name === name).map(node => node.type));
      // An invalid reference alone cannot authorize a name-only fallback.
      if (types.size > 1 || (!types.size && invalidCitations.has(name))) return undefined;
      let match: GraphNode | undefined;
      for (const [key, node] of candidates) {
        if (node.name !== name || (types.size && !types.has(node.type))) continue;
        const evidence = sourcesByNode.get(key);
        if (!sourceObservationIds.some(id => evidence?.has(id))) continue;
        if (match) return undefined;
        match = node;
      }
      return match;
    };
    const sourceNode = endpoint(sourceName);
    const targetNode = endpoint(targetName);
    if (!sourceNode || !targetNode) continue;
    const from = sourcesByNode.get(nameIndexKey(sourceNode.type, sourceNode.name));
    const to = sourcesByNode.get(nameIndexKey(targetNode.type, targetNode.name));
    const shared = sourceObservationIds.filter(id => from?.has(id) && to?.has(id));
    if (!shared.length) continue;
    edges.push({
      id: generateId("ge"),
      type,
      sourceNodeId: sourceNode.id,
      targetNodeId: targetNode.id,
      weight: Math.max(0, Math.min(1, weight)),
      sourceObservationIds: shared,
      createdAt: now,
    });
  }

  return { nodes, edges, rejected: records > nodes.length + edges.length };
}

const HEURISTIC_EDGE_WEIGHT = 0.4;
const MAX_HEURISTIC_EDGES_PER_OBS = 12;

export function extractGraphHeuristics(
  observations: CompressedObservation[],
): { nodes: GraphNode[]; edges: GraphEdge[]; conceptAliases: GraphNode[] } {
  const conceptAliases: GraphNode[] = [];
  const repeated = repeatedIds(observations);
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
    const key = nameIndexKey(type, trimmed);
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
    if (!obs.id || repeated.has(obs.id)) continue;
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
    // Fold aliases only inside one observation. Never transfer evidence between spellings.
    const aliases = new Map<string, GraphNode | null>();
    const conceptNodes = (obs.concepts ?? []).map((concept) => {
      const key = concept.trim().toLowerCase();
      if (!aliases.has(key)) aliases.set(key, nodeFor("concept", concept, obs.id));
      const node = aliases.get(key)!;
      // The alias is evidence for this row only, never another persisted node.
      if (node && node.name !== concept.trim()) {
        conceptAliases.push({ ...node, name: concept.trim(), sourceObservationIds: [obs.id] });
      }
      return node;
    });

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

  return { nodes, edges, conceptAliases };
}

export async function persistGraphDelta(
  kv: StateKV,
  rawNodes: GraphNode[],
  rawEdges: GraphEdge[],
): Promise<{ newNodeCount: number; newEdgeCount: number }> {
  kv = await pinGraphState(kv);
  const nodes = rawNodes.map((node) => scrubRecord(node));
  const edges = rawEdges.map((edge) => scrubRecord(edge));
  return withKeyedLock("graph:persist", async () => {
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
        if (addsNothing(existing, node)) continue;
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
      // "related_to" has no direction: a batch that names the pair in the other
      // order means the same link.
      const existingId = await kv.get<string>(KV.graphEdgeKey, eKey) ??
        (edge.type === "related_to"
          ? await kv.get<string>(KV.graphEdgeKey, edgeIndexKey(edge.targetNodeId, edge.sourceNodeId, edge.type))
          : null);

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
        if (addsNothing(existing, edge)) continue;
        const merged = mergeEdge(existing, edge);
        await kv.set(KV.graphEdges, existing.id, merged);
        // Replace cached topEdges entry too if present.
        const topIdx = snap.topEdges.findIndex((e) => e.id === existing!.id);
        if (topIdx !== -1) {
          snap.topEdges[topIdx] = merged;
          snapMutated = true;
        }
      } else {
        edge.sourceObservationIds = boundSources([], edge.sourceObservationIds ?? []);
        await kv.set(KV.graphEdges, edge.id, edge);
        await kv.set(KV.graphEdgeKey, eKey, edge.id);
        snap.stats.totalEdges += 1;
        snap.stats.edgesByType[edge.type] =
          (snap.stats.edgesByType[edge.type] ?? 0) + 1;
        newEdgeCount += 1;
        if (!snap.selfLinksExcluded || edge.sourceNodeId !== edge.targetNodeId) {
          await applyDegreeDelta(kv, snap, edge.sourceNodeId, +1);
          await applyDegreeDelta(kv, snap, edge.targetNodeId, +1);
        }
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

    return { newNodeCount, newEdgeCount };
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

  async function llmPass(
    prompt: string,
    obsIds: string[],
    heuristicNodes: readonly GraphNode[],
    hardDeadline?: number,
  ) {
    const call = () => provider.compress(GRAPH_EXTRACTION_SYSTEM, prompt);
    const response = blankComments(hardDeadline === undefined
      ? await call()
      : await withinDeadline(withLlmDeadline(hardDeadline, call), hardDeadline));
    // An empty block is an answer. A refusal, or a block cut off before its first
    // whole entity, is not, and must not mark the batch as done.
    const parsed = parseGraphXml(response, obsIds, heuristicNodes);
    const blocks = answerBlocks(response, "entities", "relationships");
    const last = blocks.filter(({ name }) => name === "entities").at(-1);
    const answered = last
      ? last.complete || parseGraphXml(last.content, obsIds).nodes.length > 0
      : blocks.length === 0 && parsed.nodes.length > 0;
    if (!answered) throw new Error("The response has no <entities> block");
    // A rejected batch must stay eligible for retry. A genuinely empty answer is complete.
    if (parsed.rejected && !parsed.nodes.length && !parsed.edges.length) {
      throw new Error("No graph record has usable type, endpoints and source references");
    }
    return parsed;
  }

  async function extractBatch(
    kv: StateKV,
    batch: CompressedObservation[],
    prompt: string | undefined,
    repeated: Set<string>,
    hardDeadline?: number,
  ): Promise<GraphBatchResult> {
    const obsIds = batch.map((o) => o.id);
    const observations = repeated.size ? batch.filter((row) => !repeated.has(row.id)) : batch;
    let nodes: GraphNode[] = [];
    let edges: GraphEdge[] = [];
    let conceptAliases: GraphNode[] = [];
    try {
      ({ nodes, edges, conceptAliases } = extractGraphHeuristics(observations));
    } catch (err) {
      logger.warn("heuristic graph extraction failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    let outcome: GraphPassOutcome = "heuristic";
    let llmError: string | undefined;
    if (prompt !== undefined) {
      try {
        // Keep the numbered positions, even for IDs repeated across batch boundaries.
        const refs = obsIds.map(id => repeated.has(id) ? "" : id);
        // Prefer an exact persisted spelling when another row also supplies it.
        const parsed = await llmPass(prompt, refs, [...conceptAliases, ...nodes], hardDeadline);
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
    const repeated = repeatedIds(observations);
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
        const result = await extractBatch(kv, batch.observations, batch.prompt, repeated, hardDeadline);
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
          // Counting keys first keeps an oversized corpus from being read at all.
          if (typeof kv.listKeys === "function") {
            const nodeCount = (await kv.listKeys(KV.graphNodes).catch(() => [])).length;
            if (nodeCount > REBUILD_SAFE_NODE_CEILING) return { tooLargeNodeCount: nodeCount };
          }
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
          const degree = degreesOf(liveEdges);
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
