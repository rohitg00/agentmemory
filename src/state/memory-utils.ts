import { createHash } from "node:crypto";
import { stableStringify } from "../capture/event-id.js";
import type { CodexRestoredMemoryState, CompressedObservation, Lesson, Memory } from "../types.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import { withReentrantKeyedLock } from "./keyed-mutex.js";

const MAX_DATE_MS = 8.64e15;

// A missing body alone cannot distinguish a resumable import from an interrupted forget.
// Replace the receipt before deleting. Never retain the body in the deletion marker.
export type StoredRestoration = CodexRestoredMemoryState | {
  state: "deleting"; id: string; expiredAt?: string; nonLatestCreatedAt?: string; targetDigest?: string;
};
export type MemoryExpiry = { expiredAt: string } | { nonLatestCreatedAt: string };

export function deleteMemoryUnderLock(
  kv: StateKV,
  scope: string,
  id: string,
  cleanupRestored?: () => Promise<void>,
  expiry?: MemoryExpiry,
): Promise<Pick<Memory, "id" | "imageRef"> | null> {
  return withReentrantKeyedLock("mem:remember", async () => {
    const current = await kv.get<Memory>(scope, id);
    const receipt = scope === KV.memories ? await kv.get<StoredRestoration>(KV.restoredMemoryStates, id) : null;
    if (expiry) {
      // Never take over an explicit forget or another kind of unfinished cleanup.
      if (receipt?.state === "deleting") {
        if ("expiredAt" in expiry ? receipt.expiredAt !== expiry.expiredAt :
            receipt.nonLatestCreatedAt !== expiry.nonLatestCreatedAt) return null;
      } else if (!current) return null;
      if (current && receipt?.targetDigest &&
          createHash("sha256").update(stableStringify(current)).digest("hex") !== receipt.targetDigest) return null;
      if (current && ("expiredAt" in expiry ? current.forgetAfter !== expiry.expiredAt :
          current.isLatest !== false || current.createdAt !== expiry.nonLatestCreatedAt)) return null;
    }
    if (!receipt) {
      if (current) await kv.delete(scope, id);
      return current;
    }
    // A maintenance pass must not release a pending forget without its cleanup.
    if (!current && !cleanupRestored) return null;
    if (current && receipt.state === "restored") {
      try {
        await kv.set(KV.restoredMemoryStates, id, {
          state: "deleting", id, ...(expiry && { ...expiry, targetDigest: receipt.targetDigest }),
        });
      } catch (err) {
        const stored = await kv.get<StoredRestoration>(KV.restoredMemoryStates, id);
        if (stored?.state !== "deleting" || stored.id !== id) throw err;
      }
    }
    if (current) {
      try {
        await kv.delete(scope, id);
      } catch (err) {
        if (await kv.get(scope, id)) throw err;
      }
    }
    if (current || receipt.state === "deleting") await cleanupRestored?.();
    try {
      await kv.delete(KV.restoredMemoryStates, id);
    } catch (err) {
      if (await kv.get(KV.restoredMemoryStates, id)) {
        // Maintenance retries a transient release failure immediately.
        if (cleanupRestored && !expiry) throw err;
        await kv.delete(KV.restoredMemoryStates, id);
      }
    }
    // Only a recorded deletion authorizes cleanup and accounting without a body.
    return current ?? (receipt.state === "deleting" ? { id } : null);
  });
}

export function supersededAt(previous: string | undefined, now: string): string {
  const prior = previous ? Date.parse(previous) : Number.NaN;
  const current = Date.parse(now);
  if (Number.isNaN(prior) || current > prior) return now;
  return new Date(Math.min(prior + 1, MAX_DATE_MS)).toISOString();
}

export async function writeSuccessor(
  kv: StateKV,
  successor: Memory,
  previous: Memory,
  now: string,
): Promise<void> {
  await kv.set(KV.memories, successor.id, successor);
  try {
    await kv.set(KV.memories, previous.id, {
      ...previous,
      isLatest: false,
      updatedAt: supersededAt(previous.updatedAt, now),
    });
  } catch (error) {
    const restored = await kv.set(KV.memories, previous.id, previous).then(
      () => true,
      () => false,
    );
    if (restored) await kv.delete(KV.memories, successor.id).catch(() => {});
    throw error;
  }
}

export function supersededButLatest(memories: Memory[]): Array<{ id: string; successorId: string }> {
  const successors = new Map<string, Memory[]>();
  for (const memory of memories) {
    for (const id of Array.isArray(memory.supersedes) ? memory.supersedes : []) {
      const list = successors.get(id);
      if (list) list.push(memory);
      else successors.set(id, [memory]);
    }
  }
  const newestCurrent = (id: string, seen: Set<string>): string | undefined => {
    for (const next of successors.get(id) ?? []) {
      if (seen.has(next.id)) continue;
      seen.add(next.id);
      const deeper = newestCurrent(next.id, seen);
      if (deeper) return deeper;
      if (next.isLatest !== false) return next.id;
    }
    return undefined;
  };
  const supersedesItself = (start: string): boolean => {
    const seen = new Set<string>();
    const queue = [start];
    while (queue.length > 0) {
      for (const next of successors.get(queue.pop()!) ?? []) {
        if (next.id === start) return true;
        if (seen.has(next.id)) continue;
        seen.add(next.id);
        queue.push(next.id);
      }
    }
    return false;
  };
  const pairs: Array<{ id: string; successorId: string }> = [];
  for (const memory of memories) {
    if (memory.isLatest === false || supersedesItself(memory.id)) continue;
    const successorId = newestCurrent(memory.id, new Set([memory.id]));
    if (successorId) pairs.push({ id: memory.id, successorId });
  }
  return pairs;
}

export function sharesMemoryScope(
  a: Pick<Memory, "project" | "agentId">,
  b: Pick<Memory, "project" | "agentId">,
): boolean {
  if ((a.agentId || undefined) !== (b.agentId || undefined)) return false;
  return !(a.project && b.project && a.project !== b.project);
}

// Wraps a Memory record in the CompressedObservation shape that
// SearchIndex / VectorIndex / enrichment paths consume. Memories share
// the same searchable fields as observations (title + content +
// ("memory" or memory.sessionIds[0]) is what enrich-side fallbacks key
// off of when looking up the source record in KV.memories.
export function memoryToObservation(memory: Memory): CompressedObservation {
  return {
    id: memory.id,
    sessionId: memory.sessionIds?.[0] ?? "memory",
    timestamp: memory.createdAt,
    type: "decision",
    memoryType: memory.type,
    title: memory.title,
    facts: [memory.content],
    narrative: memory.content,
    concepts: memory.concepts,
    files: memory.files,
    importance: memory.strength,
    // Carry the owning agent through so agent-scoped search filters see
    // memories, not just raw observations. Dropping it made every memory
    // invisible to any agentId-scoped query.
    ...(memory.agentId ? { agentId: memory.agentId } : {}),
  };
}

// Same adapter for lessons, kept beside memoryToObservation so a new
// CompressedObservation field has one obvious place to be threaded
// through both record kinds.
export function lessonToObservation(l: Lesson): CompressedObservation {
  return {
    id: l.id,
    sessionId: "lesson",
    timestamp: l.createdAt,
    type: "decision",
    title: l.content.slice(0, 120),
    facts: [l.content],
    narrative: l.context || "",
    concepts: l.tags,
    files: [],
    importance: l.confidence,
  };
}

export function observationEmbedText(
  record: Pick<CompressedObservation, "title" | "narrative" | "concepts">,
): string {
  return [record.title, ...(record.concepts || []), record.narrative || ""]
    .filter((part) => part && part.trim())
    .join(" ")
    .trim();
}
