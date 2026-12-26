import type { GraphEdge, GraphNode, GraphSnapshot, GraphMutationWrite, GraphIndexMembership } from "../types.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import { pinGraphState, replaceGraphGeneration } from "./graph-generation.js";
import { isKeyedLockHeld, withKeyedLock } from "./keyed-mutex.js";
import { allSources, earlierEnd, expandSources, journalLimit, protectedSources, planSources, validateFullSources } from "./graph-provenance.js";
import { hasProtectedPartition, projectKey, projectScoped, validateProject, writeGraph } from "./graph-project.js";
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
const membershipKey = (scope: string, key: string) => JSON.stringify([scope, key]);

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
    if (fresh) await target.set(KV.graphSnapshot, "current", snapshot);
    const records: Array<{ row: GraphNode | GraphEdge; edge: boolean }> = [
      ...batchNodes.map((row) => ({ row, edge: false })), ...batchEdges.map((row) => ({ row, edge: true })),
    ];
    const batch = async (offset: number, size: number): Promise<void> => {
      const counts = { ...result };
      const committed = await withoutGraphRecovery(async () => {
        const before = structuredClone(snapshot);
        const next = structuredClone(snapshot);
        const writes = new Map<string, GraphMutationWrite>();
        const publications: Array<() => Promise<void>> = [];
        const retirements: Array<() => Promise<void>> = [];
        const get = async <T>(scope: string, key: string): Promise<T | null> => {
          const staged = writes.get(JSON.stringify([scope, key]));
          return staged ? staged.value as T | null : target.get<T>(scope, key);
        };
        const set = (scope: string, key: string, value: unknown) => {
          writes.set(JSON.stringify([scope, key]), { scope, key, value });
        };
        const candidates = new Map(next.topNodes.filter((n) => !n.stale).map((n) => [n.id, n]));
        const topEdges = new Map(next.topEdges.filter((e) => !e.stale).map((e) => [e.id, e]));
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
            if (node && !node.stale) candidates.set(id, node);
          }
        };
        const adjustDegrees = async (edge: GraphEdge, delta: number) => {
          if (next.selfLinksExcluded && edge.sourceNodeId === edge.targetNodeId) return;
          await adjustDegree(edge.sourceNodeId, delta);
          await adjustDegree(edge.targetNodeId, delta);
        };
        const updateIndex = async (scope: string, key: string, id: string, add: boolean) => {
          const memberKey = membershipKey(scope, key);
          const saved = await get<GraphIndexMembership>(KV.graphMembership, memberKey);
          const canonical = await get<string>(scope, key);
          const ids = new Set(saved?.ids ?? []);
          if (canonical) ids.add(canonical);
          if (add) ids.add(id); else ids.delete(id);
          const members = [...ids];
          set(KV.graphMembership, memberKey, members.length ? { ids: members } : null);
          set(scope, key, members.at(-1) ?? null);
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
          const keyFor = (r: GraphNode | GraphEdge) => prefix + (item.edge
            ? `${(r as GraphEdge).sourceNodeId}|${(r as GraphEdge).targetNodeId}|${r.type}`
            : `${r.type}|${(r as GraphNode).name}`);
          // A later occurrence must read the first one's published reference.
          if (allSources() && writes.has(JSON.stringify([scope, incoming.id]))) return null;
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
          if (plan.publish) publications.push(plan.publish);
          if (plan.reclaim) retirements.push(plan.reclaim);
          const archive = item.edge && options.archiveEdges?.includes(row.id);
          if (!archive && old && JSON.stringify(old) === JSON.stringify(row)) {
            // Still reconcile old imports whose raw row predates the indexes.
            const members = await get<GraphIndexMembership>(KV.graphMembership, membershipKey(indexScope, keyFor(row)));
            if (members?.ids.includes(row.id)) { result[`${count}Written`] += 1; continue; }
          }
          const oldIndexed = old && (await get<string>(indexScope, keyFor(old)) === old.id ||
            (await get<GraphIndexMembership>(KV.graphMembership, membershipKey(indexScope, keyFor(old))))?.ids.includes(old.id) ||
            (item.edge ? topEdges.has(old.id) : candidates.has(old.id)));
          const oldLive = old && !old.stale && oldIndexed && (!item.edge || (old as GraphEdge).isLatest !== false);
          const newLive = !row.stale && (!item.edge || (row as GraphEdge).isLatest !== false);
          const counts = item.edge ? next.stats.edgesByType : next.stats.nodesByType;
          const total = item.edge ? "totalEdges" : "totalNodes";
          if (oldLive) { next.stats[total] = Math.max(0, next.stats[total] - 1); changeCount(counts, old.type, -1); }
          if (newLive) { next.stats[total] += 1; changeCount(counts, row.type, 1); }
          if (old) await updateIndex(indexScope, keyFor(old), old.id, false);
          if (newLive) await updateIndex(indexScope, keyFor(row), row.id, true);
          set(scope, row.id, row);
          if (archive) set(KV.graphEdgeHistory, row.id, row);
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
        if (!writes.size) return snapshot;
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
            if (edge && !edge.stale && edge.isLatest !== false) topEdges.set(edge.id, edge);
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
        const pending = { ...before, dirty: true, pendingMutation: { writes: [...writes.values()], snapshot: next } };
        // Absolute writes make replay idempotent even if the engine committed a
        // write whose response was lost. The final snapshot clears the journal.
        if (Buffer.byteLength(JSON.stringify(pending), "utf8") > journalLimit) {
          if (size > 1) return null;
          throw new Error("Graph reconciliation batch exceeds the 8 MiB state payload budget; reduce graph record size");
        }
        for (const publish of publications) await publish();
        await target.set(KV.graphSnapshot, "current", pending);
        for (const write of writes.values()) {
          if (write.value === null) await target.delete(write.scope, write.key);
          else await target.set(write.scope, write.key, write.value);
        }
        await target.set(KV.graphSnapshot, "current", next);
        for (const reclaim of retirements) await reclaim();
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
    if (mode !== "lww") await validateGraphImport(kv, nodes, edges, { preserveHistory: false, ...options });
    if (options.replace && !allSources() && await protectedSources(kv)) throw Error("Protected graph provenance");
    return options.replace
    ? replaceGraphGeneration(kv, (fresh) => run(fresh, true))
    : run(kv);
  };
  return isKeyedLockHeld("graph:persist") ? persist() : withKeyedLock("graph:persist", persist);
}
