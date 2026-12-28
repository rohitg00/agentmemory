import { createGraphIndexReader, getGraphIndexReadStatus, getGraphIndexStatus } from "../state/graph-retrieval-index.js";
import { projectGraph, projectKey, projectScoped, writeGraph } from "../state/graph-project.js";
import { allSources, expandSources, protectedSources, storeSources, planSources } from "../state/graph-provenance.js";
import { graphNameRepairs, matchingNode, nameIndexKey, readNameOwner, recordNameMembers } from "../state/graph-ingestion.js";
import { backfillPromotedEdges, queryGraphIndex, type IndexedGraphQuery } from "./graph-index-query.js";
import { getGraphGeneration, isLegacyGraphState, pinGraphState, resetGraphGeneration } from "../state/graph-generation.js";
import type { IIIClient } from "iii-sdk";
import type {
  GraphCoverage,
  GraphNode,
  GraphEdge,
  GraphQueryResult,
  GraphSnapshot,
  CompressedObservation,
  MemoryProvider,
  Session,
} from "../types.js";
import { lookupObservationSession } from "../state/obs-index.js";
import { persistGraphRecords } from "../state/graph-ingestion.js";
import { KV, generateId } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { withoutGraphRecovery } from "../state/graph-consistency.js";
import { GRAPH_EXTRACTION_SYSTEM } from "../prompts/graph-extraction.js";
import { answerBlocks, answerText, blankComments, decodeXmlText, escapeXml } from "../prompts/xml.js";
import { withinDeadline, withLlmDeadline } from "../providers/_fetch.js";
import {
  batchForGraphPrompt,
  batchWithoutPrompt,
  graphWork,
  markGraphCoverage,
  textFingerprint,
  withCleanFields,
  type GraphPassOutcome,
} from "./graph-extraction.js";
import {
  countRejectedEntity,
  mergeRejectedEntityCounts,
  rejectedEntityReason,
  type RejectedEntityCounts,
} from "./graph-entity-name.js";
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

async function readSnapshotWithRetry(kv: StateKV): Promise<unknown> {
  try {
    return await kv.get<unknown>(KV.graphSnapshot, SNAPSHOT_KEY);
  } catch (err) {
    logger.warn("Graph snapshot read failed, retrying once", {
      error: err instanceof Error ? err.message : String(err),
    });
    return kv.get<unknown>(KV.graphSnapshot, SNAPSHOT_KEY);
  }
}

function requireKnownSnapshot(raw: unknown): GraphSnapshot | null {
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

async function readSnapshotStrict(kv: StateKV): Promise<GraphSnapshot | null> {
  return requireKnownSnapshot(await readSnapshotWithRetry(kv));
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

async function legacyNameOwner(kv: StateKV, node: GraphNode, key: string, resetAt?: string): Promise<GraphNode | null> {
  if (node.type !== "concept" && node.type !== "library") return null;
  // Older name keys used the exact spelling. The retrieval index already
  // groups case variants, so use one bounded posting instead of listing nodes.
  const reader = await createGraphIndexReader(kv);
  if (!reader) return null;
  const page = await reader.posting("name", node.name, { limit: 64 });
  if (page.cursor || reader.exhausted || !page.ids.length) return null;
  const candidates = await Promise.all(page.ids.map(id => reader.getNode(id)));
  if (reader.exhausted || !await reader.finish()) return null;
  const prefix = projectScoped() ? projectKey(node.project) : "";
  const matches = candidates.filter((n): n is GraphNode => !!n && !n.stale && prefix + nameIndexKey(n.type, n.name) === key);
  const literal = matches.filter(n => n.name === node.name).map(n => n.id).sort()[0];
  const selected = literal ?? (matches.length === 1 ? matches[0].id : undefined);
  return selected ? matchingNode(kv, selected, key, resetAt, prefix) : null;
}

function edgeIndexKey(
  sourceNodeId: string,
  targetNodeId: string,
  type: string,
  project?: string,
): string {
  return projectKey(project) + `${sourceNodeId}|${targetNodeId}|${type}`;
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
  // Full history is append-only. Reordering old IDs shifts every sealed page.
  if (allSources()) {
    for (const id of incoming) merged.add(id);
    return [...merged];
  }
  for (const id of incoming) {
    merged.delete(id);
    merged.add(id);
  }
  return [...merged].slice(-MAX_GRAPH_SOURCE_OBSERVATIONS);
}

export function boundRecordSources<R extends object>(record: R): R {
  const sources = (record as { sourceObservationIds?: unknown } | null)?.sourceObservationIds;
  if (allSources() || !Array.isArray(sources) || sources.length <= MAX_GRAPH_SOURCE_OBSERVATIONS) return record;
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
    updatedAt: new Date().toISOString(),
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
    if (match.index === offset || raw.slice(offset, match.index).trim() || Object.hasOwn(attrs, key)) return null;
    attrs[key] = decodeXmlText(doubleQuoted ?? singleQuoted);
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
  aliases: readonly GraphNode[] = [],
): {
  nodes: GraphNode[];
  edges: GraphEdge[];
  rejected: RejectedEntityCounts;
  malformed: boolean;
  hasDeclaration: boolean;
} {
  const xml = answerText(response, "entities", "relationships");
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const rejected: RejectedEntityCounts = {};
  const now = new Date().toISOString();
  const idByRef = new Map(observationIds.map((id, index) => [String(index + 1), id]));
  let malformed = false;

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

  const observed = [...heuristicNodes, ...aliases];
  const declarations: GraphNode[] = [];
  const uncitedTypes = new Map<string, Set<string>>();
  const invalidCitations = new Set<string>();
  const addEntity = (rawAttrs: string, propsBlock = ""): void => {
    const attrs = parseAttrs(rawAttrs);
    const type = attrs?.type as GraphNode["type"] | undefined;
    const name = attrs?.name?.trim();
    if (!attrs || !name) {
      malformed = true;
      return;
    }
    const sourceObservationIds = citedSources(attrs);
    if (!sourceObservationIds.length && (attrs.source_refs !== undefined || attrs.source_observation_ids !== undefined)) {
      invalidCitations.add(name);
      malformed = true;
      return;
    }
    if (!type) {
      malformed = true;
      return;
    }
    if (!graphNodeTypes.has(type) || !sourceObservationIds.length) {
      const types = uncitedTypes.get(name) ?? new Set<string>();
      uncitedTypes.set(name, types.add(type));
      // An uncited declaration can be a type hint for an independently observed endpoint.
      if (!graphNodeTypes.has(type) ||
          !observed.some(node => node.name === name && node.type === type)) malformed = true;
      return;
    }
    const reason = rejectedEntityReason(name, type);
    if (reason) {
      countRejectedEntity(rejected, reason);
      return;
    }
    const properties: Record<string, string> = {};
    for (const match of propsBlock.matchAll(/<property\b([^<>]*)>([^<]*)<\/property\s*>/g)) {
      const key = parseAttrs(match[1])?.key;
      if (key) properties[key] = decodeXmlText(match[2]);
    }
    const declaration = { id: generateId("gn"), type, name, properties, sourceObservationIds, createdAt: now };
    declarations.push(declaration);
    // A literal in an uncited row cannot take over this declaration's local alias.
    if (type === "concept" && aliases.length) {
      const local = new Map<string, string>();
      for (const alias of aliases) {
        if (alias.name === name) for (const id of alias.sourceObservationIds) local.set(id, alias.id);
      }
      const owners = new Set(sourceObservationIds.map(id => local.get(id)));
      if (!owners.has(undefined)) {
        // A shared spelling is a type hint only. Assign properties when the
        // declaration identifies exactly one observed owner.
        if (owners.size === 1 && Object.keys(properties).length) {
          const owner = heuristicNodes.find(n => owners.has(n.id));
          if (owner) nodes.push({ ...declaration, name: owner.name });
        }
        return;
      }
    }
    nodes.push(declaration);
  };

  // Stop at the next tag even if the current one has no closing bracket.
  const entityBody = /((?:[^<]|<(?!\/?(?:entity|relationship)\b))*)<\/entity\s*>/y;
  for (const match of xml.matchAll(/<entity\b([^<>]*?)(\/?>|(?=<|$))/g)) {
    if (match[2] === "/>") {
      addEntity(match[1]);
      continue;
    }
    entityBody.lastIndex = match.index + match[0].length;
    const body = match[2] && entityBody.exec(xml);
    if (body) addEntity(match[1], body[1]);
    else if (match[1].trim()) malformed = true;
  }

  type Candidate = { node: GraphNode; sources: Set<string> };
  type Endpoint = Candidate | { sources: Set<string>; owners: Candidate[]; literal?: GraphNode };
  const resolveOwner = (endpoint: Endpoint, shared: string[]) => {
    if ("node" in endpoint) return endpoint.node;
    if (!endpoint.literal) return;
    // A literal can win only when both endpoints share evidence for that spelling.
    const supported = endpoint.owners.filter(owner => shared.some(id => owner.sources.has(id)));
    return supported.length === 1 ? supported[0].node : supported.find(owner => owner.node === endpoint.literal)?.node;
  };
  const exact = new Map<string, GraphNode>();
  const observedById = new Map(heuristicNodes.map(node => [node.id, node]));
  const candidates = new Map<string, Map<string, Candidate>>();
  for (const node of [...nodes, ...heuristicNodes]) exact.set(nameIndexKey(node.type, node.name), node);
  for (const entry of [...observed, ...nodes]) {
    // Keep aliases attached to their owners until the relationship supplies its references.
    const node = observedById.get(entry.id) ?? exact.get(nameIndexKey(entry.type, entry.name)) ?? entry;
    const byId = candidates.get(entry.name) ?? new Map<string, Candidate>();
    const candidate = byId.get(node.id) ?? { node, sources: new Set<string>() };
    for (const id of entry.sourceObservationIds) candidate.sources.add(id);
    byId.set(node.id, candidate);
    candidates.set(entry.name, byId);
  }

  const relationshipEnd = /(?:[^<]|<(?!\/?relationship\b))*<\/relationship\s*>/y;
  for (const match of xml.matchAll(/<relationship\b([^<>]*?)(\/?>|(?=<|$))/g)) {
    if (match[2] !== "/>") {
      relationshipEnd.lastIndex = match.index + match[0].length;
      if (!match[2] || !relationshipEnd.test(xml)) {
        if (match[1].trim()) malformed = true;
        continue;
      }
    }
    const attrs = parseAttrs(match[1]);
    const type = attrs?.type as GraphEdge["type"] | undefined;
    const sourceName = attrs?.source?.trim();
    const targetName = attrs?.target?.trim();
    const sourceObservationIds = attrs ? citedSources(attrs) : [];
    if (!attrs || !type || !graphEdgeTypes.has(type) || !sourceName || !targetName || !sourceObservationIds.length) {
      malformed = true;
      continue;
    }
    const parsedWeight = parseFloat(attrs["weight"] ?? "");
    const weight = Number.isFinite(parsedWeight) ? parsedWeight : 0.5;

    const endpoints = (name: string): Endpoint[] => {
      const declared = declarations.filter(node => node.name === name);
      const cited = declared.filter(node => node.sourceObservationIds.some(id => sourceObservationIds.includes(id)));
      const hints = uncitedTypes.get(name);
      const types = cited.length
        ? new Set([...cited.map(node => node.type), ...(hints ?? [])])
        : hints ?? new Set(declared.map(node => node.type));
      if (!cited.length && (types.size > 1 || (!declared.length && invalidCitations.has(name)))) return [];
      const matches = [...(candidates.get(name)?.values() ?? [])].filter(({ node }) => !types.size || types.has(node.type));
      // A shared spelling needs an unambiguous owner in the cited rows. The
      // other endpoint alone cannot choose between competing concept names.
      const owners = matches.filter(({ node, sources }) =>
        node.type === "concept" && sourceObservationIds.some(id => sources.has(id)));
      if (owners.length <= 1) return matches;
      // Ambiguous concepts only compete with other types where both endpoints have evidence.
      const literal = owners.find(({ node }) => node.name === name)?.node;
      const sources = new Set(owners.flatMap(owner => [...owner.sources]));
      return [...matches.filter(({ node }) => node.type !== "concept"), { literal, sources, owners }];
    };
    const targets = endpoints(targetName);
    let pair: { source: GraphNode; target: GraphNode; shared: string[] } | undefined;
    let ambiguous = false;
    for (const from of endpoints(sourceName)) {
      for (const to of targets) {
        const shared = sourceObservationIds.filter(id => from.sources.has(id) && to.sources.has(id));
        if (!shared.length) continue;
        const source = resolveOwner(from, shared);
        const target = resolveOwner(to, shared);
        if (pair || !source || !target) { ambiguous = true; break; }
        pair = { source, target, shared };
      }
      if (ambiguous) break;
    }
    if (!pair || ambiguous || pair.source.id === pair.target.id) continue;
    const { source: sourceNode, target: targetNode, shared } = pair;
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

  return { nodes, edges, rejected, malformed, hasDeclaration: declarations.length > 0 };
}

const HEURISTIC_EDGE_WEIGHT = 0.4;
const MAX_HEURISTIC_EDGES_PER_OBS = 12;

type ConceptSpellings = Map<string, { name: string; sources: Set<string> } | null>;

function visitConceptSpellings(
  observations: CompressedObservation[],
  visit: (key: string, name: string, owner: string, id: string) => void,
) {
  const repeated = repeatedIds(observations);
  for (const obs of observations) {
    if (!obs.id || repeated.has(obs.id)) continue;
    const primary = new Map<string, string>();
    for (const value of obs.concepts ?? []) {
      const name = value.trim();
      if (!name) continue;
      const key = nameIndexKey("concept", name);
      const owner = primary.get(key) ?? name;
      primary.set(key, owner);
      visit(key, name, owner, obs.id);
    }
  }
}

// Covered rows still identify conflicting owners on resume. Keep source IDs local to each prompt.
function ambiguousConceptKeys(observations: CompressedObservation[]) {
  const owners = new Map<string, string>();
  const ambiguous = new Set<string>();
  visitConceptSpellings(observations, (key, name, owner) => {
    const previous = owners.get(name);
    if (previous === undefined) owners.set(name, owner);
    else if (previous !== owner) ambiguous.add(key);
  });
  return ambiguous;
}

type HeuristicRow = { id: string; fileNodes: (GraphNode | null)[]; conceptNodes: (GraphNode | null)[] };

function collectHeuristicNodes(
  observations: CompressedObservation[],
  ambiguous = new Set<string>(),
  deferConceptFolding = false,
) {
  const conceptAliases: GraphNode[] = [];
  const repeated = repeatedIds(observations);
  const spellings: ConceptSpellings = new Map();
  visitConceptSpellings(observations, (key, name, owner, id) => {
    const previous = spellings.get(name);
    if (previous === undefined) spellings.set(name, { name: owner, sources: new Set([id]) });
    else if (previous?.name === owner) previous.sources.add(id);
    else {
      ambiguous.add(key);
      spellings.set(name, null);
    }
  });
  const now = new Date().toISOString();
  const nodes: GraphNode[] = [];
  const nodeByKey = new Map<string, GraphNode>();
  const rejected: RejectedEntityCounts = {};

  const nodeFor = (
    type: GraphNode["type"],
    name: string,
    obsId: string,
  ): GraphNode | null => {
    const trimmed = name.trim();
    if (!trimmed) return null;
    const reason = rejectedEntityReason(trimmed, type);
    if (reason) {
      countRejectedEntity(rejected, reason);
      return null;
    }
    const folded = nameIndexKey(type, trimmed);
    // Persistence can distinguish literal owners that a normalized key alone would conflate.
    const key = (deferConceptFolding && type === "concept") || ambiguous.has(folded) ? type + "|" + trimmed : folded;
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

  const rows: HeuristicRow[] = [];
  for (const obs of observations) {
    if (!obs.id || repeated.has(obs.id)) continue;
    const fileNodes = (obs.files ?? []).map(f => nodeFor("file", f, obs.id));
    const primary = new Map<string, GraphNode | null>();
    const conceptNodes = (obs.concepts ?? []).map((concept) => {
      const name = concept.trim();
      const key = nameIndexKey("concept", name);
      if (!primary.has(key)) primary.set(key, nodeFor("concept", name, obs.id));
      const node = primary.get(key)!;
      // The alias is evidence for this row only, never another persisted node.
      if (node && node.name !== name) {
        conceptAliases.push({ ...node, name, sourceObservationIds: [obs.id] });
      }
      return node;
    });
    rows.push({ id: obs.id, fileNodes, conceptNodes });
  }
  return { nodes, rows, ambiguous, spellings, conceptAliases, rejected };
}

function heuristicEdges(rows: HeuristicRow[], idRemap?: ReadonlyMap<string, string>) {
  const now = new Date().toISOString();
  const edgeByPair = new Map<string, GraphEdge>();
  // Keep a batch-local ID for each owner so heuristic and model edges follow the same remapping path.
  const representatives = new Map<string, string>();
  const representative = (node: GraphNode | null) => {
    if (!node || !idRemap?.size) return node?.id;
    const owner = idRemap.get(node.id) ?? node.id;
    if (!representatives.has(owner)) representatives.set(owner, node.id);
    return representatives.get(owner);
  };
  for (const obs of rows) {
    const fileNodes = obs.fileNodes.map(representative);
    const conceptNodes = obs.conceptNodes.map(representative);
    let budget = MAX_HEURISTIC_EDGES_PER_OBS;
    const cite = (edge: GraphEdge) => {
      if (!edge.sourceObservationIds.includes(obs.id)) edge.sourceObservationIds.push(obs.id);
    };
    const link = (a: string | undefined, b: string | undefined): void => {
      if (!a || !b || a === b) return;
      const pair = a < b ? `${a}|${b}` : `${b}|${a}`;
      const existing = edgeByPair.get(pair);
      if (existing) return cite(existing);
      if (budget <= 0) return;
      budget -= 1;
      const edge: GraphEdge = {
        id: generateId("ge"),
        type: "related_to",
        sourceNodeId: a,
        targetNodeId: b,
        weight: HEURISTIC_EDGE_WEIGHT,
        sourceObservationIds: [obs.id],
        createdAt: now,
      };
      edgeByPair.set(pair, edge);
    };

    const concepts = new Set(conceptNodes);
    const files = new Set(fileNodes);
    pairs: for (const concept of concepts) {
      for (const file of files) {
        link(concept, file);
        if (!budget) break pairs;
      }
    }
    // Once full, only earlier links can gain citations. Check those instead of the remaining product.
    if (!budget) {
      for (const edge of edgeByPair.values()) {
        if (concepts.has(edge.sourceNodeId) && files.has(edge.targetNodeId)) cite(edge);
      }
    }
    for (let i = 0; i + 1 < conceptNodes.length; i++) {
      link(conceptNodes[i], conceptNodes[i + 1]);
    }
    for (let i = 0; i + 1 < fileNodes.length; i++) {
      link(fileNodes[i], fileNodes[i + 1]);
    }
  }

  return [...edgeByPair.values()];
}

export function extractGraphHeuristics(
  observations: CompressedObservation[],
  ambiguous = new Set<string>(),
  deferConceptFolding = false,
) {
  const { rows, ...result } = collectHeuristicNodes(observations, ambiguous, deferConceptFolding);
  return { ...result, edges: heuristicEdges(rows) };
}

// Older model replies stored XML entities verbatim. Do not reinterpret literal
// paths, Graphify symbols, or spellings that no longer have verifiable evidence.
async function confirmsModelSpelling(kv: StateKV, prior: GraphNode, name: string) {
  let confirmed = false;
  const sources = prior.sourceObservationIds;
  if (!Array.isArray(sources) || sources.length > MAX_GRAPH_SOURCE_OBSERVATIONS) return false;
  for (const id of sources) {
    const session = await lookupObservationSession(kv, id);
    if (!session) return false;
    const row = await kv.get<CompressedObservation>(KV.observations(session), id);
    if (!row || row.id !== id || row.sessionId !== session) return false;
    const clean = withCleanFields(row);
    const text = [clean.title, clean.narrative, ...clean.concepts, ...clean.files];
    if (text.some(value => value.includes(prior.name))) return false;
    if (!text.some(value => value.includes(name))) continue;
    const entry = (await kv.get<GraphCoverage>(KV.graphCoverage, session))?.observations?.[id];
    if (!entry?.llm || entry.text !== textFingerprint(clean)) return false;
    confirmed = true;
  }
  return confirmed;
}

async function reconcileModelSpellings(kv: StateKV, nodes: GraphNode[], resetAt?: string) {
  const functions = new Set(nodes.filter(n => n.type === "function").map(n => n.name));
  if (!functions.size) return 0;
  const prefix = projectScoped() ? projectKey(nodes[0]?.project) : "";
  const renamed: GraphNode[] = [];
  for (const name of functions) {
    const encoded = escapeXml(name);
    if (encoded === name || functions.has(encoded)) continue;
    if (await kv.get(KV.graphNameIndex, prefix + nameIndexKey("function", name))) continue;
    const id = await kv.get<string>(KV.graphNameIndex, prefix + nameIndexKey("function", encoded));
    if (!id) continue;
    const prior = await kv.get<GraphNode>(KV.graphNodes, id);
    if (!prior || prior.id !== id || prior.type !== "function" || prior.name !== encoded || prior.stale ||
        prior.properties?.source || (resetAt && prior.createdAt < resetAt)) continue;
    if (await confirmsModelSpelling(kv, prior, name)) renamed.push({ ...prior, name });
  }
  if (renamed.length) await persistGraphRecords(kv, renamed, []);
  return renamed.length;
}

export async function persistGraphDelta(
  kv: StateKV,
  rawNodes: GraphNode[],
  rawEdges: GraphEdge[],
  options: { fromModel?: boolean; exactConceptKeys?: ReadonlySet<string>; heuristicRows?: HeuristicRow[] } = {},
): Promise<{ newNodeCount: number; newEdgeCount: number; heuristicCount?: number }> {
  kv = await pinGraphState(kv);
  if (!rawNodes.length && !rawEdges.length) return { newNodeCount: 0, newEdgeCount: 0 };
  const nodes = rawNodes.map((node) => scrubRecord(node));
  const edges = rawEdges.map((edge) => scrubRecord(edge));
  return withKeyedLock("graph:persist", async () => {
    if (projectScoped()) kv = await writeGraph(kv, nodes, edges);
    let snap = (await readSnapshotStrict(kv)) ?? emptySnapshot();
    const legacyResetAt = await isLegacyGraphState(kv) ? snap.resetAt : undefined;
    if (options.fromModel && await reconcileModelSpellings(kv, nodes, legacyResetAt)) {
      snap = (await readSnapshotStrict(kv)) ?? emptySnapshot();
    }
    const capturedAt = new Date().toISOString();
    let newNodeCount = 0;
    let newEdgeCount = 0;
    // Merge-only batches mutate cached topNodes/topEdges entries without
    // changing the counts; track that separately so the snapshot still persists.
    let snapMutated = false;
    const retirements: Array<() => Promise<void>> = [];
    const newEdgesForTopCheck: GraphEdge[] = [];
    const known = new Set(snap.topNodes.map(n => n.id));
    // When a freshly-minted node merges into an existing row via the name
    // index, edges in the same batch still reference the fresh id. Remap edge
    // endpoints to the persisted ids so edges never dangle and re-runs hit the
    // same edge-index key instead of duplicating.
    const idRemap = new Map<string, string>();

    for (const node of nodes) {
      const prefix = projectScoped() ? projectKey(node.project) : "";
      const folded = nameIndexKey(node.type, node.name);
      const separate = options?.exactConceptKeys?.has(folded);
      const foldedKey = prefix + folded;
      const indexKey = separate ? prefix + node.type + "|" + node.name : foldedKey;
      const { owner, exact, row } = await readNameOwner(kv, node, legacyResetAt);
      let existing = row;
      if (separate && row && row.name !== node.name) {
        // Before the literal spelling takes over a folded key, keep the
        // previous owner reachable under its own name.
        if (indexKey === foldedKey) {
          const oldKey = prefix + row.type + "|" + row.name;
          if (!await kv.get(KV.graphNameIndex, oldKey)) await kv.set(KV.graphNameIndex, oldKey, row.id);
        }
        existing = null;
      } else if (!separate && row?.name !== node.name) {
        // A prior import could replace the lowercase spelling's pointer with
        // a different member of the same normalized name.
        const legacy = await legacyNameOwner(kv, node, indexKey, legacyResetAt);
        if (!row || legacy?.name === node.name) existing = legacy;
      }

      if (existing) {
        idRemap.set(node.id, existing.id);
        const pointer = separate ? exact : owner;
        if (!pointer || (pointer !== existing.id && indexKey === prefix + existing.type + "|" + existing.name)) {
          await kv.set(KV.graphNameIndex, indexKey, existing.id);
        }
        if (existing.sourceRef && !allSources()) throw Error("Protected graph provenance");
        const prior = await expandSources(kv, existing);
        if (addsNothing(prior, node)) continue;
        const { row: merged, publish, reclaim } = await planSources(kv, mergeNode(prior, node, capturedAt), existing, prior.sourceObservationIds);
        await publish?.();
        await kv.set(KV.graphNodes, existing.id, merged);
        if (reclaim) retirements.push(reclaim);
        // Update topNodes entry if present so a stale clone isn't
        // returned from the snapshot fast path.
        const topIdx = snap.topNodes.findIndex((n) => n.id === existing!.id);
        if (topIdx !== -1) {
          snap.topNodes[topIdx] = merged;
          snapMutated = true;
        }
      } else {
        node.sourceObservationIds = boundSources([], node.sourceObservationIds ?? []);
        Object.assign(node, await storeSources(kv, node));
        await kv.set(KV.graphNodes, node.id, node);
        if (separate) await recordNameMembers(kv, foldedKey, row ? [row.id, node.id] : [node.id]);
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

    // Only the persisted IDs distinguish duplicate mentions from separate imported owners.
    if (options?.heuristicRows) {
      const project = nodes[0]?.project;
      edges.unshift(...heuristicEdges(options.heuristicRows, idRemap).map(edge => scrubRecord(project ? { ...edge, project } : edge)));
    }
    for (const rawEdge of edges) {
      const edge: GraphEdge = {
        ...rawEdge,
        sourceNodeId: idRemap.get(rawEdge.sourceNodeId) ?? rawEdge.sourceNodeId,
        targetNodeId: idRemap.get(rawEdge.targetNodeId) ?? rawEdge.targetNodeId,
      };
      if (edge.sourceNodeId === edge.targetNodeId) continue;
      const eKey = edgeIndexKey(edge.sourceNodeId, edge.targetNodeId, edge.type, edge.project);
      // "related_to" has no direction: a batch that names the pair in the other
      // order means the same link.
      const existingId = await kv.get<string>(KV.graphEdgeKey, eKey) ??
        (edge.type === "related_to"
          ? await kv.get<string>(KV.graphEdgeKey, edgeIndexKey(edge.targetNodeId, edge.sourceNodeId, edge.type, edge.project))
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
        if (existing.sourceRef && !allSources()) throw Error("Protected graph provenance");
        const prior = await expandSources(kv, existing);
        if (addsNothing(prior, edge)) continue;
        const { row: merged, publish, reclaim } = await planSources(kv, mergeEdge(prior, edge), existing, prior.sourceObservationIds);
        await publish?.();
        await kv.set(KV.graphEdges, existing.id, merged);
        if (reclaim) retirements.push(reclaim);
        // Replace cached topEdges entry too if present.
        const topIdx = snap.topEdges.findIndex((e) => e.id === existing!.id);
        if (topIdx !== -1) {
          snap.topEdges[topIdx] = merged;
          snapMutated = true;
        }
      } else {
        edge.sourceObservationIds = boundSources([], edge.sourceObservationIds ?? []);
        Object.assign(edge, await storeSources(kv, edge));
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

    for (const reclaim of retirements) await reclaim();
    return { newNodeCount, newEdgeCount, ...(options?.heuristicRows && { heuristicCount: edges.length - rawEdges.length }) };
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
  project?: string;
  scope?: GraphCompactScope;
  offset?: number;
  limit?: number;
  dryRun?: boolean;
}

export const COMPACT_SCOPES: readonly GraphCompactScope[] = ["nodes", "edges", "history", "snapshot"];

class PreviewConflict extends Error {
  constructor(readonly code: "pending-import" | "graph-changed") {
    super(code === "pending-import"
      ? "Graph import pending. Complete recovery before previewing compaction."
      : "Graph changed during preview. Retry compaction preview.");
  }
}

function previewSnapshotStamp(raw: unknown, scope?: GraphCompactScope): unknown {
  if (raw && typeof raw === "object") {
    if ("pendingMutation" in raw && raw.pendingMutation != null) throw new PreviewConflict("pending-import");
    // Canonical slices never interpret the cache. Compare a newer snapshot in
    // full because its schema may track changes in different fields.
    if (scope !== undefined && scope !== "snapshot" && "version" in raw &&
        typeof raw.version === "number" && Number.isSafeInteger(raw.version) && raw.version > 1) return raw;
  }
  const snap = requireKnownSnapshot(raw);
  return snap && [snap.version, snap.updatedAt, snap.resetAt, snap.dirty, snap.stats];
}

export async function compactGraphProvenance(
  kv: StateKV,
  opts: GraphCompactOptions = {},
): Promise<GraphCompactResult> {
  if (opts.dryRun !== undefined && typeof opts.dryRun !== "boolean") {
    throw new Error("dryRun must be a boolean");
  }
  if (!opts.dryRun) {
    kv = await projectGraph(kv, opts.project);
    return scanProvenance(kv, opts);
  }

  // Ordinary reads can apply an unfinished import. Keep recovery off for the entire preview.
  return withoutGraphRecovery(async () => {
    const target = await projectGraph(kv, opts.project);
    // Lock only the consistency checks and individual reads. Holding the
    // writer lock for the full scan would block capture on large stores.
    const stamp = () => withKeyedLock("graph:persist", async () => {
      const snapshot = previewSnapshotStamp(await readSnapshotWithRetry(target), opts.scope);
      const index = await getGraphIndexStatus(target);
      const current = await target.get<string>(KV.graphControl, "generation");
      const generation = await getGraphGeneration(target);
      const revision = target.graphRevision;
      if (revision === null || (current ?? null) !== generation || index?.pending || index?.batchPending) {
        throw new PreviewConflict("graph-changed");
      }
      return JSON.stringify([revision, index?.buildId, index?.revision, index?.status, snapshot]);
    });
    const before = await stamp();
    const preview = await scanProvenance(target, opts);
    if (before !== await stamp()) throw new PreviewConflict("graph-changed");
    return preview;
  });
}

async function scanProvenance(kv: StateKV, opts: GraphCompactOptions): Promise<GraphCompactResult> {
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

  if (await protectedSources(kv)) return result;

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
      const snap = dryRun ? await readSnapshotStrict(kv) : await readSnapshot(kv);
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
  ambiguous?: Set<string>;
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
  rejected: RejectedEntityCounts;
  outcome: GraphPassOutcome;
  llmError?: string;
}

export interface GraphExtractResult {
  success: boolean;
  error?: string;
  nodesAdded: number;
  edgesAdded: number;
  // Entity names left out of the graph, by reason.
  nodesRejected: RejectedEntityCounts;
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
  // Entity names left out of the graph in the sessions this call read, by reason.
  nodesRejected?: RejectedEntityCounts;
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
    aliases: readonly GraphNode[],
    hardDeadline?: number,
  ) {
    const call = () => provider.compress(GRAPH_EXTRACTION_SYSTEM, prompt);
    const response = blankComments(hardDeadline === undefined
      ? await call()
      : await withinDeadline(withLlmDeadline(hardDeadline, call), hardDeadline));
    // An empty block is an answer. A refusal, or a block cut off before its first
    // whole entity, is not. A valid declaration can reuse an observed alias.
    const parsed = parseGraphXml(response, obsIds, heuristicNodes, aliases);
    const blocks = answerBlocks(response, "entities", "relationships");
    const last = blocks.filter(({ name }) => name === "entities").at(-1);
    // An entity left out for its name was still a whole entity in the answer.
    const hasEntities = (graph: ReturnType<typeof parseGraphXml>) =>
      graph.hasDeclaration || Object.keys(graph.rejected).length > 0;
    const answered = last
      ? last.complete || hasEntities(parseGraphXml(last.content, obsIds, heuristicNodes, aliases))
      : blocks.length === 0 && hasEntities(parsed);
    if (!answered) throw new Error("The response has no <entities> block");
    return parsed;
  }

  async function extractBatch(
    kv: StateKV,
    batch: CompressedObservation[],
    prompt: string | undefined,
    repeated: Set<string>,
    sessionAmbiguity: Set<string> | undefined,
    hardDeadline?: number,
  ): Promise<GraphBatchResult> {
    const obsIds = batch.map((o) => o.id);
    const observations = repeated.size ? batch.filter((row) => !repeated.has(row.id)) : batch;
    let ambiguous = new Set<string>();
    let nodes: GraphNode[] = [];
    let edges: GraphEdge[] = [];
    let conceptAliases: GraphNode[] = [];
    let rejected: RejectedEntityCounts = {};
    let heuristicRows: HeuristicRow[] | undefined;
    try {
      if (observations.length > 1 || sessionAmbiguity?.size) {
        ({ nodes, rows: heuristicRows, ambiguous, conceptAliases, rejected } =
          collectHeuristicNodes(observations, sessionAmbiguity, true));
      } else {
        ({ nodes, edges, ambiguous, conceptAliases, rejected } =
          extractGraphHeuristics(observations));
      }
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
        const parsed = await llmPass(prompt, refs, nodes, conceptAliases, hardDeadline);
        nodes = nodes.concat(parsed.nodes);
        edges = edges.concat(parsed.edges);
        rejected = mergeRejectedEntityCounts(rejected, parsed.rejected);
        outcome = parsed.malformed ? "failed" : "llm";
        if (parsed.malformed) llmError = "Invalid graph record or source reference";
      } catch (err) {
        llmError = (err instanceof Error ? err.message : String(err)) || "LLM graph extraction failed";
        // An open breaker refused the call before the provider saw this batch.
        outcome = llmError === "circuit_breaker_open" ? "unavailable" : "failed";
        logger.error("LLM graph extraction failed", { error: llmError, observations: obsIds.length });
      }
    }

    const counts = { nodes: nodes.length, edges: edges.length };
    const extracted = counts.nodes > 0 || counts.edges > 0;
    // A batch whose entities were all rejected is still audited.
    if (!extracted && Object.keys(rejected).length === 0) {
      return { ...counts, newNodes: 0, newEdges: 0, rejected, outcome, llmError };
    }
    if (extracted && projectScoped()) {
      const projects = new Set<string>();
      for (const id of new Set(observations.map(obs => obs.sessionId))) {
        const session = await kv.get<Session>(KV.sessions, id);
        if (!session?.project) throw Error("Missing observation project");
        projects.add(session.project);
      }
      if (projects.size !== 1) throw Error("Mixed graph projects");
      for (const row of [...nodes, ...edges]) row.project = [...projects][0];
    }
    const { newNodeCount, newEdgeCount, heuristicCount = 0 } = extracted
      ? await persistGraphDelta(kv, nodes, edges, {
        fromModel: prompt !== undefined, exactConceptKeys: ambiguous, heuristicRows,
      })
      : { newNodeCount: 0, newEdgeCount: 0, heuristicCount: 0 };
    counts.edges += heuristicCount;
    await recordAudit(kv, "observe", "mem::graph-extract", obsIds, {
      nodesExtracted: counts.nodes,
      edgesExtracted: counts.edges,
      nodesRejected: rejected,
    });
    return { ...counts, newNodes: newNodeCount, newEdges: newEdgeCount, rejected, outcome, llmError };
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
    const ambiguous = options.ambiguous ?? (batches.length > 1 ? ambiguousConceptKeys(observations) : undefined);
    const { deadline, mayStopFirst = false } = options;
    // A first batch that has to run gets the full grace even when reading the
    // session used up the budget.
    const hardDeadline = deadline === undefined ? undefined : Math.max(deadline, Date.now()) + GRAPH_BATCH_GRACE_MS;
    const total = { nodes: 0, edges: 0, newNodes: 0, newEdges: 0 };
    let rejected: RejectedEntityCounts = {};
    let done = 0;
    let handled = 0;
    let failedBatches = 0;
    let llmFailed: string | undefined;
    let error: string | undefined;
    let refused = false;
    for (const batch of batches) {
      if ((done > 0 || mayStopFirst) && deadline !== undefined && Date.now() >= deadline) break;
      try {
        const result = await extractBatch(kv, batch.observations, batch.prompt, repeated, ambiguous, hardDeadline);
        for (const key of ["nodes", "edges", "newNodes", "newEdges"] as const) total[key] += result[key];
        rejected = mergeRejectedEntityCounts(rejected, result.rejected);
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
      nodesRejected: rejected,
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
        const kv = projectScoped()
          ? await projectGraph(state, (await state.get<Session>(KV.sessions, sessionId))?.project)
          : await pinGraphState(state);
        const { known, titled, pending, fresh } = await graphWork(kv, sessionId, llmPassEnabled());
        if (pending.length === 0) {
          return { success: true, nodesAdded: 0, edgesAdded: 0, nodesRejected: {}, llm: llmPassEnabled(), batches: 0, failedBatches: 0, remaining: 0 };
        }
        const ambiguous = pending.length < titled.length ? ambiguousConceptKeys(titled) : undefined;
        return await extractAll(kv, pending, { ...options, fresh, ambiguous }, (batch, outcome) =>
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
        let nodesRejected: RejectedEntityCounts = {};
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
          nodesRejected = mergeRejectedEntityCounts(nodesRejected, result.nodesRejected);
          llmFailed ??= result.llmFailed;
          // Anything but a provider failure means that the store is in trouble.
          if (!result.success && result.error !== result.llmFailed) error = result.error;
          if (error !== undefined || result.remaining > 0) break;
        }
        const truncated = next < sessions.length;
        const summary = {
          sessions: sessions.length,
          ...total,
          nodesRejected,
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

  sdk.registerFunction("mem::graph-stats", async (data?: { project?: string }) => {
    const kv = await projectGraph(state, data?.project);
    const { control: index, busy } = await getGraphIndexReadStatus(kv);
    if (!index || index.status !== "ready" || index.pending || index.batchPending) {
      return {
        totalNodes: null, totalEdges: null, nodesByType: {}, edgesByType: {},
        fromSnapshot: false, fromIndex: false, available: false, coverage: "unknown",
        warning: busy ? "Graph write in progress. Retry to read committed counts."
          : "Graph index counts are unavailable. Run agentmemory graph-index status; legacy stores require an explicit migration.",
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
    async (data?: { force?: boolean; project?: string }) => {
      const kv = await projectGraph(state, data?.project);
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
            const repairs = await Promise.allSettled([
              ...graphNameRepairs(kv, batch),
              ...batch.map((n) => kv.set(KV.graphNodeDegree, n.id, degree.get(n.id) ?? 0)),
            ]);
            for (const result of repairs) if (result.status === "rejected") throw result.reason;
          }
          for (let i = 0; i < liveEdges.length; i += BATCH_SIZE) {
            const batch = liveEdges.slice(i, i + BATCH_SIZE);
            await Promise.all(
              batch.map((e) =>
                kv.set(
                  KV.graphEdgeKey,
                  edgeIndexKey(e.sourceNodeId, e.targetNodeId, e.type, e.project),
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
      const dryRun = data?.dryRun === true;
      logger.info(dryRun ? "Graph provenance compaction previewed" : "Graph provenance compacted", { ...result, tookMs });
      // Cached copies do not contribute to the canonical ID count.
      if (!dryRun && (result.idsRemoved > 0 || result.snapshotTrimmed)) {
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
      return { success: true, ...result, tookMs, ...(dryRun ? { dryRun: true } : {}) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof PreviewConflict) {
        return { success: false, code: err.code, error: msg };
      }
      logger.error("Graph provenance compaction failed", { error: msg });
      return { success: false, error: msg };
    }
  });

  sdk.registerFunction("mem::graph-reset", async () => {
    if (projectScoped()) return { success: false, error: "Global graph reset is disabled in project mode" };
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
