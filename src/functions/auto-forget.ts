import type { IIIClient } from "iii-sdk";
import { markCaptureEventDeleted } from "../capture/event-record.js";
import type { Memory, CompressedObservation, Session } from "../types.js";
import { KV } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { scanSessionObservations } from "../state/observation-scan.js";
import { sharesMemoryScope, supersededAt } from "../state/memory-utils.js";
import { withKeyedLock, withKeyedLocks, withReentrantKeyedLock } from "../state/keyed-mutex.js";
import { unindexObservationSession } from "../state/obs-index.js";
import { recordAudit } from "./audit.js";
import { deleteAccessLog } from "./access-tracker.js";
import { deleteFacetsForTargets } from "./facets.js";
import { getSearchIndex, vectorIndexRemove, flushIndexSave } from "./search.js";
import {
  createImageReferenceScan,
  imageReferencePaths,
  memoryImageOwner,
  observationImageOwner,
  releaseImageRef,
} from "./image-refs.js";
import { logger } from "../logger.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const CONTRADICTION_THRESHOLD = 0.9;

interface AutoForgetResult {
  ttlExpired: string[];
  contradictions: Array<{
    memoryA: string;
    memoryB: string;
    similarity: number;
  }>;
  lowValueObs: string[];
  dryRun: boolean;
}

export function registerAutoForgetFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::auto-forget", 
    async (data: { dryRun?: boolean }): Promise<AutoForgetResult> => {
      const dryRun = data?.dryRun ?? false;
      const now = Date.now();
      const imageScan = createImageReferenceScan(kv);

      const result: AutoForgetResult = {
        ttlExpired: [],
        contradictions: [],
        lowValueObs: [],
        dryRun,
      };

      const memories = await collectAll<Memory>(kv, KV.memories);
      const deletedIds = new Set<string>();
      const facetIds = new Set<string>();
      try {
        for (const mem of memories) {
          if (mem.forgetAfter) {
            const expiry = new Date(mem.forgetAfter).getTime();
            if (now > expiry) {
              if (dryRun) {
                deletedIds.add(mem.id);
                result.ttlExpired.push(mem.id);
                continue;
              }
              const outcome = await withKeyedLocks(["mem:remember", `mem:memory:${mem.id}`], async () => {
                const current = await kv.get<Memory>(KV.memories, mem.id);
                if (!current) return { status: "missing" as const };
                if (!current.forgetAfter || !(now > Date.parse(current.forgetAfter))) return { status: "live" as const };
                await kv.delete(KV.memories, mem.id);
                getSearchIndex().remove(mem.id);
                vectorIndexRemove(mem.id);
                return { status: "deleted" as const, removed: current };
              });
              if (outcome.status === "missing") {
                deletedIds.add(mem.id);
                continue;
              }
              if (outcome.status !== "deleted") continue;
              const removed = outcome.removed;
              deletedIds.add(mem.id);
              result.ttlExpired.push(mem.id);
              for (const imagePath of imageReferencePaths(removed)) {
                await releaseImageRef(kv, sdk, memoryImageOwner(mem.id), imagePath, imageScan);
              }
              facetIds.add(mem.id);
              await recordAudit(kv, "delete", "mem::auto-forget", [mem.id], {
                resource: "memory",
                reason: "auto-forget TTL",
                timestamp: removed.forgetAfter,
              });
              await deleteAccessLog(kv, mem.id);
            }
          }
        }
      } finally {
        await deleteFacetsForTargets(kv, facetIds);
      }

      const latestMemories = memories
        .filter((m) => m.isLatest !== false && !deletedIds.has(m.id))
        .sort(
          (a, b) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        )
        .slice(0, 1000);

      const tokenCache = new Map<string, Set<string>>();
      for (const mem of latestMemories) {
        tokenCache.set(
          mem.id,
          new Set(
            mem.content
              .toLowerCase()
              .split(/\s+/)
              .filter((t) => t.length > 2),
          ),
        );
      }

      const memById = new Map(latestMemories.map((m) => [m.id, m]));
      const conceptIndex = new Map<string, string[]>();
      for (const mem of latestMemories) {
        const concepts = mem.concepts || [];
        for (const c of concepts) {
          const key = c.toLowerCase();
          if (!conceptIndex.has(key)) conceptIndex.set(key, []);
          conceptIndex.get(key)!.push(mem.id);
        }
      }

      const compared = new Set<string>();
      for (const [, memIds] of conceptIndex) {
        for (let i = 0; i < memIds.length; i++) {
          for (let j = i + 1; j < memIds.length; j++) {
            const key =
              memIds[i] < memIds[j]
                ? `${memIds[i]}|${memIds[j]}`
                : `${memIds[j]}|${memIds[i]}`;
            if (compared.has(key)) continue;
            compared.add(key);
            if (!sharesMemoryScope(memById.get(memIds[i])!, memById.get(memIds[j])!)) continue;

            const setA = tokenCache.get(memIds[i])!;
            const setB = tokenCache.get(memIds[j])!;
            let intersection = 0;
            if (setA.size === 0 && setB.size === 0) continue;
            if (setA.size === 0 || setB.size === 0) continue;
            for (const word of setA) {
              if (setB.has(word)) intersection++;
            }
            const sim =
              intersection / (setA.size + setB.size - intersection);

            if (sim > CONTRADICTION_THRESHOLD) {
              const memA = memById.get(memIds[i])!;
              const memB = memById.get(memIds[j])!;
              result.contradictions.push({
                memoryA: memA.id,
                memoryB: memB.id,
                similarity: sim,
              });

              if (!dryRun) {
                const older =
                  new Date(memA.createdAt).getTime() <
                    new Date(memB.createdAt).getTime()
                    ? memA
                    : memB;
                // Re-read under the shared lock: the snapshot from collectAll may
                // predate a relate or evolve that rewrote this record since.
                const superseded = await withReentrantKeyedLock("mem:remember", async () => {
                  const current = await kv.get<Memory>(KV.memories, older.id);
                  if (!current || current.isLatest === false) return false;
                  current.isLatest = false;
                  current.updatedAt = supersededAt(current.updatedAt, new Date().toISOString());
                  await kv.set(KV.memories, older.id, current);
                  return true;
                });
                if (!superseded) continue;
                getSearchIndex().remove(older.id);
                vectorIndexRemove(older.id);
                await recordAudit(kv, "forget", "mem::auto-forget", [older.id], {
                  resource: "memory",
                  reason: "auto-forget contradiction",
                  olderId: older.id,
                  similarity: sim,
                });
              }
            }
          }
        }
      }

      const sessions = await kv.list<Session>(KV.sessions);
      for await (const { sessionId, observations } of scanSessionObservations(kv, sessions)) {
        for (const obs of observations) {
          if (!obs.timestamp) continue;
          const age = now - new Date(obs.timestamp).getTime();
          if (age > 180 * MS_PER_DAY && (obs.importance ?? 5) <= 2) {
            if (dryRun) {
              result.lowValueObs.push(obs.id);
              continue;
            }
            let removed: CompressedObservation | null = null;
            try {
              removed = await withKeyedLock(`obs:${sessionId}`, async () => {
                const current = await kv.get<CompressedObservation>(KV.observations(sessionId), obs.id);
                if (!current?.timestamp) return null;
                const currentAge = now - new Date(current.timestamp).getTime();
                if (!(currentAge > 180 * MS_PER_DAY && (current.importance ?? 5) <= 2)) return null;
                await markCaptureEventDeleted(kv, current);
                await kv.delete(KV.observations(sessionId), obs.id);
                getSearchIndex().remove(obs.id);
                vectorIndexRemove(obs.id);
                return current;
              });
            } catch {
              logger.warn("Auto-forget observation cleanup failed");
            }
            if (removed) {
              result.lowValueObs.push(obs.id);
              await unindexObservationSession(kv, obs.id).catch(() => {});
              for (const imagePath of imageReferencePaths(removed)) {
                await releaseImageRef(kv, sdk, observationImageOwner(sessionId, obs.id), imagePath, imageScan);
              }
              await recordAudit(kv, "delete", "mem::auto-forget", [obs.id], {
                resource: "observation",
                reason: "auto-forget low-value observation",
                sessionId,
                timestamp: obs.timestamp,
              });
            }
          }
        }
      }

      if (!dryRun && (result.ttlExpired.length > 0 || result.lowValueObs.length > 0 || result.contradictions.length > 0)) {
        await flushIndexSave();
      }

      logger.info("Auto-forget complete", {
        ttlExpired: result.ttlExpired.length,
        contradictions: result.contradictions.length,
        lowValueObs: result.lowValueObs.length,
        dryRun,
      });
      return result;
    },
  );
}
