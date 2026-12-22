import { KV } from "./schema.js";
import { StateKV } from "./kv.js";

const OBS_INDEX_SHARDS = 64;

function shardFor(obsId: string): number {
  let hash = 5381;
  for (let i = 0; i < obsId.length; i++) {
    hash = ((hash << 5) + hash + obsId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % OBS_INDEX_SHARDS;
}

export async function indexObservationSession(
  kv: StateKV,
  obsId: string,
  sessionId: string,
): Promise<void> {
  await kv.set(KV.obsSessionIndex(shardFor(obsId)), obsId, sessionId);
}

export async function unindexObservationSession(
  kv: StateKV,
  obsId: string,
): Promise<void> {
  await kv.delete(KV.obsSessionIndex(shardFor(obsId)), obsId);
}

const LOCATE_CHUNK = 16;

/**
 * The session of each observation that exists. Capture keeps an observation even
 * when its index entry could not be written, so what the index does not know is
 * looked up in the sessions themselves. Throws when a session cannot be read.
 */
export async function locateObservations(kv: StateKV, ids: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const id of ids) {
    const sessionId = await lookupObservationSession(kv, id);
    if (sessionId) found.set(id, sessionId);
  }
  // Only observations have this prefix, so an unknown memory ID costs no scan.
  const missing = new Set(ids.filter((id) => !found.has(id) && id.startsWith("obs_")));
  if (missing.size === 0) return found;
  const sessions = await kv.list<{ id: string }>(KV.sessions);
  for (let start = 0; start < sessions.length && missing.size > 0; start += LOCATE_CHUNK) {
    await Promise.all(sessions.slice(start, start + LOCATE_CHUNK).map(async ({ id: sessionId }) => {
      for (const id of await kv.listKeys(KV.observations(sessionId))) {
        if (missing.delete(id)) found.set(id, sessionId);
      }
    }));
  }
  return found;
}

export async function lookupObservationSession(
  kv: StateKV,
  obsId: string,
): Promise<string | null> {
  return kv
    .get<string>(KV.obsSessionIndex(shardFor(obsId)), obsId)
    .catch(() => null);
}
