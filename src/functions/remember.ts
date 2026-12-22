import { TriggerAction, type IIIClient } from "iii-sdk";
import { markCaptureEventDeleted } from "../capture/event-record.js";
import { createHash } from "node:crypto";
import { stableStringify } from "../capture/event-id.js";
import { assertObservationBucket, deferForgetScan, detachForgottenSources, pendingGraphCleanup } from "./graph.js";
import { requestSummaryRefresh } from "./summary-state.js";
import type { Memory, Session, PendingForget } from "../types.js";
import { KV, generateId, jaccardSimilarity } from "../state/schema.js";
import { StateKV, collectAll } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { removeSessionFromProjectIndex } from "../state/session-index.js";
import { readObservationSession, unindexObservationSession, withObservationIds } from "../state/obs-index.js";
import { memoryToObservation, observationEmbedText, sharesMemoryScope, writeSuccessor } from "../state/memory-utils.js";
import { deleteAccessLog } from "./access-tracker.js";
import { deleteFacetsForTargets } from "./facets.js";
import { recordAudit } from "./audit.js";
import { forgetInSession } from "./session-title.js";
import { getSearchIndex, getVectorIndex, getIndexPersistenceStatus, isMemoryIndexReady, scheduleIndexSave, vectorIndexAddGuarded, vectorIndexRemove, flushIndexSave } from "./search.js";
import { getAgentId, isAgentScopeIsolated } from "../config.js";
import { logger } from "../logger.js";
import { forgetSelectionError, MEMORY_TYPES, TTL_TOO_LARGE, ttlExpiry } from "../mcp/remember-arguments.js";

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
          getSearchIndex().add(memoryToObservation(memory), "memory", memory.project);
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
      const error = forgetSelectionError(data);
      if (error) return { success: false, deleted: 0, failed: 1, error };
      type ObservationRef = { id?: string; imageData?: string; imageRef?: string; captureKey?: string };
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
        known?: ObservationRef,
      ): Promise<boolean> => {
        const obs =
          known ??
          (await kv.get<ObservationRef>(KV.observations(sessionId), obsId));
        if (!obs) return false;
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
        deletedObservationIds.push(obsId);
        getSearchIndex().remove(obsId);
        vectorIndexRemove(obsId, sessionId);
        indexCleaned = true;
        await unindexObservationSession(kv, obsId).catch(() => {});
        await cleanup(obsId, async () => {
          if (obs.imageData) await decrementImageRef(kv, sdk, obs.imageData);
          if (obs.imageRef && obs.imageRef !== obs.imageData) {
            await decrementImageRef(kv, sdk, obs.imageRef);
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
        const ids = [...new Set(data.observationIds)];
        try {
          await withKeyedLock(`obs:${sessionId}`, async () => {
            const finalize = () => finishSelectiveForget(kv, sessionId, undefined, () => {
              deletedSummary = true;
            });
            await finalize();
            const found = await withObservationIds(ids, () => prepareSelectiveForget(kv, sessionId, ids, notFound));
            for (const id of found) await attempt(id, () => forgetObservation(sessionId, id));
            await finalize();
          });
        } catch (error) {
          if (pendingGraphCleanup.has(sessionId)) scheduleForgetRecovery(kv);
          recordFailure(sessionId, error);
        }
      }

      if (
        data.sessionId &&
        (!data.observationIds || data.observationIds.length === 0) &&
        !data.memoryId
      ) {
        const sessionId = data.sessionId;
        await withKeyedLock(`obs:${sessionId}`, async () => {
          const observations = await kv.list<ObservationRef & { id: string }>(
            KV.observations(sessionId),
          );
          for (const obs of observations) {
            await attempt(obs.id, () => forgetObservation(sessionId, obs.id, obs));
          }
          await attempt(sessionId, async () => {
            const session = await kv.get<Session>(KV.sessions, sessionId);
            if (!session) return false;
            await kv.delete(KV.sessions, sessionId);
            await kv.delete(KV.summaryRepairs, sessionId);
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

export function observationVersion(row: unknown) {
  // Import annotates provenance and may reorder keys without changing content.
  const { origin: _origin, ...content } = row as Record<string, unknown>;
  return createHash("sha256").update(stableStringify(content)).digest("hex");
}

// Lock order: observation buckets, then intent creation, then graph:persist.
// Snapshot publication can exclude new intents without blocking graph resets.
export function withForgetBarrier<T>(run: () => Promise<T>): Promise<T> {
  return withKeyedLock("forget:prepare", run);
}

// Graph IDs are global. Refuse ambiguous deletes before touching either session.
async function prepareSelectiveForget(kv: StateKV, sessionId: string, ids: string[], notFound: string[]) {
  return withForgetBarrier(() => withKeyedLock("graph:persist", async () => {
    const versions: Record<string, string> = Object.create(null);
    const found: string[] = [];
    for (const id of ids) {
      const row = await kv.get<{ id: string; sessionId: string }>(KV.observations(sessionId), id);
      if (!row) { notFound.push(id); continue; }
      if (row.id !== id || (row.sessionId !== undefined && row.sessionId !== sessionId)) throw Error("Observation owner mismatch");
      await assertObservationBucket(kv, id, sessionId);
      versions[id] = observationVersion(row);
      found.push(id);
    }
    if (!found.length) return found;
    const others = (await collectAll<{id: string}>(kv, KV.sessions)).filter(s => s.id !== sessionId);
    for (let i = 0; i < others.length; i += 16) {
      await Promise.all(others.slice(i, i + 16).map(async other => {
        for (const id of found) {
          if (await kv.get(KV.observations(other.id), id)) throw Error("Ambiguous observation ID");
        }
      }));
    }
    await storeIntent(kv, { sessionId, ids: found, versions });
    pendingGraphCleanup.add(sessionId);
    return found;
  }));
}

// restore:ownership permits one replacement at a time. Read the durable
// journal before deleting anything, then mirror successful mutations for
// this worker until graph publication. Other requests still read durable state.
const replacements = new WeakMap<StateKV, Map<string, PendingForget>>();

export async function beginReplacementJournal(kv: StateKV) {
  return withKeyedLock("graph:persist", async () => {
    const intents = new Map<string, PendingForget>();
    const sessions = new Set(pendingGraphCleanup);
    for (const row of await collectAll<PendingForget>(kv, KV.pendingForget)) sessions.add(row.sessionId);
    for (const sessionId of sessions) {
      const intent = await kv.get<PendingForget>(KV.pendingForget, sessionId);
      if (intent) intents.set(sessionId, intent);
    }
    replacements.set(kv, intents);
    // Preflight left only identical restores. Under the observation lock,
    // trackGraphRestore checks each version before the acknowledged write.
    const complete = async (sessionId: string, written: readonly { id: string }[]) => {
      const intent = intents.get(sessionId);
      if (!intent) return;
      const ids = new Set(written.map(row => row.id));
      if (intent.ids.some(id => !ids.has(id))) throw Error("Incomplete pending forget restore");
      await clearForgetIntent(kv, sessionId);
    };
    return { intents, complete, close: () => replacements.delete(kv) };
  });
}

async function storeIntent(kv: StateKV, intent: PendingForget) {
  await kv.set(KV.pendingForget, intent.sessionId, intent);
  replacements.get(kv)?.set(intent.sessionId, intent);
}

// Check every bucket before preflight can narrow any pending intent. The
// archive planner has already normalized owners and budgeted source fields.
export async function validatePendingDuplicates(
  kv: StateKV, buckets: ReadonlyMap<string, readonly { id: string }[]>,
) {
  for (const [sessionId, rows] of buckets) {
    if (rows.length < 2) continue;
    const seen = new Map<string, { id: string } | string>();
    let pending: Set<string> | undefined;
    for (const row of rows) {
      const first = seen.get(row.id);
      if (!first) {
        seen.set(row.id, row);
        continue;
      }
      pending ??= new Set((await kv.get<PendingForget>(KV.pendingForget, sessionId))?.ids);
      if (!pending.size) break;
      if (!pending.has(row.id)) continue;
      const version = typeof first === "string" ? first : observationVersion(first);
      if (version !== observationVersion(row)) throw Error("Conflicting pending observation versions");
      seen.set(row.id, version);
    }
  }
}

export async function finishSelectiveForget(
  kv: StateKV, sessionId: string, restoring?: { id: string }[],
  onSummaryDeleted?: () => void,
) {
  const intent = await kv.get<PendingForget>(KV.pendingForget, sessionId);
  if (!intent) return false;
  let summaryDeleted = false;
  // Keep identical restores quarantined until their writes actually succeed.
  const deferred = new Set<string>();
  let versions = intent.versions;
  if (restoring && versions) {
    const pending = new Set(intent.ids);
    for (const row of restoring) {
      if (!pending.has(row.id) || !Object.hasOwn(versions, row.id)) continue;
      const version = observationVersion(row);
      if (versions[row.id] !== version) {
        // Legacy rows can omit the bucket owner. Both restore paths add it.
        // Upgrade the deferred digest only if every other field still matches.
        const { sessionId: owner, ...legacy } = row as { id: string; sessionId?: string };
        if (owner !== sessionId || intent.sessionId !== sessionId || versions[row.id] !== observationVersion(legacy)) continue;
        if (versions === intent.versions) versions = { ...versions };
        versions[row.id] = version;
      }
      deferred.add(row.id);
    }
  }
  const kept = await collectAll<{ id: string; sessionId?: string }>(kv, KV.observations(sessionId));
  const live = new Map(kept.map(row => [row.id, row]));
  const removed = new Set(intent.ids.filter(id => {
    if (deferred.has(id)) return false;
    const row = live.get(id);
    if (!row) return true;
    if (!versions || !Object.hasOwn(versions, id) || versions[id] === observationVersion(row)) return false;
    // A crash after deferral can leave the original unnormalized row in place.
    if (row.sessionId === undefined && intent.sessionId === sessionId &&
        versions[id] === observationVersion({ ...row, sessionId })) return false;
    // Older intents fingerprinted raw JSON, including origin and insertion order.
    return versions[id] !== createHash("sha256").update(JSON.stringify(row)).digest("hex");
  }));
  const session = await kv.get<Session>(KV.sessions, sessionId);
  if (session && session.observationCount !== kept.length) {
    await kv.set(KV.sessions, sessionId, { ...session, observationCount: kept.length });
  }
  if (removed.size) {
    // A crash or a lost delete acknowledgement and failed readback can skip
    // foreground cleanup. Only remove entries owned by this absent observation.
    const index = getSearchIndex();
    const vectors = getVectorIndex();
    for (const id of removed) {
      if (live.has(id)) continue;
      if (index.layerOf(id) === "observation" && index.sessionOf(id) === sessionId) {
        index.remove(id);
      }
    }
    await detachForgottenSources(kv, removed, sessionId);
    if (!kept.length) {
      if (await kv.get(KV.summaries, sessionId)) {
        await kv.delete(KV.summaries, sessionId);
        summaryDeleted = true;
        // A later repair or journal failure must not erase this audit fact.
        onSummaryDeleted?.();
      }
      await kv.delete(KV.summaryRepairs, sessionId);
    } else if (session && await kv.get(KV.summaries, sessionId)) {
      await requestSummaryRefresh(kv, sessionId);
    }
    // Retry a missing or failed reverse-index cleanup last so its failure
    // cannot strand graph evidence or a stale summary.
    for (const id of removed) {
      if (live.has(id)) continue;
      const owner = await readObservationSession(kv, id);
      if (owner && owner !== sessionId) continue;
      // Boot replays vector storage before rebuilding keyword search. The
      // absence of a keyword entry is not evidence that a vector is gone.
      if (index.layerOf(id) === undefined && !(await kv.get(KV.memories, id))) {
        // An empty slot can still have a receipt. Avoid tombstoning a journal
        // add whose owner has not been loaded yet.
        if (vectors && !vectors.has(id)) vectors.captureVectors?.remove(id, sessionId);
        else vectorIndexRemove(id, sessionId);
      }
      if (owner === sessionId) await unindexObservationSession(kv, id);
    }
    // save() records failures instead of throwing. Retain the durable intent
    // if checkpointing or a disabled-provider tombstone still needs a retry.
    await flushIndexSave();
    const status = getIndexPersistenceStatus();
    if (status?.vector?.lastError || status?.pendingLogError) {
      throw new Error("Selective forget vector cleanup pending");
    }
  }
  if (deferred.size) {
    await storeIntent(kv, { ...intent, versions, ids: intent.ids.filter(id => deferred.has(id)) });
    return summaryDeleted;
  }
  await clearForgetIntent(kv, sessionId);
  return summaryDeleted;
}

async function clearForgetIntent(kv: StateKV, sessionId: string) {
  await kv.delete(KV.pendingForget, sessionId);
  replacements.get(kv)?.delete(sessionId);
  pendingGraphCleanup.delete(sessionId);
}

const scheduledForgetRecovery = new WeakSet<StateKV>();
function scheduleForgetRecovery(kv: StateKV, delay = 1000) {
  if (scheduledForgetRecovery.has(kv)) return;
  scheduledForgetRecovery.add(kv);
  const timer = setTimeout(() => {
    scheduledForgetRecovery.delete(kv);
    void resumeSelectiveForget(kv, Math.min(delay * 2, 60000));
  }, delay);
  timer.unref();
}

export async function resumeSelectiveForget(kv: StateKV, delay = 1000) {
  let intents: PendingForget[];
  try {
    intents = await collectAll<PendingForget>(kv, KV.pendingForget);
  } catch (error) {
    deferForgetScan();
    scheduleForgetRecovery(kv, delay);
    logger.warn("Selective forget scan deferred", { error: String(error) });
    return;
  }
  for (const item of intents) pendingGraphCleanup.add(item.sessionId);
  for (const { sessionId } of intents) {
    try {
      await withKeyedLock(`obs:${sessionId}`, () => finishSelectiveForget(kv, sessionId));
    } catch (error) {
      scheduleForgetRecovery(kv, delay);
      // Keep the intent for retry without preventing unrelated sessions from starting.
      logger.warn("Selective forget recovery pending", { sessionId, error: String(error) });
    }
  }
}
