import type { IIIClient } from "iii-sdk";
import { expireObservations } from "./observation-retention.js";
import type { SessionWithCodexBinding } from "./codex-lifecycle-import.js";
import type {
  Session,
  CompressedObservation,
  RawObservation,
  SessionSummary,
  Memory,
} from "../types.js";
import { KV } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { deleteMemoryUnderLock } from "../state/memory-utils.js";
import { removeSessionFromProjectIndex } from "../state/session-index.js";
import { unindexObservationSession } from "../state/obs-index.js";
import { isConsolidationEnabled } from "../config.js";
import { recordAudit } from "./audit.js";
import { deleteAccessLog } from "./access-tracker.js";
import { deleteFacetsForTargets } from "./facets.js";
import { getSearchIndex, vectorIndexRemove, flushIndexSave } from "./search.js";
import { logger } from "../logger.js";
import { matchesStaleRecoverySession, staleRecoveryRevision } from "./summary-state.js";

interface EvictionConfig {
  staleSessionDays: number;
  lowImportanceMaxDays: number;
  lowImportanceThreshold: number;
  maxObservationsPerProject: number;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const DEFAULTS: EvictionConfig = {
  staleSessionDays: 30,
  lowImportanceMaxDays: 90,
  lowImportanceThreshold: 3,
  maxObservationsPerProject: 10_000,
};

interface EvictionStats {
  staleSessions: number;
  lowImportanceObs: number;
  capEvictions: number;
  expiredMemories: number;
  nonLatestMemories: number;
  dryRun: boolean;
}

function isValidRecoveryResult(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  if (!("success" in result)) return true;
  return (result as { success?: unknown }).success !== false;
}

function isCompressedObservation(
  observation: CompressedObservation | RawObservation,
): observation is CompressedObservation {
  return (
    "title" in observation &&
    typeof observation.title === "string" &&
    observation.title.length > 0
  );
}

async function recoverStaleSession(
  sdk: IIIClient,
  kv: StateKV,
  sessionId: string,
  recoverySessionRevision: string,
): Promise<boolean> {
  try {
    const eligible = await withKeyedLock(`obs:${sessionId}`, async () =>
      matchesStaleRecoverySession(await kv.get<Session>(KV.sessions, sessionId), recoverySessionRevision));
    if (!eligible) return false;

    // The downstream summary handler takes its own observation lock.
    const result = await sdk.trigger({
      function_id: "event::session::stopped",
      // Suppress the per-session consolidation fan-out: eviction runs a
      // single corpus-wide consolidation pass after all recoveries instead.
      payload: { sessionId, skipConsolidation: true, recoverySessionRevision },
    });
    if (!isValidRecoveryResult(result)) {
      logger.warn("Stale session recovery failed", {
        sessionId,
        result,
      });
      return false;
    }
    return true;
  } catch (err) {
    logger.warn("Stale session recovery failed", {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

async function runRecoveredSessionConsolidation(sdk: IIIClient): Promise<void> {
  // Same gate as the session-stop path: keyless installs must not fire
  // no-op LLM consolidation from an eviction sweep either.
  if (!isConsolidationEnabled()) return;
  try {
    await sdk.trigger({
      function_id: "mem::consolidate-pipeline",
      payload: { tier: "all", force: true },
    });
    // One crystallization pass for the batch (the per-session fan-out was
    // suppressed with skipConsolidation), keeping recovered sessions
    // consistent with normally-stopped ones without the N-fold amplification.
    await sdk.trigger({
      function_id: "mem::auto-crystallize",
      payload: { olderThanDays: 0 },
    });
  } catch (err) {
    logger.warn("Recovered session consolidation failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function registerEvictFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::evict", 
    async (data: { dryRun?: boolean }): Promise<EvictionStats> => {
      const dryRun = data?.dryRun ?? false;
      const { releaseImageRef } = await import("./image-refs.js");
      let indexCleaned = false;
      const removeObservations = async (
        sessionId: string, candidates: CompressedObservation[],
        eligible: (row: CompressedObservation, selected: CompressedObservation) => boolean,
        reason: "low_importance_old_observation" | "project_observation_cap",
      ) => {
        for await (const row of expireObservations(kv, sessionId, candidates, eligible)) {
          indexCleaned = true;
          if (reason === "project_observation_cap") stats.capEvictions++;
          else stats.lowImportanceObs++;
          if (row.imageData) await releaseImageRef(kv, sdk, row.id, row.imageData);
          if (row.imageRef && row.imageRef !== row.imageData) await releaseImageRef(kv, sdk, row.id, row.imageRef);
          await recordAudit(kv, "delete", "mem::evict", [row.id], {
            resource: "observation", reason, sessionId, dryRun,
          });
        }
      };

      const configOverride = await kv
        .get<Partial<EvictionConfig>>(KV.config, "eviction")
        .catch(() => null);
      const cfg = { ...DEFAULTS, ...configOverride };

      const now = Date.now();
      const stats: EvictionStats = {
        staleSessions: 0,
        lowImportanceObs: 0,
        capEvictions: 0,
        expiredMemories: 0,
        nonLatestMemories: 0,
        dryRun,
      };

      let recoveredStaleSessions = 0;
      // An interrupted restore can look like an empty stale session until its first row is written.
      const allSessions = await kv.list<SessionWithCodexBinding>(KV.sessions).catch(() => []);
      const sessions = allSessions.filter(session => session.semanticGraphCompletionVersion !== 1 && !session.codexToolImportPending);
      const summaries = await kv
        .list<SessionSummary>(KV.summaries)
        .catch(() => []);
      const summaryIds = new Set(summaries.map((s) => s.sessionId));

      for (const session of sessions) {
        // The binding owns the only restorable address for its rows, even
        // while a changed observation is waiting for a fresh summary.
        if (!session.startedAt || session.codexNativeCapture) continue;
        const age = now - new Date(session.startedAt).getTime();
        const staleDays = cfg.staleSessionDays * MS_PER_DAY;
        if (age > staleDays && !summaryIds.has(session.id)) {
          if (dryRun) {
            stats.staleSessions++;
          } else {
            const observations = await kv
              .list<CompressedObservation | RawObservation>(
                KV.observations(session.id),
              )
              .catch((err) => {
                logger.warn("Stale session observation scan failed", {
                  sessionId: session.id,
                  error: err instanceof Error ? err.message : String(err),
                });
                return null;
              });
            if (!observations) continue;

            const sessionRevision = staleRecoveryRevision(session);
            const observationsRevision = JSON.stringify(observations);
            let recovered = false;
            const hasCompressedObservations = observations.some(
              isCompressedObservation,
            );
            if (hasCompressedObservations) {
              recovered = await recoverStaleSession(sdk, kv, session.id, sessionRevision);
              if (!recovered) continue;
              recoveredStaleSessions++;
            } else if (observations.length > 0) {
              logger.warn("Stale session has no compressed observations", {
                sessionId: session.id,
              });
              continue;
            }

            try {
              const removed = await withKeyedLock(`obs:${session.id}`, async () => {
                const current = await kv.get<Session>(KV.sessions, session.id);
                if (!matchesStaleRecoverySession(current, sessionRevision)) return false;
                const currentObservations = await kv.list(KV.observations(session.id));
                if (JSON.stringify(currentObservations) !== observationsRevision) return false;
                await kv.delete(KV.sessions, session.id);
                await kv.delete(KV.summaryRepairs, session.id);
                return true;
              });
              if (!removed) continue;
              stats.staleSessions++;
            } catch (err) {
              logger.warn("Eviction delete failed", {
                resource: "session",
                id: session.id,
                error: err instanceof Error ? err.message : String(err),
              });
              continue;
            }
            for (const o of observations) {
              await unindexObservationSession(kv, o.id).catch(() => {});
            }
            await removeSessionFromProjectIndex(
              kv,
              session.project,
              session.id,
            ).catch(() => {});
            await recordAudit(kv, "delete", "mem::evict", [session.id], {
              resource: "session",
              reason: recovered
                ? "stale_session_recovered_then_evicted"
                : "stale_session_without_summary",
              dryRun,
            });
          }
        }
      }

      if (!dryRun && recoveredStaleSessions > 0) {
        await runRecoveredSessionConsolidation(sdk);
      }

      const projectObs = new Map<string, CompressedObservation[]>();
      for (const session of sessions) {
        const obs = await kv
          .list<CompressedObservation>(KV.observations(session.id))
          .catch(() => []);
        const compressed = obs.filter((o) => o.title && !o.codexSource);

        const eligible = (row: CompressedObservation) =>
          Boolean(row.title && row.timestamp) && now - new Date(row.timestamp).getTime() > cfg.lowImportanceMaxDays * MS_PER_DAY &&
          (row.importance ?? 5) < cfg.lowImportanceThreshold;
        const victims = compressed.filter(eligible);
        if (dryRun) stats.lowImportanceObs += victims.length;
        else await removeObservations(session.id, victims, eligible, "low_importance_old_observation");

        const project = session.project || "unknown";
        const existing = projectObs.get(project) || [];
        existing.push(...compressed);
        projectObs.set(project, existing);
      }

      for (const [, obs] of projectObs) {
        if (obs.length > cfg.maxObservationsPerProject) {
          const sorted = obs.sort(
            (a, b) => (a.importance ?? 5) - (b.importance ?? 5),
          );
          const toEvict = sorted.slice(
            0,
            obs.length - cfg.maxObservationsPerProject,
          );
          if (dryRun) {
            stats.capEvictions += toEvict.length;
          } else {
            const bySession = new Map<string, CompressedObservation[]>();
            for (const row of toEvict) {
              const victims = bySession.get(row.sessionId) ?? [];
              victims.push(row);
              bySession.set(row.sessionId, victims);
            }
            for (const [sessionId, victims] of bySession) {
              await removeObservations(sessionId, victims, (current, selected) =>
                JSON.stringify(current) === JSON.stringify(selected), "project_observation_cap");
            }
          }
        }
      }

      const memories = await collectAll<Memory>(kv, KV.memories).catch(() => []);
      const evictedMemIds = new Set<string>();
      const deletedMemIds = new Set<string>();
      try {
        for (const mem of memories) {
          if (mem.forgetAfter) {
            const expiry = new Date(mem.forgetAfter).getTime();
            if (now > expiry) {
              if (dryRun) {
                stats.expiredMemories++;
                evictedMemIds.add(mem.id);
              } else {
                let deleted: Pick<Memory, "id" | "imageRef"> | null;
                try {
                  deleted = await deleteMemoryUnderLock(kv, KV.memories, mem.id);
                  if (!deleted) continue;
                  deletedMemIds.add(mem.id);
                  stats.expiredMemories++;
                  evictedMemIds.add(mem.id);
                } catch (err) {
                  logger.warn("Eviction delete failed", {
                    resource: "memory",
                    id: mem.id,
                    reason: "expired_memory",
                    error: err instanceof Error ? err.message : String(err),
                  });
                  continue;
                }
                getSearchIndex().remove(mem.id);
                vectorIndexRemove(mem.id);
                indexCleaned = true;
                if (deleted.imageRef) await releaseImageRef(kv, sdk, mem.id, deleted.imageRef);
                await recordAudit(kv, "delete", "mem::evict", [mem.id], {
                  resource: "memory",
                  reason: "expired_memory",
                  dryRun,
                });
                await deleteAccessLog(kv, mem.id);
              }
            }
          }

          if (
            !evictedMemIds.has(mem.id) &&
            mem.isLatest === false &&
            mem.createdAt
          ) {
            const age = now - new Date(mem.createdAt).getTime();
            if (age > cfg.lowImportanceMaxDays * MS_PER_DAY) {
              if (dryRun) {
                stats.nonLatestMemories++;
              } else {
                let deleted: Pick<Memory, "id" | "imageRef"> | null;
                try {
                  deleted = await deleteMemoryUnderLock(kv, KV.memories, mem.id);
                  if (!deleted) continue;
                  deletedMemIds.add(mem.id);
                  stats.nonLatestMemories++;
                } catch (err) {
                  logger.warn("Eviction delete failed", {
                    resource: "memory",
                    id: mem.id,
                    reason: "old_non_latest_memory",
                    error: err instanceof Error ? err.message : String(err),
                  });
                  continue;
                }
                getSearchIndex().remove(mem.id);
                vectorIndexRemove(mem.id);
                indexCleaned = true;
                if (deleted.imageRef) await releaseImageRef(kv, sdk, mem.id, deleted.imageRef);
                await recordAudit(kv, "delete", "mem::evict", [mem.id], {
                  resource: "memory",
                  reason: "old_non_latest_memory",
                  dryRun,
                });
                await deleteAccessLog(kv, mem.id);
              }
            }
          }
        }
      } finally {
        await deleteFacetsForTargets(kv, deletedMemIds);
        if (indexCleaned) await flushIndexSave();
      }

      logger.info("Eviction complete", { stats });
      return stats;
    },
  );
}
