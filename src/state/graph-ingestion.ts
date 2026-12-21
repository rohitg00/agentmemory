import { stableStringify } from "../capture/event-id.js";
import type { GraphEdge, GraphNode, GraphSnapshot, GraphMutationWrite, GraphIndexMembership } from "../types.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import { pinGraphState, replaceGraphGeneration } from "./graph-generation.js";
import { isKeyedLockHeld, withKeyedLock } from "./keyed-mutex.js";
import { withoutGraphRecovery } from "./graph-consistency.js";

type TemporalBounds = Pick<GraphEdge, "createdAt" | "tcommit" | "tvalid" | "tvalidEnd">;

// Match the two independent lower bounds used by temporal-query asOf.
export function temporalStart(edge: TemporalBounds): string {
  const commit = edge.tcommit || edge.createdAt;
  return edge.tvalid && Date.parse(edge.tvalid) > Date.parse(commit) ? edge.tvalid : commit;
}

// Competing chains can start together or become valid in reverse order.
// A generated interval can collapse to its start but must never invert.
export function supersessionEnd(previous: TemporalBounds, successor: TemporalBounds): string {
  const start = temporalStart(previous);
  const next = temporalStart(successor);
  // A legacy invalid clock cannot supply a new cutoff. A bounded competitor
  // may shorten history only if it covers the entire displaced interval.
  const old = previous.tvalidEnd;
  if (!Number.isFinite(Date.parse(next))) return old || start;
  const cutoff = Date.parse(next) < Date.parse(start) ? start : next;
  if (old && successor.tvalidEnd && Date.parse(cutoff) < Date.parse(old)
    && Date.parse(successor.tvalidEnd) < Date.parse(old)) return old;
  return cutoff;
}

// Prefer the newest version independently of page or storage iteration order.
export function newestFirst(a: GraphEdge, b: GraphEdge): number {
  return Date.parse(b.tcommit || b.createdAt) - Date.parse(a.tcommit || a.createdAt)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export interface GraphIngestionOptions {
  mode?: "merge" | "skip" | "lww";
  replace?: boolean;
  /** Exercise the fresh-generation journal against isolated state before deleting anything. */
  preflightReplacement?: boolean;
  /** Only for local extraction, never an archive or peer record. */
  localExtraction?: boolean;
  /** Existing rows trimmed under graph:persist, including legacy lists longer than 32 IDs. */
  localCleanup?: boolean;
  /** A Mesh replay must not reopen history over a different current relationship. */
  meshRepair?: boolean;
  /** Mesh may reconcile accepted rows and exact replays of interrupted pulls. */
  acceptedEdges?: Map<string, GraphEdge>;
}

const TOP_N = 500;
const BATCH_SIZE = 50;
const MAX_SNAPSHOT_EDGES = 2000;
const nodeKey = (node: GraphNode) => `${node.type}|${node.name}`;
const edgeKey = (edge: GraphEdge) => `${edge.sourceNodeId}|${edge.targetNodeId}|${edge.type}`;
const membershipKey = (scope: string, key: string) => JSON.stringify([scope, key]);

function emptySnapshot(): GraphSnapshot {
  return { version: 1, topNodes: [], topEdges: [], topDegrees: {},
    stats: { totalNodes: 0, totalEdges: 0, nodesByType: {}, edgesByType: {} },
    dirty: false, updatedAt: new Date().toISOString() };
}

function validClock(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

// Older stores and their Git snapshots can predate clock validation.
// Use the normal creation-time fallback on copies only, never on peer input.
export function recoverStoredClock(edge: GraphEdge): GraphEdge {
  return edge?.tcommit !== undefined && !validClock(edge.tcommit) && validClock(edge.createdAt)
    ? { ...edge, tcommit: edge.createdAt } : edge;
}

export function isValidGraphRecord(row: unknown, edge: boolean, localCleanup = false): row is GraphNode | GraphEdge {
  if (!row || typeof row !== "object") return false;
  const value = row as Record<string, unknown>;
  if (edge && !localCleanup && value.tcommit !== undefined && !validClock(value.tcommit)) return false;
  if (value.sourceObservationIds !== undefined && (!Array.isArray(value.sourceObservationIds)
    || value.sourceObservationIds.some(id => typeof id !== "string" || !id.trim()))) return false;
  return typeof value.id === "string" && value.id.length > 0 && typeof value.type === "string" && value.type.length > 0 &&
    (edge ? typeof value.sourceNodeId === "string" && value.sourceNodeId.length > 0 && typeof value.targetNodeId === "string" && value.targetNodeId.length > 0
      : typeof value.name === "string" && typeof value.properties === "object" && value.properties !== null && !Array.isArray(value.properties));
}

export function validateGraphRecords(nodes: unknown, edges: unknown, localCleanup = false): void {
  if (!Array.isArray(nodes) || !Array.isArray(edges)) throw new Error("Graph nodes and edges must be arrays");
  if (nodes.some((n) => !isValidGraphRecord(n, false)) || edges.some((e) => !isValidGraphRecord(e, true, localCleanup))) {
    throw new Error("Invalid graph node or edge");
  }
}

function bounded<T extends GraphNode | GraphEdge>(record: T, localExtraction: boolean): T {
  const ids = Array.isArray(record.sourceObservationIds) ? record.sourceObservationIds : [];
  const row = { ...record, sourceObservationIds: [...new Set(ids)].slice(-32) };
  if (!localExtraction || ids.length > 32) {
    delete row.sourceIdsComplete;
    delete row.sourceIdsWitness;
  }
  return row;
}

// Cleanup marks an imported row explicitly incomplete. Peer ingestion omits
// that flag. Only these two representations of missing proof are equivalent.
function matchesReplay(old: GraphNode | GraphEdge, peer: GraphNode | GraphEdge) {
  const comparable = old.sourceIdsComplete === false ? { ...old, sourceIdsComplete: undefined } : old;
  return stableStringify(comparable) === stableStringify(peer);
}

// A retry can deliver the same row with previously quarantined sources.
// Keep equal-timestamp LWW ties closed to payload edits and local proof loss.
function addsSources(old: GraphNode | GraphEdge, incoming: GraphNode | GraphEdge) {
  const row = bounded(incoming, false);
  const ids = old.sourceObservationIds ?? [];
  return row.sourceObservationIds.length > ids.length
    && ids.every(id => row.sourceObservationIds.includes(id))
    && matchesReplay(old, { ...row, sourceObservationIds: ids });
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
  if (mode !== "lww") validateGraphRecords(nodes, edges, options.localCleanup);
  const result = { nodesWritten: 0, edgesWritten: 0, nodesSkipped: 0, edgesSkipped: 0 };
  if (!options.replace && nodes.length === 0 && edges.length === 0) return result;
  const kv = await pinGraphState(state);
  const run = async (target: Pick<StateKV, "get" | "set" | "delete">, fresh = false) => {
    // Reading through StateKV first recovers an interrupted prior batch.
    const initial = await target.get<GraphSnapshot>(KV.graphSnapshot, "current");
    if (initial && initial.version !== 1) throw new Error("Unsupported graph snapshot version");
    let snapshot = initial ?? emptySnapshot();
    if (fresh) await target.set(KV.graphSnapshot, "current", snapshot);
    const records: Array<{ row: GraphNode | GraphEdge; edge: boolean }> = [
      ...nodes.map((row) => ({ row, edge: false })), ...edges.map((row) => ({ row, edge: true })),
    ];
    for (let offset = 0; offset < records.length; offset += BATCH_SIZE) {
      snapshot = await withoutGraphRecovery(async () => {
        const before = structuredClone(snapshot);
        const next = structuredClone(snapshot);
        const writes = new Map<string, GraphMutationWrite>();
        const get = async <T>(scope: string, key: string): Promise<T | null> => {
          const staged = writes.get(JSON.stringify([scope, key]));
          return staged ? staged.value as T | null : target.get<T>(scope, key);
        };
        const set = (scope: string, key: string, value: unknown) => {
          writes.set(JSON.stringify([scope, key]), { scope, key, value });
        };
        // Read through staged writes so two repairs in one batch cannot both
        // become current. Older indexes may only have the canonical pointer.
        const otherCurrentEdge = async (edge: GraphEdge) => {
          const key = edgeKey(edge);
          const members = await get<GraphIndexMembership>(KV.graphMembership, membershipKey(KV.graphEdgeKey, key));
          const canonical = await get<string>(KV.graphEdgeKey, key);
          const ids = new Set(canonical ? [canonical] : []);
          for (const id of members?.ids ?? []) ids.add(id);
          for (const id of ids) {
            if (id === edge.id) continue;
            const other = await get<GraphEdge>(KV.graphEdges, id);
            if (other && !other.stale && other.isLatest !== false && other.sourceNodeId === edge.sourceNodeId &&
                other.targetNodeId === edge.targetNodeId && other.type === edge.type) return other;
          }
          return null;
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
        for (const item of records.slice(offset, offset + BATCH_SIZE)) {
          const count = item.edge ? "edges" : "nodes";
          let incoming = item.row;
          const timestamp = item.edge ? incoming?.createdAt : (incoming as GraphNode)?.updatedAt || incoming?.createdAt;
          if (!isValidGraphRecord(incoming, item.edge, options.localCleanup) || (mode === "lww" && (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))))) {
            result[`${count}Skipped`] += 1;
            continue;
          }
          const scope = item.edge ? KV.graphEdges : KV.graphNodes;
          const indexScope = item.edge ? KV.graphEdgeKey : KV.graphNameIndex;
          const keyFor = item.edge ? (r: GraphNode | GraphEdge) => edgeKey(r as GraphEdge) : (r: GraphNode | GraphEdge) => nodeKey(r as GraphNode);
          const old = await get<GraphNode | GraphEdge>(scope, incoming.id);
          if (options.meshRepair && item.edge && (incoming as GraphEdge).isLatest === true &&
              (old as GraphEdge | null)?.isLatest === false) {
            const prior = old as GraphEdge;
            const current = await otherCurrentEdge(prior);
            if (current) {
              // Equal commits can belong to competing chains in the same batch.
              if (!(Date.parse(current.tcommit || current.createdAt) >= Date.parse(prior.tcommit || prior.createdAt))) {
                result.edgesSkipped++;
                continue;
              }
              incoming = { ...prior, supersededBy: current.id,
                ...(prior.supersessionClosed ? { tvalidEnd: supersessionEnd(prior, current) } : {}) };
            }
          }
          const oldTs = item.edge ? old?.createdAt : (old as GraphNode)?.updatedAt || old?.createdAt;
          const priorTime = mode === "lww" && old ? Date.parse(oldTs ?? "") : NaN;
          if ((mode === "skip" && old) || (mode === "lww" && old &&
              (priorTime > Date.parse(timestamp) || (priorTime === Date.parse(timestamp) && !addsSources(old, incoming))))) {
            // The previous pull may have stored this predecessor before a
            // later page failed. Replay can finish repair without a new write.
            if (options.acceptedEdges && item.edge && mode === "lww" && old &&
                (old as GraphEdge).supersededBy && old.createdAt === incoming.createdAt &&
                matchesReplay(old, bounded(incoming, false))) {
              options.acceptedEdges.set(old.id, old as GraphEdge);
            }
            result[`${count}Skipped`] += 1;
            continue;
          }
          // Preserve proof only from an identical row already held locally.
          const row = old && mode === "merge" && stableStringify(old) === stableStringify(incoming)
            ? old : options.localCleanup && old ? incoming : bounded(incoming, options.localExtraction === true);
          if (old && JSON.stringify(old) === JSON.stringify(row)) {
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
          if (item.edge) {
            options.acceptedEdges?.set(row.id, row as GraphEdge);
            topEdges.delete(row.id);
            if (old) await updateAdjacency(old as GraphEdge, false);
            if (newLive) await updateAdjacency(row as GraphEdge, true);
            if (oldLive) {
              await adjustDegree((old as GraphEdge).sourceNodeId, -1);
              await adjustDegree((old as GraphEdge).targetNodeId, -1);
            }
            if (newLive) {
              const edge = row as GraphEdge;
              await adjustDegree(edge.sourceNodeId, 1);
              await adjustDegree(edge.targetNodeId, 1);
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
        if (Buffer.byteLength(JSON.stringify(pending), "utf8") > 8 * 1024 * 1024) {
          throw new Error("Graph reconciliation batch exceeds the 8 MiB state payload budget; reduce graph record size");
        }
        await target.set(KV.graphSnapshot, "current", pending);
        for (const write of writes.values()) {
          if (write.value === null) await target.delete(write.scope, write.key);
          else await target.set(write.scope, write.key, write.value);
        }
        await target.set(KV.graphSnapshot, "current", next);
        return next;
      });
    }
    return result;
  };
  if (options.preflightReplacement) {
    // Reuse actual batching, adjacency, membership and sampled snapshots.
    // A raw archive byte count cannot bound the serialized mutation journal.
    const rows = new Map<string, unknown>();
    const key = (scope: string, id: string) => JSON.stringify([scope, id]);
    return run({
      async get<T>(scope: string, id: string) { return (rows.get(key(scope, id)) as T | undefined) ?? null; },
      async set<T>(scope: string, id: string, value: T) { rows.set(key(scope, id), value); return value; },
      async delete(scope, id) { rows.delete(key(scope, id)); },
    }, true);
  }
  const persist = () => options.replace
    ? replaceGraphGeneration(kv, (fresh) => run(fresh, true))
    : run(kv);
  return isKeyedLockHeld("graph:persist") ? persist() : withKeyedLock("graph:persist", persist);
}
