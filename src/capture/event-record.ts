import { AsyncLocalStorage } from "node:async_hooks";
import { captureKey, legacyTurnPromptId } from "./event-id.js";
import { logger } from "../logger.js";
import { KV } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import type { CompressedObservation, HookPayload } from "../types.js";
import { withKeyedLock, withKeyedLocks } from "../state/keyed-mutex.js";

// Scope a historical write to its event inside the in-process exclusion guard.
// No serialized API flag can recreate the authorization after an interruption.
type CheckPreview = (preview: string) => boolean;
type MaskPositions = () => string | undefined;
type LegacyId = (maskedOnly?: boolean, original?: boolean, comparing?: string, capturedAt?: string) => string | undefined;
type ConfirmPrompt = (slot: string, actual: string) => { eventId: string; data?: HookPayload["data"] } | undefined;
type RecoveryOrigin = {
  project: string; sessionId: string; prior: string; key: string; mixedFinal?: string;
  target: NonNullable<HookPayload["captureOrigin"]>;
};
type RecoveryScope = {
  key?: string; check?: CheckPreview; positions?: MaskPositions;
  legacy?: LegacyId; origin?: RecoveryOrigin; confirm?: ConfirmPrompt;
};
const recovery = new AsyncLocalStorage<RecoveryScope>();
function proofFor(key: string) {
  const active = recovery.getStore();
  return active?.key === key || active?.origin?.key === key ? active : undefined;
}
export const guardedRecovery = {
  getStore: () => recovery.getStore()?.key,
  origin(key: string) {
    const active = recovery.getStore();
    return active?.key === key ? active.origin : undefined;
  },
  // Either address can own the queued v1 prompt. For that exact turn
  // only, lock and check the *other* session through retry and confirmation.
  otherOwner(key: string, acceptedAt?: string) {
    const origin = recovery.getStore()?.origin;
    if (!origin) return;
    const { project, sessionId, prior, target, mixedFinal } = origin;
    if (key !== prior && key !== mixedFinal && key !== target.prior && key !== target.contentKey) return;
    // A pending row can predate this guard. Carry its earlier cutoff through
    // confirmation, without persisting the other owner's proof on the row.
    if (acceptedAt && Date.parse(acceptedAt) < Date.parse(target.queuedAt)) target.queuedAt = acceptedAt;
    return key === prior ? target : { project, sessionId, prior, mixedFinal, contentKey: target.contentKey, queuedAt: target.queuedAt };
  },
  // Only the exact turn-wide inbox address may use the old owner's proof.
  keyForPrior(prior: string) {
    const active = recovery.getStore();
    if (active?.origin?.mixedFinal === prior) return prior;
    return active?.origin?.prior === prior ? active.origin.key : active?.key;
  },
  matchesPreview: (key: string, preview: string) => proofFor(key)?.check?.(preview) === true,
  maskPositions: (key: string) => proofFor(key)?.positions?.(),
  legacyId(key: string, maskedOnly = false, comparing?: string, capturedAt?: string) {
    const active = proofFor(key);
    // The exclusion-only discard path must never gain permission to
    // remove an ambiguous slot from a timestamp.
    return active?.legacy?.(maskedOnly, active.key !== key, comparing, active.confirm ? capturedAt : undefined);
  },
  verifiedPrompt(slot: string, actual: string) {
    return recovery.getStore()?.confirm?.(slot, actual);
  },
  async run<T>(key: string, work: () => Promise<T>, check?: CheckPreview, positions?: MaskPositions,
    legacy?: LegacyId, origin?: RecoveryOrigin, confirm?: ConfirmPrompt) {
    const scope: RecoveryScope = { key, check, positions, legacy, origin, confirm };
    try { return await recovery.run(scope, work); }
    finally {
      // Detached work must not retain the import or its authorization.
      scope.key = scope.check = scope.positions = scope.legacy = scope.origin = scope.confirm = undefined;
    }
  },
};

export const EVENT_SHARD_CHARS = 2;
export const EVENT_SHARDS = 16 ** EVENT_SHARD_CHARS;

export interface CompletedEvent {
  key: string;
  eventId: string;
  sessionId: string;
  project: string;
  observationId: string;
  acceptedAt: string;
  completedAt: string;
  attempts: number;
  state?: "deleted";
  deletedAt?: string;
  turnCleanupTracked?: true;
  legacyOnly?: true;
}

export function captureEventShard(key: string): string {
  return key.slice(4, 4 + EVENT_SHARD_CHARS);
}

export function captureEventScope(key: string): string {
  return KV.captureEvents(captureEventShard(key));
}

export function isCaptureKey(value: unknown): value is string {
  return typeof value === "string" && /^cap_[0-9a-f]{40}$/.test(value);
}

export async function clearTurnPages(
  kv: StateKV, sessionId: string, id: string, remove: (key: string) => boolean = () => true,
) {
  const scope = KV.turnText(sessionId, id);
  for (const page of await kv.listKeys(scope)) {
    if (remove(page)) await kv.delete(scope, page);
  }
}

async function writeCleanupMarker(kv: StateKV, sessionId: string, obsId: string, reindex: string[] = []) {
  await kv.set(KV.turnPageCleanup, KV.turnText(sessionId, obsId), {
    sessionId, obsId, failedAt: new Date().toISOString(), ...(reindex.length ? { reindex } : {}),
  });
}

export async function deferTurnPageCleanup(
  kv: StateKV, sessionId: string, obsId: string, publication?: { staged: string; previous?: string },
) {
  const key = KV.turnText(sessionId, obsId);
  const pending = await kv.get<CleanupEntry>(KV.turnPageCleanup, key).catch(() => null);
  if (pending && !publication) return;
  // After another lost reply only the staged and the previously live generations
  // can still win. Never turn a plain rollback into a request to reindex.
  const reindex = publication ? [publication.staged] : [];
  const previous = publication?.previous;
  if (previous && pending?.sessionId === sessionId && pending.obsId === obsId && pending.reindex?.includes(previous)) {
    reindex.push(previous);
  }
  await writeCleanupMarker(kv, sessionId, obsId, reindex).catch(() => {});
}

// A worker predating follow-ups reads only the turn-wide address. Keep
// that reader from resurrecting a forgotten prompt, without treating its
// siblings as deleted on workers that can distinguish their content.
export function turnSlotDeleted(event: CompletedEvent | null | undefined): boolean {
  return event?.state === "deleted" && !event.legacyOnly;
}

type DeletionTarget = {
  id: string; sessionId?: string; captureKey?: unknown; turnText?: unknown;
  codexTurn?: CompressedObservation["codexTurn"]; captureProject?: string;
};

async function protectLegacySlot(kv: StateKV, target: DeletionTarget, marker: CompletedEvent) {
  const { sessionId, key } = marker;
  if (!sessionId || target.id !== "obs_turn_" + key.slice(4)) return;
  const row = target.codexTurn ? target : await kv.get<CompressedObservation>(KV.observations(sessionId), target.id);
  const turn = row?.codexTurn;
  const project = row?.captureProject || marker.project;
  if (turn?.role !== "user" || !project || row?.captureKey !== key) return;
  const eventId = legacyTurnPromptId(project, sessionId, turn.turnId);
  const prior = captureKey(project, sessionId, eventId);
  if (prior === key) return;
  const scope = captureEventScope(prior);
  const existing = await kv.get<CompletedEvent>(scope, prior);
  if (turnSlotDeleted(existing)) return;
  const observationId = "obs_turn_" + prior.slice(4);
  // A live or queued legacy prompt owns this slot. Its own forget
  // operation writes the original, turn-wide deletion marker.
  if (await kv.get(KV.observations(sessionId), observationId)) return;
  for (const inbox of inboxScopes) {
    const queued = await kv.get<QueuedCapture>(inbox, prior);
    if (queued?.key !== prior || queued.sessionId !== sessionId || queued.observationId !== observationId) continue;
    // A legacy reader treats a receipt without an observation as already
    // handled. Reserve the slot even if the queued owner is later excluded
    // or pruned. A deletion here would cancel its own legitimate retry.
    const reservation: CompletedEvent = {
      key: prior, eventId, sessionId, project, observationId: "", legacyOnly: true,
      acceptedAt: queued.acceptedAt, completedAt: marker.deletedAt ?? marker.completedAt, attempts: 0,
    };
    await kv.set(scope, prior, reservation);
    return;
  }
  await kv.set(scope, prior, { ...marker, key: prior, project, eventId, observationId,
    legacyOnly: true, turnCleanupTracked: true });
}

export async function markCaptureEventDeleted(
  kv: StateKV,
  observation: DeletionTarget | null | undefined,
): Promise<void> {
  const key = observation?.captureKey;
  if (!observation) return;
  // After the row is gone even a whole-session forget cannot discover its pages.
  if (observation.turnText && observation.sessionId) {
    const pages = KV.turnText(observation.sessionId, observation.id);
    if (!await kv.get(KV.turnPageCleanup, pages)) await writeCleanupMarker(kv, observation.sessionId, observation.id);
  }
  if (!isCaptureKey(key)) return;
  const scope = captureEventScope(key);
  const existing = await kv.get<CompletedEvent>(scope, key);
  if (existing && turnSlotDeleted(existing)) {
    await protectLegacySlot(kv, observation, existing);
    return;
  }
  const now = new Date().toISOString();
  const marker: CompletedEvent = {
    key,
    eventId: existing?.eventId ?? "",
    sessionId: existing?.sessionId ?? observation.sessionId ?? "",
    project: existing?.project ?? "",
    observationId: existing?.observationId || observation.id,
    acceptedAt: existing?.acceptedAt ?? now,
    completedAt: existing?.completedAt ?? now,
    attempts: existing?.attempts ?? 0,
    state: "deleted",
    deletedAt: now,
    ...(observation.turnText && observation.sessionId ? { turnCleanupTracked: true } : {}),
  };
  await protectLegacySlot(kv, observation, marker);
  await kv.set(scope, key, marker);
}

type CleanupEntry = { sessionId: string; obsId: string; failedAt: string; reindex?: string[] };
type RepairIndex = (kv: StateKV, row: CompressedObservation) => Promise<void>;

export async function clearDeletedTurnPages(
  kv: StateKV, sessionId: string, id: string, manifest?: unknown, options?: { rethrow?: boolean },
) {
  if (!manifest && !id.startsWith("obs_turn_")) return;
  const key = KV.turnText(sessionId, id);
  try {
    await clearTurnPages(kv, sessionId, id);
    await kv.delete(KV.turnPageCleanup, key).catch(() => {});
  } catch (error) {
    await deferTurnPageCleanup(kv, sessionId, id);
    if (options?.rethrow) throw error;
    logger.warn("Could not clear retained pages after deletion", { sessionId, id });
  }
}

// The caller holds the observation lock. Re-read the marker after taking
// it so an old cleanup pass cannot clear a newer generation's recovery work.
export async function reconcileTurnPages(kv: StateKV, session: string, obsId: string, repair?: RepairIndex) {
  const key = KV.turnText(session, obsId);
  const pending = await kv.get<CleanupEntry>(KV.turnPageCleanup, key);
  if (!pending || pending.sessionId !== session || pending.obsId !== obsId) return;
  const live = await kv.get<CompressedObservation>(KV.observations(session), obsId);
  if (live !== null && (live.id !== obsId || live.sessionId !== session)) {
    throw new Error("Mismatched retained turn identity");
  }
  if (live?.turnText === undefined) {
    await clearTurnPages(kv, session, obsId);
  } else {
    const gen = live.turnText?.gen;
    if (gen !== undefined && pending.reindex?.includes(gen)) {
      if (!repair) return;
      await repair(kv, live);
    } else {
      // Index repair verifies the pages itself. Cleanup alone must also verify
      // the published copy before discarding any recovery generation.
      const { readTurnText } = await import("../functions/observation-source.js");
      if (!await readTurnText(kv, live)) throw new Error("Invalid turn text manifest");
    }
    await clearTurnPages(kv, session, obsId, page => gen === undefined
      ? /^[0-9a-f]{1,32}:\d+$/i.test(page)
      : !page.startsWith(gen + ":"));
  }
  await kv.delete(KV.turnPageCleanup, key);
}

// A caller filtering by session already holds its observation lock.
export async function drainDeletedTurnPages(kv: StateKV, sessionId?: string, repair?: RepairIndex) {
  const failures: Array<{ sessionId: string; obsId: string; error: unknown }> = [];
  for (const key of await kv.listKeys(KV.turnPageCleanup)) {
    const entry = await kv.get<CleanupEntry>(KV.turnPageCleanup, key);
    if (!entry || (sessionId !== undefined && entry.sessionId !== sessionId)) continue;
    const { sessionId: session, obsId } = entry;
    if (typeof session !== "string" || typeof obsId !== "string" || KV.turnText(session, obsId) !== key) continue;
    const drain = () => reconcileTurnPages(kv, session, obsId, repair);
    try {
      if (sessionId !== undefined) await drain();
      else await withKeyedLock(`obs:${session}`, drain);
    } catch (error) {
      failures.push({ sessionId: session, obsId, error });
    }
  }
  return failures;
}

export const inboxScopes = [KV.captureInbox, KV.captureCodexInbox, KV.captureRecoveryInbox] as const;
type QueuedCapture = Pick<CompletedEvent, "project" | "eventId" | "attempts"> & {
  payload?: Pick<HookPayload, "captureOrigin">;
  key: string; sessionId: string; observationId: string; acceptedAt: string; eventSource: "client" | "server";
};
export type ForgetFence = { sessionId: string; forgottenAtMs: number; forgottenAt: string };

export async function wasForgotten(kv: StateKV, sessionId: string, acceptedAt: string) {
  const fence = await kv.get<ForgetFence>(KV.captureSessionForgotten, sessionId);
  return !!fence && Date.parse(acceptedAt) <= fence.forgottenAtMs;
}

export function legacyPromptKey(payload: HookPayload) {
  if (payload.codexTurn?.role !== "user") return;
  const { project, sessionId, codexTurn } = payload;
  return captureKey(project, sessionId, legacyTurnPromptId(project, sessionId, codexTurn.turnId));
}

// The original address and canonical key survive inbox restarts. Do not
// recompute the identity from a scrubbed body. '/' cannot occur in client IDs.
export function originReceipt(origin: Pick<HookPayload, "project" | "sessionId">, key: string) {
  return captureKey(origin.project, origin.sessionId, "replay/" + key);
}

// Older workers skip recovery records, but retain a Forget fence only
// for the session named in the header. Keep a body-free header for the
// source until the canonical record is settled. A v1 Forget can remove
// either header. Reusing a key cannot authorize a different transfer.
export const originPinKey = (key: string) => "origin:" + key;
export const isOriginPin = (key: string) => key.startsWith("origin:") && isCaptureKey(key.slice(7));

export async function hasOriginPin(kv: StateKV, origin: HookPayload["captureOrigin"], key: string) {
  if (!origin?.pin) return true;
  const pin = await kv.get<{ nonce: string; sessionId: string }>(KV.captureRecoveryInbox, originPinKey(key));
  return pin?.nonce === origin.pin && pin.sessionId === origin.sessionId;
}

export async function removeQueuedCapture(kv: StateKV, scope: string, rec: QueuedCapture) {
  // Never retire the origin before the payload. Prune reclaims a header
  // left by an interrupted write, deletion, or downgrade.
  await kv.delete(scope, rec.key);
  if (rec.payload?.captureOrigin?.pin) await kv.delete(KV.captureRecoveryInbox, originPinKey(rec.key));
}

export async function originDeleted(kv: StateKV, origin: HookPayload["captureOrigin"], key: string) {
  if (!origin) return false;
  // A cancellation receipt is keyed by the canonical prompt, even when
  // the observation came from a turn-wide row.
  const receipt = originReceipt(origin, origin.contentKey ?? key);
  return (!await hasOriginPin(kv, origin, key) || await wasForgotten(kv, origin.sessionId, origin.queuedAt) ||
    (!!origin.contentKey && (await kv.get<CompletedEvent>(captureEventScope(origin.contentKey), origin.contentKey))?.state === "deleted") ||
    turnSlotDeleted(await kv.get<CompletedEvent>(captureEventScope(receipt), receipt)) ||
    (!!origin.mixedFinal && turnSlotDeleted(await kv.get<CompletedEvent>(captureEventScope(origin.mixedFinal), origin.mixedFinal))) ||
    turnSlotDeleted(await kv.get<CompletedEvent>(captureEventScope(origin.prior), origin.prior)));
}

export function matchesCapture(
  row: CompressedObservation | null, sessionId: string, observationId: string, key: string,
) {
  return row?.id === observationId && row.sessionId === sessionId && row.captureKey === key;
}

// The capture lock must be taken first. Never enter this path under an observation lock.
export async function cancelCapture(kv: StateKV, rec: QueuedCapture, remove: () => Promise<void>, originOnly = false) {
  const origin = originOnly ? rec.payload?.captureOrigin : undefined;
  const locks = [`obs:${rec.sessionId}`];
  if (origin) locks.push(`obs:${origin.sessionId}`);
  await withKeyedLocks(locks, async () => {
    const live = await kv.get<CompressedObservation>(KV.observations(rec.sessionId), rec.observationId);
    // The row can commit before its completion receipt or inbox cleanup.
    // Forgetting the origin must not revoke a completed handoff.
    if (origin && !matchesCapture(live, rec.sessionId, rec.observationId, rec.key)) {
      // A v1 retry may have no timestamp or a fast clock. Mark just the
      // cancelled prompt at the original address, leaving siblings and
      // the canonical session's receipt alone.
      await markCaptureEventDeleted(kv, {
        id: "", sessionId: origin.sessionId, captureKey: originReceipt(origin, rec.key),
      });
    } else if (origin && rec.eventSource === "client") {
      // A crash between the observation and its receipt must not turn
      // a retry into a fresh admission with a new durability window.
      const scope = captureEventScope(rec.key);
      if (!await kv.get(scope, rec.key) && !await wasForgotten(kv, rec.sessionId, rec.acceptedAt)) {
        const { key, eventId, sessionId, project, observationId, acceptedAt, attempts } = rec;
        await kv.set(scope, key, { key, eventId, sessionId, project, observationId,
          acceptedAt, attempts, completedAt: new Date().toISOString() } satisfies CompletedEvent);
      }
    } else if (!originOnly && rec.eventSource === "client") {
      await markCaptureEventDeleted(kv, { id: rec.observationId, sessionId: rec.sessionId, captureKey: rec.key });
    }
    await remove();
    if (!live) {
      await clearDeletedTurnPages(kv, rec.sessionId, rec.observationId);
    }
  });
}

export async function cancelForgottenCaptures(kv: StateKV, sessionId: string, through: number) {
  const matches = (row: QueuedCapture | null) => {
    const origin = row?.payload?.captureOrigin;
    return (row?.sessionId === sessionId && Date.parse(row.acceptedAt) <= through) ||
      (origin?.sessionId === sessionId && Date.parse(origin.queuedAt) <= through);
  };
  for (const scope of inboxScopes) {
    for (const key of await kv.listKeys(scope)) {
      if (isOriginPin(key) || !matches(await kv.get<QueuedCapture>(scope, key))) continue;
      await withKeyedLock(`capture:${key}`, async () => {
        const rec = await kv.get<QueuedCapture>(scope, key);
        if (rec?.key === key && matches(rec)) {
          await cancelCapture(kv, rec, () => removeQueuedCapture(kv, scope, rec), rec.sessionId !== sessionId);
        }
      });
    }
  }
}
