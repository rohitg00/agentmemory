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
 * when its index entry or its session record could not be written, so what the
 * index does not know is looked up in every observation store. IDs in `unread` may
 * exist: a store that could hold them could not be read.
 */
export async function locateObservations(
  kv: StateKV,
  ids: string[],
): Promise<{ found: Map<string, string>; unread: Set<string> }> {
  const found = new Map<string, string>();
  const unread = new Set<string>();
  for (const id of ids) {
    try {
      const sessionId = await kv.get<string>(KV.obsSessionIndex(shardFor(id)), id);
      if (sessionId) found.set(id, sessionId);
    } catch {
      unread.add(id);
    }
  }
  // Only observations have this prefix, so an unknown memory ID costs no scan.
  const missing = new Set(ids.filter((id) => !found.has(id) && id.startsWith("obs_")));
  if (missing.size === 0) return { found, unread };
  try {
    const prefix = KV.observations("");
    const stores = (await kv.listGroups()).filter((scope) => scope.startsWith(prefix));
    for (let start = 0; start < stores.length && missing.size > 0; start += LOCATE_CHUNK) {
      await Promise.all(stores.slice(start, start + LOCATE_CHUNK).map(async (scope) => {
        for (const id of await kv.listKeys(scope)) {
          if (!missing.delete(id)) continue;
          found.set(id, scope.slice(prefix.length));
          unread.delete(id);
        }
      }));
    }
    // Every store was read, so these do not exist, whatever the index said.
    for (const id of missing) unread.delete(id);
  } catch {
    for (const id of missing) unread.add(id);
  }
  return { found, unread };
}

export async function lookupObservationSession(
  kv: StateKV,
  obsId: string,
  options?: { strict?: boolean },
): Promise<string | null> {
  const read = kv.get<string>(KV.obsSessionIndex(shardFor(obsId)), obsId);
  return options?.strict ? read : read.catch(() => null);
}
