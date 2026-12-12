import type { CompressedObservation } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import {
  captureEventScope, isCaptureKey, markCaptureEventDeleted, withCaptureEventRecordLock, type CompletedEvent,
} from "../capture/event-record.js";
import { ownsBoundCapture, passiveHeaderAfterRemoval, type SessionWithCodexBinding } from "./codex-lifecycle-import.js";

// Caller holds obs:<sessionId> and has rechecked the retention rule on this row.
export async function expireObservation(
  kv: StateKV, sessionId: string, row: CompressedObservation, dryRun = false,
): Promise<boolean> {
  const session = await kv.get<SessionWithCodexBinding>(KV.sessions, sessionId);
  if (session?.codexToolImportPending || session?.semanticGraphCompletionVersion === 1 || row.codexSource) return false;
  const scope = KV.observations(sessionId);
  if (!session?.codexNativeCapture) {
    if (dryRun) return true;
    await markCaptureEventDeleted(kv, row);
    await kv.delete(scope, row.id);
    return true;
  }
  if (session.id !== sessionId || row.sessionId !== sessionId) return false;
  const key = row.captureKey;
  const remove = async () => {
    if (isCaptureKey(key)) {
      const receipt = await kv.get<CompletedEvent>(captureEventScope(key), key);
      if (receipt && !ownsBoundCapture(session, row, receipt)) return false;
      // As with individual forget, a reused key cannot be tombstoned for one sibling.
      const rows = await kv.list<CompressedObservation>(scope);
      if (rows.some(other => other.id !== row.id && other.captureKey === key)) return false;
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
