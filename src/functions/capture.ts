import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { IIIClient } from "iii-sdk";
import type { CaptureSessionForget, CompressedObservation, HookPayload } from "../types.js";
import { KV, generateId } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { getCaptureDedupRetentionHours, getEnvVar, getStateBackend } from "../config.js";
import { logger } from "../logger.js";
import { captureKey, isValidEventId, legacyPromptEventId, observationIdFor } from "../capture/event-id.js";
export { captureKey, observationIdFor } from "../capture/event-id.js";
import {
  EVENT_SHARD_CHARS,
  EVENT_SHARDS,
  captureEventScope as eventScope,
  withCaptureEventRecordLock,
  type CompletedEvent,
} from "../capture/event-record.js";
import { restoreIndexEntries } from "./observe.js";
import {
  CODEX_TEXT_HISTORY_CAPTURE_ERROR, CODEX_TOOL_IMPORT_PENDING,
  hasPassiveCaptureAddress, ownsBoundCapture, type SessionWithCodexBinding,
} from "./codex-lifecycle-import.js";
import { claimBackfillPrompt, isBackfillPrompt, prunePromptLedgers, sameSubmittedPrompt } from "../capture/prompt-ledger.js";
import { scrubRecord } from "./privacy.js";
import { sourcePromptCut } from "./observation-source.js";
import { runtimeConfigPath } from "../cli/engine-launch.js";
import { captureDurableAfterMs, engineStateConfigPaths } from "../cli/engine-config.js";
import {
  drainSpool,
  reconcileSent,
  retainSent,
  spoolDir,
  spoolHasRecords,
  spoolReadDirs,
  spoolPolicy,
  spoolSummary,
  type DrainResult,
  type SendOutcome,
  type SentMark,
  type SpoolRecord,
  type SpoolSummary,
} from "../capture/spool.js";

// An ID based on acceptance time alone cannot identify the original hook time.
// Compare equivalent instants and avoid retaining arbitrary invalid timestamp text.
function observationTimeDigest(timestamp: string): string {
  // Parse only whole seconds with an explicit offset. Date.parse alone rounds
  // away sub-millisecond digits and accepts dates such as February 30.
  const match = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d+))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(timestamp);
  // JSON escaping keeps distinct unpaired UTF-16 code units distinct in UTF-8.
  let canonical = JSON.stringify(["raw", timestamp]);
  if (match) {
    const [, day, clock, fraction = "", offset] = match;
    const local = day + "T" + clock;
    const utc = Date.parse(local + "Z");
    if (Number.isFinite(utc) && new Date(utc).toISOString() === local + ".000Z" && offset !== "-00:00") {
      let end = fraction.length;
      while (end && fraction[end - 1] === "0") end--;
      canonical = JSON.stringify(["instant", Date.parse(local + offset.toUpperCase()), fraction.slice(0, end)]);
    }
  }
  return createHash("sha256").update(canonical).digest("hex");
}

export type InboxState = "pending" | "retrying" | "dead";

export interface InboxRecord {
  key: string;
  eventId: string;
  eventSource: "client" | "server";
  sessionId: string;
  project: string;
  hookType: string;
  observationId: string;
  // A repaired ID may encode its first acceptance time instead of the hook timestamp.
  observationAcceptedAt?: string;
  importedCaptureAt?: number;
  status: InboxState;
  attempts: number;
  acceptedAt: string;
  updatedAt: string;
  sessionForgetEpoch?: string;
  nextAttemptAt?: string;
  deadAt?: string;
  lastError?: string;
  payload: HookPayload;
}

export type { CompletedEvent } from "../capture/event-record.js";
export { captureEventShard } from "../capture/event-record.js";

export type CaptureResult =
  | { status: "accepted"; state: "completed"; eventId: string; observationId: string; attempts: number }
  | { status: "accepted"; state: "retrying"; eventId: string; observationId: string; attempts: number; nextAttemptAt: string; error: string }
  | { status: "duplicate"; state: "completed" | InboxState; eventId: string; observationId?: string; deduplicated: true }
  | { status: "rejected"; eventId: string; error: string; retryable: boolean; observationId?: string };

export interface CapturePolicy {
  maxAttempts: number;
  retryIntervalMs: number;
  dedupRetentionHours: number;
  inboxMax: number;
  deadMax: number;
  eventsMax: number;
}

export interface CaptureStatus {
  policy: CapturePolicy;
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

function positiveInt(key: string, fallback: number): number {
  const raw = getEnvVar(key);
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
  const n = parseInt(raw.trim(), 10);
  return n > 0 ? n : fallback;
}

export function capturePolicy(): CapturePolicy {
  return {
    maxAttempts: positiveInt("AGENTMEMORY_CAPTURE_MAX_ATTEMPTS", 5),
    retryIntervalMs: positiveInt("AGENTMEMORY_CAPTURE_RETRY_INTERVAL_MS", 10_000),
    dedupRetentionHours: getCaptureDedupRetentionHours(),
    inboxMax: positiveInt("AGENTMEMORY_CAPTURE_INBOX_MAX", 10_000),
    deadMax: positiveInt("AGENTMEMORY_CAPTURE_DEAD_MAX", 1000),
    eventsMax: positiveInt("AGENTMEMORY_CAPTURE_EVENTS_MAX", 100_000),
  };
}

function backoffMs(attempts: number, policy: CapturePolicy): number {
  return Math.min(policy.retryIntervalMs * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, ERROR_MAX_CHARS);
}

function serverSpoolTargets(restPort: number): string[] {
  const url = `http://localhost:${restPort}`;
  const dirs = new Set<string>([spoolDir()]);
  try {
    const { AGENTMEMORY_DATA_DIR: _workerDataDir, AGENTMEMORY_CAPTURE_SPOOL_DIR: _spoolDir, ...hookEnv } = process.env;
    for (const dir of spoolReadDirs(hookEnv)) dirs.add(dir);
  } catch {}
  const legacySpool = process.env["AGENTMEMORY_LEGACY_CAPTURE_SPOOL_DIR__"]?.trim();
  if (legacySpool) dirs.add(resolve(legacySpool));
  return [...dirs].map((dir) => `${url}|${dir}`);
}

function splitTarget(target: string): { url: string; dir: string } {
  const at = target.indexOf("|");
  return { url: target.slice(0, at), dir: target.slice(at + 1) };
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
  options: { restPort?: number; durableAfterMs?: number } = {},
): CaptureController {
  const policy = capturePolicy();
  const mark: SentMark = {
    bootId: randomBytes(12).toString("hex"),
    durableAfterMs: options.durableAfterMs ?? serverDurableAfterMs(),
  };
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
  let inboxSize: number | null = null;
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const spoolTargets = options.restPort ? serverSpoolTargets(options.restPort) : [];

  async function currentInboxSize(): Promise<number> {
    if (inboxSize === null) inboxSize = (await kv.list<InboxRecord>(KV.captureInbox)).length;
    return inboxSize;
  }

  async function removeInboxRecord(key: string): Promise<void> {
    await kv.delete(KV.captureInbox, key);
    if (inboxSize !== null) inboxSize = Math.max(0, inboxSize - 1);
  }

  async function complete(rec: InboxRecord, observationId: string): Promise<"completed" | "deleted" | "conflict"> {
    const done: CompletedEvent = {
      key: rec.key,
      eventId: rec.eventId,
      sessionId: rec.sessionId,
      project: rec.project,
      observationId,
      acceptedAt: rec.observationAcceptedAt ?? rec.acceptedAt,
      completedAt: new Date().toISOString(),
      attempts: rec.attempts,
      ...(rec.sessionForgetEpoch ? { sessionForgetEpoch: rec.sessionForgetEpoch } : {}),
    };
    if (rec.eventSource === "client") {
      const confirmed = await withKeyedLock(`obs:${rec.sessionId}`, async () => {
        const forgotten = await kv.get<CaptureSessionForget>(KV.captureSessionForgets, rec.sessionId);
        const imported = rec.importedCaptureAt !== undefined;
        if (forgotten?.codexExclusion) return "deleted" as const;
        if (forgotten?.pending || forgotten?.epoch !== rec.sessionForgetEpoch) return !imported;
        return withCaptureEventRecordLock(rec.key, async () => {
          const existing = await kv.get<CompletedEvent>(eventScope(rec.key), rec.key);
          if (imported) {
            if (existing?.state === "deleted" && !existing.removedByReplace &&
                existing.key === rec.key && existing.sessionId === rec.sessionId &&
                existing.observationId === observationId &&
                (existing.project === rec.project || (existing.project === "" && existing.eventId === ""))) {
              return "deleted" as const;
            }
            if (existing && (existing.state === "deleted" || existing.key !== rec.key ||
                existing.sessionId !== rec.sessionId || existing.project !== rec.project ||
                existing.observationId !== observationId || existing.sessionForgetEpoch !== rec.sessionForgetEpoch)) return false;
            const owner = await kv.get<{ id: string; project: string }>(KV.sessions, rec.sessionId);
            const row = await kv.get<CompressedObservation>(KV.observations(rec.sessionId), observationId);
            if (owner?.id !== rec.sessionId || owner.project !== rec.project ||
                row?.id !== observationId || row.sessionId !== rec.sessionId || row.captureKey !== rec.key ||
                row.captureImportedAt !== rec.importedCaptureAt) return false;
            await restoreIndexEntries(row);
            if (existing) return true;
          }
          if (!imported && observationId === observationIdFor(rec.key, undefined, Date.parse(done.acceptedAt))) {
            done.observationTimeDigest = observationTimeDigest(rec.payload.timestamp);
          }
          if (existing?.state !== "deleted") await kv.set(eventScope(rec.key), rec.key, done);
          return true;
        });
      });
      if (confirmed === "deleted") return "deleted";
      if (!confirmed) return "conflict";
    }
    await removeInboxRecord(rec.key);
    counters.completed++;
    return "completed";
  }

  async function storedObservation(done: CompletedEvent, requireRead: boolean): Promise<CompressedObservation | null | undefined> {
    if (!done.observationId) return undefined;
    try {
      return (await kv.get<CompressedObservation>(KV.observations(done.sessionId), done.observationId)) ?? null;
    } catch (error) {
      if (requireRead) throw error;
      return undefined;
    }
  }

  async function legacyPromptCapture(payload: HookPayload, key: string): Promise<string | null> {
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
    await withKeyedLock(`obs:${payload.sessionId}`, () => claimBackfillPrompt(kv, payload.sessionId, scrubbed, ref));
    return observationId;
  }

  async function discardDeleted(rec: InboxRecord): Promise<null> {
    await removeInboxRecord(rec.key);
    counters.duplicates++;
    return null;
  }

  // Null means a deletion won before capture completed.
  async function attempt(rec: InboxRecord): Promise<CaptureResult | null> {
    rec.attempts++;
    type ObserveResult = {
      observationId?: string; captureImportedAt?: number; captureDeleted?: boolean; captureBlocked?: boolean; deduplicated?: boolean; error?: string;
      toolImportPending?: boolean;
    };
    let result: ObserveResult | null = null;
    let failure: string | null = null;
    if (rec.importedCaptureAt !== undefined) {
      // A pinned replay can only complete an existing observation, even after the import window.
      result = { observationId: rec.observationId, deduplicated: true };
    } else {
      try {
        result = (await sdk.trigger({
          function_id: "mem::observe",
          payload: {
            ...rec.payload,
            ...(rec.eventSource === "client" ? { eventId: rec.eventId, captureKey: rec.key } : {}),
            observationId: rec.observationId,
            sessionForgetEpoch: rec.sessionForgetEpoch,
            captureAcceptedAt: Date.parse(rec.acceptedAt),
            // Keep the inbox time for deduplication. Only a verified repair
            // can carry an earlier acceptance time for the observation ID.
            captureAddressTime: Date.parse(rec.observationAcceptedAt ?? rec.acceptedAt),
          },
        })) as ObserveResult | null;
      } catch (err) {
        failure = errorText(err);
      }
    }
    if (result?.toolImportPending) {
      // An import began after acceptance. Keep the event queued without using its retry budget.
      rec.attempts--;
      failure = CODEX_TOOL_IMPORT_PENDING;
    }
    if (result?.captureBlocked) {
      await removeInboxRecord(rec.key);
      counters.rejected++;
      return { status: "rejected", eventId: rec.eventId, error: CODEX_TEXT_HISTORY_CAPTURE_ERROR, retryable: false };
    }
    if (result?.captureDeleted) return discardDeleted(rec);
    const now = new Date();
    if (!failure && result && (typeof result.observationId === "string" || result.deduplicated)) {
      const observationId = result.observationId ?? "";
      if (rec.importedCaptureAt === undefined && result.captureImportedAt !== undefined && rec.eventSource === "client") {
        rec = { ...rec, observationId, importedCaptureAt: result.captureImportedAt };
        await kv.set(KV.captureInbox, rec.key, rec);
      }
      const completion = await complete(rec, observationId);
      if (completion === "deleted") return discardDeleted(rec);
      if (completion === "completed") {
        if (!observationId) {
          counters.duplicates++;
          return { status: "duplicate", state: "completed", eventId: rec.eventId, deduplicated: true };
        }
        if (rec.attempts > 1) counters.recovered++;
        if (rec.importedCaptureAt !== undefined) {
          counters.duplicates++;
          return { status: "duplicate", state: "completed", eventId: rec.eventId, observationId, deduplicated: true };
        }
        return { status: "accepted", state: "completed", eventId: rec.eventId, observationId, attempts: rec.attempts };
      }
      result = { error: "Imported capture no longer owns its original observation" };
    }
    const permanent = !failure;
    const message = failure ?? (result && typeof result.error === "string" ? result.error : "mem::observe returned no observation");
    if (permanent || rec.attempts >= policy.maxAttempts) {
      const dead: InboxRecord = { ...rec, status: "dead", updatedAt: now.toISOString(), deadAt: now.toISOString(), lastError: message };
      delete dead.nextAttemptAt;
      await kv.set(KV.captureInbox, rec.key, dead);
      counters.deadLettered++;
      logger.warn("capture moved to dead letters", { eventId: rec.eventId, attempts: rec.attempts, error: message });
      return { status: "rejected", eventId: rec.eventId, error: message, retryable: false, observationId: rec.observationId };
    }
    const nextAttemptAt = new Date(now.getTime() + backoffMs(rec.attempts, policy)).toISOString();
    const retrying: InboxRecord = { ...rec, status: "retrying", updatedAt: now.toISOString(), nextAttemptAt, lastError: message };
    await kv.set(KV.captureInbox, rec.key, retrying);
    counters.retried++;
    logger.warn("capture processing failed, will retry", { eventId: rec.eventId, attempts: rec.attempts, nextAttemptAt, error: message });
    return { status: "accepted", state: "retrying", eventId: rec.eventId, observationId: rec.observationId, attempts: rec.attempts, nextAttemptAt, error: message };
  }

  async function capture(input: { payload: HookPayload; eventId?: string }): Promise<CaptureResult> {
    const payload = input.payload;
    const clientEventId = isValidEventId(input.eventId) ? input.eventId : undefined;
    const eventId = clientEventId ?? generateId("evs");
    const key = captureKey(payload.project, payload.sessionId, eventId);
    return withKeyedLock(`capture:${key}`, async () => {
      const completed = await withKeyedLock<{
        epoch?: string; observationId?: string; observationAcceptedAt?: string; result?: CaptureResult;
      }>(`obs:${payload.sessionId}`, async () => {
        const forgotten = await kv.get<CaptureSessionForget>(KV.captureSessionForgets, payload.sessionId);
        if (forgotten?.codexExclusion) {
          return { result: { status: "rejected", eventId, error: "Codex session is excluded", retryable: false } };
        }
        if (forgotten?.pending) {
          return { result: { status: "rejected", eventId, error: "Session forget is incomplete", retryable: false } };
        }
        const session = await kv.get<SessionWithCodexBinding>(KV.sessions, payload.sessionId);
        if (session?.codexToolImportPending) {
          return { result: { status: "rejected", eventId, error: CODEX_TOOL_IMPORT_PENDING, retryable: true } };
        }
        if (session?.semanticGraphCompletionVersion === 1) {
          return { result: { status: "rejected", eventId, error: CODEX_TEXT_HISTORY_CAPTURE_ERROR, retryable: false } };
        }
        const epoch = forgotten?.epoch;
        const done = clientEventId ? await kv.get<CompletedEvent>(eventScope(key), key) : null;
        if (!done) return { epoch };

        const ownsObservation = done.key === key && done.sessionId === payload.sessionId && done.project === payload.project;
        if (ownsObservation && done.state !== "deleted" && done.sessionForgetEpoch === epoch) {
          // A different bound address needs proof of both rows. An unreadable
          // owner cannot establish that the receipt alone identifies this replay.
          const requested = session?.codexNativeCapture ? observationIdFor(key, payload.timestamp, 0) : undefined;
          const checkSibling = requested !== undefined && requested !== done.observationId &&
            requested !== observationIdFor(key, undefined, 0);
          const stored = await storedObservation(done, checkSibling);
          if (stored === null) {
            // A repaired bound capture must still prove ownership from the supplied
            // timestamp and the receipt. Never rewrite the hook time to fit an old ID.
            const acceptedAt = Date.parse(done.acceptedAt);
            if (session?.codexNativeCapture && (done.eventId !== eventId ||
                observationIdFor(key, payload.timestamp, acceptedAt) !== done.observationId ||
                (observationIdFor(key, undefined, acceptedAt) === done.observationId &&
                  done.observationTimeDigest !== observationTimeDigest(payload.timestamp)))) {
              return { result: { status: "rejected", eventId, error: "Capture does not match the missing observation", retryable: false } };
            }
            logger.warn("capture event was marked stored but its observation is missing, storing it again", {
              eventId,
              observationId: done.observationId,
            });
            return { epoch, observationId: done.observationId, observationAcceptedAt: done.acceptedAt };
          }
          // A passive backup can retain multiple addresses for one expired and
          // reused key. A duplicate may repair its own index, never move the receipt.
          if (checkSibling && stored && session?.codexNativeCapture && session.id === payload.sessionId &&
              session.project === payload.project && done.eventId === eventId &&
              ownsBoundCapture(session, stored, done) && hasPassiveCaptureAddress(stored, key)) {
            const sibling = await kv.get<CompressedObservation>(KV.observations(session.id), requested);
            if (sibling?.id === requested && sibling.sessionId === session.id && hasPassiveCaptureAddress(sibling, key)) {
              await restoreIndexEntries(sibling).catch(() => {});
              counters.duplicates++;
              return { result: { status: "duplicate", state: "completed", eventId, observationId: requested, deduplicated: true } };
            }
          }
          if (stored?.id === done.observationId && stored.sessionId === payload.sessionId &&
              (stored.captureKey === undefined || stored.captureKey === key)) {
            await restoreIndexEntries(stored).catch(() => {});
          }
        }
        counters.duplicates++;
        return { result: { status: "duplicate", state: "completed", eventId, observationId: done.observationId, deduplicated: true } };
      });
      if (completed.result) return completed.result;
      const storedObservationId = completed.observationId;
      const queued = await kv.get<InboxRecord>(KV.captureInbox, key);
      if (queued) {
        counters.duplicates++;
        return { status: "duplicate", state: queued.status, eventId, observationId: queued.observationId, deduplicated: true };
      }
      if (clientEventId && !storedObservationId) {
        const legacyObservationId = await legacyPromptCapture(payload, key);
        if (legacyObservationId) {
          counters.duplicates++;
          return { status: "duplicate", state: "completed", eventId, observationId: legacyObservationId, deduplicated: true };
        }
      }
      if ((await currentInboxSize()) >= policy.inboxMax) {
        counters.rejected++;
        return { status: "rejected", eventId, error: `capture inbox is full (${policy.inboxMax} unprocessed events)`, retryable: true };
      }
      const acceptedAt = Date.now();
      const { eventId: _ignoredEventId, observationId: _ignoredObservationId, captureKey: _ignoredCaptureKey, ...cleanPayload } = payload;
      const rec: InboxRecord = {
        key,
        eventId,
        eventSource: clientEventId ? "client" : "server",
        sessionId: payload.sessionId,
        project: payload.project,
        hookType: payload.hookType,
        observationId: storedObservationId ?? observationIdFor(key, payload.timestamp, acceptedAt),
        ...(completed.observationAcceptedAt ? { observationAcceptedAt: completed.observationAcceptedAt } : {}),
        status: "pending",
        attempts: 0,
        acceptedAt: new Date(acceptedAt).toISOString(),
        updatedAt: new Date(acceptedAt).toISOString(),
        ...(completed.epoch ? { sessionForgetEpoch: completed.epoch } : {}),
        payload: { ...cleanPayload, data: scrubRecord(cleanPayload.data) },
      };
      await kv.set(KV.captureInbox, key, rec);
      if (inboxSize !== null) inboxSize++;
      counters.accepted++;
      return await attempt(rec) ?? { status: "duplicate", state: "completed", eventId, deduplicated: true };
    });
  }

  async function retryOne(key: string, force: boolean): Promise<"recovered" | "dead" | "waiting" | "gone"> {
    return withKeyedLock(`capture:${key}`, async () => {
      const rec = await kv.get<InboxRecord>(KV.captureInbox, key);
      if (!rec) return "gone";
      if (rec.status === "dead" && !force) return "waiting";
      if (!force && rec.status === "retrying" && rec.nextAttemptAt && Date.parse(rec.nextAttemptAt) > Date.now()) return "waiting";
      if (rec.eventSource === "client" && (await kv.get<CompletedEvent>(eventScope(key), key))?.state === "deleted") {
        await removeInboxRecord(key);
        counters.duplicates++;
        return "gone";
      }
      if (force) rec.attempts = 0;
      const outcome = await attempt({ ...rec });
      if (!outcome) return "gone";
      if ((outcome.status === "accepted" || outcome.status === "duplicate") && outcome.state === "completed") return "recovered";
      if (outcome.status === "rejected") return outcome.observationId ? "dead" : "gone";
      return "waiting";
    });
  }

  async function runSweep(): Promise<{ processed: number; recovered: number; deadLettered: number }> {
    const records = await kv.list<InboxRecord>(KV.captureInbox);
    inboxSize = records.length;
    let processed = 0;
    let recovered = 0;
    let deadLettered = 0;
    const now = Date.now();
    const due = records
      .filter((r) => r && r.status !== "dead")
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
    const cutoff = Date.now() - policy.dedupRetentionHours * 3600_000;
    const perShard = Math.max(1, Math.ceil(policy.eventsMax / EVENT_SHARDS));
    let removed = 0;
    for (let i = 0; i < EVENT_SHARDS; i++) {
      const scope = KV.captureEvents(i.toString(16).padStart(EVENT_SHARD_CHARS, "0"));
      const events = await kv.list<CompletedEvent>(scope).catch(() => [] as CompletedEvent[]);
      if (events.length === 0) continue;
      const sorted = events.filter(Boolean).sort((a, b) => b.completedAt.localeCompare(a.completedAt));
      for (let j = 0; j < sorted.length; j++) {
        const ev = sorted[j]!;
        if (j >= perShard || Date.parse(ev.deletedAt ?? ev.completedAt) < cutoff) {
          await withCaptureEventRecordLock(ev.key, async () => {
            const current = await kv.get<CompletedEvent>(scope, ev.key).catch(() => null);
            if (!isDeepStrictEqual(current, ev)) return;
            await kv.delete(scope, ev.key).catch(() => {});
            removed++;
          });
        }
      }
    }
    const inbox = await kv.list<InboxRecord>(KV.captureInbox).catch(() => [] as InboxRecord[]);
    const dead = inbox.filter((r) => r && r.status === "dead").sort((a, b) => (b.deadAt ?? "").localeCompare(a.deadAt ?? ""));
    for (let j = 0; j < dead.length; j++) {
      const rec = dead[j]!;
      if (j >= policy.deadMax || Date.parse(rec.deadAt ?? rec.updatedAt) < cutoff) {
        await kv.delete(KV.captureInbox, rec.key).catch(() => {});
        removed++;
      }
    }
    removed += await prunePromptLedgers(kv, cutoff, policy.eventsMax);
    inboxSize = null;
    counters.pruned += removed;
    lastPruneAt = new Date().toISOString();
    return removed;
  }

  function spoolSender(url: string, dir: string) {
    return async (record: SpoolRecord): Promise<SendOutcome> => {
      const body = record.body as Record<string, unknown>;
      const payload = spoolPayload(body);
      if (!payload) return "rejected";
      const outcome = await capture({ payload, eventId: record.eventId });
      if (outcome.status === "rejected") return outcome.retryable ? "retry" : "rejected";
      retainSent(url, record.eventId, body, mark, { dir });
      return outcome.status === "duplicate" ? "duplicate" : "delivered";
    };
  }

  async function settleRetained(): Promise<number> {
    let requeued = 0;
    for (const target of spoolTargets) {
      const { url, dir } = splitTarget(target);
      const settled = reconcileSent(url, mark.bootId, { dir });
      if (settled.requeued > 0 || spoolHasRecords(url, dir)) {
        await drainSpool(url, spoolSender(url, dir), { dir, policy: spoolPolicy() });
        requeued += settled.requeued;
      }
    }
    return requeued;
  }

  async function drainLocalSpool(): Promise<DrainResult[]> {
    const results: DrainResult[] = [];
    for (const target of spoolTargets) {
      const { url, dir } = splitTarget(target);
      reconcileSent(url, mark.bootId, { dir });
      results.push(await drainSpool(url, spoolSender(url, dir), { dir, policy: spoolPolicy() }));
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
      const records = (await kv.list<InboxRecord>(KV.captureInbox)).filter(Boolean);
      inboxSize = records.length;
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
    for (const target of spoolTargets) {
      const { url, dir } = splitTarget(target);
      const summary = spoolSummary(url, { dir });
      if (seen.has(summary.path)) continue;
      seen.add(summary.path);
      spool.push(summary);
    }
    return { policy, inbox, sinceStart: { ...counters }, lastSweepAt, lastPruneAt, lastBootDrain, spool };
  }

  sdk.registerFunction("mem::capture", async (input: { payload: HookPayload; eventId?: string }) => capture(input));

  sdk.registerFunction("mem::capture-retry", async (input: { eventId?: string; key?: string; all?: boolean } = {}) => {
    const records = (await kv.list<InboxRecord>(KV.captureInbox)).filter(Boolean);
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
    const records = (await kv.list<InboxRecord>(KV.captureInbox))
      .filter((r) => r && (!input.status || r.status === input.status))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      total: records.length,
      items: records.slice(0, limit).map(({ payload, ...rest }) => ({
        ...rest,
        preview: previewPayload(payload),
      })),
    };
  });

  sdk.registerFunction("mem::capture-drain", async () => {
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
  return { hookType: hookType as HookPayload["hookType"], sessionId, project, cwd, timestamp, data: body["data"] };
}

function previewPayload(payload: HookPayload | undefined): string {
  if (!payload) return "";
  const d = payload.data && typeof payload.data === "object" ? (payload.data as Record<string, unknown>) : {};
  const label = typeof d["tool_name"] === "string" ? d["tool_name"] : payload.hookType;
  let text = "";
  try {
    text = JSON.stringify(d["tool_input"] ?? d["prompt"] ?? payload.data ?? "");
  } catch {}
  return `${label}: ${text}`.slice(0, 160);
}
