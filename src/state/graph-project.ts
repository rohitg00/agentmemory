import type { GraphNode, GraphEdge } from "../types.js";
import { collectAll } from "./kv.js";
import type { StateKV } from "./kv.js";
import { getGraphScope } from "../config.js";
import { KV } from "./schema.js";
import { getGraphGeneration, pinGraphState, pinGraphStateGeneration } from "./graph-generation.js";
import { getGraphIndexStatus, initializeGraphIndex } from "./graph-retrieval-index.js";
import { digest, expandSources } from "./graph-provenance.js";

export const projectScoped = () => getGraphScope() === "project";

export function projectKey(project?: string): string {
  if (!projectScoped()) return "";
  if (typeof project !== "string" || !project.trim() || project !== project.trim()) throw Error("Graph project is required");
  return Buffer.byteLength(project) + ":" + project + ":";
}

// Reuse the existing generation view for every physical key, including
// posting roots, graph journals and the snapshot. No fallback to legacy rows.
export async function projectGraph(state: StateKV, project?: string): Promise<StateKV> {
  if (!projectScoped()) return pinGraphState(state);
  const prefix = projectKey(project);
  const current = await getGraphGeneration(state);
  if (current?.startsWith("project-")) {
    if (!current.startsWith("project-" + digest(prefix) + "-")) throw Error("Mixed graph projects");
    return state;
  }
  return pinGraphStateGeneration(state, "project-" + digest(prefix) + "-" + (current ?? "legacy"));
}

export async function validateProject(state: StateKV, nodes: GraphNode[], edges: GraphEdge[]): Promise<StateKV> {
  if (!projectScoped()) return pinGraphState(state);
  const project = nodes[0]?.project ?? edges[0]?.project;
  const kv = await projectGraph(state, project);
  if ([...nodes, ...edges].some(row => row.project !== project)) throw Error("Mixed graph projects");
  const local = new Set(nodes.map(node => node.id));
  for (const edge of edges) {
    for (const id of [edge.sourceNodeId, edge.targetNodeId]) {
      if (local.has(id)) continue;
      const node = await kv.get<GraphNode>(KV.graphNodes, id);
      if (!node || node.project !== project) throw Error("Missing or cross-project endpoint");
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

export async function collectGraphRows<T>(state: StateKV, scope: string): Promise<T[]> {
  if (!projectScoped()) return collectAll<T>(state, scope);
  const root = await pinGraphState(state);
  const prefix = "partition:" + (await getGraphGeneration(root) ?? "legacy") + ":";
  const rows: T[] = [];
  for (const key of await root.listKeys(KV.graphControl)) {
    if (!key.startsWith(prefix)) continue;
    const project = await root.get<string>(KV.graphControl, key);
    if (!project || key !== prefix + digest(projectKey(project))) throw Error("Invalid graph project directory");
    const part = await projectGraph(root, project);
    const records = await collectAll<GraphNode | GraphEdge>(part, scope);
    for (const row of records) {
      if (row.project !== project) throw Error("Mixed graph projects");
      rows.push(await expandSources(part, row) as T);
    }
  }
  return rows;
}
