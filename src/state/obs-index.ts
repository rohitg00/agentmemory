import { KV } from "./schema.js";
import { StateKV, collectAll } from "./kv.js";
import { withKeyedLocks } from "./keyed-mutex.js";
import type { PendingForget } from "../types.js";

const OBS_INDEX_SHARDS = 64;

// Visibility is transient, unlike access ownership. Readers share the
// unpinned state instance with import. Never persist an in-flight flag
// that would strand an observation after a crash or a superseding Mesh write.
const handoffs = new WeakMap<StateKV, Set<ReadonlySet<string>>>();

export async function withObservationHandoffs<T>(state: StateKV, ids: ReadonlySet<string>, run: () => Promise<T>) {
  const active = handoffs.get(state) ?? new Set<ReadonlySet<string>>();
  handoffs.set(state, active);
  active.add(ids);
  try {
    return await run();
  } finally {
    active.delete(ids);
    if (!active.size) handoffs.delete(state);
  }
}

export function stagingObservation(state: StateKV, id: string): boolean {
  const active = handoffs.get(state);
  if (active) for (const ids of active) if (ids.has(id)) return true;
  return false;
}

// Replacement stages observations before retiring the memories that still
// own their access keys. Read owners AFTER loading candidate observations,
// including when a failed publication has left both rows on disk.
export async function memoryAccessOwners(kv: StateKV): Promise<Set<string>> {
  if (typeof kv.listKeys === "function") return new Set(await kv.listKeys(KV.memories));
  return new Set((await collectAll<{ id: string }>(kv, KV.memories)).map(row => row.id));
}

function shardFor(obsId: string): number {
  let hash = 5381;
  for (let i = 0; i < obsId.length; i++) {
    hash = ((hash << 5) + hash + obsId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % OBS_INDEX_SHARDS;
}

// Take the session lock first. Bound lock count even for large replay batches.
// A concurrent forget must see the new owner or reserve the ID before its reuse.
export function withObservationIds<T>(ids: string[], run: () => Promise<T>): Promise<T> {
  return withKeyedLocks(ids.map(id => `obs-owner:${shardFor(id)}`), run);
}

export async function assertObservationIdsAvailable(kv: StateKV, sessionId: string, ids: string[]) {
  const requested = new Set(ids);
  for (const intent of await collectAll<PendingForget>(kv, KV.pendingForget)) {
    if (intent.ids.some(id => requested.has(id))) throw Error("Observation deletion still pending. Retry after cleanup.");
  }
  for (let i = 0; i < ids.length; i += 16) {
    await Promise.all(ids.slice(i, i + 16).map(async id => {
      const marker = await kv.get<{ sessionId?: string }>(KV.forgottenObservations, id);
      if (marker?.sessionId && marker.sessionId !== sessionId) throw Error("Observation owner mismatch");
      const owner = await readObservationSession(kv, id);
      if (owner && owner !== sessionId && await kv.get(KV.observations(owner), id)) throw Error("Observation owner mismatch");
    }));
  }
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

// Destructive operations must distinguish an unavailable index from a missing entry.
export function readObservationSession(kv: StateKV, obsId: string): Promise<string | null> {
  return kv.get<string>(KV.obsSessionIndex(shardFor(obsId)), obsId);
}

export async function lookupObservationSession(
  kv: StateKV,
  obsId: string,
): Promise<string | null> {
  return readObservationSession(kv, obsId).catch(() => null);
}
