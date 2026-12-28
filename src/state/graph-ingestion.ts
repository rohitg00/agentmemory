import type { GraphEdge, GraphNode, GraphSnapshot, GraphMutationWrite, GraphIndexMembership } from "../types.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import { isLegacyGraphState, pinGraphState, replaceGraphGeneration } from "./graph-generation.js";
import { createGraphIndexReader } from "./graph-retrieval-index.js";
import { isKeyedLockHeld, withKeyedLock } from "./keyed-mutex.js";
import { withoutGraphRecovery } from "./graph-consistency.js";

export interface GraphIngestionOptions {
  mode?: "merge" | "skip" | "lww";
  replace?: boolean;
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

const nodeKey = (node: GraphNode) => nameIndexKey(node.type, node.name);
const membershipKey = (scope: string, key: string) => JSON.stringify([scope, key]);
const rawNodeKey = (node: GraphNode) => node.type + "|" + node.name;
const keyName = (key: string) => key.slice(key.indexOf("|") + 1);

// Import clients also look up records by their original spelling.
function originalKey(record: GraphNode | GraphEdge): string | undefined {
  if (!("name" in record)) return;
  const raw = rawNodeKey(record);
  return raw !== nodeKey(record) ? raw : undefined;
}

function liveNamedNode(row: GraphNode | null): row is GraphNode {
  return !!row && !row.stale && typeof row.id === "string" && row.id.length > 0 &&
    typeof row.type === "string" && row.type.length > 0 && !row.type.includes("|") && typeof row.name === "string";
}

export async function matchingNode(kv: Pick<StateKV, "get">, id: string, key: string, resetAt?: string) {
  if (typeof id !== "string" || !id) return null;
  const row = await kv.get<GraphNode>(KV.graphNodes, id);
  if (!liveNamedNode(row) || row.id !== id || (rawNodeKey(row) !== key && nodeKey(row) !== key) ||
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
  const groups = new Map<string, GraphNode[]>();
  for (const node of nodes) {
    if (!liveNamedNode(node)) continue;
    for (const key of new Set([nodeKey(node), rawNodeKey(node)])) {
      const group = groups.get(key);
      if (group) group.push(node);
      else groups.set(key, [node]);
    }
  }
  return Array.from(groups, async ([key, group]) => {
    const id = await kv.get<string>(KV.graphNameIndex, key);
    if (group.length === 1 && id === group[0].id) return;
    let winner = id ? await matchingNode(kv, id, key, resetAt) : null;
    const ids = new Set(group.map(node => node.id));
    if (winner) ids.add(winner.id);
    if (ids.size > 1) await recordNameMembers(kv, key, ids);
    for (const node of group) {
      if (preferNameOwner(keyName(key), node, winner)) winner = node;
    }
    if (winner && winner.id !== id) await kv.set(KV.graphNameIndex, key, winner.id);
  });
}

export async function readNameOwner(kv: Pick<StateKV, "get">, node: GraphNode, resetAt?: string) {
  const key = nodeKey(node);
  const raw = originalKey(node);
  const owner = await kv.get<string>(KV.graphNameIndex, key);
  const exact = raw ? await kv.get<string>(KV.graphNameIndex, raw) : owner;
  // Distinct rows may predate normalization. Keep evidence on the exact match.
  const literal = raw && exact && exact !== owner ? await matchingNode(kv, exact, raw, resetAt) : null;
  const row = literal ?? (owner ? await matchingNode(kv, owner, key, resetAt) : null);
  return { owner, exact, row };
}

const edgeKey = (edge: GraphEdge) => `${edge.sourceNodeId}|${edge.targetNodeId}|${edge.type}`;

function emptySnapshot(): GraphSnapshot {
  return { version: 1, topNodes: [], topEdges: [], topDegrees: {}, selfLinksExcluded: true,
    stats: { totalNodes: 0, totalEdges: 0, nodesByType: {}, edgesByType: {} },
    dirty: false, updatedAt: new Date().toISOString() };
}

function valid(row: unknown, edge: boolean): row is GraphNode | GraphEdge {
  if (!row || typeof row !== "object") return false;
  const value = row as Record<string, unknown>;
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

function bounded<T extends GraphNode | GraphEdge>(record: T): T {
  const ids = Array.isArray(record.sourceObservationIds) ? record.sourceObservationIds : [];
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
  const get = async <T>(scope: string, key: string): Promise<T | null> => {
    const staged = writes.get(membershipKey(scope, key));
    return staged ? staged.value as T | null : target.get<T>(scope, key);
  };
  const set = (scope: string, key: string, value: unknown) => {
    writes.set(membershipKey(scope, key), { scope, key, value });
  };
  const commit = (before: GraphSnapshot, next: GraphSnapshot) => withoutGraphRecovery(async () => {
    const pending = { ...before, dirty: true, pendingMutation: { writes: [...writes.values()], snapshot: next } };
    if (Buffer.byteLength(JSON.stringify(pending), "utf8") > 8 * 1024 * 1024) {
      throw new GraphJournalSizeError("Graph reconciliation batch exceeds the 8 MiB state payload budget; reduce graph record size");
    }
    await target.set(KV.graphSnapshot, "current", pending);
    for (const write of writes.values()) {
      if (write.value === null) await target.delete(write.scope, write.key);
      else await target.set(write.scope, write.key, write.value);
    }
    await target.set(KV.graphSnapshot, "current", next);
  });
  const staged = <T>(scope: string, key: string) => writes.get(membershipKey(scope, key))?.value as T | undefined;
  return { get, set, staged, commit, get size() { return writes.size; } };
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
  const run = async (target: StateKV, fresh = false) => {
    // Reading through StateKV first recovers an interrupted prior batch.
    const initial = await target.get<GraphSnapshot>(KV.graphSnapshot, "current");
    if (initial && initial.version !== 1) throw new Error("Unsupported graph snapshot version");
    let snapshot = initial ?? emptySnapshot();
    const resetAt = snapshot.resetAt && await isLegacyGraphState(target) ? snapshot.resetAt : undefined;
    const current = graphVisibility(resetAt);
    if (fresh) await target.set(KV.graphSnapshot, "current", snapshot);
    const records: Array<{ row: GraphNode | GraphEdge; edge: boolean }> = [
      ...nodes.map((row) => ({ row, edge: false })), ...edges.map((row) => ({ row, edge: true })),
    ];
    for (let offset = 0; offset < records.length; offset += BATCH_SIZE) {
      snapshot = await withoutGraphRecovery(async () => {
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
            const name = keyName(key);
            let selected = canonical && ids.has(canonical) ? await matchingNode({ get }, canonical, key, resetAt) : null;
            // Only a new contender can displace a live owner. On retirement
            // validate all fallbacks, including earlier writes in this batch.
            for (const member of selected ? [id] : ids) {
              const node = await matchingNode({ get }, member, key, resetAt);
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
        for (const item of records.slice(offset, offset + BATCH_SIZE)) {
          const count = item.edge ? "edges" : "nodes";
          const incoming = item.row;
          const timestamp = item.edge ? incoming?.createdAt : (incoming as GraphNode)?.updatedAt || incoming?.createdAt;
          if (!valid(incoming, item.edge) || (mode === "lww" && (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))))) {
            result[`${count}Skipped`] += 1;
            continue;
          }
          const scope = item.edge ? KV.graphEdges : KV.graphNodes;
          const indexScope = item.edge ? KV.graphEdgeKey : KV.graphNameIndex;
          const keyFor = item.edge ? (r: GraphNode | GraphEdge) => edgeKey(r as GraphEdge) : (r: GraphNode | GraphEdge) => nodeKey(r as GraphNode);
          const old = await get<GraphNode | GraphEdge>(scope, incoming.id);
          const oldTs = item.edge ? old?.createdAt : (old as GraphNode)?.updatedAt || old?.createdAt;
          if ((mode === "skip" && old) || (mode === "lww" && old && Date.parse(oldTs ?? "") >= Date.parse(timestamp))) {
            result[`${count}Skipped`] += 1;
            continue;
          }
          const row = bounded(incoming);
          if (old && JSON.stringify(old) === JSON.stringify(row)) {
            // Still reconcile old imports whose raw row predates the indexes.
            const members = await get<GraphIndexMembership>(KV.graphMembership, membershipKey(indexScope, keyFor(row)));
            if (members?.ids.includes(row.id)) { result[`${count}Written`] += 1; continue; }
          }
          const legacy = old && originalKey(old);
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
          if (newLive) {
            await updateIndex(indexScope, keyFor(row), row.id, true);
            const raw = originalKey(row);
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
        await batch.commit(before, next);
        return next;
      });
    }
    return result;
  };
  const persist = () => options.replace
    ? replaceGraphGeneration(kv, (fresh) => run(fresh, true))
    : run(kv);
  return isKeyedLockHeld("graph:persist") ? persist() : withKeyedLock("graph:persist", persist);
}
