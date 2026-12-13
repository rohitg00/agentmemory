import { withKeyedLock, withReentrantKeyedLock } from "./keyed-mutex.js";
import { KV } from "./schema.js";
import { collectAll, type StateKV } from "./kv.js";
import type { CaptureSessionForget } from "../types.js";

const OBS_INDEX_SHARDS = 64;

function shardFor(obsId: string): number {
  let hash = 5381;
  for (let i = 0; i < obsId.length; i++) {
    hash = ((hash << 5) + hash + obsId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % OBS_INDEX_SHARDS;
}

// Under the source-exclusion lock, a pending forget still owns its rows even
// if writing their individual exclusion markers failed. Markers precede deletion.
export async function overlapsPendingCodexForget(
  kv: StateKV,
  rows: readonly { id: string }[],
): Promise<boolean> {
  if (!rows.length) return false;
  const ids = new Set(rows.map(row => row.id));
  for (const { pending, codexExclusion } of await collectAll<CaptureSessionForget>(kv, KV.captureSessionForgets)) {
    if (!pending || !codexExclusion) continue;
    const keys = await kv.listKeys(KV.observations(codexExclusion.sessionId));
    if (keys.some(id => ids.has(id))) return true;
  }
  return false;
}

export async function hasStoredObservationKey(
  kv: StateKV,
  ids: ReadonlySet<string>,
  exceptSessionId?: string,
): Promise<boolean> {
  const prefix = KV.observations("");
  const except = exceptSessionId === undefined ? undefined : KV.observations(exceptSessionId);
  const scopes = (await kv.listGroups()).filter(scope =>
    scope.startsWith(prefix) && scope !== except);
  // The location index is best effort; rows may have no index or no session header.
  for (let offset = 0; offset < scopes.length; offset += 20) {
    const keys = await Promise.all(scopes.slice(offset, offset + 20).map(scope => kv.listKeys(scope)));
    if (keys.some(rows => rows.some(id => ids.has(id)))) return true;
  }
  return false;
}

export function withObservationLocation<T>(id: string, fn: () => Promise<T>): Promise<T> {
  return withReentrantKeyedLock(`obs-location:${id}`, fn);
}

export async function indexObservationSession(
  kv: StateKV,
  obsId: string,
  sessionId: string,
): Promise<void> {
  await withObservationLocation(obsId, () =>
    kv.set(KV.obsSessionIndex(shardFor(obsId)), obsId, sessionId));
}

export async function unindexObservationSession(
  kv: StateKV,
  obsId: string,
  expectedSessionId?: string,
): Promise<void> {
  await withKeyedLock(`obs-location:${obsId}`, async () => {
    if (expectedSessionId !== undefined &&
        await lookupObservationSession(kv, obsId, { throwOnError: true }) !== expectedSessionId) return;
    await kv.delete(KV.obsSessionIndex(shardFor(obsId)), obsId);
  });
}

export async function lookupObservationSession(
  kv: StateKV,
  obsId: string,
  options?: { throwOnError?: boolean },
): Promise<string | null> {
  const read = kv.get<string>(KV.obsSessionIndex(shardFor(obsId)), obsId);
  return options?.throwOnError ? read : read.catch(() => null);
}
