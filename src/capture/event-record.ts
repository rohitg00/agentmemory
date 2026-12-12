import { KV } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { withKeyedLocks, withReentrantKeyedLock } from "../state/keyed-mutex.js";

export const EVENT_SHARD_CHARS = 2;
export const EVENT_SHARDS = 16 ** EVENT_SHARD_CHARS;

export interface CompletedEvent {
  key: string;
  eventId: string;
  sessionId: string;
  project: string;
  observationId: string;
  acceptedAt: string;
  observationTimeDigest?: string;
  completedAt: string;
  attempts: number;
  state?: "deleted";
  deletedAt?: string;
  removedByReplace?: true;
  sessionForgetEpoch?: string;
}

export function captureEventShard(key: string): string {
  return key.slice(4, 4 + EVENT_SHARD_CHARS);
}

export function captureEventScope(key: string): string {
  return KV.captureEvents(captureEventShard(key));
}

const receiptLock = (key: string) => `capture-record:${key}`;

// Acquire after any session lock. The capture queue uses a separate capture:<key> → session order.
export function withCaptureEventRecordLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  return withReentrantKeyedLock(receiptLock(key), operation);
}

export function withCaptureEventRecordLocks<T>(keys: string[], operation: () => Promise<T>): Promise<T> {
  return withKeyedLocks(keys.map(receiptLock), operation);
}

export function isCaptureKey(value: unknown): value is string {
  return typeof value === "string" && /^cap_[0-9a-f]{40}$/.test(value);
}

export async function hasExplicitlyDeletedCapture(
  kv: StateKV,
  rows: readonly { captureKey?: unknown }[],
): Promise<boolean> {
  const keys = rows.map(row => row.captureKey).filter(isCaptureKey);
  const batchSize = 20;
  for (let start = 0; start < keys.length; start += batchSize) {
    const events = await Promise.all(keys.slice(start, start + batchSize)
      .map(key => kv.get<CompletedEvent>(captureEventScope(key), key)));
    if (events.some(event => event?.state === "deleted" && event.removedByReplace !== true)) return true;
  }
  return false;
}

export async function markCaptureEventDeleted(
  kv: StateKV,
  observation: { id: string; sessionId?: string; project?: string; captureKey?: unknown } | null | undefined,
  removal?: "replace",
): Promise<void> {
  const key = observation?.captureKey;
  if (!observation || !isCaptureKey(key)) return;
  await withCaptureEventRecordLock(key, async () => {
    const scope = captureEventScope(key);
    const existing = await kv.get<CompletedEvent>(scope, key);
    if (existing?.state === "deleted" && (removal === "replace" || existing.removedByReplace !== true)) return;
    const now = new Date().toISOString();
    const marker: CompletedEvent = {
      key,
      eventId: existing?.eventId ?? "",
      sessionId: existing?.sessionId ?? observation.sessionId ?? "",
      project: existing?.project || observation.project || "",
      observationId: existing?.observationId || observation.id,
      acceptedAt: existing?.acceptedAt ?? now,
      ...(existing?.observationTimeDigest ? { observationTimeDigest: existing.observationTimeDigest } : {}),
      completedAt: existing?.completedAt ?? now,
      attempts: existing?.attempts ?? 0,
      state: "deleted",
      deletedAt: now,
      ...(removal === "replace" ? { removedByReplace: true, sessionForgetEpoch: existing?.sessionForgetEpoch } : {}),
    };
    await kv.set(scope, key, marker);
  });
}
