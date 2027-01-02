import type { StateKV } from "../state/kv.js";
import { createGraphIndexReader, getGraphIndexStatus, normalizeGraphIndexText, type GraphIndexReader } from "../state/graph-retrieval-index.js";
import { withoutGraphRecovery } from "../state/graph-consistency.js";
import { KV } from "../state/schema.js";
import type { GraphEdge, GraphNode, GraphQueryResult, GraphSnapshot } from "../types.js";

import { generationMatches, getGraphGeneration } from "../state/graph-generation.js";
import { digest, allSources, protectedSources, querySourcePage, type SourceQuery } from "../state/graph-provenance.js";
import { isRegisteredPartition, projectGraph, projectScoped } from "../state/graph-project.js";

export const GRAPH_OVERVIEW_BYTES = 4 * 1024 * 1024;

export interface IndexedGraphQuery extends SourceQuery {
  project?: string;
  startNodeId?: string;
  nodeType?: string;
  maxDepth?: number;
  query?: string;
  limit?: number;
  offset?: number;
  overview?: boolean;
}

async function readPageEdges(
  reader: GraphIndexReader, ids: Set<string>, edges: Map<string, GraphEdge>,
  resumeSample?: () => Promise<void>,
  includeExternal = false,
) {
  const deferred = new Map<string, string>();
  async function readEdges(edgeIds: Iterable<string>) {
    for (const id of edgeIds) {
      if (edges.has(id)) continue;
      if (resumeSample && reader.remainingReads <= ids.size) return;
      const edge = await reader.getEdge(id);
      if (!edge || edge.stale || edge.isLatest === false || (resumeSample && edge.sourceNodeId === edge.targetNodeId)) continue;
      if (includeExternal || (ids.has(edge.sourceNodeId) && ids.has(edge.targetNodeId))) edges.set(id, edge);
    }
  }

  if (resumeSample) {
    // A link seen at both ends is on the page. Defer single hits until the sample resumes.
    const probes = new Set<string>();
    const inline: string[] = [];
    for (const nodeId of ids) {
      if (reader.exhausted || reader.remainingReads <= ids.size + 1) break;
      const page = await reader.posting("adjacency", nodeId, { maxLinkedEntries: 1 });
      const [id, ...rest] = page.ids;
      inline.push(...rest);
      if (id) {
        if (probes.has(id)) await readEdges([id]);
        else probes.add(id);
      }
      if (page.cursor) deferred.set(nodeId, page.cursor);
    }
    if (!edges.size) {
      await resumeSample();
      if (edges.size) return;
    }
    // Keep first probes in page order, then check inline pairs in the order they were confirmed.
    const inlineIds = new Set(inline);
    const matches = new Set([...probes].filter(id => inlineIds.has(id)));
    for (const id of inline) {
      if (probes.has(id)) matches.add(id);
      else probes.add(id);
    }
    // Only split the budget with possible cursor hits when confirmed pairs cannot all fit.
    const interleave = deferred.size > 0 && matches.size > reader.remainingReads - ids.size;
    const singles = [...probes].filter(id => !matches.has(id)).values();
    for (const id of matches) {
      const single = interleave ? singles.next().value : undefined;
      await readEdges(single ? [id, single] : [id]);
    }
    await readEdges(singles);
  }
  for (const nodeId of resumeSample ? deferred.keys() : ids) {
    let cursor = deferred.get(nodeId);
    do {
      const limit = resumeSample ? Math.min(64, reader.remainingReads - ids.size - 1) : 64;
      if (limit < 1 || reader.exhausted) return;
      const page = await reader.posting("adjacency", nodeId, { cursor, limit });
      await readEdges(page.ids);
      cursor = page.cursor ?? undefined;
    } while (cursor);
  }
}

export async function readUnrankedAdjacency(kv: StateKV, ids: Set<string>) {
  const reader = await createGraphIndexReader(kv, { maxReads: 2048, maxBytes: GRAPH_OVERVIEW_BYTES });
  if (!reader || reader.status.incompleteRecords) return null;
  const edges = new Map<string, GraphEdge>();
  await readPageEdges(reader, ids, edges, undefined, true);
  return !reader.exhausted && await reader.finish() ? edges : null;
}

async function readGraphOverview(reader: GraphIndexReader, limit: number) {
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  let edgeCursor: string | undefined;
  const candidateLimit = Math.min(250, Math.max(64, limit));
  let candidatesLeft = candidateLimit;
  const pageNodes = Math.min(limit, reader.status.nodes);
  const nodePageReads = 1 + 2 * pageNodes;
  const pageAndRootReads = nodePageReads + pageNodes;
  const readsPerCandidate = 4;
  let targetFirst = false;

  async function sampleEdges(fallbackReads: number) {
    do {
      // One inventory root, then at most a posting, edge and two endpoints per candidate.
      const sampleReads = reader.remainingReads - fallbackReads - 1;
      const batch = Math.min(64, candidatesLeft, Math.floor(sampleReads / readsPerCandidate));
      if (batch < 1) break;
      const page = await reader.posting("edges", "", { cursor: edgeCursor, limit: batch });
      candidatesLeft -= page.ids.length;
      for (const id of page.ids) {
        const edge = await reader.getEdge(id);
        if (!edge || edge.stale || edge.isLatest === false || edge.sourceNodeId === edge.targetNodeId) continue;
        const firstId = targetFirst ? edge.targetNodeId : edge.sourceNodeId;
        const secondId = targetFirst ? edge.sourceNodeId : edge.targetNodeId;
        if (nodes.size + Number(!nodes.has(firstId)) + Number(!nodes.has(secondId)) > limit) continue;
        // Check the last missing side first so a run of stale endpoints costs one lookup per pair.
        const first = nodes.get(firstId) ?? await reader.getNode(firstId);
        const second = first && !first.stale ? nodes.get(secondId) ?? await reader.getNode(secondId) : null;
        if (!first || first.stale || !second || second.stale) {
          if (first && !first.stale) targetFirst = !targetFirst;
          // Replace a missed pair without spending the page's adjacency roots.
          if (reader.status.nodes > limit && fallbackReads > pageAndRootReads) {
            fallbackReads = Math.max(pageAndRootReads, fallbackReads - readsPerCandidate);
          }
          continue;
        }
        nodes.set(edge.sourceNodeId, targetFirst ? second : first);
        nodes.set(edge.targetNodeId, targetFirst ? first : second);
        edges.set(edge.id, edge);
      }
      if (edges.size || page.total <= candidateLimit) fallbackReads = 0;
      edgeCursor = page.cursor ?? undefined;
    } while (edgeCursor && candidatesLeft > 0 && !reader.exhausted);
  }

  if (limit > 1 && reader.status.edges > 0) {
    await sampleEdges(pageAndRootReads + Math.min(pageNodes, reader.status.edges));
  }

  const pageIds = new Set<string>();
  let cursor: string | undefined;
  while ((!edgeCursor || !edges.size) && nodes.size + pageIds.size < limit && !reader.exhausted) {
    const page = await reader.posting("nodes", "", { cursor, limit: Math.min(64, limit - nodes.size - pageIds.size) });
    for (const id of page.ids) if (!nodes.has(id)) pageIds.add(id);
    if (!page.cursor) break;
    cursor = page.cursor;
  }

  if (!edges.size && pageIds.size > 1 && reader.status.edges > 0) {
    await readPageEdges(reader, pageIds, edges, async () => {
      if (edgeCursor && candidatesLeft > 0 && !reader.exhausted) await sampleEdges(pageIds.size);
    });
    if (nodes.size && edgeCursor) return { nodes: [...nodes.values()], edges };
  }
  for (const id of pageIds) {
    if (nodes.size >= limit || reader.exhausted) break;
    if (nodes.has(id)) continue;
    const node = await reader.getNode(id);
    if (node && !node.stale) nodes.set(id, node);
  }
  return { nodes: [...nodes.values()], edges };
}

async function readRanking(reader: GraphIndexReader): Promise<GraphSnapshot | null> {
  const { nodes: totalNodes, edges: totalEdges, snapshotStale, incompleteRecords } = reader.status;
  if (!totalNodes || snapshotStale || incompleteRecords) return null;
  // Reading the preview must never replay an interrupted write journal.
  const snap = await withoutGraphRecovery(() => reader.read<GraphSnapshot>(KV.graphSnapshot, "current")).catch(() => null);
  if (!snap || snap.version !== 1 || snap.dirty !== false || snap.pendingMutation || snap.sampleIncomplete ||
      snap.stats?.totalNodes !== totalNodes || snap.stats.totalEdges !== totalEdges ||
      !Array.isArray(snap.topNodes) || snap.topNodes.length !== Math.min(500, totalNodes) ||
      !Array.isArray(snap.topEdges) || !snap.topDegrees) return null;
  const seen = new Set<string>();
  for (const n of snap.topNodes) {
    if (!n || typeof n.id !== "string" || !n.id || typeof n.name !== "string" || n.stale || seen.has(n.id) || !Object.hasOwn(snap.topDegrees, n.id) ||
        !Number.isSafeInteger(snap.topDegrees[n.id]) || snap.topDegrees[n.id]! < 0) return null;
    seen.add(n.id);
  }
  if (snap.topEdges.some(e => !e || !e.id || e.stale || e.isLatest === false)) return null;
  const topEdges = snap.topEdges.filter(e => seen.has(e.sourceNodeId) && seen.has(e.targetNodeId));
  if (topEdges.length > totalEdges || (seen.size === totalNodes && topEdges.length !== totalEdges)) return null;
  // A link from a node to itself counts toward the totals checked above, but it is
  // never shown. Snapshots from earlier versions also count it twice in the degree.
  const topDegrees = { ...snap.topDegrees };
  for (const e of snap.selfLinksExcluded ? [] : topEdges) {
    if (e.sourceNodeId === e.targetNodeId) topDegrees[e.sourceNodeId] = Math.max(0, topDegrees[e.sourceNodeId]! - 2);
  }
  const topNodes = [...snap.topNodes].sort((a, b) => topDegrees[b.id]! - topDegrees[a.id]!);
  return { ...snap, topNodes, topDegrees, topEdges: topEdges.filter(e => e.sourceNodeId !== e.targetNodeId) };
}

function rankedPage(snap: GraphSnapshot, offset: number, limit: number): GraphQueryResult {
  const { totalNodes, totalEdges } = snap.stats;
  const nodes = snap.topNodes.slice(offset, offset + limit);
  const ids = new Set(nodes.map(node => node.id));
  const degrees = Object.fromEntries(nodes.map(node => [node.id, snap.topDegrees[node.id]!]));
  const edges = snap.topEdges.filter(e => ids.has(e.sourceNodeId) && ids.has(e.targetNodeId));
  return { nodes, edges, degrees, totalNodes, totalEdges, depth: 0, limit, offset,
    fromSnapshot: true, truncated: nodes.length < totalNodes || edges.length < totalEdges };
}

// Adjacency totals include historical edges. Reuse cached postings and only publish
// exact degrees for nodes whose live neighbors fit the remaining query budget.
async function liveDegrees(reader: GraphIndexReader, ids: Set<string>) {
  const degrees: Record<string, number> = Object.create(null);
  for (const id of ids) {
    let count = 0;
    let cursor: string | undefined;
    do {
      if (reader.exhausted) return degrees;
      const page = await reader.posting("adjacency", id, { cursor, limit: 64 });
      for (const edgeId of page.ids) {
        const edge = await reader.getEdge(edgeId);
        if (!edge || edge.stale || edge.isLatest === false || edge.sourceNodeId === edge.targetNodeId) continue;
        const other = edge.sourceNodeId === id ? edge.targetNodeId : edge.sourceNodeId;
        if (ids.has(other) || await reader.getNode(other)) count++;
      }
      cursor = page.cursor ?? undefined;
    } while (cursor);
    if (reader.exhausted) break;
    degrees[id] = count;
  }
  return degrees;
}

async function boundedOwners(reader: GraphIndexReader, id: string, cursor?: string, inlineOnly = false): Promise<GraphQueryResult> {
  const stamp = digest([id, reader.status.buildId, reader.status.revision]);
  let kind: "node" | "edge" = "node";
  let after: string | undefined;
  if (cursor) {
    const parts = cursor.split(".");
    if (parts[0] !== stamp || (parts[1] !== "node" && parts[1] !== "edge")) throw Error("Invalid owner cursor");
    kind = parts[1];
    after = parts.slice(2).join(".");
    if (!after) throw Error("Invalid owner cursor");
    if (inlineOnly && after === "start") after = undefined;
  }
  const sourceOwners: NonNullable<GraphQueryResult["sourceOwners"]> = [];
  let sourceCursor: string | undefined;
  let visited = 0;
  for (;;) {
    // Raw inline rows vary in size. Keep the position before each read so
    // crossing the byte budget never discards the verified prefix.
    const page = await reader.posting(kind === "node" ? "observation" : "edgeObservation", id,
      { cursor: after, limit: inlineOnly ? 1 : 64 });
    for (const owner of page.ids) {
      const row = kind === "node" ? await reader.getNode(owner) : await reader.getEdge(owner);
      if (row && !row.stale && !("isLatest" in row && row.isLatest === false) && row.sourceObservationIds.includes(id)) {
        if (inlineOnly) {
          const raw = await reader.read<GraphNode | GraphEdge>(kind === "node" ? KV.graphNodes : KV.graphEdges, owner);
          if (!raw || raw.sourceRef || !raw.sourceObservationIds.includes(id)) continue;
        }
        sourceOwners.push({ kind, id: owner });
      }
    }
    if (reader.exhausted) {
      if (inlineOnly) sourceCursor = [stamp, kind, after ?? "start"].join(".");
      break;
    }
    visited += page.ids.length;
    if (page.cursor) {
      if (!inlineOnly || visited >= 64) { sourceCursor = [stamp, kind, page.cursor].join("."); break; }
      after = page.cursor;
      continue;
    }
    if (kind === "edge") break;
    kind = "edge";
    after = undefined;
  }
  if (!await reader.finish({ allowPartial: inlineOnly }) || (reader.exhausted && !inlineOnly)) {
    return { nodes: [], edges: [], depth: 0, partial: true, sourceCursor: cursor ?? "" };
  }
  if (reader.exhausted && sourceCursor && !visited) return { nodes: [], edges: [], depth: 0, partial: true, sourceCursor };
  return { nodes: [], edges: [], depth: 0, sourceOwners, ...(sourceCursor ? { sourceCursor } : {}) };
}

export async function queryGraphIndex(state: StateKV, data: IndexedGraphQuery): Promise<GraphQueryResult> {
  if (projectScoped()) state = await projectGraph(state, data.project);
  if (data.sourceKind !== undefined || data.sourceCursor !== undefined || data.sourceId !== undefined) {
    const kv = await projectGraph(state, data.project);
    const control = await getGraphIndexStatus(kv);
    const retry = { nodes: [], edges: [], depth: 0, partial: true, sourceCursor: data.sourceCursor ?? "" };
    if (control && (control.status !== "ready" || control.pending || control.batchPending)) return retry;
    const build = control ? control.buildId + ":" + control.revision : (await kv.get<GraphSnapshot>(KV.graphSnapshot, "current"))?.updatedAt ?? "";
    let result: GraphQueryResult;
    if (data.sourceKind === "observation" && data.sourceId) {
      // Full stores may still have inline rows from before the mode switch.
      // Finish the immutable posting first, then visit only inline owners.
      const full = allSources() || await protectedSources(kv);
      const emptyPartition = !control && projectScoped() && !await isRegisteredPartition(kv, data.project!);
      if (emptyPartition && data.sourceCursor) throw Error("Invalid owner cursor");
      const inline = full && data.sourceCursor?.startsWith("inline:");
      if (!control && inline) return retry;
      if (inline && data.sourceCursor === "inline:") throw Error("Invalid owner cursor");
      const paged = full && !inline ? await querySourcePage(kv, data, build) : undefined;
      if (paged && (paged.partial || paged.sourceCursor)) result = paged;
      else if (emptyPartition) {
        result = { nodes: [], edges: [], depth: 0, sourceOwners: [] };
      } else if (!control && paged) {
        result = { ...paged, partial: true, warning: "Build the graph index to verify inline source coverage." };
      } else {
        try {
          const reader = await createGraphIndexReader(kv, { maxReads: 2048, maxBytes: 8 * 1024 * 1024 });
          if (!reader) return retry;
          const cursor = inline ? data.sourceCursor!.slice(7) : full ? undefined : data.sourceCursor;
          const indexed = await boundedOwners(reader, data.sourceId, cursor, full);
          if (indexed.partial && !indexed.sourceOwners) return retry;
          result = { ...indexed, sourceOwners: [...(paged?.sourceOwners ?? []), ...(indexed.sourceOwners ?? [])] };
          if (reader.status.incompleteRecords > 0) {
            result.partial = true;
            result.warning = "Graph index coverage is partial. Inline source owners may be missing.";
          }
          if (full && indexed.sourceCursor) result.sourceCursor = "inline:" + indexed.sourceCursor;
        } catch (error) {
          if (error instanceof Error && /cursor/i.test(error.message)) throw error;
          return retry;
        }
      }
    } else result = await querySourcePage(kv, data, build);
    if (!generationMatches(await getGraphGeneration(kv), await kv.get<string>(KV.graphControl, "generation") ?? null)) {
      return { ...retry, sourceCursor: "" };
    }
    if (!control && build !== ((await kv.get<GraphSnapshot>(KV.graphSnapshot, "current"))?.updatedAt ?? "")) return retry;
    const current = await getGraphIndexStatus(kv);
    if (current?.buildId !== control?.buildId || current?.revision !== control?.revision || current?.pending || current?.batchPending) return retry;
    return result;
  }
  const integer = (value: number | undefined, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  const limit = Math.max(1, Math.min(integer(data.limit, 500), 500));
  const offset = Math.max(0, integer(data.offset, 0));
  const maxDepth = Math.max(0, Math.min(integer(data.maxDepth, 3), 5));
  const empty = (warning: string): GraphQueryResult => ({
    nodes: [], edges: [], depth: 0, totalNodes: 0, totalEdges: 0,
    truncated: true, limit, offset, warning,
  });
  try {
    const budget = { maxReads: 2048, maxBytes: GRAPH_OVERVIEW_BYTES };
    if (projectScoped() && !await isRegisteredPartition(state, data.project!)) {
      return { nodes: [], edges: [], depth: 0, totalNodes: 0, totalEdges: 0, limit, offset };
    }
    let reader = await createGraphIndexReader(state, budget);
    if (!reader) return empty("Graph index is unavailable. Run agentmemory graph-index status; legacy stores require an explicit migration.");
    const query = data.query ? normalizeGraphIndexText(data.query) : "";
    const allNodes = !query && !data.startNodeId && !data.nodeType;
    const changed = () => empty("Graph changed during the query. Retry to read a consistent index revision.");
    // Page over one order: the ranked prefix followed by the remaining inventory.
    const ranking = allNodes && data.overview !== false ? await readRanking(reader) : null;
    if (ranking && (offset + limit <= ranking.topNodes.length || ranking.topNodes.length === reader.status.nodes)) {
      if (!await reader.finish({ allowPartial: true })) return changed();
      // A legacy ranking may fit until the consistency checks. Reuse the verified
      // rows without granting another full read budget for an indexed scan.
      const page = rankedPage(ranking, offset, limit);
      if (reader.exhausted) page.truncated = true;
      return page;
    }
    if (allNodes && !ranking && reader.exhausted) {
      // A legacy snapshot arrives as one KV value. Discard it and allow only
      // a bounded index sample, never a second snapshot or a canonical scan.
      const fallback = await createGraphIndexReader(state, { maxReads: reader.remainingReads, maxBytes: 512 * 1024 });
      if (!fallback || fallback.status.buildId !== reader.status.buildId || fallback.status.revision !== reader.status.revision) return changed();
      reader = fallback;
    }
    const overview = !ranking && allNodes && offset === 0 && data.overview === true
      ? await readGraphOverview(reader, limit)
      : undefined;
    const rankedIds = new Set(ranking?.topNodes.map(n => n.id));
    const nodes = overview?.nodes ?? ranking?.topNodes ?? [];
    const edges = overview?.edges ?? new Map<string, GraphEdge>();
    let truncated = reader.status.incompleteRecords > 0;
    let fullyScanned = false;
    let depth = 0;
    const matches = (node: GraphNode) => (!data.nodeType || node.type === data.nodeType) && (!query ||
      normalizeGraphIndexText(node.name).includes(query) ||
      node.aliases?.some(alias => normalizeGraphIndexText(alias).includes(query)) ||
      Object.values(node.properties ?? {}).some(value => typeof value === "string" && normalizeGraphIndexText(value).includes(query)));

    if (overview) {
      fullyScanned = nodes.length === reader.status.nodes && edges.size === reader.status.edges;
    } else if (data.startNodeId && !query) {
      const queue = [{ id: data.startNodeId, depth: 0 }];
      const queued = new Set([data.startNodeId]);
      const visited = new Set<string>();
      for (let head = 0; head < queue.length && !reader.exhausted; head++) {
        const item = queue[head]!;
        if (visited.has(item.id) || item.depth > maxDepth) continue;
        visited.add(item.id);
        const node = await reader.getNode(item.id);
        if (!node || node.stale) continue;
        depth = Math.max(depth, item.depth);
        if (matches(node)) nodes.push(node);
        let cursor: string | undefined;
        do {
          const page = await reader.posting("adjacency", item.id, { cursor, limit: 64 });
          for (const id of page.ids) {
            const edge = await reader.getEdge(id);
            if (!edge || edge.stale || edge.isLatest === false) continue;
            edges.set(edge.id, edge);
            const next = edge.sourceNodeId === item.id ? edge.targetNodeId : edge.sourceNodeId;
            if (item.depth < maxDepth && !queued.has(next)) {
              if (queue.length < 512) {
                queue.push({ id: next, depth: item.depth + 1 });
                queued.add(next);
              }
              else truncated = true;
            }
          }
          cursor = page.cursor ?? undefined;
        } while (cursor && !reader.exhausted);
        if (cursor) truncated = true;
      }
      fullyScanned = !reader.exhausted && !truncated;
    } else {
      let cursor: string | undefined;
      do {
        const page = await reader.posting(query ? "character" : "nodes", query ? Array.from(query)[0]! : "", { cursor, limit: 64 });
        for (const id of page.ids) {
          if (rankedIds.has(id)) continue;
          const node = await reader.getNode(id);
          if (node && !node.stale && matches(node)) nodes.push(node);
        }
        cursor = page.cursor ?? undefined;
        fullyScanned = !cursor && !reader.exhausted;
      } while (cursor && nodes.length < offset + limit && !reader.exhausted);
      if (cursor) truncated = true;
    }

    const pageNodes = nodes.slice(offset, offset + limit);
    const ids = new Set(pageNodes.map(node => node.id));
    if (!overview && (!data.startNodeId || query)) await readPageEdges(reader, ids, edges);
    const degrees = reader.status.incompleteRecords ? {} : await liveDegrees(reader, ids);
    if (!await reader.finish({ allowPartial: true })) return changed();
    const pageEdges = [...edges.values()].filter(edge => ids.has(edge.sourceNodeId) && ids.has(edge.targetNodeId));
    truncated ||= reader.exhausted || !fullyScanned || nodes.length > pageNodes.length;
    return {
      nodes: pageNodes, edges: pageEdges, depth: data.startNodeId && !query ? maxDepth : depth,
      totalNodes: allNodes ? reader.status.nodes : nodes.length,
      totalEdges: allNodes ? reader.status.edges : pageEdges.length,
      truncated, limit, offset, fromSnapshot: false, degrees,
      ...(truncated ? { warning: "Graph response is bounded. Filtered counts describe examined records; some nodes, edges or oversized fields may be omitted." } : {}),
    };
  } catch {
    return empty("Graph index could not be read consistently. Run agentmemory graph-index status before retrying.");
  }
}
