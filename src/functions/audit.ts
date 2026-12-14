import { stat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AuditEntry, AuditMigrationState, AuditQueryResult } from "../types.js";
import { KV, generateId } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { logger } from "../logger.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { getEnvVar, getAuditMigrateMaxBytes } from "../config.js";
import { runtimeConfigPath } from "../cli/engine-launch.js";
import { ENGINE_DEFAULT_SAVE_INTERVAL_MS, engineSaveIntervalMs, engineStateConfigPaths } from "../cli/engine-config.js";
const AUDIT_MIGRATE_FUNCTION_ID = "mem::audit-migrate";
const AUDIT_MIGRATION_COPY_CONCURRENCY = 32;
const AUDIT_MIGRATION_DELETE_CONCURRENCY = 8;
const AUDIT_MONTHS_LOCK = KV.auditMonths;
const AUDIT_MIGRATION_LOCK = "mem:audit:migration-lock";
export const AUDIT_MIGRATION_STATE_KEY = "migration";
const AUDIT_MIGRATION_DELETE_WAIT_INTERVALS = 2;
type AuditWriterKV = Pick<StateKV, "get" | "set">;
const STATE_STORE_DIR_NAME = "state_store.db";

export type AuditReplayKV = {
  get<T = unknown>(scope: string, key: string): T | null;
  set<T = unknown>(scope: string, key: string, data: T): void;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function encodeStateIndexSegment(index: string): string {
  let out = "";
  for (const byte of Buffer.from(index, "utf8")) {
    const ch = String.fromCharCode(byte);
    out += /^[A-Za-z0-9\-_.]$/.test(ch)
      ? ch
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

export function stateScopeFilePath(dataDir: string, scope: string): string {
  return join(dataDir, STATE_STORE_DIR_NAME, `${encodeStateIndexSegment(scope)}.bin`);
}

function legacyAuditStateFilePath(dataDir: string): string {
  return stateScopeFilePath(dataDir, KV.audit);
}

export type LegacyAuditProbe =
  | { safe: true; empty: true }
  | { safe: true; empty: false; sizeBytes: number }
  | { safe: false; reason: "too-large"; sizeBytes: number }
  | { safe: false; reason: "unreadable" };

export async function probeLegacyAuditFile(): Promise<LegacyAuditProbe> {
  const dataDir = getEnvVar("AGENTMEMORY_DATA_DIR");
  if (!dataDir) return { safe: false, reason: "unreadable" };

  const storeDir = join(dataDir, STATE_STORE_DIR_NAME);
  try {
    await stat(storeDir);
  } catch {
    return { safe: false, reason: "unreadable" };
  }

  let fileStat;
  try {
    fileStat = await stat(legacyAuditStateFilePath(dataDir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { safe: true, empty: true };
    }
    return { safe: false, reason: "unreadable" };
  }

  if (fileStat.size > getAuditMigrateMaxBytes()) {
    return { safe: false, reason: "too-large", sizeBytes: fileStat.size };
  }
  return { safe: true, empty: false, sizeBytes: fileStat.size };
}

export async function probeLegacyAuditScope(kv: StateKV): Promise<LegacyAuditProbe> {
  let rows: AuditEntry[];
  try {
    rows = await collectAll<AuditEntry>(kv, KV.audit);
  } catch {
    return { safe: false, reason: "unreadable" };
  }
  if (!Array.isArray(rows) || rows.length === 0) return { safe: true, empty: true };
  const sizeBytes = Buffer.byteLength(JSON.stringify(rows), "utf8");
  if (sizeBytes > getAuditMigrateMaxBytes()) {
    return { safe: false, reason: "too-large", sizeBytes };
  }
  return { safe: true, empty: false, sizeBytes };
}

async function auditMigrationDeleteDelayMs(): Promise<number> {
  const dataDir = getEnvVar("AGENTMEMORY_DATA_DIR");
  if (!dataDir) return ENGINE_DEFAULT_SAVE_INTERVAL_MS * AUDIT_MIGRATION_DELETE_WAIT_INTERVALS;
  const configTexts: string[] = [];
  for (const path of engineStateConfigPaths(dataDir, runtimeConfigPath(dataDir))) {
    try {
      configTexts.push(await readFile(path, "utf-8"));
    } catch {}
  }
  return engineSaveIntervalMs(configTexts) * AUDIT_MIGRATION_DELETE_WAIT_INTERVALS;
}

async function readAuditMigrationState(kv: StateKV): Promise<AuditMigrationState | null> {
  return kv.get<AuditMigrationState>(KV.auditMonths, AUDIT_MIGRATION_STATE_KEY);
}

async function writeAuditMigrationState(
  kv: StateKV,
  state: AuditMigrationState,
): Promise<void> {
  await kv.set(KV.auditMonths, AUDIT_MIGRATION_STATE_KEY, state);
}

export function auditMonthOf(timestamp: string): string {
  const parsed = new Date(timestamp);
  const iso = Number.isNaN(parsed.getTime())
    ? new Date().toISOString()
    : parsed.toISOString();
  return iso.slice(0, 7);
}

const AUDIT_QUERY_MAX_CHARS = 500;

// Recall callers can pass a whole prompt, injected context included, as the
// query. Every audit row lands in the current month's scope, which the file
// backend rewrites on each write and which has to fit in one engine frame, so
// keep a prefix plus the original length instead of the full text.
export function auditQueryDetails(query: string): { query: string; queryLength?: number } {
  if (query.length <= AUDIT_QUERY_MAX_CHARS) return { query };
  const head = query.slice(0, AUDIT_QUERY_MAX_CHARS);
  return {
    query: /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head,
    queryLength: query.length,
  };
}

function monthStartMs(month: string): number {
  const [year, mon] = month.split("-").map(Number);
  return Date.UTC(year, mon - 1, 1);
}

function monthEndMs(month: string): number {
  const [year, mon] = month.split("-").map(Number);
  return Date.UTC(year, mon, 1) - 1;
}

function monthNMonthsAgo(count: number): string {
  const now = new Date();
  const cutoff = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - count, 1),
  );
  return cutoff.toISOString().slice(0, 7);
}

async function readAuditMonthIndex(kv: AuditWriterKV): Promise<string[]> {
  const index = await kv.get<{ months?: unknown }>(KV.auditMonths, "index");
  return validAuditMonths(index?.months);
}

function withAuditMonth(months: string[], month: string): string[] {
  return months.includes(month) ? months : [...months, month].sort();
}

function validAuditMonths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((month): month is string => typeof month === "string");
}

async function markAuditMonth(kv: AuditWriterKV, month: string): Promise<void> {
  await withKeyedLock(AUDIT_MONTHS_LOCK, async () => {
    const months = await readAuditMonthIndex(kv);
    const next = withAuditMonth(months, month);
    if (next === months) return;
    await kv.set(KV.auditMonths, "index", { months: next });
  });
}

export async function listAuditMonthsDesc(kv: StateKV): Promise<string[]> {
  const months = await readAuditMonthIndex(kv);
  return [...months].sort().reverse();
}

export type AuditListener = (entry: AuditEntry) => void;

let auditRecordedListener: AuditListener | null = null;
const auditListeners = new Set<AuditListener>();
const notifiedAuditEntries = new WeakSet<object>();

export function setAuditRecordedListener(listener: AuditListener | null): void {
  auditRecordedListener = listener;
}

export function addAuditListener(listener: AuditListener): () => void {
  auditListeners.add(listener);
  return () => {
    auditListeners.delete(listener);
  };
}

function reportListenerFailure(err: unknown): void {
  logger.warn("Audit listener failed", { error: err instanceof Error ? err.message : String(err) });
}

export function prepareAuditEntry(
  operation: AuditEntry["operation"],
  functionId: string,
  targetIds: string[],
  details: Record<string, unknown>,
  qualityScore?: number,
  userId?: string,
): AuditEntry {
  const entry: AuditEntry = {
    id: generateId("aud"),
    timestamp: new Date().toISOString(),
    operation,
    userId,
    functionId,
    targetIds: Object.freeze([...targetIds]) as string[],
    details: Object.freeze({ ...details }),
    qualityScore,
  };
  Object.freeze(entry);
  return entry;
}

export function notifyAuditRecorded(entry: AuditEntry): void {
  if (notifiedAuditEntries.has(entry)) return;
  notifiedAuditEntries.add(entry);
  const listeners = auditRecordedListener ? [auditRecordedListener, ...auditListeners] : [...auditListeners];
  for (const listener of listeners) {
    try {
      void Promise.resolve(listener(entry)).catch((err) => {
        notifiedAuditEntries.delete(entry);
        reportListenerFailure(err);
      });
    } catch (err) {
      notifiedAuditEntries.delete(entry);
      reportListenerFailure(err);
    }
  }
}

export function replayRecordedAuditSync(kv: AuditReplayKV, entry: AuditEntry): void {
  const month = auditMonthOf(entry.timestamp);
  kv.set(KV.auditMonth(month), entry.id, entry);
  const index = kv.get<{ months?: unknown }>(KV.auditMonths, "index");
  const months = validAuditMonths(index?.months);
  const next = withAuditMonth(months, month);
  if (next !== months) kv.set(KV.auditMonths, "index", { months: next });
}

export async function recordPreparedAudit(
  kv: AuditWriterKV,
  entry: AuditEntry,
  options: { notify?: boolean } = {},
): Promise<AuditEntry> {
  const month = auditMonthOf(entry.timestamp);
  await kv.set(KV.auditMonth(month), entry.id, entry);
  await markAuditMonth(kv, month);
  if (options.notify !== false) notifyAuditRecorded(entry);
  return entry;
}

export async function recordAudit(
  kv: AuditWriterKV,
  operation: AuditEntry["operation"],
  functionId: string,
  targetIds: string[],
  details: Record<string, unknown> = {},
  qualityScore?: number,
  userId?: string,
): Promise<AuditEntry> {
  const entry = prepareAuditEntry(operation, functionId, targetIds, details, qualityScore, userId);
  return recordPreparedAudit(kv, entry);
}

export async function safeAudit(
  kv: AuditWriterKV,
  operation: AuditEntry["operation"],
  functionId: string,
  targetIds: string[],
  details: Record<string, unknown> = {},
  qualityScore?: number,
  userId?: string,
): Promise<void> {
  try {
    await recordAudit(kv, operation, functionId, targetIds, details, qualityScore, userId);
  } catch (err) {
    try {
      logger.warn("audit write failed", {
        functionId,
        operation,
        targetIds,
        error: err instanceof Error ? err.message : String(err),
      });
    } catch {}
  }
}

export async function queryAudit(
  kv: StateKV,
  filter?: {
    operation?: AuditEntry["operation"];
    dateFrom?: string;
    dateTo?: string;
    query?: string;
    limit?: number;
  },
): Promise<AuditQueryResult> {
  const limit = filter?.limit || 100;

  let fromMs: number | undefined;
  if (filter?.dateFrom) {
    fromMs = new Date(filter.dateFrom).getTime();
    if (Number.isNaN(fromMs)) {
      throw new Error(`Invalid dateFrom: ${filter.dateFrom}`);
    }
  }
  const query = filter?.query?.trim().toLowerCase();

  let toMs: number | undefined;
  if (filter?.dateTo) {
    toMs = new Date(filter.dateTo).getTime();
    if (Number.isNaN(toMs)) {
      throw new Error(`Invalid dateTo: ${filter.dateTo}`);
    }
  }

  const matches = (entry: AuditEntry): boolean => {
    if (filter?.operation && entry.operation !== filter.operation) return false;
    const t = new Date(entry.timestamp).getTime();
    if (fromMs !== undefined && t < fromMs) return false;
    if (toMs !== undefined && t > toMs) return false;
    if (
      query &&
      ![entry.functionId, ...(entry.targetIds || [])].some((v) =>
        String(v || "").toLowerCase().includes(query),
      )
    ) {
      return false;
    }
    return true;
  };

  const seenIds = new Set<string>();
  const collected: AuditEntry[] = [];
  const addIfNew = (row: AuditEntry): void => {
    if (seenIds.has(row.id)) return;
    seenIds.add(row.id);
    if (matches(row)) collected.push(row);
  };

  const months = await listAuditMonthsDesc(kv);
  for (const month of months) {
    if (collected.length >= limit) break;
    if (toMs !== undefined && monthStartMs(month) > toMs) continue;
    if (fromMs !== undefined && monthEndMs(month) < fromMs) break;
    const rows = await collectAll<AuditEntry>(kv, KV.auditMonth(month));
    for (const row of rows) addIfNew(row);
  }

  let legacyFrozen = false;
  let legacyFrozenBytes: number | undefined;

  if (collected.length < limit) {
    const migrationState = await readAuditMigrationState(kv);
    if (migrationState?.safeToListLegacy) {
      const legacyRows = await collectAll<AuditEntry>(kv, KV.audit);
      for (const row of legacyRows) addIfNew(row);
    } else if (migrationState?.status === "too-large" || migrationState?.status === "unreadable") {
      legacyFrozen = true;
      legacyFrozenBytes = migrationState.legacySizeBytes;
    }
  }

  collected.sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
  );
  return {
    entries: collected.slice(0, limit),
    legacyFrozen,
    legacyFrozenBytes,
  };
}

async function inParallel<T>(
  items: T[],
  concurrency: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await work(item);
    }
  });
  await Promise.all(runners);
}

export interface AuditMigrationDeps {
  probe?: () => Promise<LegacyAuditProbe>;
  deleteDelayMs?: () => Promise<number>;
}

export async function startAuditMigration(
  kv: StateKV,
  deps: AuditMigrationDeps = {},
): Promise<void> {
  const onRedis = kv.backend === "redis";
  const runProbe =
    deps.probe ?? (onRedis ? () => probeLegacyAuditScope(kv) : probeLegacyAuditFile);
  const runDeleteDelayMs =
    deps.deleteDelayMs ?? (onRedis ? async () => 0 : auditMigrationDeleteDelayMs);

  const marker = await readAuditMigrationState(kv);
  if (marker?.status === "done") return;

  const probe = await runProbe();

  if (probe.safe && probe.empty) {
    await writeAuditMigrationState(kv, {
      status: "done",
      safeToListLegacy: true,
      legacySizeBytes: 0,
      migrated: marker?.migrated ?? 0,
      purged: marker?.purged ?? 0,
      summaryWritten: marker?.summaryWritten ?? true,
      checkedAt: new Date().toISOString(),
    });
    return;
  }

  if (!probe.safe) {
    await writeAuditMigrationState(kv, {
      status: probe.reason,
      safeToListLegacy: false,
      legacySizeBytes: probe.reason === "too-large" ? probe.sizeBytes : marker?.legacySizeBytes,
      migrated: marker?.migrated ?? 0,
      purged: marker?.purged ?? 0,
      summaryWritten: marker?.summaryWritten ?? false,
      checkedAt: new Date().toISOString(),
    });
    logger.warn("legacy audit log left frozen; migration only reads it locally and under a size cap", {
      reason: probe.reason,
      sizeBytes: probe.reason === "too-large" ? probe.sizeBytes : undefined,
    });
    return;
  }

  let migrated = marker?.migrated ?? 0;
  let purged = marker?.purged ?? 0;

  if (marker?.status !== "copied") {
    let legacy: AuditEntry[];
    try {
      legacy = await collectAll<AuditEntry>(kv, KV.audit);
    } catch (err) {
      logger.warn("audit migration could not read the legacy audit log", {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (legacy.length === 0) {
      await writeAuditMigrationState(kv, {
        status: "done",
        safeToListLegacy: true,
        legacySizeBytes: 0,
        migrated,
        purged,
        summaryWritten: marker?.summaryWritten ?? true,
        checkedAt: new Date().toISOString(),
      });
      return;
    }

    const seen = new Set<string>();
    const deduped = legacy.filter((entry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    });
    const kept = deduped.filter((entry) => entry.operation !== "index_persist");
    purged = deduped.length - kept.length;
    migrated = kept.length;

    try {
      const months = new Set<string>();
      await inParallel(kept, AUDIT_MIGRATION_COPY_CONCURRENCY, async (entry) => {
        const month = auditMonthOf(entry.timestamp);
        await kv.set(KV.auditMonth(month), entry.id, entry);
        months.add(month);
      });
      for (const month of months) await markAuditMonth(kv, month);
    } catch (err) {
      logger.warn(
        "audit migration stopped before finishing the copy pass; it resumes on the next boot",
        { error: err instanceof Error ? err.message : String(err) },
      );
      return;
    }

    await writeAuditMigrationState(kv, {
      status: "copied",
      safeToListLegacy: false,
      legacySizeBytes: probe.sizeBytes,
      migrated,
      purged,
      summaryWritten: false,
      checkedAt: new Date().toISOString(),
    });
  }

  await sleep(await runDeleteDelayMs());

  let remaining: AuditEntry[];
  try {
    remaining = await collectAll<AuditEntry>(kv, KV.audit);
  } catch (err) {
    logger.warn(
      "audit migration could not re-read the legacy audit log before deleting; it resumes on the next boot",
      { error: err instanceof Error ? err.message : String(err) },
    );
    return;
  }

  try {
    await inParallel(
      remaining.slice().reverse(),
      AUDIT_MIGRATION_DELETE_CONCURRENCY,
      async (entry) => {
        await kv.delete(KV.audit, entry.id);
      },
    );
  } catch (err) {
    logger.warn(
      "audit migration stopped before finishing the delete pass; it resumes on the next boot",
      { error: err instanceof Error ? err.message : String(err) },
    );
    return;
  }

  await withKeyedLock(AUDIT_MIGRATION_LOCK, async () => {
    const current = await readAuditMigrationState(kv);
    if (current?.summaryWritten) return;
    if (purged > 0) {
      await safeAudit(kv, "audit_migrate", AUDIT_MIGRATE_FUNCTION_ID, [], {
        reason: "index_persist rows predate opt-in auditing",
        purged,
        migrated,
      });
    }
    await writeAuditMigrationState(kv, {
      status: "done",
      safeToListLegacy: true,
      legacySizeBytes: 0,
      migrated,
      purged,
      summaryWritten: true,
      checkedAt: new Date().toISOString(),
    });
  });

  logger.info("audit log moved to monthly scopes", { migrated, purged });
}

export async function runAuditRetentionSweep(
  kv: StateKV,
  retentionMonths: number,
): Promise<{ droppedMonths: string[]; droppedRows: number }> {
  if (!Number.isFinite(retentionMonths) || retentionMonths <= 0) {
    return { droppedMonths: [], droppedRows: 0 };
  }

  const months = await readAuditMonthIndex(kv);
  const cutoff = monthNMonthsAgo(retentionMonths);
  const toDrop = months.filter((month) => month < cutoff).sort();
  if (toDrop.length === 0) {
    return { droppedMonths: [], droppedRows: 0 };
  }

  let droppedRows = 0;
  for (const month of toDrop) {
    const rows = await collectAll<AuditEntry>(kv, KV.auditMonth(month));
    for (const row of rows.slice().reverse()) {
      await kv.delete(KV.auditMonth(month), row.id);
      droppedRows++;
    }
  }

  await withKeyedLock(AUDIT_MONTHS_LOCK, async () => {
    const current = await readAuditMonthIndex(kv);
    const remaining = current.filter((month) => !toDrop.includes(month)).sort();
    await kv.set(KV.auditMonths, "index", { months: remaining });
  });

  return { droppedMonths: toDrop, droppedRows };
}
