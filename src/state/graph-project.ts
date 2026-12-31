import type { GraphNode, GraphEdge } from "../types.js";
import { collectAll } from "./kv.js";
import type { StateKV } from "./kv.js";
import { getGraphScope } from "../config.js";
import { KV } from "./schema.js";
import { getGraphGeneration, pinGraphState, pinGraphStateGeneration } from "./graph-generation.js";
import { getGraphIndexStatus, initializeGraphIndex, recoverGraphIndex } from "./graph-retrieval-index.js";
import { digest, expandCollectedSources, exportGraphSources, protectedSources } from "./graph-provenance.js";

export const projectScoped = () => getGraphScope() === "project";

export function projectKey(project?: string): string {
  if (!projectScoped()) return "";
  if (typeof project !== "string" || !project.trim() || project !== project.trim()) throw Error("Graph project is required");
  return Buffer.byteLength(project) + ":" + project + ":";
}

// Reuse the existing generation view for every physical key, including
// posting roots, graph journals and the snapshot. No fallback to legacy rows.
export async function pinProjectGraph(state: StateKV, project?: string): Promise<StateKV> {
  if (!projectScoped()) return pinGraphState(state);
  const prefix = projectKey(project);
  const current = await getGraphGeneration(state);
  if (current?.startsWith("project-")) {
    if (!current.startsWith("project-" + digest(prefix) + "-")) throw Error("Mixed graph projects");
    return state;
  }
  return pinGraphStateGeneration(state, "project-" + digest(prefix) + "-" + (current ?? "legacy"));
}

export async function recoverProjectGraph(partition: StateKV): Promise<void> {
  const status = await getGraphIndexStatus(partition);
  if (status?.pending || status?.batchPending) await recoverGraphIndex(partition, { allowSnapshotRecovery: true });
}

export async function projectGraph(state: StateKV, project?: string): Promise<StateKV> {
  const partition = await pinProjectGraph(state, project);
  if (projectScoped() && partition !== state) await recoverProjectGraph(partition);
  return partition;
}

export async function validateProject(state: StateKV, nodes: GraphNode[], edges: GraphEdge[], replace = false): Promise<StateKV> {
  if (!projectScoped()) return pinGraphState(state);
  const project = nodes[0]?.project ?? edges[0]?.project;
  const kv = await projectGraph(state, project);
  if ([...nodes, ...edges].some(row => row.project !== project)) throw Error("Mixed graph projects");
  const local = new Set(nodes.map(node => node.id));
  for (const edge of edges) {
    for (const id of [edge.sourceNodeId, edge.targetNodeId]) {
      if (local.has(id)) continue;
      if (replace) throw Error("Missing project endpoint in snapshot");
      const node = await kv.get<GraphNode>(KV.graphNodes, id);
      if (!node || node.project !== project) throw Error("Missing or cross-project endpoint. Seed both nodes or include graph:nodes when syncing edges.");
      local.add(id);
    }
  }
  return kv;
}

export async function writeGraph(state: StateKV, nodes: GraphNode[], edges: GraphEdge[]): Promise<StateKV> {
  const kv = await validateProject(state, nodes, edges);
  if (!projectScoped()) return kv;
  const project = (nodes[0]?.project ?? edges[0]?.project)!;
  const root = (await getGraphGeneration(kv))!.slice(("project-" + digest(projectKey(project)) + "-").length);
  const key = "partition:" + root + ":" + digest(projectKey(project));
  const registered = await kv.get<string>(KV.graphControl, key);
  if (registered == null) await kv.set(KV.graphControl, key, project);
  else if (registered !== project) throw Error("Invalid graph project directory");
  if (!await getGraphIndexStatus(kv)) {
    await initializeGraphIndex(kv, { status: "ready" });
  }
  return kv;
}

function directoryPrefix(generation: string | null) {
  return "partition:" + (generation ?? "legacy") + ":";
}

export async function hasProjectPartitions(root: StateKV): Promise<boolean> {
  const prefix = directoryPrefix(await getGraphGeneration(root));
  return (await root.listKeys(KV.graphControl)).some(key => key.startsWith(prefix));
}

export async function isRegisteredPartition(kv: StateKV, project: string): Promise<boolean> {
  const generation = await getGraphGeneration(kv);
  const hash = digest(projectKey(project));
  const prefix = "project-" + hash + "-";
  if (!generation?.startsWith(prefix)) throw Error("Unexpected project generation");
  return await kv.get(KV.graphControl, "partition:" + generation.slice(prefix.length) + ":" + hash) != null;
}

async function* partitionsOf(root: StateKV) {
  const prefix = directoryPrefix(await getGraphGeneration(root));
  for (const key of await root.listKeys(KV.graphControl)) {
    if (!key.startsWith(prefix)) continue;
    const project = await root.get<string>(KV.graphControl, key);
    if (!project || key !== prefix + digest(projectKey(project))) throw Error("Invalid graph project directory");
    yield { project, part: await projectGraph(root, project) };
  }
}

export async function hasProtectedPartition(root: StateKV) {
  for await (const { part } of partitionsOf(root)) {
    if (await protectedSources(part)) return true;
  }
  return false;
}

export function archiveGraphKey(row: { id: string; project?: string; globalGraph?: true }): string {
  return projectScoped() ? JSON.stringify([row.globalGraph ? null : row.project, row.id]) : row.id;
}

export async function collectGraphRows<T>(
  state: StateKV, scope: string, select: (rows: T[]) => T[] = rows => rows,
): Promise<T[]> {
  if (!projectScoped()) return select(await collectAll<T>(state, scope));
  const root = await pinGraphState(state);
  // Global rows remain dormant in project mode, but are part of a full backup.
  // The archive marker is independent of a legacy row's project metadata.
  const rows: T[] = [];
  const partitions = new Map<string, StateKV>();
  for (const row of await collectAll<GraphNode | GraphEdge>(root, scope)) {
    rows.push({ ...row, globalGraph: true } as T);
  }
  for await (const { project, part } of partitionsOf(root)) {
    partitions.set(project, part);
    const records = await collectAll<GraphNode | GraphEdge>(part, scope);
    for (const row of records) {
      if (row.project !== project) throw Error("Mixed graph projects");
      rows.push(row as T);
    }
  }
  const selected = select(rows);
  for (let i = 0; i < selected.length; i++) {
    const row = selected[i] as (GraphNode | GraphEdge) & { globalGraph?: true };
    if (!row.sourceRef) continue;
    const source = row.globalGraph ? root : partitions.get(row.project!);
    if (!source) throw Error("Missing graph partition");
    selected[i] = await expandCollectedSources(source, row, scope) as T;
  }
  return selected;
}

// Legacy receivers can acknowledge these rows without applying their independent revisions.
export function requiresGraphSyncV2(nodes: GraphNode[] = [], edges: GraphEdge[] = [], since = 0): boolean {
  return edges.some(edge => edge.isLatest === false || edge.closedAt !== undefined ||
    (typeof edge.tvalidEnd === "string" && Number.isFinite(Date.parse(edge.tvalidEnd))) ||
    (edge.updatedAt !== undefined && Date.parse(edge.updatedAt) > Date.parse(edge.createdAt)) ||
    (Number.isFinite(since) && since > 0 && !(Date.parse(edge.createdAt) > since)) ||
    edge.validityBound !== undefined || edge.legacyClosureOrder !== undefined || edge.evidenceUpdatedAt !== undefined)
    || nodes.some(node => node.evidenceUpdatedAt !== undefined);
}

// A new edge can reference nodes older than the peer's checkpoint. Send
// those dependencies in the node collection, respecting explicit scope filters.
export async function meshGraphDelta(state: StateKV, since: number, nodes: boolean, edges: boolean) {
  const kv = await pinGraphState(state);
  const endpoints = new Set<string>();
  const scoped = projectScoped();
  let graphEdges: GraphEdge[] = [];
  // Recollect from the pinned generation if source-page recovery changed a link.
  // A newly referenced successor may not even exist in the original collection.
  const refreshed = new Set<string>();
  for (let attempt = 0; edges; attempt++) {
    const links = new Map<string, string | undefined>();
    const dependencies = new Set<string>();
    graphEdges = await exportGraphSources(kv, await collectGraphRows<GraphEdge>(kv, KV.graphEdges, rows => {
      const selected = rows.filter(edge => Date.parse(edge.updatedAt || edge.createdAt) > since ||
        Date.parse(edge.closedAt ?? "") > since || Date.parse(edge.evidenceUpdatedAt ?? "") > since ||
        (refreshed.size > 0 && refreshed.has(archiveGraphKey(edge))));
      const byKey = selected.some(edge => edge.supersededBy)
        ? new Map(rows.map(edge => [archiveGraphKey(edge), edge])) : undefined;
      const seen = new Set(selected.map(archiveGraphKey));
      for (const edge of selected) {
        if (edge.sourceRef) links.set(archiveGraphKey(edge), edge.supersededBy);
        if (!edge.supersededBy) continue;
        const key = archiveGraphKey({ ...edge, id: edge.supersededBy });
        const successor = byKey?.get(key);
        if (!successor) continue;
        dependencies.add(key);
        if (!seen.has(key)) {
          seen.add(key);
          selected.push(successor);
        }
      }
      return selected;
    }));
    let changed = false;
    for (const edge of graphEdges) {
      const key = archiveGraphKey(edge);
      if (links.has(key) && links.get(key) !== edge.supersededBy) {
        refreshed.add(key);
        changed = true;
      }
      if (nodes && !scoped && dependencies.has(key)) {
        endpoints.add(edge.sourceNodeId);
        endpoints.add(edge.targetNodeId);
      }
    }
    if (!changed) break;
    if (attempt >= 2) throw Error("Graph successors changed during mesh export. Retry the transfer.");
    endpoints.clear();
  }
  if (scoped && nodes) {
    for (const edge of graphEdges) {
      if ("globalGraph" in edge && edge.globalGraph) continue;
      endpoints.add(archiveGraphKey({ project: edge.project, id: edge.sourceNodeId }));
      endpoints.add(archiveGraphKey({ project: edge.project, id: edge.targetNodeId }));
    }
  }
  const graphNodes = nodes ? await exportGraphSources(kv, await collectGraphRows<GraphNode>(kv, KV.graphNodes,
    rows => rows.filter(node => Date.parse(node.updatedAt || node.createdAt) > since ||
      Date.parse(node.evidenceUpdatedAt ?? "") > since || endpoints.has(archiveGraphKey(node))))) : [];
  return { graphNodes, graphEdges };
}
