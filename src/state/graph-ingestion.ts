import type { GraphEdge, GraphNode, GraphSnapshot, GraphMutationWrite, GraphIndexMembership } from "../types.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import { isLegacyGraphState, pinGraphState, replaceGraphGeneration } from "./graph-generation.js";
import { createGraphIndexReader } from "./graph-retrieval-index.js";
import { isKeyedLockHeld, withKeyedLock } from "./keyed-mutex.js";
import { allSources, earlierEnd, expandSources, journalLimit, protectedSources, planSources, validateFullSources } from "./graph-provenance.js";
import { hasProjectPartitions, hasProtectedPartition, projectKey, projectScoped, validateProject, writeGraph } from "./graph-project.js";
import { withoutGraphRecovery } from "./graph-consistency.js";

export interface GraphIngestionOptions {
  mode?: "merge" | "skip" | "lww";
  replace?: boolean;
  /** Snapshot-only keyed history must be ready before the new partitions are visible. */
  stageProjectHistory?: (root: StateKV) => Promise<void>;
  graphScope?: "project";
  preserveHistory?: boolean;
  /** Journal these temporal predecessors together with their canonical rows. */
  archiveEdges?: readonly string[];
  edgeScope?: typeof KV.graphEdges | typeof KV.graphEdgeHistory;
}

const TOP_N = 500;
const BATCH_SIZE = 50;
const MAX_SNAPSHOT_EDGES = 2000;
function normalizeEntityKeyName(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/[\u2010-\u2015\u2212\u00ad]/g, "-")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .trim()
    .toLowerCase();
}

export function nameIndexKey(type: string, name: string): string {
  // Paths, symbols and other identifiers can differ only by case or code point.
  const folded = type === "concept" || type === "library" ? normalizeEntityKeyName(name) : name;
  return `${type}|${folded || name}`;
}

// Imports may retain several IDs for one name. Prefer the literal name,
// then the same stable ID regardless of insertion order.
export function preferNameOwner(name: string, candidate: GraphNode, current: GraphNode | null): boolean {
  if (!current) return true;
  const rank = (node: GraphNode) => node.name === name ? 2
    : nameIndexKey(node.type, node.name) === nameIndexKey(node.type, name) ? 1 : 0;
  const difference = rank(candidate) - rank(current);
  return difference ? difference > 0 : candidate.id < current.id;
}

const nodeKey = (node: GraphNode, prefix = "") => prefix + nameIndexKey(node.type, node.name);
const membershipKey = (scope: string, key: string) => JSON.stringify([scope, key]);
const rawNodeKey = (node: GraphNode, prefix = "") => prefix + node.type + "|" + node.name;
const keyName = (key: string, prefix = "") => {
  const rest = key.slice(prefix.length);
  return rest.slice(rest.indexOf("|") + 1);
};

// Import clients also look up records by their original spelling.
function originalKey(record: GraphNode | GraphEdge, prefix = ""): string | undefined {
  if (!("name" in record)) return;
  const raw = rawNodeKey(record, prefix);
  return raw !== nodeKey(record, prefix) ? raw : undefined;
}

function liveNamedNode(row: GraphNode | null): row is GraphNode {
  return !!row && !row.stale && typeof row.id === "string" && row.id.length > 0 &&
    typeof row.type === "string" && row.type.length > 0 && !row.type.includes("|") && typeof row.name === "string";
}

export async function matchingNode(kv: Pick<StateKV, "get">, id: string, key: string, resetAt?: string, prefix = "") {
  if (typeof id !== "string" || !id) return null;
  const row = await kv.get<GraphNode>(KV.graphNodes, id);
  if (!liveNamedNode(row) || row.id !== id || (rawNodeKey(row, prefix) !== key && nodeKey(row, prefix) !== key) ||
      (resetAt && !(Date.parse(row.createdAt) >= Date.parse(resetAt)))) return null;
  return row;
}

type NameStore = Pick<StateKV, "get"> & {
  set(scope: string, key: string, value: GraphIndexMembership): void | Promise<unknown>;
};

export async function recordNameMembers(kv: NameStore, key: string, ids: Iterable<string>): Promise<void> {
  const index = membershipKey(KV.graphNameIndex, key);
  const saved = await kv.get<GraphIndexMembership>(KV.graphMembership, index);
  const members = new Set(saved?.ids);
  const size = members.size;
  for (const id of ids) members.add(id);
  if (members.size !== size) await kv.set(KV.graphMembership, index, { ids: [...members] });
}

// Repair one key at a time per page, preserving alternatives for later renames.
export function graphNameRepairs(kv: StateKV, nodes: readonly GraphNode[], resetAt?: string): Promise<void>[] {
  const groups = new Map<string, { prefix: string; nodes: GraphNode[] }>();
  for (const node of nodes) {
    if (!liveNamedNode(node)) continue;
    const prefix = projectScoped() ? projectKey(node.project) : "";
    for (const key of new Set([nodeKey(node, prefix), rawNodeKey(node, prefix)])) {
      const group = groups.get(key);
      if (group) group.nodes.push(node);
      else groups.set(key, { prefix, nodes: [node] });
    }
  }
  return Array.from(groups, async ([key, { prefix, nodes: group }]) => {
    const id = await kv.get<string>(KV.graphNameIndex, key);
    if (group.length === 1 && id === group[0].id) return;
    let winner = id ? await matchingNode(kv, id, key, resetAt, prefix) : null;
    const ids = new Set(group.map(node => node.id));
    if (winner) ids.add(winner.id);
    if (ids.size > 1) await recordNameMembers(kv, key, ids);
    for (const node of group) {
      if (preferNameOwner(keyName(key, prefix), node, winner)) winner = node;
    }
    if (winner && winner.id !== id) await kv.set(KV.graphNameIndex, key, winner.id);
  });
}

export async function readNameOwner(kv: Pick<StateKV, "get">, node: GraphNode, resetAt?: string, prefix?: string) {
  const scopePrefix = prefix ?? (projectScoped() ? projectKey(node.project) : "");
  const key = nodeKey(node, scopePrefix);
  const raw = originalKey(node, scopePrefix);
  const owner = await kv.get<string>(KV.graphNameIndex, key);
  const exact = raw ? await kv.get<string>(KV.graphNameIndex, raw) : owner;
  // Distinct rows may predate normalization. Keep evidence on the exact match.
  const literal = raw && exact && exact !== owner ? await matchingNode(kv, exact, raw, resetAt, scopePrefix) : null;
  const row = literal ?? (owner ? await matchingNode(kv, owner, key, resetAt, scopePrefix) : null);
  return { owner, exact, row };
}

const edgeKey = (edge: GraphEdge, prefix = "") => prefix + `${edge.sourceNodeId}|${edge.targetNodeId}|${edge.type}`;

const validStamp = (s: unknown) => typeof s === "string" && Number.isFinite(Date.parse(s)) ? s : undefined;

function validityBound(edge?: GraphEdge | null) {
  const bound = validStamp(edge?.validityBound);
  return edge?.isLatest === false ? bound : earlierEnd(bound, validStamp(edge?.tvalidEnd));
}

function instant(stamp?: string) {
  const time = Date.parse(stamp ?? "");
  return Number.isFinite(time) ? time : -Infinity;
}

// Reinforcement changes metadata, never the ordering of closure decisions.
function closureWins(incoming: GraphEdge, prior: GraphEdge): boolean {
  const inExplicit = validStamp(incoming.closedAt), oldExplicit = validStamp(prior.closedAt);
  if (!!inExplicit !== !!oldExplicit) return !!inExplicit;
  const left = incoming.legacyClosureOrder ?? incoming;
  const right = prior.legacyClosureOrder ?? prior;
  const inTs = instant(inExplicit ?? left.tvalidEnd), oldTs = instant(oldExplicit ?? right.tvalidEnd);
  if (inTs !== oldTs) return inTs > oldTs;
  if (!inExplicit) {
    const leftUpdate = instant(left.updatedAt ?? left.createdAt), rightUpdate = instant(right.updatedAt ?? right.createdAt);
    if (leftUpdate !== rightUpdate) return leftUpdate > rightUpdate;
    const a = instant(left.createdAt), b = instant(right.createdAt);
    if (a !== b) return a > b;
  }
  const a = incoming.supersededBy ?? "", b = prior.supersededBy ?? "";
  if (a !== b) return !!a && (!b || a < b);
  return left.tvalidEnd !== right.tvalidEnd && earlierEnd(left.tvalidEnd, right.tvalidEnd) === left.tvalidEnd;
}

function applyClosure(edge: GraphEdge, winner: GraphEdge, bound?: string) {
  const closedAt = validStamp(winner.closedAt);
  const original = winner.legacyClosureOrder ?? winner;
  const end = earlierEnd(bound, winner.tvalidEnd);
  // Freeze the decision before clamping or reinforcement changes its ordering inputs.
  const updatedAt = validStamp(original.updatedAt ?? original.createdAt);
  if (!closedAt && (original.tvalidEnd !== end || original.createdAt !== edge.createdAt ||
    updatedAt !== (edge.updatedAt ?? edge.createdAt))) {
    edge.legacyClosureOrder = { tvalidEnd: validStamp(original.tvalidEnd), createdAt: validStamp(original.createdAt), updatedAt };
  } else delete edge.legacyClosureOrder;
  edge.isLatest = false;
  if (winner.supersededBy) edge.supersededBy = winner.supersededBy;
  else delete edge.supersededBy;
  if (end) edge.tvalidEnd = end;
  else delete edge.tvalidEnd;
  if (bound) edge.validityBound = bound;
  else delete edge.validityBound;
  if (closedAt) edge.closedAt = closedAt;
  else delete edge.closedAt;
}

function emptySnapshot(): GraphSnapshot {
  return { version: 1, topNodes: [], topEdges: [], topDegrees: {}, selfLinksExcluded: true,
    stats: { totalNodes: 0, totalEdges: 0, nodesByType: {}, edgesByType: {} },
    dirty: false, updatedAt: new Date().toISOString() };
}

function valid(row: unknown, edge: boolean): row is GraphNode | GraphEdge {
  if (!row || typeof row !== "object") return false;
  const value = row as Record<string, unknown>;
  if (edge && value.closedAt !== undefined && !validStamp(value.closedAt)) return false;
  if (edge && value.validityBound !== undefined && !validStamp(value.validityBound)) return false;
  if (edge && value.legacyClosureOrder !== undefined) {
    const order = value.legacyClosureOrder;
    if (!order || typeof order !== "object" || Array.isArray(order) || value.isLatest !== false || value.closedAt !== undefined ||
      Object.entries(order).some(([k, v]) => !["tvalidEnd", "createdAt", "updatedAt"].includes(k) || (v !== undefined && !validStamp(v)))) return false;
  }
  const ids = value.sourceObservationIds;
  if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id))) return false;
  return typeof value.id === "string" && value.id.length > 0 && typeof value.type === "string" && value.type.length > 0 &&
    (edge ? typeof value.sourceNodeId === "string" && value.sourceNodeId.length > 0 && typeof value.targetNodeId === "string" && value.targetNodeId.length > 0
      : typeof value.name === "string" && typeof value.properties === "object" && value.properties !== null && !Array.isArray(value.properties));
}

export function validateGraphRecords(nodes: unknown, edges: unknown): void {
  if (!Array.isArray(nodes) || !Array.isArray(edges)) throw new Error("Graph nodes and edges must be arrays");
  if (nodes.some((n) => !valid(n, false)) || edges.some((e) => !valid(e, true))) {
    throw new Error("Invalid graph node or edge");
  }
}

type Partition = { nodes: GraphNode[]; edges: GraphEdge[] };

const protectedError = "Protected graph provenance requires AGENTMEMORY_GRAPH_PROVENANCE=all";
const needsFullHistory = (row: GraphNode | GraphEdge) =>
  row.sourceRef !== undefined || row.sourceObservationIds?.length > 32;

// Preflight is shared by check-only, live import and snapshot restore. Never
// infer global ownership from a missing project in an unmarked archive.
export async function validateGraphImport(
  kv: StateKV, nodes: GraphNode[], edges: GraphEdge[], options: GraphIngestionOptions = {},
) {
  const { graphScope, replace = false, preserveHistory = true, mode, edgeScope = KV.graphEdges } = options;
  validateGraphRecords(nodes, edges);
  const scoped = projectScoped();
  if (graphScope !== undefined && (graphScope !== "project" || !scoped)) {
    throw Error("Project graph archive requires project scope");
  }
  // A global undo archive omits project partitions, but replacement rotates their shared generation.
  if (replace && !scoped && await hasProjectPartitions(kv)) {
    throw Error("Global replace would discard project graphs. Use merge or restore a snapshot with AGENTMEMORY_GRAPH_SCOPE=project.");
  }
  const boundedMode = !allSources();
  if (boundedMode && replace && (await protectedSources(kv) || (scoped && await hasProtectedPartition(kv)))) {
    throw Error(protectedError);
  }
  const groups = new Map<string, Partition>();
  const group = (row: { project?: string; globalGraph?: true }) => {
    if (row.globalGraph !== undefined && (row.globalGraph !== true || graphScope !== "project")) {
      throw Error("Invalid global graph marker in project archive");
    }
    const key = scoped && !row.globalGraph ? projectKey(row.project) : "";
    if (!groups.has(key)) groups.set(key, { nodes: [], edges: [] });
    return groups.get(key)!;
  };
  for (const node of nodes) group(node).nodes.push(node);
  for (const edge of edges) group(edge).edges.push(edge);
  for (const [key, part] of groups) {
    const target = key ? await validateProject(kv, part.nodes, part.edges, replace) : kv;
    if (!boundedMode) {
      for (const [scope, rows] of [[KV.graphNodes, part.nodes], [edgeScope, part.edges]] as const) {
        for (const row of rows) {
          const existing = !replace && (mode === "skip" || (!row.sourceRef && row.sourceObservationIds?.length))
            ? await target.get<GraphNode | GraphEdge>(scope, row.id) : null;
          if (mode === "skip" && existing) continue;
          await validateFullSources(target, row, replace, existing);
        }
      }
    } else {
      const protectExisting = !replace && mode !== "skip" && await protectedSources(target);
      for (const [scope, rows] of [[KV.graphNodes, part.nodes], [edgeScope, part.edges]] as const) {
        for (const row of rows) {
          const oversized = (preserveHistory || graphScope === "project") && needsFullHistory(row);
          if (!oversized && !protectExisting) continue;
          const existing = replace ? null : await target.get<GraphNode | GraphEdge>(scope, row.id);
          if (mode === "skip" && existing) continue;
          if (oversized || existing?.sourceRef) throw Error(protectedError);
        }
      }
    }
    if (!key) for (const rows of [part.nodes, part.edges]) {
      const projects = new Map<string, string | undefined>();
      for (const row of rows) {
        if (projects.has(row.id) && projects.get(row.id) !== row.project) {
          throw Error("Conflicting project graph ids in global scope");
        }
        projects.set(row.id, row.project);
      }
    }
  }
  return groups;
}

function bounded<T extends GraphNode | GraphEdge>(record: T): T {
  const ids = Array.isArray(record.sourceObservationIds) ? record.sourceObservationIds : [];
  if (allSources()) return record;
  return { ...record, sourceObservationIds: [...new Set(ids)].slice(-32) };
}

function changeCount(counts: Record<string, number>, type: string, amount: number): void {
  const next = Math.max(0, (Object.hasOwn(counts, type) ? counts[type] : 0) + amount);
  if (next) Object.defineProperty(counts, type, { value: next, writable: true, enumerable: true, configurable: true });
  else delete counts[type];
}

// A legacy reset leaves old rows in the same scopes. Modern generations
// already isolate them and allow importing records with earlier dates.
export function graphVisibility(resetAt?: string) {
  const cutoff = resetAt ? Date.parse(resetAt) : undefined;
  if (cutoff !== undefined && !Number.isFinite(cutoff)) throw new Error("Invalid graph reset timestamp");
  return (row: GraphNode | GraphEdge) => !row.stale && (cutoff === undefined || Date.parse(row.createdAt) >= cutoff);
}

export class GraphJournalSizeError extends Error {}

// Stage absolute writes so both extraction and import can replay a lost acknowledgement.
export function graphWriteBatch(target: StateKV) {
  const writes = new Map<string, GraphMutationWrite>();
  const writeSizes = new Map<string, number>();
  let totalWriteBytes = 0;
  const publications: Array<() => Promise<void>> = [];
  const retirements: Array<() => Promise<void>> = [];
  const get = async <T>(scope: string, key: string): Promise<T | null> => {
    const staged = writes.get(membershipKey(scope, key));
    return staged ? staged.value as T | null : target.get<T>(scope, key);
  };
  const set = (scope: string, key: string, value: unknown) => {
    const id = membershipKey(scope, key);
    const entry: GraphMutationWrite = { scope, key, value };
    const size = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
    totalWriteBytes += size - (writeSizes.get(id) ?? 0);
    writeSizes.set(id, size);
    writes.set(id, entry);
  };
  const addHooks = (publish?: () => Promise<void>, reclaim?: () => Promise<void>) => {
    if (publish) publications.push(publish);
    if (reclaim) retirements.push(reclaim);
  };
  const commit = (before: GraphSnapshot, next: GraphSnapshot) => withoutGraphRecovery(async () => {
    const pending = { ...before, dirty: true, pendingMutation: { writes: [...writes.values()], snapshot: next } };
    if (Buffer.byteLength(JSON.stringify(pending), "utf8") > journalLimit) {
      throw new GraphJournalSizeError("Graph reconciliation batch exceeds the 8 MiB state payload budget; reduce graph record size");
    }
    for (const publish of publications) await publish();
    await target.set(KV.graphSnapshot, "current", pending);
    for (const write of writes.values()) {
      if (write.value === null) await target.delete(write.scope, write.key);
      else await target.set(write.scope, write.key, write.value);
    }
    await target.set(KV.graphSnapshot, "current", next);
    for (const reclaim of retirements) await reclaim();
  });
  const staged = <T>(scope: string, key: string) => writes.get(membershipKey(scope, key))?.value as T | undefined;
  const has = (scope: string, key: string) => writes.has(membershipKey(scope, key));
  return { get, set, staged, has, addHooks, commit, get size() { return writes.size; }, get writesBytes() { return totalWriteBytes; } };
}

export async function persistGraphRecords(
  state: StateKV,
  nodes: GraphNode[],
  edges: GraphEdge[],
  options: GraphIngestionOptions = {},
): Promise<{ nodesWritten: number; edgesWritten: number; nodesSkipped: number; edgesSkipped: number }> {
  const mode = options.mode ?? "merge";
  if (!Array.isArray(nodes) || !Array.isArray(edges)) throw new Error("Graph nodes and edges must be arrays");
  if (mode !== "lww") validateGraphRecords(nodes, edges);
  const result = { nodesWritten: 0, edgesWritten: 0, nodesSkipped: 0, edgesSkipped: 0 };
  if (!options.replace && nodes.length === 0 && edges.length === 0) return result;
  const kv = await pinGraphState(state);
  const run = async (target: StateKV, fresh = false, batchNodes = nodes, batchEdges = edges, prefix = "") => {
    // Reading through StateKV first recovers an interrupted prior batch.
    const initial = await target.get<GraphSnapshot>(KV.graphSnapshot, "current");
    if (initial && initial.version !== 1) throw new Error("Unsupported graph snapshot version");
    let snapshot = initial ?? emptySnapshot();
    const resetAt = snapshot.resetAt && await isLegacyGraphState(target) ? snapshot.resetAt : undefined;
    const current = graphVisibility(resetAt);
    if (fresh) await target.set(KV.graphSnapshot, "current", snapshot);
    const records: Array<{ row: GraphNode | GraphEdge; edge: boolean }> = [
      ...batchNodes.map((row) => ({ row, edge: false })), ...batchEdges.map((row) => ({ row, edge: true })),
    ];
    const batch = async (offset: number, size: number): Promise<void> => {
      const counts = { ...result };
      const committed = await withoutGraphRecovery(async () => {
        const before = structuredClone(snapshot);
        const next = structuredClone(snapshot);
        const batch = graphWriteBatch(target);
        const { get, set } = batch;
        const candidates = new Map(next.topNodes.filter(current).map((n) => [n.id, n]));
        const topEdges = new Map(next.topEdges.filter(current).map((e) => [e.id, e]));
        const changedDegrees = new Map<string, number>();
        const degree = async (id: string) => changedDegrees.get(id) ?? (Object.hasOwn(next.topDegrees, id) ? next.topDegrees[id] : await get<number>(KV.graphNodeDegree, id) ?? 0);
        const adjustDegree = async (id: string, delta: number) => {
          const previous = await degree(id);
          const value = Math.max(0, previous + delta);
          changedDegrees.set(id, value);
          set(KV.graphNodeDegree, id, value);
          if (delta < 0 && next.stats.totalNodes > TOP_N) next.sampleIncomplete = true;
          if (!candidates.has(id)) {
            const node = await get<GraphNode>(KV.graphNodes, id);
            if (node && current(node)) candidates.set(id, node);
          }
        };
        const adjustDegrees = async (edge: GraphEdge, delta: number) => {
          if (next.selfLinksExcluded && edge.sourceNodeId === edge.targetNodeId) return;
          await adjustDegree(edge.sourceNodeId, delta);
          await adjustDegree(edge.targetNodeId, delta);
        };
        const updateIndex = async (scope: string, key: string, id: string, add: boolean, retiring?: GraphNode) => {
          const memberKey = membershipKey(scope, key);
          const saved = await get<GraphIndexMembership>(KV.graphMembership, memberKey);
          const canonical = await get<string>(scope, key);
          if (add && scope === KV.graphNameIndex && canonical === id && saved?.ids.includes(id)) return;
          const ids = new Set(saved?.ids);
          if (canonical) ids.add(canonical);
          // Earlier extractions stored only literal pointers. On retirement,
          // supplement those members only from a complete, stable name posting.
          if (retiring && canonical === id && (retiring.type === "concept" || retiring.type === "library")) {
            const reader = await createGraphIndexReader(target);
            if (reader) {
              const page = await reader.posting("name", retiring.name, { limit: 64 });
              if (!page.cursor && page.ids.length === page.total && !reader.exhausted && await reader.finish()) {
                for (const member of page.ids) ids.add(member);
              }
            }
          }
          if (add) ids.add(id); else ids.delete(id);
          if (scope !== KV.graphNameIndex) {
            set(scope, key, [...ids].at(-1) ?? null);
          } else if (add || !canonical || canonical === id) {
            // Removing another member must leave a foreign pointer alone.
            const name = keyName(key, prefix);
            let selected = canonical && ids.has(canonical) ? await matchingNode({ get }, canonical, key, resetAt, prefix) : null;
            // Only a new contender can displace a live owner. On retirement
            // validate all fallbacks, including earlier writes in this batch.
            for (const member of selected ? [id] : ids) {
              const node = await matchingNode({ get }, member, key, resetAt, prefix);
              if (!node) ids.delete(member);
              else if (preferNameOwner(name, node, selected)) selected = node;
            }
            set(scope, key, selected?.id ?? null);
          }
          set(KV.graphMembership, memberKey, ids.size ? { ids: [...ids] } : null);
        };
        const updateAdjacency = async (edge: GraphEdge, add: boolean) => {
          for (const id of new Set([edge.sourceNodeId, edge.targetNodeId])) {
            const key = membershipKey("adjacency", id);
            const saved = await get<GraphIndexMembership>(KV.graphMembership, key);
            const ids = new Set(saved?.ids ?? []);
            if (add) ids.add(edge.id); else ids.delete(edge.id);
            set(KV.graphMembership, key, ids.size ? { ids: [...ids] } : null);
          }
        };
        for (const item of records.slice(offset, offset + size)) {
          const count = item.edge ? "edges" : "nodes";
          const incoming = item.row;
          const timestamp = incoming?.updatedAt || incoming?.createdAt;
          if (!valid(incoming, item.edge) || (mode === "lww" && (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))))) {
            result[`${count}Skipped`] += 1;
            continue;
          }
          const scope = item.edge ? KV.graphEdges : KV.graphNodes;
          const indexScope = item.edge ? KV.graphEdgeKey : KV.graphNameIndex;
          const keyFor = (r: GraphNode | GraphEdge) =>
            item.edge ? edgeKey(r as GraphEdge, prefix) : nodeKey(r as GraphNode, prefix);
          // A later occurrence must read the first one's published reference.
          if (allSources() && batch.has(scope, incoming.id)) return null;
          const old = await get<GraphNode | GraphEdge>(scope, incoming.id);
          const oldTs = old?.updatedAt || old?.createdAt;
          const oldParsed = Date.parse(oldTs ?? ""), inParsed = Date.parse(timestamp);
          const full = allSources();
          const priorClosed = item.edge && (old as GraphEdge | null)?.isLatest === false;
          const incomingClosed = item.edge && (incoming as GraphEdge).isLatest === false;
          const newerClosure = incomingClosed && (!priorClosed || closureWins(incoming as GraphEdge, old as GraphEdge));
          const oldBound = item.edge ? validityBound(old as GraphEdge | null) : undefined;
          const incomingBound = item.edge ? validityBound(incoming as GraphEdge) : undefined;
          const bound = earlierEnd(oldBound, incomingBound);
          const tighterBound = item.edge && !!old && bound !== oldBound;
          const closingLww = mode === "lww" && !!old && (newerClosure || tighterBound);
          // Independently reinforced edges can carry new sources without an evidence clock.
          const evidenceOnly = mode === "lww" && !!old && oldParsed >= inParsed &&
            ((full && item.edge) || (!!incoming.evidenceUpdatedAt && (full || item.edge)));
          if ((mode === "skip" && old) || (mode === "lww" && old && !evidenceOnly && !closingLww && oldParsed >= inParsed)) {
            result[`${count}Skipped`] += 1;
            continue;
          }
          // Recheck after the skip decision under the persistence lock. A
          // duplicate may have disappeared since the archive was validated.
          if ((options.preserveHistory || options.graphScope === "project") && !allSources() && needsFullHistory(incoming)) {
            throw Error(protectedError);
          }
          let row = bounded(incoming);
          if (!old && incomingClosed && bound) {
            row = { ...row };
            applyClosure(row as GraphEdge, incoming as GraphEdge, bound);
          }
          let previousIds: string[] | undefined;
          if (old && (mode === "merge" || mode === "lww") && (full || item.edge)) {
            const priorRow = await expandSources(target, old);
            previousIds = priorRow.sourceObservationIds ?? [];
            const expanded = await expandSources(target, incoming);
            const keepMetadata = evidenceOnly || (closingLww && oldParsed >= inParsed) ||
              (mode === "merge" && oldParsed > inParsed);
            // Bounded rows keep the tail. Only protect receiver slots against
            // equal or older revisions, even when a closure or limit changes.
            const incomingIds = expanded.sourceObservationIds ?? [];
            const previous = new Set(previousIds);
            const receiverLast = mode === "lww" && oldParsed >= inParsed &&
              (closingLww || priorClosed || (!full && evidenceOnly));
            // Refresh shared slots too, matching boundSources for newer bounded updates.
            const refresh = !full && mode === "lww" && inParsed > oldParsed ? new Set(incomingIds) : undefined;
            const ids = receiverLast
              ? [...new Set([...incomingIds.filter(id => !previous.has(id)), ...previousIds])]
              : refresh ? [...previousIds.filter(id => !refresh.has(id)), ...refresh]
              : [...new Set([...previousIds, ...incomingIds])];
            const base = keepMetadata ? priorRow : expanded;
            row = bounded({ ...base, sourceObservationIds: ids });
            // A backup can add evidence after a mesh checkpoint without
            // superseding the receiving peer's newer metadata.
            const added = full ? ids.length > previous.size : row.sourceObservationIds.some(id => !previous.has(id));
            if (evidenceOnly && !closingLww && !added) { result[`${count}Skipped`]++; continue; }
            const updatedAt = mode === "lww" ? base.updatedAt : inParsed > oldParsed ? timestamp
              : oldParsed > inParsed ? oldTs : incoming.updatedAt ?? old.updatedAt;
            // A relay may already have the evidence but still need to forward its newer clock.
            const localClock = validStamp(old.evidenceUpdatedAt);
            const peerClock = inParsed > oldParsed ? validStamp(incoming.evidenceUpdatedAt) : undefined;
            const evidenceUpdatedAt = added || newerClosure || tighterBound ? new Date().toISOString()
              : instant(peerClock) > instant(localClock) ? peerClock : localClock;
            if (updatedAt) row.updatedAt = updatedAt;
            // Metadata can be reinforced after a relationship has ended.
            if (priorClosed || incomingClosed) {
              applyClosure(row as GraphEdge, (newerClosure ? expanded : priorRow) as GraphEdge, bound);
            }
            if (evidenceUpdatedAt) row.evidenceUpdatedAt = evidenceUpdatedAt;
            else delete row.evidenceUpdatedAt;
          }
          // Keep the original open metadata separate from the tightest known bound.
          if (item.edge && !priorClosed && !incomingClosed) {
            const open = row as GraphEdge;
            const retained = bound !== validStamp(open.tvalidEnd) ? bound : undefined;
            if (retained !== open.validityBound) {
              const next = { ...open };
              if (retained) next.validityBound = retained;
              else delete next.validityBound;
              row = next;
            }
          }
          const plan = await planSources(target, row, old, previousIds);
          row = plan.row;
          batch.addHooks(plan.publish, plan.reclaim);
          const archive = item.edge && options.archiveEdges?.includes(row.id);
          if (!archive && old && JSON.stringify(old) === JSON.stringify(row)) {
            // Still reconcile old imports whose raw row predates the indexes.
            const members = await get<GraphIndexMembership>(KV.graphMembership, membershipKey(indexScope, keyFor(row)));
            if (members?.ids.includes(row.id)) { result[`${count}Written`] += 1; continue; }
          }
          const legacy = old && originalKey(old, prefix);
          const oldCounted = old && (next.countsFromCanonicalRows || await get<string>(indexScope, keyFor(old)) === old.id ||
            (legacy && (await get<string>(indexScope, legacy) === old.id ||
              (await get<GraphIndexMembership>(KV.graphMembership, membershipKey(indexScope, legacy)))?.ids.includes(old.id))) ||
            (await get<GraphIndexMembership>(KV.graphMembership, membershipKey(indexScope, keyFor(old))))?.ids.includes(old.id) ||
            (item.edge ? topEdges.has(old.id) : candidates.has(old.id)));
          const oldLive = old && current(old) && oldCounted && (!item.edge || (old as GraphEdge).isLatest !== false);
          const newLive = current(row) && (!item.edge || (row as GraphEdge).isLatest !== false);
          const counts = item.edge ? next.stats.edgesByType : next.stats.nodesByType;
          const total = item.edge ? "totalEdges" : "totalNodes";
          if (oldLive) { next.stats[total] = Math.max(0, next.stats[total] - 1); changeCount(counts, old.type, -1); }
          if (newLive) { next.stats[total] += 1; changeCount(counts, row.type, 1); }
          // A property edit cannot change name priority. A spelling change
          // can, even when both spellings share the same folded key.
          const keepsName = oldLive && newLive && !item.edge && "name" in old && "name" in row &&
            old.type === row.type && old.name === row.name;
          if (old && !keepsName) {
            if (legacy) await updateIndex(indexScope, legacy, old.id, false);
            await updateIndex(indexScope, keyFor(old), old.id, false, item.edge ? undefined : old as GraphNode);
          }
          set(scope, row.id, row);
          if (archive) set(KV.graphEdgeHistory, row.id, row);
          if (newLive) {
            await updateIndex(indexScope, keyFor(row), row.id, true);
            const raw = originalKey(row, prefix);
            if (raw) await updateIndex(indexScope, raw, row.id, true);
          }
          if (item.edge) {
            topEdges.delete(row.id);
            if (old) await updateAdjacency(old as GraphEdge, false);
            if (newLive) await updateAdjacency(row as GraphEdge, true);
            if (oldLive) await adjustDegrees(old as GraphEdge, -1);
            if (newLive) {
              const edge = row as GraphEdge;
              await adjustDegrees(edge, 1);
              topEdges.set(edge.id, edge);
            }
          } else {
            candidates.delete(row.id);
            if (newLive) candidates.set(row.id, row as GraphNode);
            else if (next.stats.totalNodes > TOP_N) next.sampleIncomplete = true;
            const value = await degree(row.id);
            set(KV.graphNodeDegree, row.id, value);
          }
          result[`${count}Written`] += 1;
        }
        if (!batch.size) return snapshot;
        const degrees = new Map<string, number>();
        for (const id of candidates.keys()) degrees.set(id, await degree(id));
        next.topNodes = [...candidates.values()].sort((a, b) => degrees.get(b.id)! - degrees.get(a.id)!).slice(0, TOP_N);
        const ids = new Set(next.topNodes.map((n) => n.id));
        next.topDegrees = Object.fromEntries(next.topNodes.map((n) => [n.id, degrees.get(n.id)!]));
        const previouslyCached = new Set(before.topNodes.map((n) => n.id));
        let remainingEdgeReads = MAX_SNAPSHOT_EDGES;
        for (const id of ids) {
          if (previouslyCached.has(id)) continue;
          const adjacent = await get<GraphIndexMembership>(KV.graphMembership, membershipKey("adjacency", id));
          for (const edgeId of adjacent?.ids ?? []) {
            if (topEdges.has(edgeId)) continue;
            if (remainingEdgeReads-- <= 0) { next.sampleIncomplete = true; break; }
            const edge = await get<GraphEdge>(KV.graphEdges, edgeId);
            if (edge && current(edge) && edge.isLatest !== false) topEdges.set(edge.id, edge);
          }
        }
        next.topEdges = [...topEdges.values()].filter((e) => ids.has(e.sourceNodeId) && ids.has(e.targetNodeId));
        if (next.topEdges.length > MAX_SNAPSHOT_EDGES) {
          next.topEdges = next.topEdges.slice(-MAX_SNAPSHOT_EDGES);
          next.sampleIncomplete = true;
        }
        if (next.stats.totalNodes === 0) { next.topNodes = []; next.topEdges = []; next.topDegrees = {}; }
        next.updatedAt = new Date().toISOString();
        next.dirty = false;
        try {
          await batch.commit(before, next);
        } catch (error) {
          if (error instanceof GraphJournalSizeError && size > 1) return null;
          throw error;
        }
        return next;
      });
      if (committed) { snapshot = committed; return; }
      // Planning has not published a header. Retry the two smaller batches
      // against the last acknowledged snapshot and count each input once.
      Object.assign(result, counts);
      const first = Math.ceil(size / 2);
      await batch(offset, first);
      await batch(offset + first, size - first);
    };
    for (let offset = 0; offset < records.length; offset += BATCH_SIZE) {
      await batch(offset, Math.min(BATCH_SIZE, records.length - offset));
    }
    return result;
  };
  const persist = async () => {
    if (projectScoped()) {
      if (options.replace && options.graphScope !== "project") throw Error("Use a project merge instead of global replace");
      const groups = await validateGraphImport(kv, nodes, edges, { preserveHistory: false, ...options });
      const publish = async (root: StateKV) => {
        for (const [prefix, part] of groups) {
          if (!prefix) {
            const unmark = <T extends GraphNode | GraphEdge>({ globalGraph: _, ...row }: T & { globalGraph?: true }) => row as T;
            await run(root, false, part.nodes.map(unmark), part.edges.map(unmark));
            continue;
          }
          const target = await writeGraph(root, part.nodes, part.edges);
          await run(target, false, part.nodes, part.edges, prefix);
        }
        if (options.replace) await options.stageProjectHistory?.(root);
        return result;
      };
      return options.replace ? replaceGraphGeneration(kv, publish) : publish(kv);
    }
    if (options.graphScope) throw Error("Project graph archive requires project scope");
    if (mode !== "lww" || options.replace) await validateGraphImport(kv, nodes, edges, { preserveHistory: false, ...options });
    if (options.replace && !allSources() && await protectedSources(kv)) throw Error("Protected graph provenance");
    return options.replace
    ? replaceGraphGeneration(kv, (fresh) => run(fresh, true))
    : run(kv);
  };
  return isKeyedLockHeld("graph:persist") ? persist() : withKeyedLock("graph:persist", persist);
}
