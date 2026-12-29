import { TriggerAction, type IIIClient } from "iii-sdk";
import { cancelForgottenCaptures, clearDeletedTurnPages, drainDeletedTurnPages, markCaptureEventDeleted } from "../capture/event-record.js";
import type { Memory, Session } from "../types.js";
import { KV, generateId, jaccardSimilarity } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { removeSessionFromProjectIndex } from "../state/session-index.js";
import { unindexObservationSession } from "../state/obs-index.js";
import { memoryToObservation, observationEmbedText, sharesMemoryScope, writeSuccessor } from "../state/memory-utils.js";
import { deleteAccessLog } from "./access-tracker.js";
import { attachMemoryFacets, deleteFacetsForTargets } from "./facets.js";
import { recordAudit } from "./audit.js";
import { forgetInSession } from "./session-title.js";
import { getSearchIndex, getVectorIndex, isMemoryIndexReady, scheduleIndexSave, vectorIndexAddGuarded, vectorIndexRemove, flushIndexSave } from "./search.js";
import { getAgentId, isAgentScopeIsolated } from "../config.js";
import { logger } from "../logger.js";
import { capAgentId, safeSessionId } from "../utils/utf16.js";
import { MEMORY_TYPES, TTL_TOO_LARGE, parseFacetsInput, ttlExpiry } from "../mcp/remember-arguments.js";

// Slicing by UTF-16 code unit can cut an astral character (emoji, some CJK
// extensions) mid surrogate pair, leaving a lone high surrogate that renders
// as a replacement glyph. Drop a dangling trailing high surrogate so the
// title stays valid.
function safeSlice(text: string, length: number): string {
  const sliced = text.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(sliced) ? sliced.slice(0, -1) : sliced;
}

export function memoryTitleFromContent(content: string): string {
  return safeSlice(content, 80);
}

export function registerRememberFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::remember", 
    async (data: {
      content: string;
      type?: string;
      concepts?: string[];
      files?: string[];
      facets?: string[] | string;
      ttlDays?: number;
      sourceObservationIds?: string[];
      agentId?: string;
      callerAgentId?: string;
      project?: string;
    }) => {
      if (
        !data.content ||
        typeof data.content !== "string" ||
        !data.content.trim()
      ) {
        return { success: false, error: "content is required" };
      }
      if (data.files && !Array.isArray(data.files)) {
        return { success: false, error: "files must be an array" };
      }
      if (data.concepts && !Array.isArray(data.concepts)) {
        return { success: false, error: "concepts must be an array" };
      }
      const parsedFacets = parseFacetsInput(data.facets, { allowRedacted: true });
      if (parsedFacets.error) {
        return { success: false, error: parsedFacets.error };
      }
      if (data.sourceObservationIds && !Array.isArray(data.sourceObservationIds)) {
        return { success: false, error: "sourceObservationIds must be an array" };
      }
      if (typeof data.ttlDays === "number" && data.ttlDays > 0 && ttlExpiry(data.ttlDays) === null) {
        return { success: false, error: TTL_TOO_LARGE };
      }
      const memType = MEMORY_TYPES.find((type) => type === data.type) ?? "fact";

      const now = new Date().toISOString();
      // Normalize project early so every subsequent comparison and storage
      // operation uses the same cleaned value. Raw data.project must not be
      // referenced below this point.
      const project =
        typeof data.project === "string" && data.project.trim().length > 0
          ? data.project.trim()
          : undefined;

      const callAgentId =
        typeof data.agentId === "string" && data.agentId.trim().length > 0
          ? capAgentId(data.agentId)
          : (!isAgentScopeIsolated() && typeof data.callerAgentId === "string" && data.callerAgentId.trim()
              ? capAgentId(data.callerAgentId)
              : undefined) ?? getAgentId();

      const { memory, supersededId, nearMatch, writtenFacets, expectedRevision } = await withKeyedLock("mem:remember", async () => {
        // Candidate generation: query the BM25 index with the new content
        // and Jaccard-compare only the top hits, instead of walking the
        // full memory corpus on every save. The index receives every
        // memory at save time and is rebuilt at boot, so it covers the
        // corpus whenever it is non-empty; a cold, never-queried index
        // falls back to the full scan so supersession never silently
        // stops working.
        const idx = getSearchIndex();
        let candidateMemories: Memory[];
        try {
          if (isMemoryIndexReady() && idx.size > 0) {
            // 50 hits, not 20: room for a near-duplicate to rank below other
            // memories that share its terms. Memory layer only: other
            // documents never resolve below, and scoring and sorting them on
            // the main thread slows the save and can push a duplicate out of
            // the top 50. A >0.7-Jaccard duplicate shares most tokens with the
            // query so it ranks near the top regardless. The mem_ filter is a
            // guard for the KV lookup below.
            const hits = idx
              .search(data.content, 50, "memory")
              .filter((h) => h.obsId.startsWith("mem_"));
            const loaded = await Promise.all(
              hits.map((h) =>
                kv.get<Memory>(KV.memories, h.obsId).catch(() => null),
              ),
            );
            candidateMemories = loaded.filter((m): m is Memory => m !== null);
          } else {
            candidateMemories = await collectAll<Memory>(kv, KV.memories);
          }
        } catch (err) {
          // Candidate generation is an optimization; a failure here must
          // never block the save itself.
          logger.warn("supersession candidate lookup failed, using full scan", {
            error: err instanceof Error ? err.message : JSON.stringify(err),
          });
          candidateMemories = await collectAll<Memory>(kv, KV.memories);
        }
        let supersededId: string | undefined;
        let supersededVersion = 1;
        let supersededMemory: Memory | undefined;
        // Track the closest sub-threshold match: not similar enough to
        // supersede, but similar enough that the caller may want to
        // consolidate. Reported back as a hint; never acted on here.
        let nearMatch: { id: string; title: string; similarity: number } | undefined;
        const lowerContent = data.content.toLowerCase();
        for (const existing of candidateMemories) {
          if (existing.isLatest === false) continue;
          if (!sharesMemoryScope(existing, { project, agentId: callAgentId })) continue;
          const similarity = jaccardSimilarity(
            lowerContent,
            existing.content.toLowerCase(),
          );
          if (similarity > 0.7) {
            supersededId = existing.id;
            supersededVersion = existing.version ?? 1;
            supersededMemory = existing;
            break;
          }
          if (
            similarity > 0.4 &&
            (!nearMatch || similarity > nearMatch.similarity)
          ) {
            nearMatch = { id: existing.id, title: existing.title, similarity };
          }
        }

        const memory: Memory = {
          id: generateId("mem"),
          createdAt: now,
          updatedAt: now,
          type: memType,
          title: memoryTitleFromContent(data.content),
          content: data.content,
          concepts: data.concepts || [],
          files: data.files || [],
          sessionIds: [],
          strength: 7,
          version: supersededId ? supersededVersion + 1 : 1,
          ...(supersededMemory ? { recurrence: (supersededMemory.recurrence ?? 1) + 1 } : {}),
          parentId: supersededId,
          supersedes: supersededId ? [supersededId] : [],
          sourceObservationIds: (data.sourceObservationIds || []).filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          ),
          isLatest: true,
          origin: { channel: "agent", capturedAt: now },
          ...(callAgentId ? { agentId: callAgentId } : {}),
          ...(project !== undefined && { project }),
        };

        const forgetAfter = typeof data.ttlDays === "number" && data.ttlDays > 0 ? ttlExpiry(data.ttlDays) : null;
        if (forgetAfter) memory.forgetAfter = forgetAfter;

        let expectedRevision: string | undefined;
        if (supersededMemory) {
          expectedRevision = await writeSuccessor(kv, memory, supersededMemory, now);
        } else {
          await kv.set(KV.memories, memory.id, memory);
        }

        let writtenFacets: string[];
        try {
          writtenFacets = await attachMemoryFacets(kv, memory.id, parsedFacets.facets, {
            migrateFromId: supersededMemory?.id,
            now,
          });
        } catch (err) {
          let canDeleteSuccessor = true;
          if (supersededMemory) {
            canDeleteSuccessor = await kv.set(KV.memories, supersededMemory.id, supersededMemory).then(
              () => true,
              (restoreErr) => {
                logger.warn("Failed to restore superseded memory after facet error; keeping successor as latest", {
                  supersededId: supersededMemory.id,
                  memId: memory.id,
                  error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
                });
                return false;
              },
            );
          }
          if (canDeleteSuccessor) {
            await kv.delete(KV.memories, memory.id).catch((deleteErr) => {
              logger.warn("Failed to delete new memory after facet error", {
                memId: memory.id,
                error: deleteErr instanceof Error ? deleteErr.message : String(deleteErr),
              });
            });
          } else if (supersededMemory) {
            // Keep the search index aligned with KV when the predecessor could
            // not be restored and the successor remains the sole isLatest record.
            try {
              getSearchIndex().remove(supersededMemory.id);
              getSearchIndex().add(memoryToObservation(memory), "memory", memory.project);
              scheduleIndexSave();
            } catch {}
            vectorIndexRemove(supersededMemory.id);
          }
          throw err;
        }

        if (supersededMemory) {
          // The superseded version stays in KV (the viewer's version
          // chain reads it there) but leaves both search indexes:
          // recall returning an outdated fact as if current is worse
          // than returning nothing.
          try {
            getSearchIndex().remove(supersededMemory.id);
          } catch {}
          vectorIndexRemove(supersededMemory.id);
        }

        try {
          getSearchIndex().add(memoryToObservation(memory), "memory", memory.project);
          scheduleIndexSave();
        } catch (err) {
          logger.warn("Failed to index saved memory into BM25", {
            memId: memory.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return { memory, supersededId, nearMatch, writtenFacets, expectedRevision };
      });

      await vectorIndexAddGuarded(
        memory.id,
        memory.sessionIds?.[0] ?? "memory",
        observationEmbedText({
          title: memory.title,
          narrative: memory.content,
          concepts: memory.concepts,
        }),
        { kind: "memory", logId: memory.id },
        (embedding, isCurrent) =>
          withKeyedLock("mem:remember", async () => {
            const current = await kv.get<Memory>(KV.memories, memory.id);
            if (!isCurrent() || !current || current.isLatest === false) return false;
            getVectorIndex()?.add(
              memory.id,
              memory.sessionIds?.[0] ?? "memory",
              embedding,
            );
            scheduleIndexSave();
            return true;
          }),
      );

      if (supersededId) {
        await sdk.trigger({
          function_id: "mem::cascade-update",
          payload: {
            supersededMemoryId: supersededId, expectedRevision,
          },
          action: TriggerAction.Void(),
        });
      }

      logger.info("Memory saved", {
        memId: memory.id,
        type: memory.type,
        project: memory.project,
      });
      // similarTo is advisory only: a close-but-not-superseding match
      // the caller may want to consolidate via memory_update/forget.
      return {
        success: true,
        memory,
        ...(writtenFacets.length > 0 ? { facets: writtenFacets } : {}),
        ...(supersededId ? { supersededId } : {}),
        ...(nearMatch && !supersededId
          ? {
              similarTo: {
                ...nearMatch,
                similarity: Math.round(nearMatch.similarity * 100) / 100,
              },
            }
          : {}),
      };
    },
  );

  sdk.registerFunction("mem::forget",
    async (data: {
      sessionId?: string;
      observationIds?: string[];
      memoryId?: string;
    }) => {
      const sessionId = typeof data.sessionId === "string" ? safeSessionId(data.sessionId) : undefined;
      type ObservationRef = { turnText?: unknown; id?: string; imageData?: string; imageRef?: string; captureKey?: string };
      let deleted = 0;
      const deletedMemoryIds: string[] = [];
      const deletedObservationIds: string[] = [];
      const notFound: string[] = [];
      const failures: Array<{ id: string; error: string }> = [];
      let deletedSession = false;
      let deletedSummary = false;
      let indexCleaned = false;
      const { decrementImageRef } = await import("./image-refs.js");

      const recordFailure = (id: string, err: unknown) => {
        logger.warn("Forget failed", {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
        failures.push({ id, error: "delete_failed" });
      };

      const cleanupFailures: Array<{ id: string; error: string }> = [];
      const cleanup = async (id: string, steps: () => Promise<void>, error = "cleanup_failed") => {
        try {
          await steps();
        } catch (err) {
          logger.warn("Forget cleanup failed", {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
          cleanupFailures.push({ id, error });
        }
      };

      const attempt = async (id: string, remove: () => Promise<boolean>) => {
        try {
          if (await remove()) deleted++;
          else notFound.push(id);
        } catch (err) {
          recordFailure(id, err);
        }
      };

      const forgetObservation = async (
        sessionId: string,
        obsId: string,
        known?: ObservationRef,
      ): Promise<boolean> => {
        const obs =
          known ??
          (await kv.get<ObservationRef>(KV.observations(sessionId), obsId));
        if (!obs) {
          await cleanup(obsId, () => clearDeletedTurnPages(kv, sessionId, obsId, undefined, { rethrow: true }));
          return false;
        }
        // First, because nothing links the session's text to this observation once it is gone. A whole session goes anyway.
        const sessionText = known ? undefined : await forgetInSession(kv, sessionId, obsId);
        try {
          await sessionText?.remove();
          await markCaptureEventDeleted(kv, { ...obs, id: obsId, sessionId });
          await kv.delete(KV.observations(sessionId), obsId);
        } catch (err) {
          // An error can also mean that the write was made and only its reply got lost. The text returns only with a row that is still there.
          const row = await kv.get(KV.observations(sessionId), obsId).catch(() => undefined);
          if (row) await sessionText?.putBack().catch(() => {});
          if (row !== null) throw err;
        }
        await cleanup(obsId, () => clearDeletedTurnPages(kv, sessionId, obsId, obs.turnText, { rethrow: true }));
        deletedObservationIds.push(obsId);
        getSearchIndex().remove(obsId);
        vectorIndexRemove(obsId);
        indexCleaned = true;
        await unindexObservationSession(kv, obsId).catch(() => {});
        await cleanup(obsId, async () => {
          if (obs.imageData) await decrementImageRef(kv, sdk, obs.imageData, obsId);
          if (obs.imageRef && obs.imageRef !== obs.imageData) {
            await decrementImageRef(kv, sdk, obs.imageRef, obsId);
          }
        });
        return true;
      };

      if (data.memoryId) {
        const memoryId = data.memoryId;
        await attempt(memoryId, async () => {
          const mem = await withKeyedLock("mem:remember", async () => {
            const current = await kv.get<Memory>(KV.memories, memoryId);
            if (current) await kv.delete(KV.memories, memoryId);
            return current;
          });
          if (!mem) {
            await deleteFacetsForTargets(kv, [memoryId]);
            return false;
          }
          deletedMemoryIds.push(memoryId);
          getSearchIndex().remove(memoryId);
          vectorIndexRemove(memoryId);
          indexCleaned = true;
          await cleanup(memoryId, async () => {
            await deleteAccessLog(kv, memoryId);
            await deleteFacetsForTargets(kv, [memoryId]);
            if (mem.imageRef) await decrementImageRef(kv, sdk, mem.imageRef, memoryId);
          });
          return true;
        });
      }

      if (
        sessionId &&
        data.observationIds &&
        data.observationIds.length > 0
      ) {
        for (const obsId of data.observationIds) {
          await attempt(obsId, () =>
            withKeyedLock(`obs:${sessionId}`, () => forgetObservation(sessionId, obsId)),
          );
        }
      }

      if (
        sessionId &&
        (!data.observationIds || data.observationIds.length === 0) &&
        !data.memoryId
      ) {
        const through = await withKeyedLock(`obs:${sessionId}`, async () => {
          const previous = await kv.get<{ forgottenAtMs: number }>(KV.captureSessionForgotten, sessionId);
          const forgottenAtMs = Math.max(Date.now(), (previous?.forgottenAtMs ?? 0) + 1);
          await kv.set(KV.captureSessionForgotten, sessionId, {
            sessionId, forgottenAtMs, forgottenAt: new Date(forgottenAtMs).toISOString(),
          });
          for (const entry of await drainDeletedTurnPages(kv, sessionId)) {
            await cleanup(entry.obsId, () => Promise.reject(entry.error));
          }
          const observations = await kv.list<ObservationRef & { id: string }>(
            KV.observations(sessionId),
          );
          for (const obs of observations) {
            await attempt(obs.id, () => forgetObservation(sessionId, obs.id, obs));
          }
          await attempt(sessionId, async () => {
            const session = await kv.get<Session>(KV.sessions, sessionId);
            if (!session) return false;
            // The session goes last, because a retry finds the rest through it.
            await kv.delete(KV.summaryRepairs, sessionId);
            await kv.delete(KV.graphCoverage, sessionId);
            await kv.delete(KV.sessions, sessionId);
            await removeSessionFromProjectIndex(
              kv,
              session.project,
              sessionId,
            ).catch(() => {});
            deletedSession = true;
            return true;
          });
          try {
            const summary = await kv.get(KV.summaries, sessionId);
            if (summary) {
              await kv.delete(KV.summaries, sessionId);
              deletedSummary = true;
              deleted++;
            }
          } catch (err) {
            recordFailure(`summary:${sessionId}`, err);
          }
          return forgottenAtMs;
        });
        await cleanup(sessionId, () => cancelForgottenCaptures(kv, sessionId, through));
      }

      // The records are gone by now, so a failure here must not hide what was deleted.
      const target = sessionId ?? data.memoryId ?? "";
      if (deletedObservationIds.length > 0) {
        await cleanup(target, async () => {
          await deleteFacetsForTargets(kv, deletedObservationIds, {
            targetTypes: ["memory", "observation"],
          });
        });
      }

      if (deleted > 0 || indexCleaned) await cleanup(target, flushIndexSave);

      if (deleted > 0 || failures.length > 0) {
        await cleanup(target, async () => {
          await recordAudit(
            kv,
            "forget",
            "mem::forget",
            [...deletedMemoryIds, ...deletedObservationIds],
            {
              sessionId,
              deleted,
              memoriesDeleted: deletedMemoryIds.length,
              observationsDeleted: deletedObservationIds.length,
              sessionDeleted: deletedSession,
              summaryDeleted: deletedSummary,
              notFound: notFound.length,
              failed: failures.length,
              failures: failures.length > 0 ? failures : undefined,
              cleanupFailed: cleanupFailures.length,
              cleanupFailures: cleanupFailures.length > 0 ? cleanupFailures : undefined,
              reason: "user-initiated forget",
            },
          );
        }, "audit_failed");
      }

      logger.info("Memory forgotten", {
        deleted,
        notFound: notFound.length,
        failed: failures.length,
      });
      return {
        success: failures.length === 0,
        deleted,
        notFound,
        failed: failures.length,
        failures: failures.length > 0 ? failures : undefined,
        cleanupFailed: cleanupFailures.length,
        cleanupFailures: cleanupFailures.length > 0 ? cleanupFailures : undefined,
      };
    },
  );
}
