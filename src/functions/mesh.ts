import { pinGraphState } from "../state/graph-generation.js";
import { allSources } from "../state/graph-provenance.js";
import { meshGraphDelta, projectScoped as partitionedGraph, requiresGraphSyncV2 } from "../state/graph-project.js";
import { persistGraphRecords, validateGraphImport } from "../state/graph-ingestion.js";
import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { KV, generateId } from "../state/schema.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { recordAudit } from "./audit.js";
import { indexMemory } from "./search.js";
import type {
  MeshPeer,
  Memory,
  Action,
  SemanticMemory,
  ProceduralMemory,
  MemoryRelation,
  GraphNode,
  GraphEdge,
} from "../types.js";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function isPrivateIP(ip: string): boolean {
  if (ip === "127.0.0.1" || ip === "::1" || ip === "0.0.0.0") return true;
  if (ip.startsWith("10.") || ip.startsWith("192.168.")) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (ip === "169.254.169.254") return true;
  if (ip.startsWith("fe80:") || ip.startsWith("fc00:") || ip.startsWith("fd")) return true;
  if (ip.startsWith("::ffff:")) {
    const v4 = ip.slice(7);
    return isPrivateIP(v4);
  }
  return false;
}

async function isAllowedUrl(urlStr: string): Promise<boolean> {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();

    if (host === "localhost") return false;
    if (isIP(host) && isPrivateIP(host)) return false;

    if (!isIP(host)) {
      try {
        const resolved = await lookup(host, { all: true });
        if (resolved.some((r) => isPrivateIP(r.address))) return false;
      } catch {
        // DNS resolution failed — allow the URL (the actual fetch will fail if unreachable)
      }
    }

    return true;
  } catch {
    return false;
  }
}

const MESH_PULL_PAGE_LIMIT = 500;

const DEFAULT_SHARED_SCOPES = [
  "memories",
  "actions",
  "semantic",
  "procedural",
  "relations",
  "graph:nodes",
  "graph:edges",
];

interface MeshSyncPayload {
  memories?: Memory[];
  actions?: Action[];
  semantic?: SemanticMemory[];
  procedural?: ProceduralMemory[];
  relations?: MemoryRelation[];
  graphScope?: "project";
  graphProvenance?: "all";
  graphNodes?: GraphNode[];
  graphEdges?: GraphEdge[];
}

async function lwwMergeList<T extends { id: string }>(
  kv: StateKV,
  scope: string,
  items: T[] | undefined,
  lockPrefix: string,
  tsField: "updatedAt" | "createdAt",
  onWrite?: (item: T) => Promise<void>,
): Promise<number> {
  if (!items || !Array.isArray(items)) return 0;
  let count = 0;
  for (const item of items) {
    if (!item.id || typeof item.id !== "string") continue;
    const ts = (item as Record<string, unknown>)[tsField];
    if (typeof ts !== "string" || Number.isNaN(new Date(ts).getTime())) continue;
    const wrote = await withKeyedLock(`${lockPrefix}:${item.id}`, async () => {
      const existing = await kv.get<T>(scope, item.id);
      if (!existing) {
        await kv.set(scope, item.id, item);
        return true;
      }
      const existingTs = (existing as Record<string, unknown>)[tsField] as string;
      if (new Date(ts) > new Date(existingTs)) {
        await kv.set(scope, item.id, item);
        return true;
      }
      return false;
    });
    if (wrote) {
      count++;
      if (onWrite) await onWrite(item);
    }
  }
  return count;
}

export function registerMeshFunction(
  sdk: IIIClient,
  state: StateKV,
  meshAuthToken?: string,
): void {
  const kv = state;
  sdk.registerFunction("mem::mesh-register",
    async (data: {
      url: string;
      name: string;
      sharedScopes?: string[];
      syncFilter?: { project?: string };
    }) => {
      if (!data || typeof data !== "object") {
        return { success: false, error: "payload required" };
      }
      if (!data.url || !data.name) {
        return { success: false, error: "url and name are required" };
      }

      if (!(await isAllowedUrl(data.url))) {
        return { success: false, error: "URL blocked: private/local address not allowed" };
      }

      const existing = await kv.list<MeshPeer>(KV.mesh);
      const duplicate = existing.find((p) => p.url === data.url);
      if (duplicate) {
        return { success: false, error: "peer already registered", peerId: duplicate.id };
      }

      const peer: MeshPeer = {
        id: generateId("peer"),
        url: data.url,
        name: data.name,
        status: "disconnected",
        sharedScopes: data.sharedScopes || DEFAULT_SHARED_SCOPES,
        syncFilter: data.syncFilter,
      };

      await kv.set(KV.mesh, peer.id, peer);
      await recordAudit(kv, "mesh_sync", "mem::mesh-register", [peer.id], {
        action: "mesh.register",
        peerId: peer.id,
        name: peer.name,
        url: peer.url,
        sharedScopes: peer.sharedScopes,
      });
      return { success: true, peer };
    },
  );

  sdk.registerFunction("mem::mesh-list", 
    async () => {
      const peers = await kv.list<MeshPeer>(KV.mesh);
      return { success: true, peers };
    },
  );

  sdk.registerFunction("mem::mesh-sync",
    async (data: { peerId?: string; scopes?: string[]; direction?: "push" | "pull" | "both" }) => {
      const kv = await pinGraphState(state);
      if (!meshAuthToken) {
        return {
          success: false,
          error: "mesh sync requires AGENTMEMORY_SECRET",
        };
      }
      if (!data || typeof data !== "object") {
        data = {};
      }

      const direction = data.direction || "both";
      let peers: MeshPeer[];

      if (data.peerId) {
        const peer = await kv.get<MeshPeer>(KV.mesh, data.peerId);
        if (!peer) return { success: false, error: "peer not found" };
        peers = [peer];
      } else {
        peers = await kv.list<MeshPeer>(KV.mesh);
      }

      const results: Array<{
        peerId: string;
        peerName: string;
        pushed: number;
        pulled: number;
        errors: string[];
      }> = [];

      for (const peer of peers) {
        const result = {
          peerId: peer.id,
          peerName: peer.name,
          pushed: 0,
          pulled: 0,
          errors: [] as string[],
        };

        peer.status = "syncing";
        await kv.set(KV.mesh, peer.id, peer);
        await recordAudit(kv, "mesh_sync", "mem::mesh-sync", [peer.id], {
          action: "mesh.sync.start",
          direction,
          scopes: data.scopes || peer.sharedScopes,
        });

        const scopes = data.scopes || peer.sharedScopes;

        try {
          if (!(await isAllowedUrl(peer.url))) {
            result.errors.push("peer URL blocked: private/local address not allowed");
            peer.status = "error";
            await kv.set(KV.mesh, peer.id, peer);
            await recordAudit(kv, "mesh_sync", "mem::mesh-sync", [peer.id], {
              action: "mesh.sync.error",
              error: "peer URL blocked: private/local address not allowed",
            });
            results.push(result);
            continue;
          }

          const syncStartedAt = new Date().toISOString();
          if (direction === "push" || direction === "both") {
            const parsed = peer.lastSyncAt ? Date.parse(peer.lastSyncAt) : 0;
            const sinceTime = Number.isFinite(parsed) ? parsed : 0;
            const pushData = await collectSyncData(kv, scopes, sinceTime, peer.syncFilter);
            try {
              const needsFull = pushData.graphProvenance === "all";
              const needsV2 = requiresGraphSyncV2(pushData.graphNodes, pushData.graphEdges, sinceTime);
              if (pushData.graphScope === "project" || needsFull || needsV2) {
                const probe = await fetch(`${peer.url}/agentmemory/mesh/export?capabilities=1&limit=1`, {
                  headers: { Authorization: `Bearer ${meshAuthToken}` },
                  signal: AbortSignal.timeout(30000), redirect: "error",
                });
                const capabilities = probe.ok ? await probe.json() as { graphProtocol?: string; provenance?: string; graphSync?: string } : {};
                if (needsV2 && capabilities.graphSync !== "v2") throw Error("Upgrade the peer to graphSync v2 before syncing graph revisions.");
                if (needsFull && capabilities.provenance !== "all") throw Error("Peer cannot retain full graph provenance");
                if (pushData.graphScope === "project" && capabilities.graphProtocol !== "project-v1") {
                  throw Error("Peer does not support project graph sync. Upgrade and enable project scope before retrying.");
                }
              }
              const response = await fetch(`${peer.url}/agentmemory/mesh/receive`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${meshAuthToken}`,
                },
                body: JSON.stringify(pushData),
                signal: AbortSignal.timeout(30000),
                redirect: "error",
              });
              if (response.ok) {
                const body = (await response.json()) as { accepted: number };
                result.pushed = body.accepted || 0;
              } else {
                result.errors.push(`push failed: HTTP ${response.status}`);
              }
            } catch (err) {
              result.errors.push(`push failed: ${String(err)}`);
            }
          }

          if (direction === "pull" || direction === "both") {
            try {
              // A project-filtered peer does not share graph collections.
              const pullScopes = peer.syncFilter?.project
                ? scopes.filter(scope => scope !== "graph:nodes" && scope !== "graph:edges")
                : scopes;
              let cursor: string | undefined;
              let pulled = 0;
              let failed = false;
              let pages = 0;
              for (;;) {
                const response = await fetch(
                  `${peer.url}/agentmemory/mesh/export?since=${peer.lastSyncAt || ""}${partitionedGraph() ? "&graphProtocol=project-v1" : ""}${allSources() ? "&provenance=all" : ""}&graphSync=v2&limit=${MESH_PULL_PAGE_LIMIT}&collections=${encodeURIComponent(scopes.join(","))}${peer.syncFilter?.project ? `&project=${encodeURIComponent(peer.syncFilter.project)}` : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
                  {
                    headers: {
                      Authorization: `Bearer ${meshAuthToken}`,
                    },
                    signal: AbortSignal.timeout(30000),
                    redirect: "error",
                  },
                );
                if (!response.ok) {
                  result.errors.push(`pull failed: HTTP ${response.status}`);
                  failed = true;
                  break;
                }
                const pullData = (await response.json()) as MeshSyncPayload & { nextCursor?: string };
                pulled += await applySyncData(kv, pullData, pullScopes);
                pages++;
                const next = typeof pullData.nextCursor === "string" ? pullData.nextCursor : undefined;
                if (next && next === cursor) {
                  result.errors.push("pull failed: cursor did not advance");
                  failed = true;
                  break;
                }
                cursor = next;
                if (!cursor) break;
                if (pages >= 10000) {
                  result.errors.push("pull failed: page limit reached");
                  failed = true;
                  break;
                }
              }
              if (!failed) {
                result.pulled = pulled;
              }
            } catch (err) {
              result.errors.push(`pull failed: ${String(err)}`);
            }
          }

          peer.status = result.errors.length > 0 ? "error" : "connected";
          if (result.errors.length === 0) {
            peer.lastSyncAt = syncStartedAt;
          }
        } catch (err) {
          peer.status = "disconnected";
          result.errors.push(String(err));
        }

        await kv.set(KV.mesh, peer.id, peer);
        await recordAudit(kv, "mesh_sync", "mem::mesh-sync", [peer.id], {
          action: result.errors.length > 0 ? "mesh.sync.error" : "mesh.sync.complete",
          direction,
          scopes,
          pushed: result.pushed,
          pulled: result.pulled,
          errors: result.errors,
          lastSyncAt: peer.lastSyncAt,
        });
        results.push(result);
      }

      return { success: true, results };
    },
  );

  sdk.registerFunction("mem::mesh-receive",
    async (data: MeshSyncPayload) => {
      const kv = await pinGraphState(state);
      if (!data || typeof data !== "object") {
        return { success: false, error: "payload required" };
      }
      await preflightMeshGraph(kv, data, DEFAULT_SHARED_SCOPES);
      let accepted = 0;

      accepted += await lwwMergeList(kv, KV.memories, data.memories, "mem:memory", "updatedAt", (memory) => indexMemory(kv, memory));
      accepted += await lwwMergeList(kv, KV.actions, data.actions, "mem:action", "updatedAt");
      accepted += await lwwMergeList(kv, KV.semantic, data.semantic, "mem:semantic", "updatedAt");
      accepted += await lwwMergeList(kv, KV.procedural, data.procedural, "mem:procedural", "updatedAt");
      if (data.relations && Array.isArray(data.relations)) {
        for (const rel of data.relations) {
          if (!rel.sourceId || !rel.targetId || !rel.type) continue;
          const relKey = `${rel.sourceId}:${rel.targetId}:${rel.type}`;
          await withKeyedLock(`mem:relation:${relKey}`, async () => {
            const existing = await kv.get<MemoryRelation>(KV.relations, relKey);
            if (!existing) {
              await kv.set(KV.relations, relKey, rel);
              await recordAudit(kv, "mesh_sync", "mem::mesh-receive", [relKey], {
                action: "mesh.receive.relation",
                accepted: true,
              });
              accepted++;
            }
          });
        }
      }
      const graph = await persistGraphRecords(
        kv,
        Array.isArray(data.graphNodes) ? data.graphNodes : [],
        Array.isArray(data.graphEdges) ? data.graphEdges : [],
        { mode: "lww", graphScope: data.graphScope },
      );
      accepted += graph.nodesWritten + graph.edgesWritten;
      await recordAudit(kv, "mesh_sync", "mem::mesh-receive", [], {
        action: "mesh.receive",
        accepted,
      });

      return { success: true, accepted };
    },
  );

  sdk.registerFunction("mem::mesh-remove",
    async (data: { peerId: string }) => {
      if (!data || typeof data !== "object" || !data.peerId) {
        return { success: false, error: "peerId is required" };
      }
      await kv.delete(KV.mesh, data.peerId);
      await recordAudit(kv, "mesh_sync", "mem::mesh-remove", [data.peerId], {
        action: "mesh.remove",
      });
      return { success: true };
    },
  );
}

function deltaFilter<T>(
  items: T[],
  sinceTime: number,
  tsField: "updatedAt" | "createdAt",
): T[] {
  return items.filter(
    (item) => new Date((item as Record<string, unknown>)[tsField] as string).getTime() > sinceTime,
  );
}

async function collectSyncData(
  kv: StateKV,
  scopes: string[],
  sinceTime: number,
  syncFilter?: { project?: string },
): Promise<MeshSyncPayload> {
  const result: MeshSyncPayload = {};

  if (scopes.includes("memories")) {
    let all = await collectAll<Memory>(kv, KV.memories);
    if (syncFilter?.project) {
      all = all.filter((m) => m.project === syncFilter.project);
    }
    result.memories = deltaFilter(all, sinceTime, "updatedAt");
  }

  if (scopes.includes("actions")) {
    let all = await kv.list<Action>(KV.actions);
    if (syncFilter?.project) {
      all = all.filter((a) => a.project === syncFilter.project);
    }
    result.actions = deltaFilter(all, sinceTime, "updatedAt");
  }

  const projectScoped = !!syncFilter?.project;

  if (scopes.includes("semantic") && !projectScoped) {
    const all = await collectAll<SemanticMemory>(kv, KV.semantic);
    result.semantic = deltaFilter(all, sinceTime, "updatedAt");
  }

  if (scopes.includes("procedural") && !projectScoped) {
    const all = await collectAll<ProceduralMemory>(kv, KV.procedural);
    result.procedural = deltaFilter(all, sinceTime, "updatedAt");
  }

  if (scopes.includes("relations") && !projectScoped) {
    const all = await collectAll<MemoryRelation>(kv, KV.relations);
    result.relations = deltaFilter(all, sinceTime, "createdAt");
  }

  const nodes = scopes.includes("graph:nodes"), edges = scopes.includes("graph:edges");
  if (!projectScoped && (nodes || edges)) {
    const delta = await meshGraphDelta(kv, sinceTime, nodes, edges);
    if ([...delta.graphNodes, ...delta.graphEdges].some(row => row.sourceObservationIds?.length > 32)) result.graphProvenance = "all";
    if (nodes) result.graphNodes = delta.graphNodes;
    if (edges) result.graphEdges = delta.graphEdges;
    if (partitionedGraph() && (delta.graphNodes.length || delta.graphEdges.length)) result.graphScope = "project";
  }

  return result;
}

async function preflightMeshGraph(kv: StateKV, data: MeshSyncPayload, scopes: string[]) {
  const nodes = scopes.includes("graph:nodes") ? data.graphNodes ?? [] : [];
  const edges = scopes.includes("graph:edges") ? data.graphEdges ?? [] : [];
  if (Array.isArray(nodes) && Array.isArray(edges) && !nodes.length && !edges.length) return;
  if (partitionedGraph() && data.graphScope !== "project") {
    throw Error('Project graph mesh receiver requires graphScope "project"');
  }
  // Legacy peers sent unbounded arrays to bounded receivers. New peers
  // mark transfers that require lossless ingestion before the checkpoint.
  await validateGraphImport(kv, nodes, edges, { mode: "lww", graphScope: data.graphScope, preserveHistory: data.graphProvenance === "all" });
  if (partitionedGraph() && nodes.some(n => !Number.isFinite(Date.parse(n.updatedAt || n.createdAt)))) {
    throw Error("Invalid project endpoint timestamp");
  }
}

async function applySyncData(
  kv: StateKV,
  data: MeshSyncPayload,
  scopes: string[],
): Promise<number> {
  await preflightMeshGraph(kv, data, scopes);
  let applied = 0;

  if (scopes.includes("memories")) {
    applied += await lwwMergeList(kv, KV.memories, data.memories, "mem:memory", "updatedAt", (memory) => indexMemory(kv, memory));
  }
  if (scopes.includes("actions")) {
    applied += await lwwMergeList(kv, KV.actions, data.actions, "mem:action", "updatedAt");
  }
  if (scopes.includes("semantic")) {
    applied += await lwwMergeList(kv, KV.semantic, data.semantic, "mem:semantic", "updatedAt");
  }
  if (scopes.includes("procedural")) {
    applied += await lwwMergeList(kv, KV.procedural, data.procedural, "mem:procedural", "updatedAt");
  }
  if (scopes.includes("relations") && data.relations) {
    for (const rel of data.relations) {
      if (!rel.sourceId || !rel.targetId || !rel.type) continue;
      const relKey = `${rel.sourceId}:${rel.targetId}:${rel.type}`;
      const wrote = await withKeyedLock(`mem:relation:${relKey}`, async () => {
        const existing = await kv.get<MemoryRelation>(KV.relations, relKey);
        if (!existing) {
          await kv.set(KV.relations, relKey, rel);
          return true;
        }
        return false;
      });
      if (wrote) applied++;
    }
  }
  const graph = await persistGraphRecords(
    kv,
    scopes.includes("graph:nodes") && Array.isArray(data.graphNodes) ? data.graphNodes : [],
    scopes.includes("graph:edges") && Array.isArray(data.graphEdges) ? data.graphEdges : [],
    { mode: "lww", graphScope: data.graphScope },
  );
  applied += graph.nodesWritten + graph.edgesWritten;

  return applied;
}
