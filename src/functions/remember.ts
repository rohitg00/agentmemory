import { isDeepStrictEqual } from "node:util";
import { TriggerAction, type IIIClient } from "iii-sdk";
import {
  captureEventScope, hasExplicitlyDeletedCapture, isCaptureKey, markCaptureEventDeleted,
  withCaptureEventRecordLock, withCaptureEventRecordLocks, type CompletedEvent,
} from "../capture/event-record.js";
import type { CaptureSessionForget, CodexGraphObservationResult, CodexSourceExclusion, CompressedObservation, Memory, Session, SessionSummary } from "../types.js";
import { clearCodexGraphTransferMetadata } from "./codex-graph-transfer.js";
import {
  canonicalCodexObservationId,
  CODEX_SOURCE_EXCLUSION_LOCK,
  CODEX_TOOL_IMPORT_PENDING,
  codexHistoryCaptureKey,
  codexHistoryReservations,
  firstCodexHistoryPrompt,
  passiveHeaderAfterRemoval,
  hasCodexSummarySourceRevision,
  makeCodexSessionExclusion,
  makeCodexSourceExclusion,
  ownsBoundCapture,
  type SessionWithCodexBinding,
} from "./codex-lifecycle-import.js";
import { KV, generateId, jaccardSimilarity } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { removeSessionFromProjectIndex } from "../state/session-index.js";
import { hasStoredObservationKey, unindexObservationSession } from "../state/obs-index.js";
import { deleteMemoryUnderLock, memoryToObservation, observationEmbedText, sharesMemoryScope, writeSuccessor } from "../state/memory-utils.js";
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
      type ObservationRef = Partial<Pick<CompressedObservation,
        "id" | "sessionId" | "imageData" | "imageRef" | "captureKey" | "codexSource" | "title" |
        "timestamp" | "origin" | "source" | "captureImportedAt">> & { project?: string };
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
      const cleanup = async (id: string, steps: () => Promise<void>, required = false) => {
        try {
          await steps();
        } catch (err) {
          logger.warn("Forget cleanup failed", {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
          cleanupFailures.push({ id, error: "cleanup_failed" });
          if (required) throw err;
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

      const prepareSourceExclusions = async (
        session: Session, rows: readonly ObservationRef[],
        whole?: { forgottenAt: string; siblings: Set<string> },
      ) => {
        if (!rows.length) return;
        const existing = await kv.get<CodexSourceExclusion[]>(KV.codexSourceExclusions, session.id) ?? [];
        const markers = new Map(existing.map(row => [row.observationId, row]));
        const ids = new Set<string>();
        const ordinary = (obs: ObservationRef) => obs.codexSource === undefined &&
          session.semanticGraphCompletionVersion !== 1 && !!obs.id && !canonicalCodexObservationId.test(obs.id);
        const byId = whole && rows.length > 1 ? new Map(rows.map(row => [row.id, row])) : undefined;
        const missingReceiptOwners = new Map<string, string>();
        for (const obs of rows) {
          const key = obs.captureKey;
          if (!obs.id || obs.sessionId !== session.id || (obs.project !== undefined && obs.project !== session.project) ||
              (key !== undefined && !isCaptureKey(key))) {
            throw new Error("Cannot retain a Codex source exclusion with a mismatched observation owner");
          }
          const receipt = key ? await kv.get<CompletedEvent>(captureEventScope(key), key) : null;
          if (receipt && !ownsBoundCapture(session, obs, receipt)) {
            // A client may reuse a key after expiry. Only a whole-session delete
            // can include the exact receipt owner and its older ordinary rows.
            const owner = byId?.get(receipt.observationId);
            if (!ordinary(obs) || !owner || !ordinary(owner) || owner.captureKey !== key ||
                !ownsBoundCapture(session, owner, receipt)) {
              throw new Error("Capture receipt belongs to another observation");
            }
          }
          if (ordinary(obs)) {
            if (whole && key) {
              // If every receipt expired, reserve one row to write the deletion marker.
              const owner = receipt?.observationId ?? missingReceiptOwners.get(key);
              if (!owner) missingReceiptOwners.set(key, obs.id);
              else if (owner !== obs.id) whole.siblings.add(obs.id);
            }
            continue;
          }
          if (!obs.codexSource || !key || obs.project !== session.project ||
              key !== codexHistoryCaptureKey({ sessionId: session.id, codexSource: obs.codexSource })) {
            throw new Error("Cannot retain a Codex source exclusion with a mismatched observation owner");
          }
          const marker = makeCodexSourceExclusion(session, obs.id, obs.codexSource.key, whole?.forgottenAt);
          const prior = markers.get(obs.id);
          if (prior && (prior.id !== marker.id || prior.sessionId !== session.id || prior.project !== session.project ||
              prior.match.sourceKey !== marker.match.sourceKey)) {
            throw new Error("Conflicting Codex source exclusion");
          }
          if (!prior) markers.set(obs.id, marker);
          ids.add(obs.id);
        }
        if (ids.size && await hasStoredObservationKey(kv, ids, session.id)) {
          throw new Error("Codex source exclusion conflicts with a stored observation in another session");
        }
        return markers.size > existing.length ? [...markers.values()] : undefined;
      };

      const hasCompletedExclusion = async (session: SessionWithCodexBinding, obsId: string) => {
        const marker = (await kv.get<CodexSourceExclusion[]>(KV.codexSourceExclusions, session.id) ?? [])
          .find(item => item.observationId === obsId);
        if (!marker || !isDeepStrictEqual(marker,
            makeCodexSourceExclusion(session, obsId, marker.match.sourceKey, marker.forgottenAt))) return false;
        const key = codexHistoryCaptureKey({ sessionId: session.id, codexSource: { key: marker.match.sourceKey } })!;
        const receipt = await kv.get<CompletedEvent>(captureEventScope(key), key);
        if (receipt?.state !== "deleted" || receipt.removedByReplace ||
            !ownsBoundCapture(session, { sessionId: session.id, id: obsId, captureKey: key }, receipt)) return false;

        return !await kv.get(KV.observations(session.id), obsId);
      };

      const reconcileHistory = async (session: SessionWithCodexBinding, obsId: string) => {
        const rows = await collectAll<CompressedObservation>(kv, KV.observations(session.id));
        const pending = { ...session.codexHistoryImportPending };
        delete pending[obsId];
        const results = await kv.get<CodexGraphObservationResult[]>(KV.codexGraphResults, session.id) ?? [];
        const originals = rows.map(({ captureKey: _key, ...row }) => row);
        // A lost write acknowledgement can leave a complete set behind. A missing
        // or changed survivor must still block export until an exact retry.
        const complete = rows.every(row => row.sessionId === session.id && row.captureKey === codexHistoryCaptureKey(row)) &&
          isDeepStrictEqual(pending, codexHistoryReservations(originals, results)) &&
          !await hasExplicitlyDeletedCapture(kv, rows);
        if (complete) {
          const { codexHistoryImportPending: _reservation, ...header } = session;
          await kv.set(KV.sessions, session.id, { ...header, observationCount: rows.length });
        } else {
          await kv.update(KV.sessions, session.id, [{ type: "set", path: "codexHistoryImportPending", value: pending }]);
        }
      };

      const forgetObservation = async (
        sessionId: string,
        obsId: string,
        options: { known?: ObservationRef; retainSourceExclusion?: boolean; passive?: Session; sharedReceipt?: boolean } = {},
      ): Promise<boolean> => {
        const obs =
          options.known ??
          (await kv.get<ObservationRef>(KV.observations(sessionId), obsId));
        let session = !obs || obs.codexSource ? await kv.get<SessionWithCodexBinding>(KV.sessions, sessionId) : null;
        const pending = session?.codexHistoryPreviewPending;
        const deletesPreviewOwner = pending?.observationId === obsId;
        const deletesReservation = options.retainSourceExclusion && session?.semanticGraphCompletionVersion === 1 &&
          session.codexHistoryImportPending && Object.hasOwn(session.codexHistoryImportPending, obsId);
        if (!obs && !deletesPreviewOwner && !deletesReservation) return false;
        if (obs && deletesPreviewOwner && obs.captureKey !== pending.captureKey) {
          throw new Error("Codex preview source capture key changed");
        }
        if (options.retainSourceExclusion && obs?.codexSource && session?.semanticGraphCompletionVersion === 1) {
          if (obs.id !== obsId || session.id !== sessionId) throw new Error("Mismatched Codex observation address");
          const sources = await prepareSourceExclusions(session, [obs]);
          if (sources) await kv.set(KV.codexSourceExclusions, sessionId, sources);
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
          let nextHeader: Session | undefined;
          if (options.passive) {
            const count = await kv.count(KV.observations(sessionId));
            if (count < 1) throw new Error("Cannot count the stored Codex tool observation");
            nextHeader = await passiveHeaderAfterRemoval(kv, options.passive, obs, count);
          }
          const summary = session?.semanticGraphCompletionVersion === 1 || obs.title
            ? await kv.get<SessionSummary>(KV.summaries, sessionId) : null;
          if (summary && (options.passive || session?.semanticGraphCompletionVersion === 1 || hasCodexSummarySourceRevision(summary))) {
            await kv.delete(KV.summaries, sessionId);
            deletedSummary = true;
          }
          if (!options.sharedReceipt) {
            await markCaptureEventDeleted(kv, { ...obs, id: obsId, sessionId, project: obs.project ?? options.passive?.project });
          }
          // Reserve the smaller set before deletion so skip cannot refill an unkeyed slot.
          if (nextHeader) await kv.set(KV.sessions, sessionId, nextHeader);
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
        // An import reservation can precede the first write. It does not
        // authorize clearing another session's locations on a missing-row retry.
        if (deletesReservation && session && !await hasCompletedExclusion(session, obsId)) {
          if (!obs) return false;
          throw new Error("Incomplete Codex source exclusion");
        }
        const owner = deletesReservation && getSearchIndex().sessionOf(obsId);
        if (!deletesReservation || !owner || owner === sessionId) {
          getSearchIndex().remove(obsId);
          vectorIndexRemove(obsId);
          indexCleaned = true;
        }
        await unindexObservationSession(kv, obsId, deletesReservation ? sessionId : undefined).catch(() => {});
        if (obs) await cleanup(obsId, async () => {
          if (obs.imageData) await decrementImageRef(kv, sdk, obs.imageData);
          if (obs.imageRef && obs.imageRef !== obs.imageData) {
            await decrementImageRef(kv, sdk, obs.imageRef);
          }
        });
        if (deletesPreviewOwner && session) {
          const { codexHistoryPreviewPending: _pending, ...header } = session;
          await kv.set(KV.sessions, sessionId, header);
          session = header;
        }
        if (deletesReservation && session) await reconcileHistory(session, obsId);
        deletedObservationIds.push(obsId);
        return true;
      };

      if (data.memoryId) {
        const memoryId = data.memoryId;
        await attempt(memoryId, async () => {
          const cleanMemory = async (required: boolean, imageRef?: string) => {
            getSearchIndex().remove(memoryId);
            vectorIndexRemove(memoryId);
            indexCleaned = true;
            await cleanup(memoryId, async () => {
              await deleteAccessLog(kv, memoryId, { required });
              await deleteFacetsForTargets(kv, [memoryId], { required });
              if (imageRef) await decrementImageRef(kv, sdk, imageRef);
            }, required);
          };
          // Restored records have no images. Finish their cleanup before releasing the deletion marker.
          let cleaned = false;
          const mem = await deleteMemoryUnderLock(kv, KV.memories, memoryId, async () => {
            await cleanMemory(true);
            cleaned = true;
          });
          if (!mem) {
            await deleteFacetsForTargets(kv, [memoryId]);
            return false;
          }
          deletedMemoryIds.push(memoryId);
          if (!cleaned) await cleanMemory(false, mem.imageRef);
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
            const known = await kv.get<ObservationRef>(KV.observations(sessionId), obsId) ?? undefined;
            const local = known?.origin?.channel === "tool" || known?.origin?.channel === "user" ||
              known?.origin?.channel === "agent";
            const header = !retainSourceExclusion && (local || isCaptureKey(known?.captureKey))
              ? await kv.get<SessionWithCodexBinding>(KV.sessions, sessionId) : null;
            const bound = header?.codexNativeCapture && header.semanticGraphCompletionVersion !== 1 ? header : undefined;
            const passive = local ? bound : undefined;
            const forget = async () => {
              if (passive?.codexToolImportPending) throw new Error(CODEX_TOOL_IMPORT_PENDING);
              if (passive && known) {
                if (passive.id !== sessionId || known.id !== obsId || known.codexSource !== undefined) {
                  throw new Error("Mismatched Codex tool observation address");
                }
                await prepareSourceExclusions(passive, [known]);
              }
              if (bound && isCaptureKey(known?.captureKey)) {
                // Deleting one row would tombstone the key for its surviving siblings
                // and remove the owner needed to retry a whole-session forget.
                const rows = await kv.list<ObservationRef>(KV.observations(sessionId));
                if (rows.some(row => row.id !== obsId && row.captureKey === known.captureKey)) {
                  throw new Error("Cannot forget one observation sharing a capture key");
                }
              }
              return forgetObservation(sessionId, obsId, { known, retainSourceExclusion, passive });
            };
            return (known?.codexSource || bound) && isCaptureKey(known?.captureKey)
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
        const remove = (bound: boolean) => withKeyedLock(`obs:${sessionId}`, async () => {
          const session = await kv.get<SessionWithCodexBinding>(KV.sessions, sessionId);
          if (Boolean(session?.codexNativeCapture) !== bound) throw new Error("Codex binding changed; retry the forget");
          const previous = await kv.get<CaptureSessionForget>(KV.captureSessionForgets, sessionId);
          const observations = await kv.list<ObservationRef & { id: string }>(KV.observations(sessionId));
          const erase = async () => {
            const epoch = previous?.pending ? previous.epoch : session ? generateId("forget") : undefined;
            let codexExclusion = previous?.codexExclusion;
            let sources: CodexSourceExclusion[] | undefined;
            const siblings = new Set<string>();
            if (session?.codexNativeCapture) {
              if (session.id !== sessionId || (codexExclusion && codexExclusion.project !== session.project)) {
                throw new Error("Codex session owner changed");
              }
              codexExclusion ??= makeCodexSessionExclusion(session);
              sources = await prepareSourceExclusions(session, observations, { forgottenAt: codexExclusion.forgottenAt, siblings });
            }
            const exclusion = codexExclusion ? { codexExclusion } : {};
            if (epoch && (!previous?.pending || codexExclusion !== previous.codexExclusion)) {
              await kv.set<CaptureSessionForget>(KV.captureSessionForgets, sessionId, { epoch, ...exclusion, pending: true });
            }
            if (sources) await kv.set(KV.codexSourceExclusions, sessionId, sources);
            const failureCount = failures.length;
            // Keep the owner in place for a retry. Only that row writes the shared deletion receipt.
            if (siblings.size) {
              for (const obs of observations) {
                if (!siblings.has(obs.id)) continue;
                await attempt(obs.id, () => forgetObservation(sessionId, obs.id, { known: obs, sharedReceipt: true }));
              }
              if (failures.length !== failureCount) return;
            }
            for (const obs of observations) {
              if (siblings.has(obs.id)) continue;
              const known = session?.codexNativeCapture && obs.project === undefined ? { ...obs, project: session.project } : obs;
              await attempt(obs.id, () => forgetObservation(sessionId, obs.id, { known }));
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
          };
          if (!bound) return erase();
          // Keep every receipt stable from the first ownership check through the last deletion.
          return withCaptureEventRecordLocks(observations.map(row => row.captureKey).filter(isCaptureKey), erase);
        });
        try {
          const bound = Boolean((await kv.get<SessionWithCodexBinding>(KV.sessions, sessionId))?.codexNativeCapture);
          if (bound) await withKeyedLock(CODEX_SOURCE_EXCLUSION_LOCK, () => remove(true));
          else await remove(false);
        } catch (err) {
          recordFailure(sessionId, err);
        }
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
