import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { IIIClient } from "iii-sdk";
import { z } from "zod";
import type { CompressedObservation, HookPayload, Session } from "../types.js";
import { KV, generateId } from "../state/schema.js";
import { SAFE_PAYLOAD_BYTES } from "../state/frame-guard.js";
import { STATE_SCOPE_SAVE_LIMIT_BYTES } from "../state/scope-size.js";
import type { StateKV } from "../state/kv.js";
import { isKeyedLockHeld, withKeyedLock, withKeyedLocks } from "../state/keyed-mutex.js";
import { codexTurnsEnabled, getEnvVar, getStateBackend } from "../config.js";
import { logger } from "../logger.js";
import { captureKey, codexHost, codexEvent, isValidEventId, legacyPromptEventId, legacyTurnSlot } from "../capture/event-id.js";
import {
  turnSlotDeleted, legacyPromptKey, originDeleted, originReceipt, matchesCapture,
  hasOriginPin, isOriginPin, originPinKey, removeQueuedCapture,
  guardedRecovery, cancelCapture, clearDeletedTurnPages, drainDeletedTurnPages, inboxScopes, isCaptureKey, wasForgotten, type ForgetFence,
  EVENT_SHARD_CHARS,
  EVENT_SHARDS,
  captureEventScope as eventScope,
  type CompletedEvent,
} from "../capture/event-record.js";
import {
  ambiguousPrompt, legacyOwner, legacyTurnAddress, originalTurnAddress, rememberTurnAddress,
  priorFinalAnswer, priorTurnPrompt, queuedPriorTurn, queuedPrivateMatcher, recordMaskReceipt, resolveMaskReceipt, uncertainLegacyMask,
} from "../capture/legacy-turn.js";
import { CaptureVectors } from "../capture/vector-receipts.js";
import { getEmbeddingProvider, getVectorIndex, repairRetainedIndex } from "./search.js";
import { readTurnText, TurnTextIntegrityError, TURN_TEXT_LIMIT } from "./observation-source.js";
import { restoreIndexEntries } from "./observe.js";
import { SESSION_OWNER_ERROR, captureSessionFingerprint, sessionOwnerConflict } from "./session-owner.js";
import { claimBackfillPrompt, isBackfillPrompt, prunePromptLedgers, sameSubmittedPrompt } from "../capture/prompt-ledger.js";
import { scrubCodexPrompt, scrubRecord } from "./privacy.js";
import { sourcePromptCut } from "./observation-source.js";
import { runtimeConfigPath } from "../cli/engine-launch.js";
import { captureDurableAfterMs, engineStateConfigPaths } from "../cli/engine-config.js";
import { capAgentId, safeSessionId, sanitizeUtf16Deep, sliceUtf16Safe } from "../utils/utf16.js";
import {
  drainSpool,
  endpointSpoolDir,
  isDeferredPrompt,
  reconcileSent,
  spoolDir,
  spoolHasRecords,
  spoolReadDirs,
  spoolPolicy,
  spoolSummary,
  type DrainResult,
  type Delivery,
  type SentMark,
  type SpoolRecord,
  type SpoolSummary,
} from "../capture/spool.js";

export type InboxState = "pending" | "retrying" | "dead";

export interface InboxRecord {
  recovery?: true;
  codexTurn?: true;
  sessionFingerprint?: string;
  payloadBytes?: number;
  capacityBlocked?: boolean;
  key: string;
  eventId: string;
  eventSource: "client" | "server";
  sessionId: string;
  project: string;
  hookType: string;
  observationId: string;
  status: InboxState;
  attempts: number;
  acceptedAt: string;
  updatedAt: string;
  nextAttemptAt?: string;
  deadAt?: string;
  lastError?: string;
  payload: HookPayload;
}

export type { CompletedEvent } from "../capture/event-record.js";
export { captureEventShard } from "../capture/event-record.js";
export { captureKey };

export type CaptureResult =
  | { status: "accepted"; state: "completed"; eventId: string; observationId: string; attempts: number }
  | { status: "accepted"; state: "retrying"; eventId: string; observationId: string; attempts: number; nextAttemptAt: string; error: string }
  | { status: "duplicate"; state: "completed" | InboxState; eventId: string; observationId?: string; deduplicated: true; deleted?: true }
  | { status: "rejected"; eventId: string; error: string; retryable: boolean; observationId?: string; code?: "session_conflict" | "ambiguous_prompt" | "prompt_identity" | "handoff_capacity" };

export interface CapturePolicy {
  maxAttempts: number;
  retryIntervalMs: number;
  dedupRetentionHours: number;
  inboxMax: number;
  inboxMaxBytes: number;
  deadMax: number;
  eventsMax: number;
}

export interface CaptureStatus {
  policy: CapturePolicy;
  durability?: SentMark;
  inbox: {
    pending: number;
    retrying: number;
    dead: number;
    oldestAcceptedAt: string | null;
    nextAttemptAt: string | null;
    lastError: string | null;
  } | null;
  sinceStart: {
    accepted: number;
    completed: number;
    duplicates: number;
    retried: number;
    recovered: number;
    deadLettered: number;
    rejected: number;
    pruned: number;
  };
  lastSweepAt: string | null;
  lastPruneAt: string | null;
  lastBootDrain: (DrainResult & { at: string }) | null;
  spool: SpoolSummary[];
}

const MAX_BACKOFF_MS = 15 * 60_000;
const ERROR_MAX_CHARS = 500;
// Allow for a second copy of session and project fields, plus the key, header
// and an escaped retry error. Blocked sessions can exceed the normal row limit.
const FILE_INBOX_BUDGET = STATE_SCOPE_SAVE_LIMIT_BYTES / 2;
const INBOX_HEADER_RESERVE = 4096;
const spoolTimestamp = z.iso.datetime({ offset: true });

export function isSpoolTimestamp(value: unknown): value is string {
  return typeof value === "string" && spoolTimestamp.safeParse(value).success && Number.isFinite(Date.parse(value));
}

function positiveInt(key: string, fallback: number): number {
  const raw = getEnvVar(key);
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
  const n = parseInt(raw.trim(), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function capturePolicy(backend: StateKV["backend"] = "file"): CapturePolicy {
  const bytes = positiveInt("AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES", 256 * 1024 * 1024);
  return {
    maxAttempts: positiveInt("AGENTMEMORY_CAPTURE_MAX_ATTEMPTS", 5),
    retryIntervalMs: positiveInt("AGENTMEMORY_CAPTURE_RETRY_INTERVAL_MS", 10_000),
    dedupRetentionHours: positiveInt("AGENTMEMORY_CAPTURE_DEDUP_HOURS", 168),
    inboxMax: positiveInt("AGENTMEMORY_CAPTURE_INBOX_MAX", 10_000),
    inboxMaxBytes: backend === "redis" ? bytes : Math.min(bytes, FILE_INBOX_BUDGET - INBOX_HEADER_RESERVE),
    deadMax: positiveInt("AGENTMEMORY_CAPTURE_DEAD_MAX", 1000),
    eventsMax: positiveInt("AGENTMEMORY_CAPTURE_EVENTS_MAX", 100_000),
  };
}

const MIN_ID_TIME = Date.UTC(2020, 0, 1);
const MAX_ID_TIME = Date.UTC(2100, 0, 1);

export function observationIdFor(key: string, timestamp: string | undefined, acceptedAt: number): string {
  const at = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  const stamp = Number.isFinite(at) && at >= MIN_ID_TIME && at < MAX_ID_TIME ? at : acceptedAt;
  return `obs_${stamp.toString(36)}_${key.slice(4, 16)}`;
}

function backoffMs(attempts: number, policy: CapturePolicy): number {
  return Math.min(policy.retryIntervalMs * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

function errorText(err: unknown): string {
  return sliceUtf16Safe(err instanceof Error ? err.message : String(err), ERROR_MAX_CHARS);
}

function serverSpoolTargets(restPort: number) {
  // The managed HTTP worker binds IPv4. Never claim an alias, IPv6 or proxy's endpoint queue.
  const url = `http://127.0.0.1:${restPort}`;
  const dirs = new Set<string>([spoolDir()]);
  try {
    const { AGENTMEMORY_DATA_DIR: _workerDataDir, AGENTMEMORY_CAPTURE_SPOOL_DIR: _spoolDir, ...hookEnv } = process.env;
    for (const dir of spoolReadDirs(hookEnv)) dirs.add(dir);
  } catch {}
  const legacySpool = process.env["AGENTMEMORY_LEGACY_CAPTURE_SPOOL_DIR__"]?.trim();
  if (legacySpool) dirs.add(resolve(legacySpool));
  const shared = [...dirs].map(dir => ({ url, dir }));
  const scoped = [...dirs].map(root => ({ url, dir: endpointSpoolDir(url, root) }));
  return () => [...shared, ...scoped.filter(({ dir }) => existsSync(dir))];
}

export function serverDurableAfterMs(): number {
  let backend: "file" | "redis" = "file";
  try {
    backend = getStateBackend();
  } catch {}
  const configTexts: string[] = [];
  const dataDir = getEnvVar("AGENTMEMORY_DATA_DIR");
  if (dataDir) {
    for (const path of engineStateConfigPaths(dataDir, runtimeConfigPath(dataDir))) {
      try {
        configTexts.push(readFileSync(path, "utf-8"));
      } catch {}
    }
  }
  return captureDurableAfterMs(backend, configTexts);
}

let activeController: CaptureController | null = null;

export function getCaptureController(): CaptureController | null {
  return activeController;
}

export interface CaptureController {
  sweep(): Promise<{ processed: number; recovered: number; deadLettered: number }>;
  prune(): Promise<number>;
  drainLocalSpool(): Promise<DrainResult[]>;
  status(): Promise<CaptureStatus>;
  durability(): SentMark;
  start(): void;
  stop(): void;
}

export function registerCaptureFunctions(
  sdk: IIIClient,
  kv: StateKV,
  options: { restPort?: number; durableAfterMs?: number; secret?: string } = {},
): CaptureController {
  const policy = capturePolicy(kv.backend);
  const mark: SentMark = {
    bootId: randomBytes(12).toString("hex"),
    durableAfterMs: options.durableAfterMs ?? serverDurableAfterMs(),
  };
  const dir = process.env.AGENTMEMORY_DATA_DIR;
  const vectors = dir && options.secret ? getVectorIndex() : null;
  if (dir && options.secret) {
    const provider = vectors && kv.backend === "file" && spoolPolicy().enabled ? getEmbeddingProvider() : null;
    const receipts = CaptureVectors.open(dir, options.secret, provider, mark.durableAfterMs);
    if (vectors) vectors.captureVectors = receipts;
  }
  const counters: CaptureStatus["sinceStart"] = {
    accepted: 0,
    completed: 0,
    duplicates: 0,
    retried: 0,
    recovered: 0,
    deadLettered: 0,
    rejected: 0,
    pruned: 0,
  };
  let lastSweepAt: string | null = null;
  let lastPruneAt: string | null = null;
  let lastBootDrain: CaptureStatus["lastBootDrain"] = null;
  let sweeping: Promise<{ processed: number; recovered: number; deadLettered: number }> | null = null;
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const spoolTargets = options.restPort ? serverSpoolTargets(options.restPort) : () => [];

  type InboxKey = Pick<InboxRecord, "key" | "recovery" | "codexTurn">;
  const inboxByteSizes = new Map<string, number>();
  let inventoryRevision: number | undefined;
  const knownEmpty = () => inventoryRevision !== undefined &&
    inventoryRevision === kv.captureInboxRevision && inboxByteSizes.size === 0;

  // Advance a complete inventory only across our own acknowledged mutation.
  // A concurrent write, failure, or external deletion forces a fresh scan.
  function noteMutation(before: number | undefined) {
    const after = kv.captureInboxRevision;
    inventoryRevision = before !== undefined && before === inventoryRevision && after === before + 1
      ? after : undefined;
  }

  const inboxScope = (rec: InboxKey) => rec.recovery ? KV.captureRecoveryInbox
    : rec.codexTurn ? KV.captureCodexInbox : KV.captureInbox;

  // A v1 worker cannot drain either half of a handoff. It excludes only
  // capacity-blocked retries from the shared active queue. Preserve the
  // actual state separately for current workers, including after a crash.
  const legacyWait = { status: "retrying", capacityBlocked: true } as const;
  type StoredInbox = InboxRecord & { handoffState?: Pick<InboxRecord, "status" | "capacityBlocked"> };

  async function readInbox(scope: string, key: string): Promise<InboxRecord | null> {
    const stored = await kv.get<StoredInbox>(scope, key);
    if (!stored?.handoffState) return stored;
    const { handoffState, ...record } = stored;
    return { ...record, status: handoffState.status, capacityBlocked: handoffState.capacityBlocked };
  }

  async function queuedRecord(key: string) {
    if (isOriginPin(key)) return null;
    const record = await readInbox(KV.captureRecoveryInbox, key) ??
      await readInbox(KV.captureCodexInbox, key) ??
      await readInbox(KV.captureInbox, key);
    if (record && knownEmpty()) inventoryRevision = undefined;
    return record;
  }

  const payloadSize = (rec: InboxRecord) => rec.payloadBytes ?? Buffer.byteLength(JSON.stringify(rec.payload ?? {}));

  async function saveInbox(rec: InboxRecord) {
    const scope = inboxScope(rec);
    rec.payloadBytes = payloadSize(rec);
    const before = kv.captureInboxRevision;
    const stored: StoredInbox = rec.payload?.captureOrigin?.pin
      ? { ...rec, ...legacyWait, handoffState: { status: rec.status, capacityBlocked: rec.capacityBlocked } }
      : rec;
    await kv.set(scope, rec.key, stored);
    noteMutation(before);
    inboxByteSizes.set(scope + ":" + rec.key, rec.payloadBytes);
  }

  // Each transport response carries at most one capture. Never accumulate bodies in a sweep.
  async function inboxHeaders(previews = false, pending?: { sessions: Set<string>; receipts: Set<string>; pins: string[] }) {
    const headers: Array<Omit<InboxRecord, "payload"> & { preview?: string; handoff?: true }> = [];
    for (const scope of inboxScopes) {
      for (const key of await kv.listKeys(scope)) {
        if (isOriginPin(key)) {
          if (knownEmpty()) inventoryRevision = undefined;
          pending?.pins.push(key.slice(7));
          continue;
        }
        const record = await readInbox(scope, key);
        if (!record) continue;
        const { payload, sessionFingerprint: _sessionFingerprint, ...header } = record;
        if (pending) {
          pending.sessions.add(record.sessionId);
          pending.receipts.add(record.key);
          const prior = payload && legacyPromptKey(payload);
          if (prior) pending.receipts.add(prior);
          if (payload?.captureOrigin) {
            pending.sessions.add(payload.captureOrigin.sessionId);
            pending.receipts.add(payload.captureOrigin.prior);
            if (payload.captureOrigin.mixedFinal) pending.receipts.add(payload.captureOrigin.mixedFinal);
            pending.receipts.add(originReceipt(payload.captureOrigin, record.key));
          }
        }
        if (previews) headers.push({ ...header, preview: previewPayload(payload) });
        else headers.push(payload?.captureOrigin?.pin ? { ...header, handoff: true } : header);
      }
    }
    // The state worker can restore a checkpoint without advancing our local revision.
    if (headers.length && knownEmpty()) inventoryRevision = undefined;
    return headers;
  }

  async function inboxFull(sessionId: string, incomingBytes: number, handoffKey?: string) {
    // V1 counts parked handoffs against both byte limits even though it
    // cannot drain them. Leave room for a normal frame (half on small
    // inboxes) and account for the pin, the payload and that future row.
    const handoff = handoffKey !== undefined;
    const reserve = handoff ? Math.min(SAFE_PAYLOAD_BYTES, Math.ceil(policy.inboxMaxBytes / 2)) : 0;
    const exceedsBudget = (bytes: number, rows: number) =>
      bytes + reserve > policy.inboxMaxBytes ||
      (kv.backend !== "redis" &&
        bytes + reserve + (rows + (handoff ? 3 : 1)) * INBOX_HEADER_RESERVE > FILE_INBOX_BUDGET);
    if (!handoff && knownEmpty()) return exceedsBudget(incomingBytes, 0);
    const before = kv.captureInboxRevision;
    if (before === undefined || before !== inventoryRevision) inboxByteSizes.clear();
    // Reconcile keys too: a forget may remove a record outside this controller.
    const present = new Set<string>();
    // Retry can replace its own pin after an interrupted payload write.
    // Check for a restored payload too, even with a warm empty inventory.
    const replacement = handoffKey && originPinKey(handoffKey);
    let bytes = incomingBytes;
    let rowsCharged = 0;
    for (const scope of inboxScopes) {
      for (const key of await kv.listKeys(scope)) {
        if (key === handoffKey) return true;
        const id = scope + ":" + key;
        let size = inboxByteSizes.get(id);
        if (size === undefined) {
          const rec = await readInbox(scope, key);
          if (!rec) continue;
          size = payloadSize(rec);
          inboxByteSizes.set(id, size);
        }
        present.add(id);
        if (scope === KV.captureRecoveryInbox && key === replacement) continue;
        rowsCharged++;
        bytes += size;
      }
    }
    for (const id of inboxByteSizes.keys()) if (!present.has(id)) inboxByteSizes.delete(id);
    inventoryRevision = before === kv.captureInboxRevision ? before : undefined;
    if (exceedsBudget(bytes, rowsCharged)) return true;
    if (present.size < policy.inboxMax) return false;
    const rows = await inboxHeaders();
    // A session waiting for room has its own bounded backlog.
    const blocked = rows.filter(row => row.capacityBlocked && row.status === "retrying");
    return rows.length - blocked.length >= policy.inboxMax ||
      blocked.filter(row => row.sessionId === sessionId).length >= policy.inboxMax;
  }

  async function removeInbox(rec: InboxRecord): Promise<void> {
    const scope = inboxScope(rec);
    const before = kv.captureInboxRevision;
    await removeQueuedCapture(kv, scope, rec);
    noteMutation(before);
    inboxByteSizes.delete(scope + ":" + rec.key);
  }

  async function sessionFingerprint(sessionId: string) {
    const session = await kv.get<Session>(KV.sessions, sessionId);
    return session ? captureSessionFingerprint(session) : undefined;
  }

  async function cancelIfForgotten(rec: InboxRecord) {
    // A worker predating turn capture can remove a session without writing a fence.
    // A first turn may legitimately have no session yet.
    const cancelled = await wasForgotten(kv, rec.sessionId, rec.acceptedAt) ||
      (!!rec.sessionFingerprint && rec.sessionFingerprint !== await sessionFingerprint(rec.sessionId));
    if (!cancelled && !await originDeleted(kv, rec.payload?.captureOrigin, rec.key)) return false;
    await cancelCapture(kv, rec, () => removeInbox(rec), !cancelled);
    return true;
  }

  async function eventDeleted(key: string) {
    return (await kv.get<CompletedEvent>(eventScope(key), key))?.state === "deleted";
  }

  function rejectConflict(eventId: string): Extract<CaptureResult, { status: "rejected" }> {
    counters.rejected++;
    return { status: "rejected", eventId, code: "session_conflict", error: SESSION_OWNER_ERROR, retryable: false };
  }

  function deferOwner(eventId: string) {
    return { status: "rejected", eventId, error: "Codex prompt owner has a legacy address",
      code: "prompt_identity", retryable: true } as const;
  }

  async function complete(rec: InboxRecord, observationId: string): Promise<void> {
    const done: CompletedEvent = {
      key: rec.key,
      eventId: rec.eventId,
      sessionId: rec.sessionId,
      project: rec.project,
      observationId,
      acceptedAt: rec.acceptedAt,
      completedAt: new Date().toISOString(),
      attempts: rec.attempts,
    };
    if (rec.eventSource === "client") {
      await withKeyedLock(`obs:${rec.sessionId}`, async () => {
        // Selective forget can tombstone this event after observe releases the lock.
        const [forgotten, deleted] = await Promise.all([
          wasForgotten(kv, rec.sessionId, rec.acceptedAt),
          eventDeleted(rec.key),
        ]);
        if (!forgotten && !deleted) await kv.set(eventScope(rec.key), rec.key, done);
      });
    }
    await removeInbox(rec);
    counters.completed++;
  }

  async function storedObservation(done: CompletedEvent): Promise<CompressedObservation | null | undefined> {
    if (!done.observationId) return undefined;
    try {
      return (await kv.get<CompressedObservation>(KV.observations(done.sessionId), done.observationId)) ?? null;
    } catch {
      return undefined;
    }
  }

  async function legacyPromptCapture(payload: HookPayload, key: string) {
    if (payload.hookType !== "prompt_submit" || !isBackfillPrompt(payload.data)) return null;
    const { prompt, prompt_id: promptId, prompt_truncated: truncated } = payload.data as Record<string, unknown>;
    if (typeof prompt !== "string" || typeof promptId !== "string" || !promptId.trim()) return null;
    const scrubbed = (scrubRecord({ prompt }) as { prompt?: unknown }).prompt;
    if (typeof scrubbed !== "string") return null;
    const legacyKey = captureKey(payload.project, payload.sessionId, legacyPromptEventId(payload.sessionId, promptId));
    const done = await kv.get<CompletedEvent>(eventScope(legacyKey), legacyKey);
    let observationId = done?.observationId ?? observationIdFor(legacyKey, payload.timestamp, 0);
    if (done?.state !== "deleted") {
      const stored = await kv.get<CompressedObservation>(KV.observations(payload.sessionId), observationId);
      const source = stored?.source;
      if (typeof source?.userPrompt !== "string") return null;
      if (!sameSubmittedPrompt(scrubbed, source.userPrompt, { backfill: truncated === true, stored: sourcePromptCut(source) })) return null;
      observationId = stored!.id;
    }
    const ref = observationIdFor(key, payload.timestamp, 0);
    return { observationId, claim: () => claimBackfillPrompt(kv, payload.sessionId, scrubbed, ref) };
  }

  async function attempt(rec: InboxRecord, fresh = false): Promise<CaptureResult> {
    const gone = { status: "duplicate", state: "completed", eventId: rec.eventId, deduplicated: true } as const;
    // Fresh events just read the fence. Observe checks again under the session lock.
    if (!fresh && await cancelIfForgotten(rec)) return gone;
    // Do not persist a borrowed proof on the old queue. Each retry must
    // acquire it again inside the current transcript's exclusion guard.
    const target = rec.recovery && !rec.payload?.captureOrigin ? guardedRecovery.otherOwner(rec.key, rec.acceptedAt) : undefined;
    if (target && await originDeleted(kv, target, rec.key)) return gone;
    rec.attempts++;
    type ObserveResult = { observationId?: string; priorPrompt?: boolean; deduplicated?: boolean; success?: boolean; error?: string; code?: string };
    let result = null as ObserveResult | null;
    let failure: string | null = null;
    try {
      result = (await sdk.trigger({
        function_id: "mem::observe",
        payload: {
          ...rec.payload,
          ...(target ? { captureOrigin: target } : {}),
          ...(rec.eventSource === "client" ? { eventId: rec.eventId, captureKey: rec.key } : {}),
          observationId: rec.observationId,
          captureAcceptedAt: rec.acceptedAt,
        },
      })) as ObserveResult | null;
    } catch (err) {
      failure = errorText(err);
    }
    if (target && result?.code === "session_forgotten") return gone;
    // A refused new event must leave its ID available to the owner. Retain older retries as dead letters.
    if (fresh && (result?.code === "session_conflict" || result?.code === "prompt_identity")) {
      await removeInbox(rec);
      counters.accepted--;
      return result.code === "prompt_identity" ? deferOwner(rec.eventId) : rejectConflict(rec.eventId);
    }
    const now = new Date();
    if (!failure && result && typeof result.observationId === "string") {
      if (rec.attempts > 1) counters.recovered++;
      if (result.priorPrompt) {
        // A second receipt would point the new address at a different
        // capture key. The existing observation remains its own proof.
        await removeInbox(rec);
        counters.duplicates++;
        return { ...gone, observationId: result.observationId };
      }
      await complete(rec, result.observationId);
      return { status: "accepted", state: "completed", eventId: rec.eventId, observationId: result.observationId, attempts: rec.attempts };
    }
    if (!failure && result?.deduplicated) {
      await complete(rec, "");
      counters.duplicates++;
      return { status: "duplicate", state: "completed", eventId: rec.eventId, deduplicated: true };
    }
    // Observe can fail before it gets the lock. Never requeue a forgotten payload.
    if (await cancelIfForgotten(rec)) return gone;
    const permanent = !failure;
    const message = failure ?? (result && typeof result.error === "string" ? errorText(result.error) : "mem::observe returned no observation");
    if (result?.code !== "session_capacity" && result?.code !== "prompt_identity" && (permanent || rec.attempts >= policy.maxAttempts)) {
      const dead: InboxRecord = { ...rec, status: "dead", updatedAt: now.toISOString(), deadAt: now.toISOString(), lastError: message };
      delete dead.nextAttemptAt;
      await saveInbox(dead);
      counters.deadLettered++;
      logger.warn("capture moved to dead letters", { eventId: rec.eventId, attempts: rec.attempts, error: message });
      return { status: "rejected", eventId: rec.eventId, error: message, retryable: false, observationId: rec.observationId };
    }
    const nextAttemptAt = new Date(now.getTime() + backoffMs(rec.attempts, policy)).toISOString();
    const retrying: InboxRecord = {
      ...rec, capacityBlocked: result?.code === "session_capacity",
      status: "retrying", updatedAt: now.toISOString(), nextAttemptAt, lastError: message,
    };
    await saveInbox(retrying);
    counters.retried++;
    logger.warn("capture processing failed, will retry", { eventId: rec.eventId, attempts: rec.attempts, nextAttemptAt, error: message });
    return { status: "accepted", state: "retrying", eventId: rec.eventId, observationId: rec.observationId, attempts: rec.attempts, nextAttemptAt, error: message };
  }

  async function capture(input: {
    payload: HookPayload; eventId?: string; recovery?: boolean; spooledAt?: unknown; legacySessionJson?: unknown;
  }): Promise<CaptureResult> {
    const { codexTurn: _untrusted, ...rawPayload } = input.payload;
    const sessionId = safeSessionId(rawPayload.sessionId);
    const payload = sanitizeUtf16Deep({ ...rawPayload, sessionId });
    const enabled = codexTurnsEnabled();
    delete payload.captureOrigin;
    // Local drains may still carry a v1 ID computed before UTF-16 repair.
    const rawSlot = legacyTurnSlot(input.eventId, rawPayload);
    const slot = legacyTurnSlot(input.eventId, payload, input.legacySessionJson !== undefined) ?? rawSlot;
    const legacyDelivery = !!slot && (input.eventId === slot || input.eventId === rawSlot);
    let original = rawPayload.sessionId;
    if (slot && input.legacySessionJson !== undefined) {
      try { original = typeof input.legacySessionJson === "string" ? JSON.parse(input.legacySessionJson) : ""; } catch { original = ""; }
      const content = payload.hookType === "prompt_submit" && !legacyDelivery && !input.recovery;
      if (typeof original !== "string" || !original.trim() || original === original.trim() ||
          rawPayload.sessionId !== sessionId || sessionId !== sessionId.trim() ||
          safeSessionId(content ? original.trim() : original) !== sessionId) {
        return { status: "rejected", eventId: input.eventId!, error: "Invalid legacy session", retryable: false };
      }
    }
    // Both generations can carry the address used by a v1 local drain.
    // Verify a content-based ID against the trimmed address before any I/O.
    const canonicalSession = slot ? safeSessionId(original.trim()) : sessionId;
    const originalSession = safeSessionId(original);
    const deliveredOrigin = enabled && slot && !input.recovery &&
      (payload.project !== payload.project.trim() || originalSession !== canonicalSession)
      ? legacyTurnAddress({ ...payload, sessionId: originalSession }, canonicalSession) : undefined;
    if (deliveredOrigin) {
      payload.project = deliveredOrigin.project.trim();
      payload.sessionId = canonicalSession;
    }
    const turn = enabled && payload.data && typeof payload.data === "object"
      ? codexEvent(payload.project, payload.sessionId, payload.hookType, payload.data as Record<string, unknown>)
      : undefined;
    if (slot && (!enabled || (!legacyDelivery && input.eventId !== turn?.eventId))) {
      return { status: "rejected", eventId: input.eventId ?? "", error: "Codex prompt identity unavailable",
        code: "prompt_identity", retryable: true };
    }
    if (!turn && enabled && (payload.hookType === "prompt_submit" || payload.hookType === "stop")
      && payload.data && typeof payload.data === "object" && codexHost(payload.data as Record<string, unknown>)) {
      return { status: "rejected", eventId: input.eventId ?? "", error: "Not a final Codex event", retryable: false };
    }
    const clientEventId = turn?.eventId ?? (isValidEventId(input.eventId) ? input.eventId : undefined);
    const eventId = clientEventId ?? generateId("evs");
    if (input.spooledAt !== undefined && !isSpoolTimestamp(input.spooledAt)) {
      counters.rejected++;
      return { status: "rejected", eventId, error: "Invalid spool timestamp", retryable: false };
    }
    if (turn && getEnvVar("AGENTMEMORY_RETAIN_TURN_TEXT") === "true") {
      const data = payload.data as Record<string, unknown>;
      const value = turn.turn.role === "user" ? data.prompt ?? data.userPrompt : data.last_assistant_message;
      if (typeof value === "string" && (Buffer.byteLength(value) > TURN_TEXT_LIMIT ||
          Buffer.byteLength(JSON.stringify(payload)) > 24 * 1024 * 1024)) {
        return { status: "rejected", eventId, error: "turn_text_too_large", retryable: false };
      }
    }
    const key = captureKey(payload.project, payload.sessionId, eventId);
    // Called only by duplicate() under the observation lock. Forget may
    // have committed its marker or deleted the row since the initial read.
    async function repairIndex(id: string, expectedKey: string, session = payload.sessionId) {
      const live = await kv.get<CompressedObservation>(KV.observations(session), id);
      if (!live || live.id !== id || live.sessionId !== session ||
          (live.captureKey !== expectedKey && (live.captureKey !== undefined || id.startsWith("obs_turn_")))) return;
      const receipt = await kv.get<CompletedEvent>(eventScope(expectedKey), expectedKey);
      if (receipt && (receipt.state === "deleted" || receipt.observationId !== id)) return;
      await restoreIndexEntries(live, kv);
    }
    if (input.recovery && (!turn || guardedRecovery.getStore() !== key)) {
      return { status: "rejected", eventId, error: "Missing exclusion guard", retryable: false };
    }
    // A transcript can name a pre-upgrade local session. Only the active
    // exclusion guard may supply that second address for a recovery.
    const raw = input.recovery ? guardedRecovery.origin(key) : deliveredOrigin;
    const prior = turn?.legacyEventId && captureKey(payload.project, payload.sessionId, turn.legacyEventId);
    const fields = payload.data as Record<string, unknown> | undefined;
    const matchesQueued = prior && !legacyDelivery && !input.recovery && input.eventId === eventId &&
      input.spooledAt !== undefined
      ? queuedPrivateMatcher(eventId, fields?.prompt ?? fields?.userPrompt, fields?.queuedPrivateHint)
      : undefined;
    const maskedLegacy = !!prior && legacyDelivery &&
      uncertainLegacyMask(fields?.prompt ?? fields?.userPrompt);
    // Check under the observation lock before returning a durable ACK.
    // A deletion must not renew a queued copy past the lifetime of its fence.
    async function deletedDelivery(
      observationId?: string, acceptedAt?: string, handoff?: "stored" | "transferred", source = raw,
    ): Promise<CaptureResult | undefined> {
      const sentAt = typeof input.spooledAt === "string" ? input.spooledAt : undefined;
      const queuedAt = acceptedAt && (!sentAt || Date.parse(acceptedAt) < Date.parse(sentAt)) ? acceptedAt : sentAt;
      // A committed observation's acceptance time belongs to the canonical
      // session. Only this replay's own clock can predate the origin's fence.
      const originTime = handoff === "stored" ? sentAt : queuedAt;
      if ((queuedAt && await wasForgotten(kv, payload.sessionId, queuedAt)) ||
          (handoff !== "transferred" && source && ((originTime && source.sessionId !== payload.sessionId && await wasForgotten(kv, source.sessionId, originTime)) ||
            await eventDeleted(originReceipt(source, key)) ||
            (source.mixedFinal && turnSlotDeleted(await kv.get<CompletedEvent>(eventScope(source.mixedFinal), source.mixedFinal))) ||
            turnSlotDeleted(await kv.get<CompletedEvent>(eventScope(source.prior), source.prior)))) ||
          (!maskedLegacy && await eventDeleted(key)) || (prior && turnSlotDeleted(await kv.get<CompletedEvent>(eventScope(prior), prior)))) {
        // Old hooks replay ordinary events without a queue time. Preserve
        // their duplicate result but do not issue a new durability mark.
        if (input.spooledAt === undefined) {
          return { status: "duplicate", state: "completed", eventId, observationId, deduplicated: true, deleted: true };
        }
        counters.rejected++;
        return { status: "rejected", eventId, error: "Queued capture was deleted", retryable: false };
      }
    }
    const deferMask = (): CaptureResult => ({
      status: "rejected", eventId, error: "Cannot verify legacy prompt", code: "ambiguous_prompt", retryable: true,
    });
    function verificationFailure(cause: unknown): CaptureResult {
      if (cause === ambiguousPrompt) {
        return { status: "rejected", eventId, error: ambiguousPrompt.message, code: "ambiguous_prompt", retryable: true };
      }
      // Both drainers already recognize prompt_identity as a single-record
      // hold. A storage outage still stops the batch at the first failure.
      return { status: "rejected", eventId, error: "Incomplete turn text", retryable: true,
        ...(cause instanceof TurnTextIntegrityError ? { code: "prompt_identity" as const } : {}) };
    }
    async function paddedOwnerConflict(source = raw) {
      if (!source) return;
      const { code } = await legacyOwner(kv, payload, source, !!raw);
      if (code) return code === "prompt_identity" ? deferOwner(eventId) : rejectConflict(eventId);
    }
    const observationLocks = [`obs:${payload.sessionId}`];
    if (raw) observationLocks.push(`obs:${raw.sessionId}`);
    function duplicate(
      state: "completed" | InboxState, observationId: string,
      { acceptedAt, restore, maskedTurn, storedKey, requireStored }: {
        acceptedAt?: string; restore?: () => Promise<unknown>; maskedTurn?: string; storedKey?: string; requireStored?: boolean;
      } = {},
    ): Promise<CaptureResult> {
      return withKeyedLocks(observationLocks, async () => {
        if (raw) {
          const conflict = await paddedOwnerConflict();
          if (conflict) return conflict;
        } else if (getEnvVar("AGENTMEMORY_AGENT_SCOPE") === "isolated") {
          const owner = await kv.get<Session>(KV.sessions, payload.sessionId);
          if (sessionOwnerConflict(owner, payload.project ?? "", payload.agentId)) return rejectConflict(eventId);
        }
        // A prompt can still be queued after its observation commits.
        // Recheck under the session locks before renewing the recovery copy.
        // A transcript can bind a completed v1 observation to a different
        // spelling between the optimistic lookup and this lock.
        const legacyMatch = !!prior && storedKey === prior;
        const checkHandoff = requireStored || legacyMatch || (!!storedKey && (!!raw || (!!prior && state !== "completed")));
        const live = checkHandoff
          ? await kv.get<CompressedObservation>(KV.observations(payload.sessionId), observationId)
          : null;
        const committed = storedKey && matchesCapture(live, payload.sessionId, observationId, storedKey);
        const deleted = await deletedDelivery(observationId, acceptedAt, committed ? "stored" : undefined);
        if (deleted) {
          if (deleted.status === "duplicate") counters.duplicates++;
          return deleted;
        }
        if (checkHandoff && !committed && (requireStored || live || state === "completed")) {
          return { status: "rejected", eventId, error: "Cannot verify Codex observation", code: "prompt_identity", retryable: true };
        }
        try {
          if (live && legacyMatch) {
            // The old address can name a different message in this turn.
            const match = await priorTurnPrompt(kv, payload.project, payload.sessionId, prior, key,
              fields?.prompt ?? fields?.userPrompt, { maskKinds: fields?.maskKinds, matchesQueued, legacyDelivery, confirm: input.recovery });
            if (!match) return deferMask();
            if (input.recovery && !await retireCopy(key, await queuedRecord(key))) return deferMask();
          } else if (live?.turnText) {
            await readTurnText(kv, live);
          }
        } catch (cause) { return verificationFailure(cause); }
        if (maskedTurn) {
          let match;
          try { match = await resolveMaskReceipt(kv, payload.project, payload.sessionId, maskedTurn, key); }
          catch (cause) { return verificationFailure(cause); }
          if (!match) return deferMask();
          if (match === "deleted") {
            counters.rejected++;
            return { status: "rejected", eventId, error: "Queued capture was deleted", retryable: false };
          }
          observationId = match.id;
          await repairIndex(match.id, match.target).catch(() => {});
        }
        if (restore) await restore();
        counters.duplicates++;
        return { status: "duplicate", state, eventId, observationId, deduplicated: true };
      });
    }
    function queuedDuplicate(record: InboxRecord) {
      // A historical write can still be excluded. Its pending inbox row
      // alone must never release the live hook's only durable copy.
      const origin = record.payload?.captureOrigin;
      const requiresAck = input.eventId !== undefined || input.spooledAt !== undefined;
      const requireStored = !input.recovery && requiresAck && record.recovery && (!origin?.pin || origin.guarded);
      return duplicate(record.status, record.observationId, {
        acceptedAt: record.acceptedAt, storedKey: record.key, requireStored,
      });
    }
    const locks = [`capture:${key}`];
    if (prior) locks.push(`capture:${prior}`);
    if (raw) locks.push(`capture:${raw.prior}`);
    if (raw?.mixedFinal) locks.push(`capture:${raw.mixedFinal}`);
    return withKeyedLocks(locks, async () => {
      // Read after acquiring the content key: another drainer may just
      // have linked the original address and retired this hook's copy.
      const linked = !raw && turn && !input.recovery && !maskedLegacy
        ? await originalTurnAddress(kv, payload, key, eventId) : undefined;
      const original = raw ?? linked;
      if (original) {
        const pending = await queuedRecord(original.prior);
        const mixed = original.mixedFinal && await queuedRecord(original.mixedFinal);
        const outcome = await withKeyedLocks([...observationLocks, `obs:${original.sessionId}`], async () => {
          const conflict = await paddedOwnerConflict(original);
          // An exact v2 replay can acknowledge its own old project in an
          // isolated session. Never authorize a new write under that alias.
          if (conflict && (conflict.code !== "prompt_identity" || !deliveredOrigin || legacyDelivery)) return conflict;
          const retries: InboxRecord[] = [];
          if (pending && queuedPriorTurn(pending, original.key)) retries.push(pending);
          if (mixed && queuedPriorTurn(mixed, original.mixedFinal)) retries.push(mixed);
          const waiting = retries.sort((a, b) => Date.parse(a.acceptedAt) - Date.parse(b.acceptedAt))[0];
          const deleted = await deletedDelivery(undefined, waiting?.acceptedAt, undefined, original);
          if (deleted) return deleted;
          let stored;
          try {
            if (turn?.turn.role === "assistant") {
              // A crash can leave a parked recovery at a different spelling
              // from the committed final. Never replay it over an existing row.
              stored = await priorFinalAnswer(kv, original.sessionId, original.prior)
                ?? (original.mixedFinal ? await priorFinalAnswer(kv, payload.sessionId, original.mixedFinal) : undefined);
              // A normal local retry can still be swept. Verify every
              // address before retrying or retiring any of the copies.
              for (const copy of retries) {
                if (!raw || (copy.recovery && !input.recovery) || copy.payload.captureOrigin ||
                    (copy.sessionFingerprint && copy.sessionFingerprint !== await sessionFingerprint(copy.sessionId))) return deferMask();
                if (sessionOwnerConflict(copy.payload, copy.project, payload.agentId) ||
                    sessionOwnerConflict(payload, payload.project, copy.payload.agentId)) return rejectConflict(eventId);
                if (copy.key !== stored?.captureKey && await kv.get(KV.observations(copy.sessionId), copy.observationId)) return deferMask();
              }
              if (waiting && (stored || await priorFinalAnswer(kv, payload.sessionId, key))) {
                for (const copy of retries) await removeInbox(copy);
                // Follow the normal completion path to recover an expired receipt.
                if (!stored) return;
              }
            } else if (!waiting) {
              stored = await priorTurnPrompt(kv, original.project, original.sessionId, original.prior, original.key,
                fields?.prompt ?? fields?.userPrompt, { pending, maskKinds: fields?.maskKinds, matchesQueued, legacyDelivery, confirm: input.recovery });
            }
          } catch (cause) { return verificationFailure(cause); }
          if (conflict && !stored) return conflict;
          // Only the matching guarded import can finish a parked v1 recovery.
          // A hook must wait until that recovery commits or is discarded.
          if (waiting && !stored) {
            if (!input.recovery || retries.some(copy => !copy.recovery || copy.payload.captureOrigin)) return deferMask();
            if (turn?.turn.role === "assistant") {
              const current = await queuedRecord(key);
              if (current && (!current.recovery || (current.payload.captureOrigin && !current.payload.captureOrigin.guarded))) return deferMask();
            }
            await rememberTurnAddress(kv, key, eventId, payload.sessionId, original, waiting.observationId);
            return { status: "duplicate", state: waiting.status, eventId,
              observationId: waiting.observationId, deduplicated: true } as const;
          }
          if (!stored) return;
          if (input.recovery || (raw && prior && !legacyDelivery)) {
            const replay = input.recovery ? undefined : { payload, prior: original.prior };
            if (!await retireCopy(key, await queuedRecord(key), replay)) return deferMask();
            await rememberTurnAddress(kv, key, eventId, payload.sessionId, original, stored.id);
          }
          await repairIndex(stored.id, stored.captureKey ?? original.prior, stored.sessionId).catch(() => {});
          counters.duplicates++;
          return { status: "duplicate", state: "completed", eventId, observationId: stored.id, deduplicated: true } as const;
        });
        if (outcome) return outcome;
      }
      let storedObservationId: string | undefined;
      // An old masked spelling may equal a literal prompt's current key.
      // Its ordinary receipt, deletion and pending record prove nothing here.
      async function completed(): Promise<CaptureResult | undefined> {
        const done = await kv.get<CompletedEvent>(eventScope(key), key);
        if (done?.state === "deleted") return duplicate("completed", done.observationId);
        if (done) {
          const stored = await storedObservation(done);
          if (!raw && stored?.turnText) {
            try { await readTurnText(kv, stored); }
            catch (cause) { return verificationFailure(cause); }
          }
          if (stored === undefined && done.observationId.startsWith("obs_turn_")) {
            return { status: "rejected", eventId, error: "Cannot verify Codex observation", retryable: true };
          }
          if (stored !== null || await wasForgotten(kv, payload.sessionId, done.acceptedAt)) {
            return duplicate("completed", done.observationId, {
              acceptedAt: done.acceptedAt, storedKey: stored ? key : undefined,
              restore: stored ? () => repairIndex(stored.id, key).catch(() => {}) : undefined,
            });
          }
          storedObservationId = done.observationId;
          logger.warn("capture event was marked stored but its observation is missing, storing it again", {
            eventId,
            observationId: done.observationId,
          });
        }
      }
      if (clientEventId && !maskedLegacy) {
        const receipt = await completed();
        if (receipt) return receipt;
      }
      let queued = maskedLegacy || (!raw && knownEmpty()) ? null : await queuedRecord(key);
      if (queued) {
        const origin = queued.payload?.captureOrigin;
        if (origin && (origin.prior !== raw?.prior || !await hasOriginPin(kv, origin, key))) {
          // A rolled-back worker can remove the source pin and age out its
          // fence. Cancellation also recovers a committed handoff's receipt.
          if (!await cancelIfForgotten(queued)) {
            return { status: "rejected", eventId, error: "Legacy prompt still pending", code: "prompt_identity", retryable: true };
          }
          const receipt = await completed();
          if (receipt) return receipt;
          queued = null;
        } else if (!input.recovery || !prior || await kv.get(KV.observations(payload.sessionId), queued.observationId)) {
          return queuedDuplicate(queued);
        }
        // The transcript can match a parked or stored v1 prompt even
        // when a hook has already queued a different spelling.
      }
      if (prior) {
        // A pre-follow-up deletion covered the whole prompt slot.
        const marker = await kv.get<CompletedEvent>(eventScope(prior), prior);
        if (marker && turnSlotDeleted(marker)) return duplicate("completed", marker.observationId);
        const pending = !raw && knownEmpty() ? null : await queuedRecord(prior);
        const data = payload.data as Record<string, unknown>;
        const prompt = data.prompt ?? data.userPrompt;
        if (pending && queuedPriorTurn(pending, key)) {
          return queuedDuplicate(pending);
        }
        let stored;
        try {
          stored = await priorTurnPrompt(kv, payload.project, payload.sessionId, prior, key, prompt, {
            maskKinds: data.maskKinds, pending, matchesQueued, legacyDelivery,
          });
        } catch (cause) { return verificationFailure(cause); }
        if (stored) return duplicate("completed", stored.id, {
          acceptedAt: marker?.acceptedAt, storedKey: prior, restore: () => repairIndex(stored.id, prior).catch(() => {}),
        });
        if (queued) return queuedDuplicate(queued);
        if (maskedLegacy && turn) {
          return duplicate("completed", "", { maskedTurn: turn.turn.turnId });
        }
      }
      if (!turn && clientEventId && !storedObservationId) {
        const legacy = await legacyPromptCapture(payload, key);
        if (legacy) return duplicate("completed", legacy.observationId, { restore: legacy.claim });
      }
      const fence = await kv.get<ForgetFence>(KV.captureSessionForgotten, payload.sessionId);
      // A queued event can arrive for the first time after a session was forgotten.
      // Replay time can veto admission but never supplies the server acceptance time.
      if (fence && typeof input.spooledAt === "string" && Date.parse(input.spooledAt) <= fence.forgottenAtMs) {
        counters.rejected++;
        logger.warn("Rejected a queued event at or before session deletion. Check the hook and daemon clocks.");
        return { status: "rejected", eventId, error: "Spool time is at or before session deletion. Check the hook host clock.", retryable: false };
      }
      const acceptedAt = Math.max(Date.now(), (fence?.forgottenAtMs ?? 0) + 1);
      const { eventId: _ignoredEventId, observationId: _ignoredObservationId, captureKey: _ignoredCaptureKey, ...cleanPayload } = payload;
      if (prior) {
        const { maskKinds: _previewHint, queuedPrivateHint: _queueHint, ...data } = payload.data as Record<string, unknown>;
        // A direct submission or an older hook can still contain a short
        // credential. Apply import redaction before writing the inbox.
        for (const field of ["prompt", "userPrompt"]) {
          const value = data[field];
          if (typeof value === "string") data[field] = scrubCodexPrompt(value);
        }
        cleanPayload.data = data;
      }
      if (raw) {
        const queuedAt = typeof input.spooledAt === "string" && Date.parse(input.spooledAt) < acceptedAt
          ? input.spooledAt : new Date(acceptedAt).toISOString();
        cleanPayload.captureOrigin = { sessionId: raw.sessionId, project: raw.project, prior: raw.prior,
          ...(raw.mixedFinal ? { mixedFinal: raw.mixedFinal } : {}),
          queuedAt, pin: randomBytes(16).toString("hex"), ...(input.recovery ? { guarded: true } : {}) };
      }
      const rec: InboxRecord = {
        // Old sweepers and manual retries must wait for a worker that
        // understands the original address and can lock both sessions.
        ...(input.recovery || raw ? { recovery: true } : {}),
        ...(turn ? { codexTurn: true, sessionFingerprint: await sessionFingerprint(payload.sessionId) } : {}),
        key,
        eventId,
        eventSource: clientEventId ? "client" : "server",
        sessionId: payload.sessionId,
        project: payload.project,
        hookType: payload.hookType,
        observationId: storedObservationId ?? (turn ? "obs_turn_" + key.slice(4) : observationIdFor(key, payload.timestamp, acceptedAt)),
        status: "pending",
        attempts: 0,
        acceptedAt: new Date(acceptedAt).toISOString(),
        updatedAt: new Date(acceptedAt).toISOString(),
        payload: { ...cleanPayload, ...(turn ? { codexTurn: turn.turn } : {}), data: scrubRecord(cleanPayload.data) },
      };
      rec.payloadBytes = payloadSize(rec);
      const admit = () => withKeyedLock("capture:admission", async () => {
        const origin = rec.payload.captureOrigin;
        const pin = origin && {
          key: originPinKey(key), nonce: origin.pin, sessionId: origin.sessionId, acceptedAt: origin.queuedAt,
          updatedAt: rec.updatedAt, recovery: true, eventSource: "server", ...legacyWait,
          observationId: originPinKey(key), payloadBytes: 0,
        };
        if (pin) pin.payloadBytes = Buffer.byteLength(JSON.stringify(pin));
        if (await inboxFull(rec.sessionId, rec.payloadBytes! + (pin?.payloadBytes ?? 0), pin ? rec.key : undefined)) return false;
        if (pin) await kv.set(KV.captureRecoveryInbox, pin.key, pin);
        await saveInbox(rec);
        return true;
      });
      // Forget may finish between the optimistic fence read and assigning
      // acceptedAt. Recheck queued Codex events under the session lock.
      // Release the lock before calling the worker or attempting a retry.
      const replay = raw || input.recovery || (turn && input.spooledAt !== undefined);
      const admitted = replay ? await withKeyedLocks(observationLocks, async () =>
        (await paddedOwnerConflict()) ?? (await deletedDelivery(undefined, rec.acceptedAt)) ?? admit()
      ) : await admit();
      if (typeof admitted !== "boolean") return admitted;
      if (!admitted) {
        counters.rejected++;
        if (raw) return { status: "rejected", eventId, error: "Insufficient inbox capacity for a legacy prompt handoff",
          code: "handoff_capacity", retryable: true };
        return { status: "rejected", eventId, error: "capture inbox is full (event or byte limit)", retryable: true };
      }
      counters.accepted++;
      const result = await attempt(rec, true);
      if (result.status === "rejected" || (input.spooledAt === undefined && result.status !== "duplicate")) return result;
      // Once observe has committed under the canonical owner, a later
      // deletion of a different, padded session cannot revoke that ACK.
      const transferred = result.status === "accepted" && result.state === "completed";
      return withKeyedLocks(observationLocks, async () =>
        (await deletedDelivery(result.observationId, rec.acceptedAt, transferred ? "transferred" : undefined)) ?? result);
    });
  }

  // The caller owns the content lock and both observation locks. Only
  // a guarded import can retire another recovery. A live replay must
  // independently verify its canonical queue entry before acknowledging it.
  async function retireCopy(key: string, pending: InboxRecord | null | undefined,
    replay?: { payload: HookPayload; prior: string }) {
    if (!pending) return true;
    if (replay) {
      const { payload } = replay;
      const copy = pending.payload;
      const origin = copy?.captureOrigin;
      if (pending.key !== key || !copy?.data || typeof copy.data !== "object" ||
          copy.hookType !== "prompt_submit" || copy.codexTurn?.role !== "user" ||
          copy.project !== payload.project || copy.sessionId !== payload.sessionId ||
          (pending.recovery && !origin) ||
          (origin && (!origin.pin || origin.guarded || !await hasOriginPin(kv, origin, key)))) return false;
      const bound = codexEvent(copy.project, copy.sessionId, copy.hookType, copy.data as Record<string, unknown>);
      if (!bound || bound.eventId !== pending.eventId || bound.turn.turnId !== copy.codexTurn.turnId ||
          sessionOwnerConflict(payload, payload.project, copy.agentId)) return false;
    } else if (guardedRecovery.getStore() !== key) return false;
    if (pending.key !== key) {
      const old = guardedRecovery.origin(key);
      if (!old?.mixedFinal || (pending.key !== old.prior && pending.key !== old.mixedFinal) ||
          !pending.recovery || pending.payload?.captureOrigin || !queuedPriorTurn(pending, pending.key)) return false;
    }
    if (!pending.payload?.codexTurn ||
        captureKey(pending.project, pending.sessionId, pending.eventId) !== pending.key ||
        pending.observationId !== "obs_turn_" + pending.key.slice(4) ||
        pending.payload.project !== pending.project || pending.payload.sessionId !== pending.sessionId ||
        (pending.payload.captureOrigin && pending.payload.captureOrigin.prior !== (replay?.prior ?? guardedRecovery.origin(key)?.prior)) ||
        (pending.sessionFingerprint && pending.sessionFingerprint !== await sessionFingerprint(pending.sessionId)) ||
        sessionOwnerConflict(pending.payload, pending.project, replay?.payload.agentId)) return false;
    if (!await kv.get(KV.observations(pending.sessionId), pending.observationId)) await removeInbox(pending);
    return true;
  }

  function confirmPrior(
    key: string, project: string, sessionId: string, prior: string, final: boolean, prompt: unknown, pending?: InboxRecord,
    mixedFinal?: string,
  ) {
    const target = guardedRecovery.otherOwner(prior);
    const locks = [`obs:${sessionId}`];
    if (target) locks.push(`obs:${target.sessionId}`);
    return withKeyedLocks(locks, async () => {
      if (target && await originDeleted(kv, target, prior)) return {};
      if (turnSlotDeleted(await kv.get<CompletedEvent>(eventScope(prior), prior)) || await eventDeleted(key)) return {};
      const promptKey = guardedRecovery.keyForPrior(prior) ?? key;
      let live = final ? await priorFinalAnswer(kv, sessionId, prior)
        : await priorTurnPrompt(kv, project, sessionId, prior, promptKey, prompt, { confirm: true });
      if (final && !live && target?.mixedFinal && target.mixedFinal !== prior) {
        // A session-trimmed final lives under the target session. Recheck
        // the original session's fence as well before advancing the cursor.
        const original = guardedRecovery.otherOwner(target.mixedFinal);
        if (!original || await originDeleted(kv, original, target.mixedFinal)) return {};
        live = await priorFinalAnswer(kv, target.sessionId, target.mixedFinal);
      }
      if (!live) return {};
      if (!await retireCopy(key, pending)) return {};
      if (mixedFinal) {
        const sibling = live.captureKey === prior ? mixedFinal : prior;
        if (!await retireCopy(key, await queuedRecord(sibling))) return {};
      }
      return { observationId: live.id };
    });
  }

  async function retryOne(key: string, force: boolean): Promise<"recovered" | "dead" | "waiting" | "gone"> {
    const content = guardedRecovery.getStore();
    const paired = content && key !== content && !isKeyedLockHeld(`capture:${content}`);
    const locks = [`capture:${key}`];
    // An ordinary drainer only knows the trimmed address. Do not release
    // it between the v1 commit and retirement of its queued copy.
    if (paired) locks.push(`capture:${content}`);
    return withKeyedLocks(locks, async () => {
      const rec = await queuedRecord(key);
      if (!rec || await cancelIfForgotten(rec)) return "gone";
      const origin = rec.payload?.captureOrigin;
      if (origin?.guarded && guardedRecovery.origin(key)?.prior !== origin.prior) return "waiting";
      if (rec.recovery && !origin?.pin &&
          guardedRecovery.getStore() !== key && !queuedPriorTurn(rec, guardedRecovery.keyForPrior(key))) return "waiting";
      if (rec.payload?.codexTurn && !codexTurnsEnabled()) return "waiting";
      if (rec.status === "dead" && !force) return "waiting";
      if (!force && rec.status === "retrying" && rec.nextAttemptAt && Date.parse(rec.nextAttemptAt) > Date.now()) return "waiting";
      if (rec.eventSource === "client" && await eventDeleted(key)) {
        await removeInbox(rec);
        counters.duplicates++;
        return "gone";
      }
      if (force) rec.attempts = 0;
      // A v1 inbox may still contain a private attribute's suffix. Use
      // it for identity only, then retry with the guarded transcript data.
      let payload = rec.payload;
      if (content && content !== key && payload?.codexTurn?.role === "user" &&
          queuedPriorTurn(rec, guardedRecovery.keyForPrior(key))) {
        const actual = codexEvent(rec.project, rec.sessionId, payload.hookType, payload.data as Record<string, unknown>);
        const data = actual && guardedRecovery.verifiedPrompt(key, actual.eventId)?.data;
        if (data) payload = { ...payload, data };
      }
      const outcome = await attempt({ ...rec, payload });
      if (paired && outcome.status !== "rejected" && outcome.observationId === rec.observationId &&
          outcome.state === "completed" && queuedPriorTurn(rec, guardedRecovery.keyForPrior(key))) {
        const pending = await queuedRecord(content);
        if (pending) {
          const data = pending.payload.data as Record<string, unknown>;
          await confirmPrior(content, rec.project, rec.sessionId, key, rec.hookType === "stop",
            data?.prompt ?? data?.userPrompt, pending);
        }
      }
      if ((outcome.status === "accepted" || outcome.status === "duplicate") && outcome.state === "completed" && outcome.observationId) return "recovered";
      if (outcome.status === "rejected") return "dead";
      return "waiting";
    });
  }

  async function runSweep(): Promise<{ processed: number; recovered: number; deadLettered: number }> {
    const records = await inboxHeaders();
    let processed = 0;
    let recovered = 0;
    let deadLettered = 0;
    const now = Date.now();
    const due = records
      .filter((r) => r && (!r.recovery || r.handoff) && r.status !== "dead")
      .filter((r) => r.status === "pending" || !r.nextAttemptAt || Date.parse(r.nextAttemptAt) <= now)
      .sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt));
    for (const rec of due) {
      const outcome = await retryOne(rec.key, false).catch(() => "waiting" as const);
      if (outcome === "gone") continue;
      processed++;
      if (outcome === "recovered") recovered++;
      if (outcome === "dead") deadLettered++;
    }
    lastSweepAt = new Date().toISOString();
    return { processed, recovered, deadLettered };
  }

  function sweep() {
    if (!sweeping) {
      sweeping = runSweep().finally(() => {
        sweeping = null;
      });
    }
    return sweeping;
  }

  async function prune(): Promise<number> {
    const startedAt = Date.now();
    const cutoff = startedAt - policy.dedupRetentionHours * 3600_000;
    const perShard = Math.max(1, Math.ceil(policy.eventsMax / EVENT_SHARDS));
    const retainedAt = (ev: CompletedEvent) => ev.deletedAt ?? ev.completedAt;
    // A whole turn can be deleted while a follow-up waits for capacity.
    // The worker may be offline longer than the ordinary receipt lifetime.
    const pending = { sessions: new Set<string>(), receipts: new Set<string>(), pins: [] as string[] };
    const inbox = await inboxHeaders(false, pending);
    const transfers = new Set(inbox.filter(r => r.handoff).map(r => r.key));
    for (const key of pending.pins) {
      if (transfers.has(key)) continue;
      await withKeyedLock(`capture:${key}`, async () => {
        const current = await readInbox(KV.captureRecoveryInbox, key);
        if (!current?.payload?.captureOrigin?.pin) await kv.delete(KV.captureRecoveryInbox, originPinKey(key));
      });
    }
    let removed = 0;
    for (let i = 0; i < EVENT_SHARDS; i++) {
      const scope = KV.captureEvents(i.toString(16).padStart(EVENT_SHARD_CHARS, "0"));
      const events = await kv.list<CompletedEvent>(scope).catch(() => [] as CompletedEvent[]);
      if (events.length === 0) continue;
      const sorted = events.filter(Boolean).sort((a, b) => retainedAt(b).localeCompare(retainedAt(a)));
      for (const [j, ev] of sorted.entries()) {
        const expired = Date.parse(retainedAt(ev)) < cutoff;
        // New deletions may cover work admitted after the inbox scan.
        const protectedDeletion = ev.state === "deleted" &&
          (pending.receipts.has(ev.key) || Date.parse(retainedAt(ev)) >= startedAt);
        const drop = !protectedDeletion && (expired || j >= perShard);
        const legacyTurn = ev.state === "deleted" && !ev.turnCleanupTracked && isCaptureKey(ev.key) &&
          ev.observationId === "obs_turn_" + ev.key.slice(4);
        if (!drop && !legacyTurn) continue;
        await withKeyedLock(`obs:${ev.sessionId}`, async () => {
          // A concurrent forget can turn an expired receipt into a fresh deletion marker.
          const current = await kv.get<CompletedEvent>(scope, ev.key);
          if (!current || current.sessionId !== ev.sessionId || current.state !== ev.state ||
              current.completedAt !== ev.completedAt || current.deletedAt !== ev.deletedAt) return;
          // Older workers wrote a deletion receipt before removing the row,
          // but did not clean up the page scope. A failed delete can leave it live.
          if (legacyTurn && !current.turnCleanupTracked && current.observationId === ev.observationId &&
              await kv.get(KV.observations(current.sessionId), current.observationId) === null) {
            await clearDeletedTurnPages(kv, current.sessionId, current.observationId, undefined, { rethrow: true });
            if (!drop) await kv.set(scope, ev.key, { ...current, turnCleanupTracked: true });
          }
          if (!drop) return;
          await kv.delete(scope, ev.key);
          removed++;
        }).catch(() => {});
      }
    }
    await drainDeletedTurnPages(kv, undefined, repairRetainedIndex).catch(() => []);
    const fenceCutoff = Math.min(cutoff, Date.now() - spoolPolicy().maxAgeMs);
    for (const sessionId of await kv.listKeys(KV.captureSessionForgotten)) {
      if (pending.sessions.has(sessionId)) continue;
      const fence = await kv.get<ForgetFence>(KV.captureSessionForgotten, sessionId);
      if (fence?.sessionId !== sessionId || !Number.isFinite(fence.forgottenAtMs) || fence.forgottenAtMs >= fenceCutoff) continue;
      await withKeyedLock(`obs:${sessionId}`, async () => {
        const current = await kv.get<ForgetFence>(KV.captureSessionForgotten, sessionId);
        if (current?.sessionId === sessionId && current.forgottenAtMs === fence.forgottenAtMs) {
          await kv.delete(KV.captureSessionForgotten, sessionId);
        }
      });
    }
    const dead = inbox.filter((r) => r && r.status === "dead").sort((a, b) => (b.deadAt ?? "").localeCompare(a.deadAt ?? ""));
    for (let j = 0; j < dead.length; j++) {
      const rec = dead[j]!;
      if (j >= policy.deadMax || Date.parse(rec.deadAt ?? rec.updatedAt) < cutoff) {
        await withKeyedLock(`capture:${rec.key}`, async () => {
          // A forced retry can return a dead letter to the queue during the sweep.
          const current = await readInbox(inboxScope(rec), rec.key);
          if (current?.status !== "dead" || current.deadAt !== rec.deadAt ||
              current.updatedAt !== rec.updatedAt || current.acceptedAt !== rec.acceptedAt) return;
          await removeInbox(current);
          removed++;
        }).catch(() => {});
      }
    }
    removed += await prunePromptLedgers(kv, cutoff, policy.eventsMax);
    counters.pruned += removed;
    lastPruneAt = new Date().toISOString();
    return removed;
  }

  async function spoolSender(record: SpoolRecord): Promise<Delivery | "retry" | "retry-record" | "rejected"> {
    const payload = spoolPayload(record.body);
    if (!payload) return "rejected";
    const outcome = await capture({ payload, eventId: record.eventId, spooledAt: record.body["spooledAt"],
      legacySessionJson: record.body["legacySessionJson"] });
    if (outcome.status === "rejected") {
      if (isDeferredPrompt(outcome.code)) return "retry-record";
      return outcome.retryable ? "retry" : "rejected";
    }
    return { outcome: outcome.status === "duplicate" ? "duplicate" : "delivered", mark };
  }

  async function settleRetained(): Promise<number> {
    let requeued = 0;
    for (const { url, dir } of spoolTargets()) {
      const settled = reconcileSent(url, mark.bootId, { dir });
      if (settled.requeued > 0 || spoolHasRecords(url, dir)) {
        await drainSpool(url, spoolSender, { dir });
        requeued += settled.requeued;
      }
    }
    return requeued;
  }

  async function drainLocalSpool(): Promise<DrainResult[]> {
    const results: DrainResult[] = [];
    for (const { url, dir } of spoolTargets()) {
      reconcileSent(url, mark.bootId, { dir });
      results.push(await drainSpool(url, spoolSender, { dir }));
    }
    const total = results.reduce<DrainResult>(
      (acc, r) => ({
        claimed: acc.claimed + r.claimed,
        delivered: acc.delivered + r.delivered,
        duplicates: acc.duplicates + r.duplicates,
        rejected: acc.rejected + r.rejected,
        expired: acc.expired + r.expired,
        corrupt: acc.corrupt + r.corrupt,
        unreadable: acc.unreadable + r.unreadable,
        remaining: acc.remaining + r.remaining,
        ...(r.error || acc.error ? { error: r.error ?? acc.error } : {}),
      }),
      { claimed: 0, delivered: 0, duplicates: 0, rejected: 0, expired: 0, corrupt: 0, unreadable: 0, remaining: 0 },
    );
    lastBootDrain = { ...total, at: new Date().toISOString() };
    return results;
  }

  async function status(): Promise<CaptureStatus> {
    let inbox: CaptureStatus["inbox"] = null;
    try {
      const records = await inboxHeaders();
      const live = records.filter((r) => r.status !== "dead");
      const next = live
        .map((r) => r.nextAttemptAt)
        .filter((v): v is string => typeof v === "string")
        .sort()[0];
      const lastFailed = records
        .filter((r) => r.lastError)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      inbox = {
        pending: records.filter((r) => r.status === "pending").length,
        retrying: records.filter((r) => r.status === "retrying").length,
        dead: records.filter((r) => r.status === "dead").length,
        oldestAcceptedAt: live.map((r) => r.acceptedAt).sort()[0] ?? null,
        nextAttemptAt: next ?? null,
        lastError: lastFailed?.lastError ?? null,
      };
    } catch {}
    const seen = new Set<string>();
    const spool: SpoolSummary[] = [];
    for (const { url, dir } of spoolTargets()) {
      const summary = spoolSummary(url, { dir });
      if (seen.has(summary.path)) continue;
      seen.add(summary.path);
      spool.push(summary);
    }
    return { policy, durability: { ...mark }, inbox, sinceStart: { ...counters }, lastSweepAt, lastPruneAt, lastBootDrain, spool };
  }

  sdk.registerFunction("mem::capture", capture);

  sdk.registerFunction("mem::capture-retry", async (input: { eventId?: string; key?: string; all?: boolean } = {}) => {
    const records = input.key
      ? [await queuedRecord(input.key)].filter((r): r is InboxRecord => !!r)
      : await inboxHeaders();
    const targets = records.filter((r) => {
      if (input.key) return r.key === input.key;
      if (input.eventId) return r.eventId === input.eventId;
      return input.all === true;
    });
    const outcomes = { recovered: 0, dead: 0, waiting: 0 };
    for (const rec of targets) {
      const outcome = await retryOne(rec.key, true);
      if (outcome === "recovered") outcomes.recovered++;
      else if (outcome === "dead") outcomes.dead++;
      else if (outcome === "waiting") outcomes.waiting++;
    }
    return { matched: targets.length, ...outcomes };
  });

  sdk.registerFunction("mem::capture-list", async (input: { status?: InboxState; limit?: number } = {}) => {
    const limit = Math.min(Math.max(1, Number(input.limit) || 50), 500);
    const records = (await inboxHeaders(true))
      .filter((r) => r && (!input.status || r.status === input.status))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      total: records.length,
      items: records.slice(0, limit),
    };
  });

  sdk.registerFunction("mem::capture-drain", async (input?: {
    key?: string; discard?: boolean; discardLegacyKey?: string; priorFinal?: boolean;
    priorPrompt?: { project: string; sessionId: string; key: string; prompt: string };
  }) => {
    // A scoped drain must never replay an unrelated local spool during reconciliation.
    if (input?.key !== undefined) {
      const key = input.key;
      if (!/^cap_[0-9a-f]{40}$/.test(key)) throw new Error("Invalid capture key");
      if (guardedRecovery.getStore() !== key) throw new Error("Missing exclusion guard");
      if (input.discard === true) {
        const prior = input.discardLegacyKey;
        const keys = isCaptureKey(prior) ? [key, prior] : [key];
        const origin = guardedRecovery.origin(key);
        if (origin && !keys.includes(origin.prior)) keys.push(origin.prior);
        if (origin?.mixedFinal) keys.push(origin.mixedFinal);
        return withKeyedLocks(keys.map(id => `capture:${id}`), async () => {
          for (const id of keys) {
            const rec = await readInbox(KV.captureRecoveryInbox, id);
            if (rec?.recovery && (!rec.payload?.captureOrigin || rec.payload.captureOrigin.guarded) && rec.key === id &&
                (id === key || queuedPriorTurn(rec, guardedRecovery.keyForPrior(id)))) await removeInbox(rec);
          }
          return { discarded: true };
        });
      }
      const old = input.priorFinal ? guardedRecovery.origin(key) : undefined;
      if (input.priorFinal && (!old || old.prior !== old.key)) throw new Error("Invalid final answer address");
      const previous = old ?? input.priorPrompt;
      if (previous) {
        const { project, sessionId, key: prior } = previous;
        if (!isCaptureKey(prior)) throw new Error("Invalid capture key");
        if (old?.mixedFinal) {
          // Both pre-upgrade addresses may have held a recovery. Retire
          // the sibling only after the chosen write has committed.
          const mixed = old.mixedFinal;
          const locks = [key, prior, mixed].map(id => `capture:${id}`);
          if (locks.some(isKeyedLockHeld)) return {};
          return withKeyedLocks(locks, async () => confirmPrior(
            key, project, sessionId, prior, true, undefined, await queuedRecord(key) ?? undefined, mixed,
          ));
        }
        const confirm = (pending?: InboxRecord) => confirmPrior(
          key, project, sessionId, prior, !!old, input.priorPrompt?.prompt, pending,
        );
        // Confirm first. An in-flight observe sees the binding and retires
        // its own copy. For a parked copy, take capture before obs and
        // repeat the proof before dropping only the uncommitted content key.
        const result = await confirm();
        const lock = `capture:${key}`;
        if (!result.observationId || knownEmpty() || isKeyedLockHeld(lock)) return result;
        return withKeyedLock(lock, async () => {
          const pending = await queuedRecord(key);
          if (!pending) return result;
          return confirm(pending);
        });
      }
      await retryOne(key, false);
      const done = await kv.get<CompletedEvent>(eventScope(key), key);
      if (!done || done.state === "deleted") return {};
      const legacyId = guardedRecovery.legacyId(key, true);
      const other = guardedRecovery.otherOwner(key);
      const confirm = async () => {
        if (other && await originDeleted(kv, other, key)) return {};
        const stored = await storedObservation(done);
        if (!stored || stored.captureKey !== key || !stored.codexTurn) return {};
        if (stored.turnText) await readTurnText(kv, stored);
        if (legacyId && stored.codexTurn.role === "user") {
          if (await eventDeleted(key)) return {};
          await recordMaskReceipt(kv, legacyId, done);
        }
        return { observationId: stored.id };
      };
      if (other) return withKeyedLocks([`obs:${done.sessionId}`, `obs:${other.sessionId}`], confirm);
      return legacyId ? withKeyedLock(`obs:${done.sessionId}`, confirm) : confirm();
    }
    const results = await drainLocalSpool();
    return { results };
  });

  const controller: CaptureController = {
    sweep,
    prune,
    drainLocalSpool,
    status,
    durability: () => ({ ...mark }),
    start() {
      if (timers.length) return;
      const sweepTimer = setInterval(() => {
        void sweep().catch(() => {});
        void settleRetained().catch(() => {});
      }, policy.retryIntervalMs);
      sweepTimer.unref();
      const pruneTimer = setInterval(() => {
        void prune().catch(() => {});
      }, 60 * 60 * 1000);
      pruneTimer.unref();
      timers.push(sweepTimer, pruneTimer);
    },
    stop() {
      for (const t of timers.splice(0)) clearInterval(t);
      vectors?.captureVectors?.close();
    },
  };
  activeController = controller;
  return controller;
}

function spoolPayload(body: Record<string, unknown>): HookPayload | null {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
  const hookType = str(body["hookType"]);
  const sessionId = str(body["sessionId"]);
  const project = str(body["project"]);
  const cwd = str(body["cwd"]);
  const timestamp = str(body["timestamp"]);
  if (!hookType || !sessionId || !project || !cwd || !timestamp) return null;
  const rawAgentId = str(body["agentId"]);
  const agentId = rawAgentId ? capAgentId(rawAgentId) : undefined;
  return {
    hookType: hookType as HookPayload["hookType"], sessionId, project, cwd, timestamp, data: body["data"],
    ...(agentId ? { agentId } : {}),
  };
}

function previewPayload(payload: HookPayload | undefined): string {
  if (!payload) return "";
  const d = payload.data && typeof payload.data === "object" ? (payload.data as Record<string, unknown>) : {};
  const label = typeof d["tool_name"] === "string" ? d["tool_name"] : payload.hookType;
  let text = "";
  try {
    text = JSON.stringify(d["tool_input"] ?? d["prompt"] ?? payload.data ?? "");
  } catch {}
  return sliceUtf16Safe(`${label}: ${text}`, 160);
}
