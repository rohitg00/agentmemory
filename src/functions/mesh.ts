import { pinGraphState } from "../state/graph-generation.js";
import { stableStringify } from "../capture/event-id.js";
import { filterGraphSources, retryPendingForget, setTemporalSuccessor, trimmedSourceEvidence, type MeshGraphFilter, type MeshVersion } from "./graph.js";
import { isValidGraphRecord, newestFirst, persistGraphRecords, supersessionEnd, temporalStart } from "../state/graph-ingestion.js";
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

function graphNodeTs(node: GraphNode): string {
  return node.updatedAt || node.createdAt;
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
        retry?: boolean;
      }> = [];

      for (const peer of peers) {
        const result: (typeof results)[number] = {
          peerId: peer.id,
          peerName: peer.name,
          pushed: 0,
          pulled: 0,
          errors: [],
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

          const batch = meshBatch();
          const syncStartedAt = new Date().toISOString();
          const checkpoints = scopeCheckpoints(peer);
          if (direction === "push" || direction === "both") {
            const pushData = await collectSyncData(kv, scopes, peer.syncFilter);
            filterDelta(pushData, checkpoints.push);
            try {
              const response = await fetch(`${peer.url}/agentmemory/mesh/receive`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "x-agentmemory-mesh-retry": "1",
                  Authorization: `Bearer ${meshAuthToken}`,
                },
                body: JSON.stringify(pushData),
                signal: AbortSignal.timeout(30000),
                redirect: "error",
              });
              if (response.ok) {
                const body = (await response.json()) as { accepted: number; retry?: boolean };
                if (body.retry === true) batch.retry = true;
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
              const since = commonCutoff(scopes, checkpoints.pull) ?? "";
              let cursor: string | undefined;
              let pulled = 0;
              let failed = false;
              let pages = 0;
              for (;;) {
                const response = await fetch(
                  `${peer.url}/agentmemory/mesh/export?since=${since}&limit=${MESH_PULL_PAGE_LIMIT}${peer.syncFilter?.project ? `&project=${encodeURIComponent(peer.syncFilter.project)}` : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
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
                // The wire format has one cursor. A broader pull can include
                // already consumed rows from a previously narrower request.
                filterDelta(pullData, checkpoints.pull, since);
                pulled += await applySyncData(kv, pullData, scopes, batch);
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
                pulled += await reconcileMeshVersions(kv, batch);
                result.pulled = pulled;
              }
            } catch (err) {
              result.errors.push(`pull failed: ${String(err)}`);
            }
          }

          peer.status = result.errors.length > 0 ? "error" : "connected";
          // Transport can succeed while quarantined graph data still needs replay.
          if (batch.retry) result.retry = true;
          if (result.errors.length === 0 && !batch.retry) {
            for (const scope of DEFAULT_SHARED_SCOPES) {
              if (!scopes.includes(scope)) continue;
              if (direction === "push" || direction === "both") checkpoints.push[scope] = syncStartedAt;
              if (direction === "pull" || direction === "both") checkpoints.pull[scope] = syncStartedAt;
            }
            peer.scopeCheckpoints = checkpoints;
            const push = commonCutoff(peer.sharedScopes, checkpoints.push);
            const pull = commonCutoff(peer.sharedScopes, checkpoints.pull);
            peer.syncCheckpoints = { push, pull };
            // Rollback workers read only lastSyncAt, including for deferred work.
            peer.lastSyncAt = push && pull ? (Date.parse(push) < Date.parse(pull) ? push : pull) : undefined;
          }
        } catch (err) {
          peer.status = "disconnected";
          result.errors.push(String(err));
        }

        await kv.set(KV.mesh, peer.id, peer);
        await recordAudit(kv, "mesh_sync", "mem::mesh-sync", [peer.id], {
          action: result.errors.length > 0 ? "mesh.sync.error" : result.retry ? "mesh.sync.deferred" : "mesh.sync.complete",
          ...(result.retry ? { retry: true } : {}),
          direction,
          scopes,
          pushed: result.pushed,
          pulled: result.pulled,
          errors: result.errors,
          lastSyncAt: peer.lastSyncAt,
        });
        results.push(result);
      }

      return { success: true, results, ...(results.some(result => result.retry) ? { retry: true } : {}) };
    },
  );

  sdk.registerFunction("mem::mesh-receive",
    async (data: MeshSyncPayload) => {
      const kv = await pinGraphState(state);
      if (!data || typeof data !== "object") {
        return { success: false, error: "payload required" };
      }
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
      const batch = meshBatch();
      const graph = await persistMeshGraph(
        kv,
        Array.isArray(data.graphNodes) ? data.graphNodes : [],
        Array.isArray(data.graphEdges) ? data.graphEdges : [],
        batch,
      );
      accepted += await reconcileMeshVersions(kv, batch);
      accepted += graph.nodesWritten + graph.edgesWritten;
      await recordAudit(kv, "mesh_sync", "mem::mesh-receive", [], {
        action: "mesh.receive",
        accepted,
        ...(batch.retry ? { retry: true } : {}),
      });

      return { success: true, accepted, ...(batch.retry ? { retry: true } : {}) };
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

function scopeCheckpoints(peer: MeshPeer) {
  const legacy = peer.syncCheckpoints ?? { push: peer.lastSyncAt, pull: peer.lastSyncAt };
  const seed = (cutoff?: string): Record<string, string> =>
    Object.fromEntries(cutoff ? peer.sharedScopes.map(scope => [scope, cutoff]) : []);
  return peer.scopeCheckpoints ?? { push: seed(legacy.push), pull: seed(legacy.pull) };
}

function commonCutoff(scopes: string[], times: Record<string, string>): string | undefined {
  let oldest: string | undefined;
  for (const scope of scopes) {
    if (!Object.hasOwn(times, scope) || !Number.isFinite(Date.parse(times[scope]))) return;
    if (!oldest || Date.parse(times[scope]) < Date.parse(oldest)) oldest = times[scope];
  }
  return oldest;
}

function filterDelta(data: MeshSyncPayload, times: Record<string, string>, since?: string) {
  function delta<T>(scope: string, rows: T[] | undefined, timestamp: (row: T) => string) {
    if (!Array.isArray(rows)) return rows;
    const cutoff = Date.parse(times[scope]) || 0;
    if (since !== undefined && cutoff <= (Date.parse(since) || 0)) return rows;
    return rows.filter(row => row && Date.parse(timestamp(row)) > cutoff);
  }
  data.memories = delta("memories", data.memories, row => row.updatedAt);
  data.actions = delta("actions", data.actions, row => row.updatedAt);
  data.semantic = delta("semantic", data.semantic, row => row.updatedAt);
  data.procedural = delta("procedural", data.procedural, row => row.updatedAt);
  data.relations = delta("relations", data.relations, row => row.createdAt);
  data.graphNodes = delta("graph:nodes", data.graphNodes, graphNodeTs);
  data.graphEdges = delta("graph:edges", data.graphEdges, row => row.createdAt);
}

async function collectSyncData(
  kv: StateKV,
  scopes: string[],
  syncFilter?: { project?: string },
): Promise<MeshSyncPayload> {
  const result: MeshSyncPayload = {};

  if (scopes.includes("memories")) {
    let all = await collectAll<Memory>(kv, KV.memories);
    if (syncFilter?.project) {
      all = all.filter((m) => m.project === syncFilter.project);
    }
    result.memories = all;
  }

  if (scopes.includes("actions")) {
    let all = await kv.list<Action>(KV.actions);
    if (syncFilter?.project) {
      all = all.filter((a) => a.project === syncFilter.project);
    }
    result.actions = all;
  }

  const projectScoped = !!syncFilter?.project;

  if (scopes.includes("semantic") && !projectScoped) {
    result.semantic = await collectAll<SemanticMemory>(kv, KV.semantic);
  }

  if (scopes.includes("procedural") && !projectScoped) {
    result.procedural = await collectAll<ProceduralMemory>(kv, KV.procedural);
  }

  if (scopes.includes("relations") && !projectScoped) {
    result.relations = await collectAll<MemoryRelation>(kv, KV.relations);
  }

  if (scopes.includes("graph:nodes") && !projectScoped) {
    result.graphNodes = await collectAll<GraphNode>(kv, KV.graphNodes);
  }

  if (scopes.includes("graph:edges") && !projectScoped) {
    result.graphEdges = await collectAll<GraphEdge>(kv, KV.graphEdges);
  }

  return result;
}

// A valid successor may already be local or arrive on a later pull page.
function meshBatch(): MeshGraphFilter & { predecessors: Map<string, { next: string; retry?: GraphEdge; accepted?: GraphEdge }> } {
  return { retry: false, droppedNodes: new Set(), removedVersions: new Map(), predecessors: new Map() };
}

type MeshBatch = ReturnType<typeof meshBatch>;

// Cleanup can bypass any number of deleted versions. Its generated end
// uses the same effective start as extraction and as-of reads. Older peers
// used creation time or a separate clock read after native extraction.
function matchesSuccessor(previous: MeshVersion, target: MeshVersion) {
  if (target.sourceNodeId !== previous.sourceNodeId || target.targetNodeId !== previous.targetNodeId ||
      target.type !== previous.type) return false;
  if (!(Date.parse(target.tcommit || target.createdAt) >= Date.parse(previous.tcommit || previous.createdAt))) return false;
  const end = previous.tvalidEnd;
  if (!previous.supersessionClosed || !end) return true;
  const closed = Date.parse(end);
  const created = Date.parse(target.createdAt);
  if (closed === Date.parse(supersessionEnd(previous, target)) ||
      closed === Date.parse(temporalStart(target)) || closed === created) return true;
  return !!target.tcommit && Date.parse(target.tcommit) === created &&
    target.version === (previous.version || 1) + 1 && created <= closed;
}

async function reconcileMeshVersions(kv: StateKV, batch: MeshBatch) {
  if (!batch.removedVersions.size || !batch.predecessors.size) return 0;
  return withKeyedLock("graph:persist", async () => {
    const repairs: GraphEdge[] = [];
    // A forget may have started between pull pages. Filter copies so source
    // trimming cannot mutate the accepted row or the stored comparison value.
    const candidates: GraphEdge[] = [];
    for (const { next, retry, accepted } of batch.predecessors.values()) {
      const row = accepted ?? retry;
      if (row && batch.removedVersions.has(next)) candidates.push({ ...row });
    }
    if (candidates.length) {
      await filterGraphSources(kv, [], candidates, undefined, undefined, [], { allowEmpty: true, mesh: batch });
    }
    const eligible = new Map(candidates.map(row => [row.id, row]));
    const retries: GraphEdge[] = [];
    for (const [id, { next, accepted }] of batch.predecessors) {
      const candidate = eligible.get(id);
      if (!candidate) continue;
      const stored = await kv.get<GraphEdge>(KV.graphEdges, id);
      if (!stored || stored.stale || candidate.createdAt !== stored.createdAt) continue;
      // Only accepted rows or exact normalized replays can authorize cleanup.
      // A later page or concurrent local change can supersede either one.
      if (accepted) {
        // Completed cleanup trims both provenance and its witness. Pending
        // sources still present on disk or any other local edit must block repair.
        if (candidate.sourceObservationIds.length !== accepted.sourceObservationIds.length) {
          Object.assign(candidate, trimmedSourceEvidence(accepted, candidate.sourceObservationIds));
        }
        if (stored.supersededBy !== next || stored.isLatest !== false ||
            stableStringify(stored) !== stableStringify(candidate)) continue;
      }
      const seen = new Set([id]);
      let successor: string | undefined = next;
      let live: GraphEdge | null = null;
      let previous: MeshVersion = candidate;
      let mismatch = false;
      while (successor) {
        if (seen.has(successor)) throw Error("Cycle in mesh temporal versions");
        seen.add(successor);
        live = await kv.get<GraphEdge>(KV.graphEdges, successor);
        // A local ID can collide with an unrelated version. Validate the
        // final stored hop exactly as we validate the filtered intermediates.
        const target: MeshVersion | undefined = live && !live.stale ? live : batch.removedVersions.get(successor);
        if (!target) break;
        if (!matchesSuccessor(previous, target)) {
          mismatch = true;
          break;
        }
        if (live && !live.stale) break;
        previous = target;
        successor = target.supersededBy;
      }
      if (mismatch || successor === next) continue;
      // Normalize a replay only after confirming the original successor
      // was filtered out. LWW still checks every other field and source.
      const repaired = { ...candidate };
      setTemporalSuccessor(repaired, successor, live && !live.stale ? live : undefined);
      if (accepted) repairs.push(repaired);
      else retries.push(repaired);
    }
    // Rebuild canonical membership, adjacency and degrees through native ingestion.
    if (repairs.length) await persistGraphRecords(kv, [], repairs.sort(newestFirst), { localCleanup: true, meshRepair: true });
    if (!retries.length) return 0;
    return (await persistGraphRecords(kv, [], retries, { mode: "lww" })).edgesWritten;
  });
}

async function persistMeshGraph(kv: StateKV, incomingNodes: GraphNode[], incomingEdges: GraphEdge[], batch: MeshBatch) {
  // LWW skips malformed peer rows. Filter only validated copies since the
  // source filter edits the arrays and may trim a record's provenance.
  const validTime = (ts: string) => typeof ts === "string" && Number.isFinite(Date.parse(ts));
  const nodes = incomingNodes.filter(row => isValidGraphRecord(row, false) && validTime(graphNodeTs(row)))
    .map(row => ({ ...row }));
  const edges = incomingEdges.filter(row => isValidGraphRecord(row, true) && validTime(row.createdAt))
    .map(row => ({ ...row }));
  if (!nodes.length && !edges.length) return { nodesWritten: 0, edgesWritten: 0 };
  await retryPendingForget(kv);
  return withKeyedLock("graph:persist", async () => {
    await filterGraphSources(kv, nodes, edges, undefined, undefined, [], { allowEmpty: true, mesh: batch });
    for (const edge of edges) {
      if (!edge.supersededBy) continue;
      const next = edge.supersededBy;
      const prior = edge.isLatest === false ? await kv.get<GraphEdge>(KV.graphEdges, edge.id) : null;
      const retry = prior && prior.createdAt === edge.createdAt && prior.supersededBy !== next
        && (edge.sourceObservationIds?.length ?? 0) > (prior.sourceObservationIds?.length ?? 0);
      if (retry) batch.predecessors.set(edge.id, { next, retry: edge });
    }
    const acceptedEdges = new Map<string, GraphEdge>();
    const result = await persistGraphRecords(kv, nodes, edges, { mode: "lww", acceptedEdges });
    for (const [id, accepted] of acceptedEdges) {
      if (accepted.supersededBy) batch.predecessors.set(id, { next: accepted.supersededBy, accepted });
      else batch.predecessors.delete(id);
    }
    return result;
  });
}

async function applySyncData(
  kv: StateKV,
  data: MeshSyncPayload,
  scopes: string[],
  batch: MeshBatch,
): Promise<number> {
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
  const graph = await persistMeshGraph(
    kv,
    scopes.includes("graph:nodes") && Array.isArray(data.graphNodes) ? data.graphNodes : [],
    scopes.includes("graph:edges") && Array.isArray(data.graphEdges) ? data.graphEdges : [],
    batch,
  );
  applied += graph.nodesWritten + graph.edgesWritten;

  return applied;
}
