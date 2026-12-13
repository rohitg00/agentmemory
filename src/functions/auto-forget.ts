import type { IIIClient } from "iii-sdk";
import { expireObservations } from "./observation-retention.js";
import type { Memory, CompressedObservation } from "../types.js";
import type { SessionWithCodexBinding } from "./codex-lifecycle-import.js";
import { KV } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { deleteMemoryUnderLock, sharesMemoryScope, supersededAt, type MemoryExpiry, type StoredRestoration } from "../state/memory-utils.js";
import { withReentrantKeyedLock } from "../state/keyed-mutex.js";
import { recordAudit } from "./audit.js";
import { deleteAccessLog } from "./access-tracker.js";
import { deleteFacetsForTargets } from "./facets.js";
import { getSearchIndex, vectorIndexRemove, flushIndexSave } from "./search.js";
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

// Resume only maintenance work identified by the deletion marker. An
// interrupted import or explicit forget must be left for its own retry.
export async function memoryExpiryCandidates(kv: StateKV, memories: Memory[], deleting?: Set<string>) {
  type Candidate = Pick<Memory, "id" | "forgetAfter"> & Partial<Pick<Memory, "createdAt" | "isLatest">>;
  const entries = new Map<string, Candidate>(memories.map(m => [m.id, m]));
  for (const receipt of await collectAll<StoredRestoration>(kv, KV.restoredMemoryStates)) {
    if (receipt.state !== "deleting") continue;
    // Resume the original reason even if a TTL has since elapsed. The locked
    // delete verifies the marker and body again before removing anything.
    const { id, expiredAt, nonLatestCreatedAt } = receipt;
    // A pending forget cannot supersede another memory, even when only
    // the original caller can finish the deletion.
    deleting?.add(id);
    const current = entries.get(id);
    entries.delete(id);
    if (expiredAt && (!current || current.forgetAfter === expiredAt)) {
      entries.set(id, { id, forgetAfter: expiredAt });
    } else if (nonLatestCreatedAt && (!current ||
        (current.isLatest === false && current.createdAt === nonLatestCreatedAt))) {
      entries.set(id, { id, createdAt: nonLatestCreatedAt, isLatest: false });
    }
  }
  return entries.values();
}

export async function expireMemory(kv: StateKV, id: string, expiry: MemoryExpiry) {
  let cleaned = false;
  const deleted = await deleteMemoryUnderLock(kv, KV.memories, id, async () => {
    // Never defer these writes past release of a restored ID. The audit can
    // overlap a new import with its own access log, facets and search state.
    getSearchIndex().remove(id);
    vectorIndexRemove(id);
    await deleteAccessLog(kv, id, { required: true });
    await deleteFacetsForTargets(kv, [id], { required: true });
    cleaned = true;
  }, expiry);
  return { deleted, cleaned };
}

export function registerAutoForgetFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::auto-forget", 
    async (data: { dryRun?: boolean }): Promise<AutoForgetResult> => {
      const dryRun = data?.dryRun ?? false;
      const now = Date.now();
      const { releaseImageRef } = await import("./image-refs.js");

      const result: AutoForgetResult = {
        ttlExpired: [],
        contradictions: [],
        lowValueObs: [],
        dryRun,
      };

      const memories = await collectAll<Memory>(kv, KV.memories);
      const excludedFromComparison = new Set<string>();
      const expirations = await memoryExpiryCandidates(kv, memories, excludedFromComparison);
      const facetIds = new Set<string>();
      try {
        for (const mem of expirations) {
          if (mem.forgetAfter) {
            const expiry = new Date(mem.forgetAfter).getTime();
            if (now > expiry) {
              // A changed or removed TTL candidate is stale for contradiction
              // detection even when it wasn't actually deleted.
              excludedFromComparison.add(mem.id);
              if (!dryRun) {
                const { deleted: removed, cleaned } = await expireMemory(kv, mem.id, { expiredAt: mem.forgetAfter });
                if (!removed) continue;
                if (removed.imageRef) await releaseImageRef(kv, sdk, mem.id, removed.imageRef);
                if (!cleaned) facetIds.add(mem.id);
                await recordAudit(kv, "delete", "mem::auto-forget", [mem.id], {
                  resource: "memory",
                  reason: "auto-forget TTL",
                  timestamp: mem.forgetAfter,
                });
                if (!cleaned) {
                  await deleteAccessLog(kv, mem.id);
                  getSearchIndex().remove(mem.id);
                  vectorIndexRemove(mem.id);
                }
              }
              result.ttlExpired.push(mem.id);
            }
          }
        }
      } finally {
        await deleteFacetsForTargets(kv, facetIds);
      }

      const latestMemories = memories
        .filter((m) => m.isLatest !== false && !excludedFromComparison.has(m.id))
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
      const previewed = new Set<string>();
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
              const older =
                new Date(memA.createdAt).getTime() <
                  new Date(memB.createdAt).getTime()
                  ? memA
                  : memB;
              // Re-read under the shared lock: the snapshot from collectAll may
              // predate a relate or evolve that rewrote this record since.
              const eligible = await withReentrantKeyedLock("mem:remember", async () => {
                const newer = older === memA ? memB : memA;
                if (previewed.has(older.id) || previewed.has(newer.id)) return false;
                const current = await kv.get<Memory>(KV.memories, older.id);
                const peer = await kv.get<Memory>(KV.memories, newer.id);
                // Neither side of the comparison may have disappeared, changed
                // its matching inputs or entered deletion since the listing.
                const matches = (row: Memory, listed: Memory) =>
                  row.id === listed.id && row.isLatest !== false && row.content === listed.content &&
                  row.createdAt === listed.createdAt && row.forgetAfter === listed.forgetAfter &&
                  JSON.stringify(row.concepts) === JSON.stringify(listed.concepts);
                if (!current || !peer || !matches(current, older) || !matches(peer, newer) ||
                    !sharesMemoryScope(current, peer)) return false;
                if ((await kv.get<StoredRestoration>(KV.restoredMemoryStates, newer.id))?.state === "deleting") return false;
                // A restored original is bound to the digest in its archive receipt.
                if (await kv.get(KV.restoredMemoryStates, older.id)) return false;
                if (dryRun) {
                  // Simulate the isLatest change later pairs would observe.
                  previewed.add(older.id);
                  return true;
                }
                current.isLatest = false;
                current.updatedAt = supersededAt(current.updatedAt, new Date().toISOString());
                await kv.set(KV.memories, older.id, current);
                return true;
              });
              if (!eligible) continue;
              result.contradictions.push({
                memoryA: memA.id,
                memoryB: memB.id,
                similarity: sim,
              });

              if (!dryRun) {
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

      const sessions = (await kv.list<SessionWithCodexBinding>(KV.sessions)).filter(s => !s.codexToolImportPending);
      const obsPerSession: CompressedObservation[][] = [];
      for (let batch = 0; batch < sessions.length; batch += 10) {
        const chunk = sessions.slice(batch, batch + 10);
        const results = await Promise.all(
          chunk.map((s) =>
            kv
              .list<CompressedObservation>(KV.observations(s.id))
              .catch(() => [] as CompressedObservation[]),
          ),
        );
        obsPerSession.push(...results);
      }
      const eligible = (row: CompressedObservation) =>
        Boolean(row.timestamp) && now - new Date(row.timestamp).getTime() > 180 * MS_PER_DAY && (row.importance ?? 5) <= 2;
      for (let i = 0; i < sessions.length; i++) {
        const sessionId = sessions[i].id;
        const victims = obsPerSession[i].filter(eligible);
        await expireObservations(kv, sessionId, victims, eligible, dryRun, async removed => {
          result.lowValueObs.push(removed.id);
          if (dryRun) return;
          if (removed.imageData) await releaseImageRef(kv, sdk, removed.id, removed.imageData);
          if (removed.imageRef && removed.imageRef !== removed.imageData) {
            await releaseImageRef(kv, sdk, removed.id, removed.imageRef);
          }
          await recordAudit(kv, "delete", "mem::auto-forget", [removed.id], {
            resource: "observation",
            reason: "auto-forget low-value observation",
            sessionId,
            timestamp: removed.timestamp,
          });
        });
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
