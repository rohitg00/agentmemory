import { TriggerAction, type IIIClient } from "iii-sdk";
import {
  captureEventScope, isCaptureKey, markCaptureEventDeleted, withCaptureEventRecordLock, type CompletedEvent,
} from "../capture/event-record.js";
import type { CaptureSessionForget, CodexGraphObservationResult, CodexSourceExclusion, CompressedObservation, Memory, Session, SessionSummary } from "../types.js";
import { clearCodexGraphTransferMetadata } from "./codex-graph-transfer.js";
import {
  canonicalCodexObservationId,
  CODEX_SOURCE_EXCLUSION_LOCK,
  codexHistoryCaptureKey,
  firstCodexHistoryPrompt,
  hasCodexSummarySourceRevision,
  makeCodexSourceExclusion,
  type SessionWithCodexBinding,
} from "./codex-lifecycle-import.js";
import { KV, generateId, jaccardSimilarity } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { removeSessionFromProjectIndex } from "../state/session-index.js";
import { hasStoredObservationKey, unindexObservationSession } from "../state/obs-index.js";
import { memoryToObservation, observationEmbedText, sharesMemoryScope, writeSuccessor } from "../state/memory-utils.js";
import { deleteAccessLog } from "./access-tracker.js";
import { deleteFacetsForTargets } from "./facets.js";
import { recordAudit } from "./audit.js";
import { getSearchIndex, getVectorIndex, isMemoryIndexReady, scheduleIndexSave, vectorIndexAddGuarded, vectorIndexRemove, flushIndexSave } from "./search.js";
import { getAgentId, isAgentScopeIsolated } from "../config.js";
import { logger } from "../logger.js";
import { TTL_TOO_LARGE, ttlExpiry } from "../mcp/remember-arguments.js";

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
      if (data.sourceObservationIds && !Array.isArray(data.sourceObservationIds)) {
        return { success: false, error: "sourceObservationIds must be an array" };
      }
      if (typeof data.ttlDays === "number" && data.ttlDays > 0 && ttlExpiry(data.ttlDays) === null) {
        return { success: false, error: TTL_TOO_LARGE };
      }
      const validTypes = new Set([
        "pattern",
        "preference",
        "architecture",
        "bug",
        "workflow",
        "fact",
      ]);
      const memType = validTypes.has(data.type || "")
        ? (data.type as Memory["type"])
        : "fact";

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
          ? data.agentId.trim().slice(0, 128)
          : (!isAgentScopeIsolated() && typeof data.callerAgentId === "string" && data.callerAgentId.trim()
              ? data.callerAgentId.trim().slice(0, 128)
              : undefined) ?? getAgentId();

      const { memory, supersededId, nearMatch } = await withKeyedLock("mem:remember", async () => {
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

        if (supersededMemory) {
          await writeSuccessor(kv, memory, supersededMemory, now);
          // The superseded version stays in KV (the viewer's version
          // chain reads it there) but leaves both search indexes:
          // recall returning an outdated fact as if current is worse
          // than returning nothing.
          try {
            getSearchIndex().remove(supersededMemory.id);
          } catch {}
          vectorIndexRemove(supersededMemory.id);
        } else {
          await kv.set(KV.memories, memory.id, memory);
        }

        try {
          getSearchIndex().add(memoryToObservation(memory), "memory");
          scheduleIndexSave();
        } catch (err) {
          logger.warn("Failed to index saved memory into BM25", {
            memId: memory.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return { memory, supersededId, nearMatch };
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
            supersededMemoryId: supersededId,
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
      type ObservationRef = Partial<Pick<CompressedObservation, "id" | "sessionId" | "project" | "imageData" | "imageRef" | "captureKey" | "codexSource" | "title">>;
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
      const cleanup = async (id: string, steps: () => Promise<void>) => {
        try {
          await steps();
        } catch (err) {
          logger.warn("Forget cleanup failed", {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
          cleanupFailures.push({ id, error: "cleanup_failed" });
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
        options: { known?: ObservationRef; retainSourceExclusion?: boolean } = {},
      ): Promise<boolean> => {
        const obs =
          options.known ??
          (await kv.get<ObservationRef>(KV.observations(sessionId), obsId));
        let session = !obs || obs.codexSource ? await kv.get<SessionWithCodexBinding>(KV.sessions, sessionId) : null;
        const pending = session?.codexHistoryPreviewPending;
        const deletesPreviewOwner = pending?.observationId === obsId;
        if (!obs && !deletesPreviewOwner) return false;
        if (obs && deletesPreviewOwner && obs.captureKey !== pending.captureKey) {
          throw new Error("Codex preview source capture key changed");
        }
        if (options.retainSourceExclusion && obs?.codexSource && session?.semanticGraphCompletionVersion === 1) {
          const key = obs.captureKey;
          if (!isCaptureKey(key) || obs.id !== obsId || obs.sessionId !== sessionId || session.id !== sessionId ||
              obs.project !== session.project || key !== codexHistoryCaptureKey({ sessionId, codexSource: obs.codexSource })) {
            throw new Error("Cannot retain a Codex source exclusion with a mismatched observation owner");
          }
          const receipt = await kv.get<CompletedEvent>(captureEventScope(key), key);
          if (receipt && (receipt.key !== key || receipt.sessionId !== sessionId ||
              receipt.project !== session.project || receipt.observationId !== obsId)) {
            throw new Error("Capture receipt belongs to another observation");
          }
          const marker = makeCodexSourceExclusion(session, obsId, obs.codexSource.key);
          const existing = await kv.get<CodexSourceExclusion[]>(KV.codexSourceExclusions, sessionId) ?? [];
          const prior = existing.find(row => row.observationId === obsId);
          if (prior && (prior.id !== marker.id || prior.sessionId !== marker.sessionId || prior.project !== marker.project ||
              prior.match.sourceKey !== marker.match.sourceKey)) {
            throw new Error("Conflicting Codex source exclusion");
          }
          if (await hasStoredObservationKey(kv, new Set([obsId]), sessionId)) {
            throw new Error("Codex source exclusion conflicts with a stored observation in another session");
          }
          // Reserve the source before changing the row or its derived data. Export refuses an overlap until the forget is retried.
          if (!prior) await kv.set(KV.codexSourceExclusions, sessionId, [...existing, marker]);
        }
        if (obs?.codexSource?.kind === "user" &&
            session?.semanticGraphCompletionVersion === 1 && (session.firstPrompt || session.summary)) {
          const rows = await collectAll<CompressedObservation>(kv, KV.observations(sessionId));
          if (firstCodexHistoryPrompt(rows)?.id === obsId) {
            const { firstPrompt: _prompt, summary: _preview, ...header } = session;
            await kv.set(KV.sessions, sessionId, header);
            session = header;
          }
        }
        if (obs) {
          const summary = session?.semanticGraphCompletionVersion === 1 || obs.title
            ? await kv.get<SessionSummary>(KV.summaries, sessionId) : null;
          if (summary && (session?.semanticGraphCompletionVersion === 1 || hasCodexSummarySourceRevision(summary))) {
            await kv.delete(KV.summaries, sessionId);
            deletedSummary = true;
          }
          await markCaptureEventDeleted(kv, { ...obs, id: obsId, sessionId });
          if (obs.codexSource && session?.semanticGraphCompletionVersion === 1) {
            const results = await kv.get<CodexGraphObservationResult[]>(KV.codexGraphResults, sessionId);
            const remaining = results?.filter(result => result.id !== obsId) ?? [];
            const removedLastResult = remaining.length === 0 && Boolean(results?.length);
            if (removedLastResult || session.semanticGraphThroughObservationId === obsId) {
              session = clearCodexGraphTransferMetadata(session);
              await kv.set(KV.sessions, sessionId, session);
            }
            if (removedLastResult) await kv.delete(KV.codexGraphResults, sessionId);
            else if (results && remaining.length < results.length) {
              await kv.set(KV.codexGraphResults, sessionId, remaining);
            }
          }
          await kv.delete(KV.observations(sessionId), obsId);
        }
        if (deletesPreviewOwner) {
          // The receipt distinguishes a completed delete from a source that was never imported.
          const receipt = await kv.get<CompletedEvent>(captureEventScope(pending.captureKey), pending.captureKey);
          if (receipt?.state !== "deleted" || receipt.removedByReplace || receipt.key !== pending.captureKey ||
              receipt.sessionId !== sessionId || receipt.observationId !== obsId || receipt.project !== session?.project) {
            if (!obs) return false;
            throw new Error("Codex preview source deletion receipt is missing or mismatched");
          }
          if (obs && await kv.get(KV.observations(sessionId), obsId)) {
            throw new Error("Codex preview source is still present after deletion");
          }
        }
        getSearchIndex().remove(obsId);
        vectorIndexRemove(obsId);
        indexCleaned = true;
        await unindexObservationSession(kv, obsId).catch(() => {});
        if (obs) await cleanup(obsId, async () => {
          if (obs.imageData) await decrementImageRef(kv, sdk, obs.imageData);
          if (obs.imageRef && obs.imageRef !== obs.imageData) {
            await decrementImageRef(kv, sdk, obs.imageRef);
          }
        });
        if (deletesPreviewOwner && session) {
          const { codexHistoryPreviewPending: _pending, ...header } = session;
          await kv.set(KV.sessions, sessionId, header);
        }
        deletedObservationIds.push(obsId);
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
            if (mem.imageRef) await decrementImageRef(kv, sdk, mem.imageRef);
          });
          return true;
        });
      }

      if (
        data.sessionId &&
        data.observationIds &&
        data.observationIds.length > 0
      ) {
        const sessionId = data.sessionId;
        for (const obsId of data.observationIds) {
          const retainSourceExclusion = canonicalCodexObservationId.test(obsId);
          const remove = () => withKeyedLock(`obs:${sessionId}`, async () => {
            if (!retainSourceExclusion) return forgetObservation(sessionId, obsId);
            const known = await kv.get<ObservationRef>(KV.observations(sessionId), obsId) ?? undefined;
            const forget = () => forgetObservation(sessionId, obsId, { known, retainSourceExclusion });
            return known?.codexSource && isCaptureKey(known.captureKey)
              ? withCaptureEventRecordLock(known.captureKey, forget) : forget();
          });
          await attempt(obsId, () => retainSourceExclusion
            ? withKeyedLock(CODEX_SOURCE_EXCLUSION_LOCK, remove) : remove());
        }
      }

      if (
        data.sessionId &&
        (!data.observationIds || data.observationIds.length === 0) &&
        !data.memoryId
      ) {
        const sessionId = data.sessionId;
        await withKeyedLock(`obs:${sessionId}`, async () => {
          const session = await kv.get<Session>(KV.sessions, sessionId);
          const previous = await kv.get<CaptureSessionForget>(KV.captureSessionForgets, sessionId);
          const epoch = previous?.pending ? previous.epoch : session ? generateId("forget") : undefined;
          const exclusion = previous?.codexExclusion ? { codexExclusion: previous.codexExclusion } : {};
          if (epoch && !previous?.pending) {
            try {
              await kv.set<CaptureSessionForget>(KV.captureSessionForgets, sessionId, { epoch, ...exclusion, pending: true });
            } catch (err) {
              recordFailure(sessionId, err);
              return;
            }
          }
          const failureCount = failures.length;
          const observations = await kv.list<ObservationRef & { id: string }>(
            KV.observations(sessionId),
          );
          for (const obs of observations) {
            await attempt(obs.id, () => forgetObservation(sessionId, obs.id, { known: obs }));
          }
          if (failures.length !== failureCount) return;
          try {
            const summary = await kv.get(KV.summaries, sessionId);
            if (summary) {
              await kv.delete(KV.summaries, sessionId);
              deletedSummary = true;
              deleted++;
            }
          } catch (err) {
            recordFailure(`summary:${sessionId}`, err);
            return;
          }
          try {
            if (session?.semanticGraphCompletionVersion === 1 || !session) {
              await kv.delete(KV.codexGraphResults, sessionId);
            }
            if (session) {
              await kv.delete(KV.summaryRepairs, sessionId);
              await removeSessionFromProjectIndex(kv, session.project, sessionId).catch(() => {});
              await kv.delete(KV.sessions, sessionId);
              deletedSession = true;
              deleted++;
            } else if (!epoch) {
              notFound.push(sessionId);
            }
            if (epoch) await kv.set<CaptureSessionForget>(KV.captureSessionForgets, sessionId, { epoch, ...exclusion });
          } catch (err) {
            recordFailure(sessionId, err);
          }
        });
      }

      if (deletedObservationIds.length > 0) {
        await deleteFacetsForTargets(kv, deletedObservationIds, {
          targetTypes: ["memory", "observation"],
        });
      }

      if (deleted > 0 || indexCleaned) await flushIndexSave();

      if (deleted > 0 || failures.length > 0) {
        await recordAudit(
          kv,
          "forget",
          "mem::forget",
          [...deletedMemoryIds, ...deletedObservationIds],
          {
            sessionId: data.sessionId,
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
