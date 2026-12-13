import type { CompressedObservation } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { unindexObservationSession } from "../state/obs-index.js";
import { KV } from "../state/schema.js";
import {
  captureEventScope, isCaptureKey, markCaptureEventDeleted, withCaptureEventRecordLock, type CompletedEvent,
} from "../capture/event-record.js";
import { ownsBoundCapture, passiveHeaderAfterRemoval, type SessionWithCodexBinding } from "./codex-lifecycle-import.js";

import { withKeyedLock } from "../state/keyed-mutex.js";
import { getSearchIndex, vectorIndexRemove } from "./search.js";
import { logger } from "../logger.js";

// This cache belongs to a single uninterrupted session lock. Each shared key
// protects all its rows, so only unique keys can disappear during the batch.
export function captureSiblings(kv: StateKV, sessionId: string) {
  let shared: Set<string> | undefined;
  return async (key: string) => {
    if (!shared) {
      const rows = await kv.list<CompressedObservation>(KV.observations(sessionId));
      const seen = new Set<string>();
      shared = new Set();
      for (const row of rows) {
        if (!isCaptureKey(row.captureKey)) continue;
        if (seen.has(row.captureKey)) shared.add(row.captureKey);
        seen.add(row.captureKey);
      }
    }
    return shared.has(key);
  };
}

// Finish both removals before releasing the session. Observation IDs can also
// occur in another session, so each index must still belong to this session.
export async function removeExpiredIndexes(kv: StateKV, sessionId: string, id: string) {
  const index = getSearchIndex();
  if (!index.has(id) || index.sessionOf(id) === sessionId) {
    index.remove(id);
    vectorIndexRemove(id);
  }
  await unindexObservationSession(kv, id, sessionId).catch(() => {});
}

export async function expireObservations(
  kv: StateKV, sessionId: string, candidates: CompressedObservation[],
  eligible: (row: CompressedObservation, selected: CompressedObservation) => boolean,
  dryRun: boolean, afterRemoval: (row: CompressedObservation) => Promise<void>,
  limit = Infinity, retryForCap = false,
) {
  // Only confirmed protected rows can be replaced by a later candidate.
  // Missing, changed or unreadable rows must not increase the deletion budget.
  const accounted = new Set<string>();
  // Release the session between bounded batches and before image cleanup and audit.
  const batchSize = 64;
  for (let start = 0; limit > 0 && start < candidates.length; start += batchSize) {
    const removed = await withKeyedLock(`obs:${sessionId}`, async () => {
      const hasSibling = captureSiblings(kv, sessionId);
      const result: CompressedObservation[] = [];
      for (const selected of candidates.slice(start, start + batchSize)) {
        let attempted = false;
        try {
          const current = await kv.get<CompressedObservation>(KV.observations(sessionId), selected.id);
          if (current && current.id === selected.id && current.sessionId === sessionId &&
              !current.codexSource && eligible(current, selected)) {
            attempted = true;
            if (!await expireObservation(kv, sessionId, current, dryRun, hasSibling)) continue;
            if (!dryRun) await removeExpiredIndexes(kv, sessionId, current.id);
            result.push(current);
          }
        } catch (err) {
          logger.warn("Observation retention failed", {
            sessionId, id: selected.id, error: err instanceof Error ? err.message : String(err),
          });
          // Only a confirmed, unchanged survivor of the age pass counts
          // toward the project cap. The cap pass still consumes its slot
          // on failure so it cannot delete a higher-priority replacement.
          if (retryForCap && attempted) {
            const retained = await kv.get(KV.observations(sessionId), selected.id).catch(() => null);
            if (retained && JSON.stringify(retained) === JSON.stringify(selected)) continue;
          }
        }
        accounted.add(selected.id);
        if (--limit === 0) break;
      }
      return result;
    });
    // These rows are already gone. A failed audit must not abandon the
    // remaining images or audits, or begin another destructive batch.
    const errors: unknown[] = [];
    for (const row of removed) {
      try {
        await afterRemoval(row);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw errors[0];
  }
  return accounted;
}

// Caller holds obs:<sessionId> and has rechecked the retention rule on this row.
export async function expireObservation(
  kv: StateKV, sessionId: string, row: CompressedObservation, dryRun: boolean,
  hasSibling: ReturnType<typeof captureSiblings>,
): Promise<boolean> {
  const session = await kv.get<SessionWithCodexBinding>(KV.sessions, sessionId);
  if (session?.codexToolImportPending || session?.semanticGraphCompletionVersion === 1 || row.codexSource) return false;
  const scope = KV.observations(sessionId);
  if (!session?.codexNativeCapture) {
    if (dryRun) return true;
    await markCaptureEventDeleted(kv, row);
    try {
      await kv.delete(scope, row.id);
    } catch (error) {
      // A lost response after a committed deletion still requires cleanup.
      if (await kv.get(scope, row.id) !== null) throw error;
    }
    return true;
  }
  if (session.id !== sessionId || row.sessionId !== sessionId) return false;
  const key = row.captureKey;
  const remove = async () => {
    if (isCaptureKey(key)) {
      const receipt = await kv.get<CompletedEvent>(captureEventScope(key), key);
      if (receipt && !ownsBoundCapture(session, row, receipt)) return false;
      // As with individual forget, a reused key cannot be tombstoned for one sibling.
      if (await hasSibling(key)) return false;
    }
    const count = await kv.count(scope);
    if (count < 1) return false;
    if (dryRun) return true;
    const summary = await kv.get(KV.summaries, sessionId);
    const header = await passiveHeaderAfterRemoval(kv, session, row, count);
    try {
      if (summary) await kv.delete(KV.summaries, sessionId);
      await markCaptureEventDeleted(kv, { ...row, project: session.project });
      await kv.set(KV.sessions, sessionId, header);
      await kv.delete(scope, row.id);
    } catch (error) {
      // A lost acknowledgement after deletion still requires normal index cleanup.
      if (await kv.get(scope, row.id) === null) return true;
      // A receipt write can also commit before its acknowledgement is lost.
      // Only restore derived text if the retained row is still live.
      const deleted = isCaptureKey(key) &&
        (await kv.get<CompletedEvent>(captureEventScope(key), key))?.state === "deleted";
      await kv.set(KV.sessions, sessionId, { ...(deleted ? header : session), observationCount: count });
      if (summary && !deleted) await kv.set(KV.summaries, sessionId, summary);
      throw error;
    }
    return true;
  };
  return isCaptureKey(key) ? withCaptureEventRecordLock(key, remove) : remove();
}
