import { expandSources, protectedSources, querySourcePage } from "../state/graph-provenance.js";
import { pinProjectGraph, projectScoped, recoverProjectGraph } from "../state/graph-project.js";
import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { withReentrantKeyedLock } from "../state/keyed-mutex.js";
import { generationMatches, getGraphGeneration, pinGraphState } from "../state/graph-generation.js";
import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { createGraphIndexReader, getGraphIndexStatus, mutateIndexedGraphRecord } from "../state/graph-retrieval-index.js";
import type { Memory, GraphCascadeProgress } from "../types.js";
import { cascadeRevision } from "../state/memory-utils.js";
import { safeAudit } from "./audit.js";
const CASCADE_PROGRESS_PREFIX = "cascade:";
const cascadeProgressKey = (memoryId: string) => `${CASCADE_PROGRESS_PREFIX}${createHash("sha256").update(memoryId).digest("hex")}`;

export async function replayDeferredCascades(sdk: IIIClient, state: StateKV): Promise<number> {
  const kv = await pinGraphState(state);
  const status = await getGraphIndexStatus(kv).catch(() => null);
  if (!projectScoped() && (!status || status.status !== "ready" || status.pending || status.batchPending)) return 0;
  const memoryIds = new Map<string, string>();
  const unnamed = new Set<string>();
  for (const key of await kv.listKeys(KV.graphControl)) {
    if (!key.startsWith(CASCADE_PROGRESS_PREFIX)) continue;
    const progress = await kv.get<GraphCascadeProgress>(KV.graphControl, key);
    if (!progress) continue;
    if (typeof progress.supersededMemoryId === "string" && progress.supersededMemoryId) memoryIds.set(key, progress.supersededMemoryId);
    else unnamed.add(key);
  }
  const replay = async (ids: Iterable<string>) => {
    for (const memoryId of ids) await sdk.trigger({ function_id: "mem::cascade-update", payload: { supersededMemoryId: memoryId, replay: true } });
  };
  await replay(memoryIds.values());
  if (!unnamed.size) return memoryIds.size;
  const legacy: string[] = [];
  for (const memoryId of await kv.listKeys(KV.memories)) if (unnamed.has(cascadeProgressKey(memoryId))) legacy.push(memoryId);
  await replay(legacy);
  return memoryIds.size + legacy.length;
}

export function registerCascadeFunction(sdk: IIIClient, state: StateKV): void {
  sdk.registerFunction("mem::cascade-update", 
    async (data: { supersededMemoryId: string; replay?: boolean; expectedRevision?: string }) => {
      if (!data || !data.supersededMemoryId || typeof data.supersededMemoryId !== "string") {
        return { success: false, error: "supersededMemoryId is required" };
      }

      let kv = await pinGraphState(state);
      const superseded = await kv.get<Memory>(KV.memories, data.supersededMemoryId);
      if (!superseded) {
        return { success: false, error: "superseded memory not found" };
      }

      const revision = cascadeRevision(superseded);
      if (data.expectedRevision !== undefined && (superseded.isLatest !== false || revision !== data.expectedRevision)) {
        return { success: true, skipped: true, retryable: false, graphReason: "Superseded memory revision changed" };
      }
      if (projectScoped() && !superseded.project) {
        return { success: false, graphDeferred: true, retryable: false, graphReason: "Graph project is required" };
      }
      const partitioned = projectScoped();
      if (partitioned) kv = await pinProjectGraph(kv, superseded.project);
      let flaggedNodes = 0;
      let flaggedEdges = 0;
      let flaggedMemories = 0;

      const sourceIds = [...new Set(superseded.sourceObservationIds ?? [])];
      const obsIds = new Set(sourceIds);
      let graphDeferred = false;
      let graphReason: string | undefined;
      let graphTruncated = false;
      let progressSaved = true;
      const progressKey = cascadeProgressKey(data.supersededMemoryId);
      const generation = await getGraphGeneration(kv);
      const sourceFingerprint = createHash("sha256").update(JSON.stringify(sourceIds)).digest("hex");
      const matchesCheckpoint = (cp: GraphCascadeProgress | null) =>
        cp?.schema === 1 && cp.generation === generation && cp.sourceFingerprint === sourceFingerprint &&
        (cp.expectedRevision === undefined || cp.expectedRevision === revision);
      const expired = {
        success: false, graphDeferred: true, progressSaved: false, retryable: false,
        graphReason: "Deferred cascade expired or belongs to a different graph generation or memory revision.",
      };
      const isCurrentGeneration = async () => generationMatches(generation, await getGraphGeneration(state));
      // The progress key is shared across generations. Serialize the check
      // and mutation with graph reset and snapshot generation replacement.
      const mutateProgress = async (offset: number, reason?: string) => {
        if (!await isCurrentGeneration()) return false;
        const current = await kv.get<Memory>(KV.memories, data.supersededMemoryId);
        if (!current || cascadeRevision(current) !== revision) return false;
        if (reason === undefined) await kv.delete(KV.graphControl, progressKey);
        else await kv.set<GraphCascadeProgress>(KV.graphControl, progressKey, {
          schema: 1, generation, sourceFingerprint, expectedRevision: revision, offset, reason,
          updatedAt: new Date().toISOString(), supersededMemoryId: data.supersededMemoryId,
        });
        return true;
      };
      // A merge import can change memory ownership without rotating the graph.
      const updateProgress = (offset: number, reason?: string) =>
        withReentrantKeyedLock(`mem:memory:${data.supersededMemoryId}`, () =>
          withReentrantKeyedLock("graph:persist", () => mutateProgress(offset, reason)));
      let pending: GraphCascadeProgress | null;
      try {
        pending = await kv.get<GraphCascadeProgress>(KV.graphControl, progressKey);
      } catch {
        // Never overwrite a checkpoint whose offset or generation is unknown.
        const graphReason = "Cascade progress unavailable. Retry after storage recovery.";
        try {
          const previous = await kv.get<GraphCascadeProgress>(KV.graphControl, progressKey).catch(async error => {
            // A key-specific read outage need not lose a fresh request. A
            // listing can prove absence without resetting an unread offset.
            if (data.replay || (await kv.listKeys(KV.graphControl)).includes(progressKey)) throw error;
            return null;
          });
          progressSaved = matchesCheckpoint(previous);
          if (!progressSaved && data.replay) return expired;
          if (!progressSaved) progressSaved = await updateProgress(0, graphReason);
        } catch { progressSaved = false; }
        return { success: false, graphDeferred: true, graphReason, retryable: true, progressSaved };
      }
      const matches = matchesCheckpoint(pending);
      if (data.replay && !matches) return expired;
      if (obsIds.size > 0) {
        let offset = matches && pending && Number.isSafeInteger(pending.offset) && pending.offset >= 0 &&
          pending.offset < sourceIds.length ? pending.offset : 0;
        // The immutable posting position survives our own stale writes. A
        // restarted invocation revalidates the observation from its beginning.
        let resume: { observation: number; build: string; cursor?: string } | undefined;
        let continueBatches = true;
        while (continueBatches) {
          continueBatches = false;
          graphDeferred = false; graphTruncated = false; graphReason = undefined;
          const priorCount = flaggedNodes + flaggedEdges;
          try {
            if (partitioned) await recoverProjectGraph(kv);
            const reader = await createGraphIndexReader(kv, { maxReads: 512 });
            if (!reader) {
              graphDeferred = true;
              graphReason = "Graph index is unavailable. Complete graph-index migration or recovery, then retry cascade-update.";
            } else {
              const previousOffset = offset;
              const full = await protectedSources(kv);
              const candidates = new Map<string, { kind: "node" | "edge"; id: string }>();
              let nextOffset = offset;
              let nextResume: typeof resume = undefined;
              for (let i = offset; i < sourceIds.length; i++) {
                if (i - offset >= 64 || candidates.size >= 64 || reader.remainingReads < 4) { graphTruncated = true; break; }
                const observationId = sourceIds[i]!;
                if (typeof observationId !== "string" || Buffer.byteLength(observationId) > 1024) {
                  graphDeferred = true; graphReason = "A source observation ID exceeds the graph index limit."; break;
                }
                const samePosting = resume?.observation === i && resume.build === reader.status.buildId;
                if (full && (!samePosting || resume?.cursor)) {
                  // Bound visits independently of the number of live owners.
                  const owners = await querySourcePage(kv, {
                    sourceKind: "observation", sourceId: observationId, sourceCursor: samePosting ? resume?.cursor : undefined,
                  }, reader.status.buildId, Infinity, 64 - candidates.size);
                  for (const owner of owners.sourceOwners ?? []) candidates.set(owner.kind + ":" + owner.id, owner);
                  if (owners.partial) { graphDeferred = true; graphReason = "Retry incomplete source discovery."; break; }
                  const cursor = owners.sourceCursor;
                  nextResume = { observation: i, build: reader.status.buildId, cursor };
                  if (cursor || candidates.size >= 64) { graphTruncated = true; nextOffset = i; break; }
                }
                if (full) nextResume = { observation: i, build: reader.status.buildId };
                const limit = Math.max(1, Math.floor((64 - candidates.size) / 2));
                const [nodes, edges] = await Promise.all([
                  reader.posting("observation", observationId, { limit }),
                  reader.posting("edgeObservation", observationId, { limit }),
                ]);
                for (const id of nodes.ids) candidates.set(`node:${id}`, { kind: "node", id });
                for (const id of edges.ids) candidates.set(`edge:${id}`, { kind: "edge", id });
                if (nodes.cursor || edges.cursor || reader.exhausted) { graphTruncated = true; nextOffset = i; break; }
                nextResume = undefined;
                nextOffset = i + 1;
              }
              if (!await reader.finish()) {
                graphDeferred = true;
                graphReason = "Graph changed during cascade discovery; retry cascade-update.";
              } else {
                const now = new Date().toISOString();
                for (const { kind, id } of candidates.values()) {
                  const changed = await mutateIndexedGraphRecord(kv, kind, id, async (latest) => {
                    if (!latest || latest.stale) return undefined;
                    const sources = (await expandSources(kv, latest)).sourceObservationIds ?? [];
                    if (!sources.some(sourceId => obsIds.has(sourceId))) return undefined;
                    return { ...latest, stale: true, ...(kind === "node" ? { updatedAt: now } : {}) };
                  });
                  if (!changed) continue;
                  if (kind === "node") flaggedNodes++; else flaggedEdges++;
                  await safeAudit(kv, "consolidate", "mem::cascade-update", [id], {
                    resourceType: kind === "node" ? "GraphNode" : "GraphEdge",
                    change: "marked stale from superseded memory", supersededMemoryId: data.supersededMemoryId,
                  });
                }
                offset = nextOffset;
                const advanced = !!nextResume?.cursor && nextResume.cursor !== resume?.cursor;
                resume = nextResume;
                const incomplete = reader.status.incompleteRecords > 0;
                continueBatches = graphTruncated && !graphReason &&
                  (advanced || offset > previousOffset || flaggedNodes + flaggedEdges > priorCount);
                graphDeferred ||= graphTruncated || offset < sourceIds.length || incomplete;
                if (incomplete) graphReason = "Graph index coverage is partial. Repair oversized records and retry cascade-update.";
                else if (graphDeferred && !graphReason) graphReason = "Bounded cascade batch completed; retry cascade-update to continue saved progress.";
                if (offset >= sourceIds.length && graphDeferred) offset = 0;
              }
            }
          } catch {
            continueBatches = false;
            graphDeferred = true;
            graphReason = "Graph cascade stopped after a storage or consistency failure; retry after graph index recovery.";
          }
          try {
            progressSaved = await updateProgress(offset, graphDeferred ? graphReason ?? "Graph cascade deferred." : undefined);
            if (!progressSaved) continueBatches = false;
          } catch { continueBatches = false; progressSaved = false; graphDeferred = true; graphReason = "Graph cascade progress could not be saved; retry after storage recovery."; }
          if (continueBatches) await yieldToEventLoop();
        }
      } else {
        await updateProgress(0).catch(() => {});
      }

      const supersededConcepts = new Set(
        (superseded.concepts ?? []).map((c) => c.toLowerCase()),
      );
      if (supersededConcepts.size >= 2) {
        const allMemories = await collectAll<Memory>(kv, KV.memories);
        for (const mem of allMemories) {
          if (mem.id === data.supersededMemoryId) continue;
          if (!mem.isLatest) continue;

          const sharedCount = (mem.concepts ?? []).filter((c) =>
            supersededConcepts.has(c.toLowerCase()),
          ).length;
          if (sharedCount >= 2) {
            flaggedMemories++;
          }
        }
      }

      return {
        success: true,
        graphDeferred,
        graphTruncated,
        ...(graphDeferred ? { graphReason, retryable: true, progressSaved } : {}),
        flagged: {
          nodes: flaggedNodes,
          edges: flaggedEdges,
          siblingMemories: flaggedMemories,
        },
        total: flaggedNodes + flaggedEdges + flaggedMemories,
      };
    },
  );
}
