import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { readEnvFileValue } from "../secret-store.js";
import { resolveDataDir } from "../cli-data-dir.js";
import { scrubRecord } from "../functions/privacy.js";
import { safeSessionId } from "../utils/utf16.js";
import { codexEvent, legacyTurnSlot, spoolDeliveryKey, versionedTurn } from "./event-id.js";

export interface SpoolRecord {
  v: 1;
  eventId: string;
  spooledAt: string;
  // Acknowledging a delivery renews its recovery window, never its forget fence.
  ackAtMs?: number;
  /** Original on-disk size, used only when requeueing an acknowledged line. */
  ackBytes?: number;
  reason: string;
  attempts: number;
  body: Record<string, unknown>;
  bootId?: string;
}

export interface SentMark {
  bootId: string;
  durableAfterMs: number;
}

export interface SentReconcile {
  released: number;
  requeued: number;
}

export interface SpoolPolicy {
  enabled: boolean;
  maxBytes: number;
  maxAgeMs: number;
  maxRecordBytes: number;
}

export interface SpoolStats {
  spooled: number;
  dropped: number;
  droppedBytes: number;
  expired: number;
  delivered: number;
  duplicates: number;
  rejected: number;
  lastSpooledAt?: string;
  lastSpoolReason?: string;
  lastDropAt?: string;
  lastDropReason?: string;
  lastDrainAt?: string;
  lastDrainDelivered?: number;
  lastDrainDuplicates?: number;
  lastDrainRejected?: number;
  lastDrainRemaining?: number;
  lastDrainUnreadable?: number;
  lastDrainError?: string;
}

export interface SpoolPaths {
  dir: string;
  name: string;
  file: string;
  lock: string;
  drainLock: string;
  stats: string;
}

export interface SpoolSummary {
  enabled: boolean;
  path: string;
  promptPath?: string;
  records: number;
  bytes: number;
  oldestAt: string | null;
  retained: number;
  retainedBytes: number;
  unreadable: number;
  maxBytes: number;
  maxAgeHours: number;
  stats: SpoolStats;
}

export type SendOutcome = "delivered" | "duplicate" | "rejected" | "retry" | "retry-record";
export type Delivery = { outcome: SendOutcome; mark: SentMark | null };
type DrainOutcome = SendOutcome | "deferred";

export function isDeferredPrompt(code: unknown): boolean {
  return code === "ambiguous_prompt" || code === "prompt_identity" || code === "handoff_capacity";
}

function rejectionBody(body: unknown) {
  let value = body;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return false; }
  }
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.status !== "rejected") return false;
  if (record.retryable !== true) return "rejected";
  return isDeferredPrompt(record.code) ? "retry-record" : false;
}

// A legacy daemon must reject the request before it can store a different
// observation. Never fall back to the unversioned route for these turns.
export function observePath(body: Record<string, unknown>) {
  return versionedTurn(body.eventId, body) ? "/codex/observe" : "/observe";
}

export function sendOutcome(status: number, body: unknown, request?: Record<string, unknown>): SendOutcome {
  const prompt = request && versionedTurn(request.eventId, request);
  if (prompt && (status === 404 || status === 405)) return "retry-record";
  if (status >= 200 && status < 300) {
    if (prompt) {
      // A v1 duplicate can acknowledge a different prompt in this turn.
      try {
        const reply = typeof body === "string" ? JSON.parse(body) : body;
        // Padded v1 requests retain their raw key on the wire, but the
        // upgraded daemon acknowledges the canonical content address.
        const expected = prompt === "padded"
          ? codexEvent(String(request.project).trim(), String(request.sessionId).trim(), String(request.hookType),
              request.data as Record<string, unknown>)?.eventId
          : request.eventId;
        if (!expected || (reply as { eventId?: unknown } | null)?.eventId !== expected) return "retry-record";
      } catch { return "retry-record"; }
    }
    return status === 200 || (body as { status?: unknown } | null)?.status === "duplicate" ? "duplicate" : "delivered";
  }
  if (status === 413) return "rejected";
  if (status === 400 || status === 422 || status === 503) {
    const reason = rejectionBody(body);
    if (status === 503) return reason === "retry-record" ? reason : "retry";
    if (reason === "rejected") return reason;
  }
  return "retry";
}

export interface DrainResult {
  claimed: number;
  delivered: number;
  duplicates: number;
  rejected: number;
  expired: number;
  corrupt: number;
  unreadable: number;
  remaining: number;
  error?: string;
  skipped?: "locked" | "empty" | "disabled";
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MIN_MAX_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = 256 * 1024;
const MAX_RETAINED_RECORD_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_AGE_HOURS = 168;
const LOCK_STALE_MS = 10_000;
const DRAIN_LOCK_STALE_MS = 120_000;
// Leave time for the CLI's last 10s request, recovery writes and claim cleanup.
const DRAIN_SEND_WINDOW_MS = DRAIN_LOCK_STALE_MS - 20_000;
const ORPHAN_CLAIM_MS = 120_000;
const LOCK_WAIT_MS = 500;
const IMAGE_PLACEHOLDER = "[image dropped from capture spool]";
const BOOT_ID_RE = /^[A-Za-z0-9]{8,64}$/;
const SENT_FILE_RE = /^([A-Za-z0-9]{8,64})-(\d+)(?:\.held)?\.jsonl$/;
const SENT_BUCKET_MS = 1000;
// Cover the maximum one-hour state flush interval plus its safety margin.
const MAX_DURABLE_AFTER_MS = 61 * 60_000;

function emptyStats(): SpoolStats {
  return { spooled: 0, dropped: 0, droppedBytes: 0, expired: 0, delivered: 0, duplicates: 0, rejected: 0 };
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
  const n = parseInt(raw.trim(), 10);
  return n > 0 ? n : fallback;
}

export function spoolPolicy(env: NodeJS.ProcessEnv = process.env): SpoolPolicy {
  const retained = (env.AGENTMEMORY_RETAIN_TURN_TEXT ??
    (env === process.env ? readEnvFileValue("AGENTMEMORY_RETAIN_TURN_TEXT") : "")) === "true";
  // A 24 MiB encoded request also needs the spool envelope and a retained delivery copy.
  const maxBytes = Math.max(MIN_MAX_BYTES, positiveInt(env["AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES"],
    retained ? 100 * 1024 * 1024 : DEFAULT_MAX_BYTES));
  const maxAgeHours = positiveInt(env["AGENTMEMORY_CAPTURE_SPOOL_MAX_AGE_HOURS"], DEFAULT_MAX_AGE_HOURS);
  return {
    enabled: env["AGENTMEMORY_CAPTURE_SPOOL"] !== "false",
    maxBytes,
    maxAgeMs: maxAgeHours * 3600_000,
    maxRecordBytes: retained ? Math.min(MAX_RETAINED_RECORD_BYTES, maxBytes) : Math.min(MAX_RECORD_BYTES, Math.floor(maxBytes / 4)),
  };
}

export function spoolDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env["AGENTMEMORY_CAPTURE_SPOOL_DIR"];
  if (explicit && explicit.trim()) return resolve(explicit.trim());
  return join(resolveDataDir({ args: [], env, adoptLegacy: false }).dataDir, "capture-spool");
}

// The shared local-port spool is also consumed by older workers. Keep endpoint-bound
// captures out of it without exposing a potentially sensitive base path on disk.
export function endpointSpoolDir(url: string, root = spoolDir()): string {
  const endpoint = new URL(url).href.replace(/\/+$/, "");
  return join(root, "endpoint-" + createHash("sha256").update(endpoint).digest("hex"));
}

// Only Harness writes endpoint folders. Its older captures have no agentId.
function withQueueAgent(record: SpoolRecord, dir: string): SpoolRecord {
  if (!/^endpoint-[0-9a-f]{64}$/.test(basename(dir))) return record;
  const { agentId } = record.body;
  if (typeof agentId === "string" && agentId.trim()) return record;
  return { ...record, body: { ...record.body, agentId: "dsh" } };
}

export function spoolReadDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const current = spoolDir(env);
  const explicit = env["AGENTMEMORY_CAPTURE_SPOOL_DIR"];
  if (explicit && explicit.trim()) return [current];
  const resolution = resolveDataDir({ args: [], env });
  const legacy = join(resolution.ignoredLegacy ?? resolution.dataDir, "capture-spool");
  return legacy !== current && existsSync(legacy) ? [current, legacy] : [current];
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

export function spoolTargetName(url: string): string {
  try {
    const u = new URL(url);
    const host = LOOPBACK.has(u.hostname) ? "local" : u.hostname.toLowerCase().replace(/[^a-z0-9.-]/g, "_");
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    return `${host}-${port}`;
  } catch {
    return "local-3111";
  }
}

// Queue names and suffixes are ASCII. Keep every existing filename that fits
// in 255 bytes. The prefix "~" cannot occur in a sanitized host.
function compactName(name: string): string {
  return "~" + createHash("sha256").update(name).digest("hex");
}

function spoolFile({ dir, name }: Pick<SpoolPaths, "dir" | "name">, suffix: string): string {
  return join(dir, (name.length + suffix.length <= 255 ? name : compactName(name)) + suffix);
}

export function spoolPaths(url: string, dir: string = spoolDir()): SpoolPaths {
  const target = { dir, name: spoolTargetName(url) };
  return {
    ...target,
    file: spoolFile(target, ".jsonl"),
    lock: spoolFile(target, ".lock"),
    drainLock: spoolFile(target, ".drain.lock"),
    stats: spoolFile(target, ".stats.json"),
  };
}

// Keep content-addressed prompts outside the filenames a turn-wide
// worker can claim on rollback. Both files share locks, stats and quota.
function promptPaths(paths: SpoolPaths): SpoolPaths {
  const prompt = { ...paths, name: paths.name + ".prompts" };
  prompt.file = spoolFile(prompt, ".jsonl");
  return prompt;
}

function queues(paths: SpoolPaths) {
  return [paths, promptPaths(paths)];
}

function queueFor(paths: SpoolPaths, rec: Pick<SpoolRecord, "eventId" | "body">) {
  return versionedTurn(rec.eventId, rec.body) ? promptPaths(paths) : paths;
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function tryLock(path: string, staleMs: number): boolean {
  try {
    const fd = openSync(path, "wx", 0o600);
    writeSync(fd, `${process.pid}\n`);
    closeSync(fd);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
    try {
      if (Date.now() - statSync(path).mtimeMs > staleMs) unlinkSync(path);
    } catch {}
    return false;
  }
}

function releaseLock(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}

function withLock<T>(path: string, fn: (locked: boolean, owns: () => boolean) => T, waitMs = LOCK_WAIT_MS): T {
  const deadline = Date.now() + waitMs;
  let locked = tryLock(path, LOCK_STALE_MS);
  while (!locked && Date.now() < deadline) {
    sleepSync(5);
    locked = tryLock(path, LOCK_STALE_MS);
  }
  // A clock change does not transfer ownership of a synchronous write.
  const owns = locked ? ownsFile(path) : () => false;
  try {
    return fn(locked, owns);
  } finally {
    if (owns()) releaseLock(path);
  }
}

export function readSpoolStats(paths: SpoolPaths): SpoolStats {
  try {
    const parsed = JSON.parse(readFileSync(paths.stats, "utf-8")) as Partial<SpoolStats>;
    return { ...emptyStats(), ...parsed };
  } catch {
    return emptyStats();
  }
}

function writeStats(paths: SpoolPaths, patch: (stats: SpoolStats) => void): void {
  const tmp = spoolFile(paths, `.stats.json.${process.pid}.tmp`);
  try {
    const stats = readSpoolStats(paths);
    patch(stats);
    writeFileSync(tmp, JSON.stringify(stats), { mode: 0o600 });
    renameSync(tmp, paths.stats);
  } catch {
    rmSync(tmp, { force: true });
  }
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function withoutImage(body: Record<string, unknown>): Record<string, unknown> {
  const data = body["data"];
  if (!data || typeof data !== "object" || Array.isArray(data)) return body;
  const d = data as Record<string, unknown>;
  if (d["image_data"] === undefined) return body;
  return { ...body, data: { ...d, image_data: IMAGE_PLACEHOLDER } };
}

// V1 hooks expire copies from spooledAt and identify protected copies by
// reason. An acknowledged copy stores its original queue time in "at":
// a 13-digit timestamp fits exactly in the space for v:1 and attempts:0.
type PackedAck = { at?: number | string; sent?: number; held?: number; n?: number; q?: unknown };

type PrivateAck = [session: string, project: string, cwd: string, timestamp: string, turn: string,
  prompt: string, shared: number, end: number, hashes: string, extra: Record<string, unknown>];

function validPrivateAck(q: unknown): q is PrivateAck {
  if (!Array.isArray(q) || q.length !== 10) return false;
  const [session, project, cwd, timestamp, turn, prompt, shared, end, hashes, extra] = q;
  return [session, project, cwd, timestamp, turn, prompt].every(v => typeof v === "string") &&
    Number.isSafeInteger(shared) && shared >= 0 && shared <= prompt.length &&
    Number.isSafeInteger(end) && end >= "[REDACTED]".length &&
    typeof hashes === "string" && /^[\w-]{86}$/.test(hashes) &&
    !!extra && typeof extra === "object" && !Array.isArray(extra);
}

// A v1 prompt may occupy the entire record budget. For a tight recovery
// copy, store the content ID once and the two comparison hashes in base64url.
// Keep the original deletion cutoff, retry counter and optional fields.
function packPrivateAck(rec: SpoolRecord) {
  const { eventId, hookType, sessionId, legacySessionJson, project, cwd, timestamp, data, ...body } = rec.body;
  if (eventId !== rec.eventId || hookType !== "prompt_submit" || versionedTurn(eventId, rec.body) !== "content") return;
  const { turn_id, prompt, queuedPrivateHint, ...extra } = data as Record<string, unknown>;
  if (!queuedPrivateHint || typeof queuedPrivateHint !== "object") return;
  const { digest, prefix, shared, end } = queuedPrivateHint as Record<string, unknown>;
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest) ||
      typeof prefix !== "string" || !/^[0-9a-f]{64}$/.test(prefix)) return;
  // The queue address also identifies the trimmed destination. Only fold
  // these fields if unpacking the original spelling is lossless.
  let session = sessionId;
  if (typeof legacySessionJson === "string") {
    try { session = JSON.parse(legacySessionJson); } catch { return; }
  }
  if (typeof session !== "string" || safeSessionId(session.trim()) !== sessionId ||
      (session.trim() === session ? undefined : JSON.stringify(session)) !== legacySessionJson) return;
  const hashes = Buffer.from(digest + prefix, "hex").toString("base64url");
  const q = [session, project, cwd, timestamp, turn_id, prompt, shared, end, hashes, extra];
  return validPrivateAck(q) ? { body, q } : undefined;
}

function unpackPrivateAck(rec: SpoolRecord, q: unknown) {
  if (!validPrivateAck(q)) throw new Error("Invalid private replay");
  const [session, project, cwd, timestamp, turn_id, prompt, shared, end, hashes, extra] = q;
  const hex = Buffer.from(hashes, "base64url").toString("hex");
  const queuedPrivateHint = { digest: hex.slice(0, 64), prefix: hex.slice(64), shared, end };
  rec.body = { ...rec.body, eventId: rec.eventId, hookType: "prompt_submit", project, cwd, timestamp,
    sessionId: safeSessionId(session.trim()), ...(session !== session.trim() ? { legacySessionJson: JSON.stringify(session) } : {}),
    data: { ...extra, turn_id, prompt, queuedPrivateHint } };
  if (versionedTurn(rec.eventId, rec.body) !== "content") throw new Error("Invalid private replay ID");
}

function encodeRecord(rec: SpoolRecord, keepAttempts = false, limit = rec.ackBytes ?? Infinity): string {
  if (rec.ackAtMs === undefined) return JSON.stringify(rec);
  const { v: _v, ackAtMs, ackBytes: _bytes, bootId, spooledAt, attempts, ...rest } = rec;
  const copy = {
    ...rest, spooledAt: new Date(ackAtMs).toISOString(),
    ...(bootId ? { v: 1, bootId } : {}),
    ...(attempts || keepAttempts ? { attempts } : {}),
  };
  const at = Date.parse(spooledAt);
  const line = JSON.stringify({ ...copy, at });
  if (!Number.isFinite(limit) || Buffer.byteLength(line) + 1 <= limit) return line;
  // The preview format has two fewer bytes than v1. Use the elapsed
  // milliseconds and retry count in base 36, reserving the original width
  // so a v1 hook still has its replacement credit after a failed send.
  const elapsed = (ackAtMs - at).toString(36);
  const minimal = { ...rest, ...packPrivateAck(rec), spooledAt: copy.spooledAt };
  const overhead = Buffer.byteLength(JSON.stringify({ ...minimal, at: "" })) + 1;
  const width = Math.max(1, Math.min(11, limit - overhead) - elapsed.length - 1);
  // This counter is diagnostic only. Saturate it before displacing payload.
  const count = Math.min(attempts, 36 ** width - 1).toString(36).padStart(width, "0");
  return JSON.stringify({ ...minimal, at: elapsed + "." + count });
}

function parseLines(text: string, onRecord?: (record: SpoolRecord, bytes: number) => void, requireV1 = false): { records: SpoolRecord[]; corrupt: number } {
  const records: SpoolRecord[] = [];
  let corrupt = 0;
  const lines = text.split("\n");
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as SpoolRecord & PackedAck;
      if (rec && typeof rec.eventId === "string" && rec.body && typeof rec.body === "object") {
        // Compact ACKs may omit v. An unknown explicit version must never
        // be upgraded to v1 just because it includes a packed timestamp.
        const earlyAck = rec.reason === undefined && (rec.sent !== undefined || rec.held !== undefined);
        if (requireV1 && rec.v !== 1 && (rec.v !== undefined || (rec.at === undefined && !earlyAck))) {
          corrupt++;
          continue;
        }
        if (rec.at !== undefined) {
          if (rec.q !== undefined) {
            unpackPrivateAck(rec, rec.q);
            delete rec.q;
          }
          const ack = Date.parse(rec.spooledAt);
          const packed = typeof rec.at === "string" && /^(-?[0-9a-z]+)\.([0-9a-z]+)$/.exec(rec.at);
          const at = packed ? ack - parseInt(packed[1]!, 36) : rec.at;
          if (!Number.isFinite(ack) || typeof at !== "number" || !Number.isSafeInteger(at)) throw new Error("Invalid spool time");
          if (packed && packed[2]) {
            rec.attempts = parseInt(packed[2], 36) + (rec.attempts ?? 0);
            if (!Number.isSafeInteger(rec.attempts)) throw new Error("Invalid retry count");
          }
          rec.v = 1;
          rec.ackAtMs = ack;
          rec.spooledAt = new Date(at).toISOString();
          rec.attempts ??= 0;
          delete rec.at;
        } else if (earlyAck) {
          // Earlier packed copies kept the queue time in spooledAt.
          const ack = rec.held ?? rec.sent;
          if (typeof ack !== "number" || !Number.isSafeInteger(ack)) throw new Error("Invalid acknowledgment time");
          rec.ackAtMs = ack;
          rec.reason = rec.held !== undefined ? "held" : "sent";
          rec.attempts = rec.attempts ?? rec.n ?? 0;
          delete rec.sent;
          delete rec.held;
          delete rec.n;
        }
        const bytes = Buffer.byteLength(line) + (i < lines.length - 1 ? 1 : 0);
        if (rec.ackAtMs !== undefined) rec.ackBytes = bytes;
        records.push(rec);
        onRecord?.(rec, bytes);
      } else corrupt++;
    } catch {
      corrupt++;
    }
  }
  return { records, corrupt };
}

function isExpired(rec: SpoolRecord, policy: SpoolPolicy, now: number): boolean {
  const at = rec.ackAtMs ?? Date.parse(rec.spooledAt);
  return Number.isFinite(at) && now - at > policy.maxAgeMs;
}

function serialize(records: SpoolRecord[]): string {
  return records.map(rec => encodeRecord(rec, !!rec.bootId)).join("\n") + (records.length ? "\n" : "");
}

function rewriteLocked(paths: SpoolPaths, contents: string | Buffer, current?: () => boolean, claim = false): void {
  const tmp = join(paths.dir, `.spool-${randomUUID()}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // The survivors were already eligible. Do not restart orphan aging.
    if (claim) utimesSync(tmp, 0, 0);
    if (current && !current()) throw new Error("Capture spool changed during expiry.");
    renameSync(tmp, paths.file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function pruneExpiredLocked(paths: SpoolPaths, policy: SpoolPolicy, owns: () => boolean, claim = false): number {
  if (!existsSync(paths.file)) return 0;
  const sameFile = ownsFile(paths.file);
  const current = () => owns() && sameFile();
  let bytes: Buffer;
  try {
    bytes = readFileSync(paths.file);
  } catch {
    // Keep charging this file in heldBytes. Other queues can still free space.
    return 0;
  }
  const now = Date.now();
  // Compact in memory, skipping only independently verified expired rows.
  // Copy survivors verbatim: even a torn UTF-8 tail must survive a rewrite.
  let kept = 0;
  let expired = 0;
  for (let start = 0; start < bytes.length;) {
    const lf = bytes.indexOf(10, start);
    const end = lf < 0 ? bytes.length : lf + 1;
    const line = bytes.subarray(start, end);
    const record = isUtf8(line) ? parseLines(line.toString("utf8"), undefined, true).records[0] : undefined;
    if (record && validQueueTime(record) && isExpired(record, policy, now)) {
      expired++;
    } else {
      if (kept !== start) bytes.copyWithin(kept, start, end);
      kept += end - start;
    }
    start = end;
  }
  if (!expired) return 0;
  if (!current()) throw new Error("Capture spool changed during expiry.");
  if (claim && !kept) unlinkSync(paths.file);
  else rewriteLocked(paths, bytes.subarray(0, kept), current, claim);
  return expired;
}

function validQueueTime(record: SpoolRecord): boolean {
  if (typeof record.spooledAt !== "string") return false;
  const at = Date.parse(record.spooledAt);
  return Number.isFinite(at) && new Date(at).toISOString() === record.spooledAt;
}

// A scoped repair may leave a sealed requeue or an ordinary claim if it
// aborts on corrupt input. Expire both under pressure after the orphan grace period.
function heldAfterExpiry(paths: SpoolPaths, policy: SpoolPolicy, bytes: number, ownsAppend: () => boolean): number {
  const held = heldBytes(paths);
  if (held + bytes <= policy.maxBytes) return held;
  const active = queues(paths);
  let expired = 0;
  for (const queue of active) expired += pruneExpiredLocked(queue, policy, ownsAppend);
  const files = active.flatMap(q => eligibleClaims(q));
  // Drainers take these locks in the opposite order. Never wait here.
  if (files.length && tryLock(paths.drainLock, DRAIN_LOCK_STALE_MS)) {
    const ownsDrain = ownsFile(paths.drainLock);
    try {
      for (const { file } of files) {
        expired += pruneExpiredLocked({ ...paths, file }, policy, () => ownsDrain() && ownsAppend(), true);
      }
    } finally {
      if (ownsDrain()) releaseLock(paths.drainLock);
    }
  }
  if (!ownsAppend()) throw new Error("Capture spool lock changed during expiry.");
  if (expired) writeStats(paths, s => void (s.expired += expired));
  return heldBytes(paths);
}

// A partial JSON line must not absorb the next record. Account for its
// delimiter before evicting ACKs or choosing an encoding, then recheck
// the open destination when appending.
function delimiterBytes(file: string | number): number {
  if (typeof file === "string") {
    if (!existsSync(file)) return 0;
    const fd = openSync(file, "r");
    try { return delimiterBytes(fd); } finally { closeSync(fd); }
  }
  const size = fstatSync(file).size;
  if (!size) return 0;
  const tail = Buffer.alloc(1);
  if (readSync(file, tail, 0, 1, size - 1) !== 1) throw new Error("Capture spool changed during append.");
  return tail[0] === 10 ? 0 : 1;
}

function appendLine(file: string, line: string, available: number, sync: boolean): boolean {
  const fd = openSync(file, "a+", 0o600);
  try {
    if (delimiterBytes(fd)) {
      if (Buffer.byteLength(line) + 1 > available) return false;
      line = "\n" + line;
    }
    writeFileSync(fd, line);
    if (sync) fsyncSync(fd);
    return true;
  } finally {
    closeSync(fd);
  }
}

export interface AppendResult {
  spooled: boolean;
  dropped?: "disabled" | "too-large" | "full" | "error";
}

export function appendSpool(
  url: string,
  eventId: string,
  body: Record<string, unknown>,
  reason: string,
  options: { policy?: SpoolPolicy; dir?: string; attempts?: number } = {},
): AppendResult {
  const policy = options.policy ?? spoolPolicy();
  if (!policy.enabled) return { spooled: false, dropped: "disabled" };
  const paths = spoolPaths(url, options.dir);
  const note = (dropReason: NonNullable<AppendResult["dropped"]>, bytes: number) => {
    writeStats(paths, (s) => {
      s.dropped++;
      s.droppedBytes += bytes;
      s.lastDropAt = new Date().toISOString();
      s.lastDropReason = dropReason;
    });
    return { spooled: false, dropped: dropReason } as AppendResult;
  };
  try {
    ensureDir(paths.dir);
    const record: SpoolRecord = {
      v: 1,
      eventId,
      spooledAt: new Date().toISOString(),
      reason,
      attempts: options.attempts ?? 0,
      body: scrubRecord(JSON.parse(JSON.stringify(body)), { scrubKeys: true }),
    };
    let line = JSON.stringify(record) + "\n";
    if (Buffer.byteLength(line) > policy.maxRecordBytes) {
      record.body = withoutImage(record.body);
      line = JSON.stringify(record) + "\n";
    }
    const bytes = Buffer.byteLength(line);
    if (bytes > policy.maxRecordBytes) return note("too-large", bytes);
    return withLock(paths.lock, (locked, owns) => {
      const file = queueFor(paths, record).file;
      const held = locked ? heldAfterExpiry(paths, policy, bytes + 1, owns) : heldBytes(paths);
      if (locked && !owns()) return note("error", bytes);
      const over = held + bytes - policy.maxBytes;
      if (locked && held <= policy.maxBytes && over >= 0 && !drainInProgress(url, paths.dir)) {
        const need = over + delimiterBytes(file);
        if (need > 0) evictSent(paths, need, policy.maxRecordBytes);
      }
      const available = policy.maxBytes - heldBytes(paths);
      if (bytes > available) return note("full", bytes);
      if (locked && !owns()) return note("error", bytes);
      if (!appendLine(file, line, available, true)) return note("full", bytes);
      writeStats(paths, (s) => {
        s.spooled++;
        s.lastSpooledAt = record.spooledAt;
        s.lastSpoolReason = reason;
      });
      return { spooled: true } as AppendResult;
    });
  } catch {
    return { spooled: false, dropped: "error" };
  }
}

interface SentSegment {
  file: string;
  bootId: string;
  dueAt: number;
  bytes: number;
}

function spoolEntries(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

function* segments(paths: SpoolPaths, kind: ".sent-" | ".draining-", entries = spoolEntries(paths.dir)) {
  const prefix = paths.name + kind;
  let compact: string | undefined;
  for (const entry of entries) {
    if (!entry.endsWith(".jsonl")) continue;
    const start = entry.startsWith("~") ? (compact ??= compactName(paths.name) + kind) : prefix;
    if (entry.startsWith(start)) yield { file: join(paths.dir, entry), suffix: entry.slice(start.length) };
  }
}

function listSent(paths: SpoolPaths, entries?: string[]): SentSegment[] {
  const sent: SentSegment[] = [];
  for (const { file, suffix } of segments(paths, ".sent-", entries)) {
    const match = suffix.match(SENT_FILE_RE);
    if (match) sent.push({ file, bootId: match[1]!, dueAt: Number(match[2]), bytes: fileSize(file) });
  }
  return sent;
}

interface ClaimFile {
  file: string;
  bytes: number;
  mtimeMs: number;
}

function listClaims(paths: SpoolPaths, entries?: string[]): ClaimFile[] {
  const claims: ClaimFile[] = [];
  for (const { file } of segments(paths, ".draining-", entries)) {
    try {
      const stat = statSync(file);
      claims.push({ file, bytes: stat.size, mtimeMs: stat.mtimeMs });
    } catch {}
  }
  return claims;
}

function heldBytes(paths: SpoolPaths): number {
  const entries = spoolEntries(paths.dir);
  let bytes = 0;
  for (const queue of queues(paths)) {
    bytes += fileSize(queue.file);
    for (const claim of listClaims(queue, entries)) bytes += claim.bytes;
    for (const seg of listSent(queue, entries)) bytes += seg.bytes;
  }
  return bytes;
}

function evictSent(paths: SpoolPaths, need: number, maxRecordBytes: number): void {
  const files: string[] = [];
  const entries = spoolEntries(paths.dir);
  for (const seg of queues(paths).flatMap(queue => listSent(queue, entries)).sort((a, b) => a.dueAt - b.dueAt)) {
    if (seg.file.endsWith(".held.jsonl")) continue;
    // A later writer can have a larger limit. Only a matching boot can release a held copy.
    try {
      const lines = readFileSync(seg.file, "utf-8").split("\n");
      if (lines.some(line => line && (Buffer.byteLength(line) + 1 > maxRecordBytes || JSON.parse(line).reason === "held"))) continue;
    } catch {
      continue;
    }
    files.push(seg.file);
    need -= seg.bytes;
    if (need <= 0) break;
  }
  if (need > 0) return;
  for (const file of files) {
    try {
      unlinkSync(file);
    } catch {}
  }
}

export function parseSentMark(body: unknown): SentMark | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const bootId = (body as Record<string, unknown>)["bootId"];
  const after = (body as Record<string, unknown>)["durableAfterMs"];
  if (typeof bootId !== "string" || !BOOT_ID_RE.test(bootId)) return null;
  if (typeof after !== "number" || !Number.isFinite(after) || after < 0) return null;
  return { bootId, durableAfterMs: Math.min(Math.ceil(after), MAX_DURABLE_AFTER_MS) };
}

export type RetainOutcome = "retained" | "skipped" | "failed";

// Retry counts, old boot IDs and delivery errors are not part of a new recovery copy.
function recoveryCopy(
  eventId: string, body: Record<string, unknown>, now: number, maxRecordBytes: number,
  mode: "live" | "replay" | "held", spooledAt?: string,
) {
  const record: SpoolRecord = {
    v: 1,
    eventId,
    spooledAt: spooledAt ?? new Date(now).toISOString(),
    // Budget the packed copy before sending. Stamp it again after the ACK.
    ...(mode !== "live" ? { ackAtMs: now } : {}),
    reason: mode === "held" ? "held" : "sent",
    attempts: 0,
    body: scrubRecord(JSON.parse(JSON.stringify(body)), { scrubKeys: true }),
  };
  let compact = encodeRecord(record, false, maxRecordBytes) + "\n";
  if (mode === "live" && Buffer.byteLength(compact) > maxRecordBytes) {
    record.body = withoutImage(record.body);
    compact = encodeRecord(record) + "\n";
  }
  return Buffer.byteLength(compact) <= maxRecordBytes ? record : null;
}

function saveRecoveryCopy(
  paths: SpoolPaths,
  copy: NonNullable<ReturnType<typeof recoveryCopy>>,
  mark: SentMark,
  policy: SpoolPolicy,
  now: number,
  replacement?: { bytes: number; valid: () => boolean },
): RetainOutcome {
  if (!policy.enabled || !BOOT_ID_RE.test(mark.bootId)) return "skipped";
  try {
    ensureDir(paths.dir);
    const dueAt = Math.ceil((now + mark.durableAfterMs) / SENT_BUCKET_MS) * SENT_BUCKET_MS;
    // Older writers evict any segment they recognize, without inspecting the rows.
    const suffix = copy.reason === "held" ? ".held.jsonl" : ".jsonl";
    const file = spoolFile(queueFor(paths, copy), `.sent-${mark.bootId}-${dueAt}${suffix}`);
    const full = encodeRecord({ ...copy, bootId: mark.bootId }, true) + "\n";
    return withLock(paths.lock, (locked, owns) => {
      if (!locked || (replacement && !replacement.valid())) return "failed";
      // A replay may replace its own admitted line. Fresh writes count every claim.
      const bytes = Buffer.byteLength(full);
      const held = replacement ? heldBytes(paths) : heldAfterExpiry(paths, policy, bytes + 1, owns);
      const credit = replacement?.bytes ?? 0;
      const available = policy.maxBytes - held + credit;
      const delimiter = available <= bytes ? delimiterBytes(file) : 0;
      const budget = Math.min(policy.maxRecordBytes, available - delimiter);
      const limit = Math.max(credit - delimiter, budget);
      // The segment name carries the boot ID. Keep attempts:0 if it fits
      // so a v1 retry can increment it without growing the record.
      let line = full;
      if (Buffer.byteLength(line) > budget) {
        line = encodeRecord(copy, true) + "\n";
        if (copy.ackAtMs !== undefined && Buffer.byteLength(line) > budget) {
          line = encodeRecord(copy, false, limit) + "\n";
        }
      }
      if (Buffer.byteLength(line) > limit || !owns()) return "failed";
      return appendLine(file, line, Math.max(credit, available), !!replacement?.bytes) ? "retained" : "failed";
    });
  } catch {
    return "failed";
  }
}

export function retainSentOutcome(
  url: string,
  eventId: string,
  body: Record<string, unknown>,
  mark: SentMark,
  options: { policy?: SpoolPolicy; dir?: string; now?: number } = {},
): RetainOutcome {
  const policy = options.policy ?? spoolPolicy();
  if (!policy.enabled || !BOOT_ID_RE.test(mark.bootId)) return "skipped";
  const now = options.now ?? Date.now();
  try {
    const copy = recoveryCopy(eventId, body, now, policy.maxRecordBytes, "live");
    return copy ? saveRecoveryCopy(spoolPaths(url, options.dir), copy, mark, policy, now) : "skipped";
  } catch {
    return "failed";
  }
}

export function retainSent(
  url: string,
  eventId: string,
  body: Record<string, unknown>,
  mark: SentMark,
  options: { policy?: SpoolPolicy; dir?: string; now?: number } = {},
): boolean {
  return retainSentOutcome(url, eventId, body, mark, options) === "retained";
}

export function reconcileSent(
  url: string,
  bootId: string | null,
  options: { policy?: SpoolPolicy; dir?: string; now?: number; releaseOnly?: boolean } = {},
): SentReconcile {
  const result: SentReconcile = { released: 0, requeued: 0 };
  const policy = options.policy ?? spoolPolicy();
  if (!policy.enabled) return result;
  const paths = spoolPaths(url, options.dir);
  const now = options.now ?? Date.now();
  for (const queue of queues(paths)) for (const seg of listSent(queue)) {
    if (seg.bootId === bootId) {
      if (seg.dueAt > now) continue;
      try {
        unlinkSync(seg.file);
        result.released++;
      } catch {}
      continue;
    }
    if (options.releaseOnly) continue;
    const target = spoolFile(queue, `.draining-${process.pid}-${now}-${result.requeued}.jsonl`);
    try {
      renameSync(seg.file, target);
    } catch {
      continue;
    }
    try {
      utimesSync(target, 0, 0);
    } catch {}
    result.requeued++;
  }
  return result;
}

function claimFiles(paths: SpoolPaths, pendingFirst = false): string[] {
  const claimed = eligibleClaims(paths).map((claim) => claim.file);
  if (fileSize(paths.file) > 0) {
    const target = spoolFile(paths, `.draining-${process.pid}-${Date.now()}.jsonl`);
    withLock(paths.lock, (locked) => {
      if (!locked) return;
      try {
        renameSync(paths.file, target);
        if (pendingFirst) claimed.unshift(target);
        else claimed.push(target);
      } catch {}
    });
  }
  return claimed;
}

function requeueLocked(paths: SpoolPaths, leftover: SpoolRecord[]): void {
  if (leftover.length === 0) return;
  const existing = existsSync(paths.file) ? parseLines(readFileSync(paths.file, "utf-8")).records : [];
  rewriteLocked(paths, serialize([...leftover, ...existing]));
}

function requeueUnlocked(paths: SpoolPaths, leftover: SpoolRecord[]): void {
  if (leftover.length === 0) return;
  const target = spoolFile(paths, `.draining-${process.pid}-${Date.now()}-requeue.jsonl`);
  const fd = openSync(target, "wx", 0o600);
  try {
    writeFileSync(fd, serialize(leftover));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    utimesSync(target, 0, 0);
  } catch {}
}

function eligibleClaims(paths: SpoolPaths, now = Date.now()): ClaimFile[] {
  return listClaims(paths).filter((claim) => now - claim.mtimeMs > ORPHAN_CLAIM_MS);
}

export function spoolHasRecords(url: string, dir?: string): boolean {
  const paths = spoolPaths(url, dir);
  return queues(paths).some(queue => fileSize(queue.file) > 0 || eligibleClaims(queue).length > 0);
}

export function drainInProgress(url: string, dir?: string): boolean {
  const paths = spoolPaths(url, dir);
  try {
    return Date.now() - statSync(paths.drainLock).mtimeMs < DRAIN_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function ownsFile(file: string, ttl?: number): () => boolean {
  const before = statSync(file, { throwIfNoEntry: false });
  return () => {
    if (!before || (ttl && Date.now() - before.mtimeMs >= ttl)) return false;
    try {
      const after = statSync(file);
      return before.dev === after.dev && before.ino === after.ino && before.size === after.size
        && before.ctimeMs === after.ctimeMs && before.mtimeMs === after.mtimeMs;
    } catch {
      return false;
    }
  };
}

// Only detached hooks wait. Coalesce the waiters and release their lock
// before the next claim, so a later append can always schedule its own turn.
async function waitForDrainLock(paths: SpoolPaths): Promise<boolean> {
  const waiter = spoolFile(paths, ".drain.lock.next");
  const end = Date.now() + DRAIN_LOCK_STALE_MS + 1_000;
  // tryLock removes expired files. Retry acquisition only for that case.
  const reserve = () => tryLock(waiter, DRAIN_LOCK_STALE_MS + 2_000);
  if (!reserve() && (existsSync(waiter) || !reserve())) return false;
  const ownsWait = ownsFile(waiter);
  try {
    while (Date.now() < end && ownsWait() && queues(paths).some(queue => fileSize(queue.file) > 0)) {
      if (tryLock(paths.drainLock, DRAIN_LOCK_STALE_MS)) return true;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return false;
  } finally {
    if (ownsWait()) releaseLock(waiter);
  }
}

export async function drainSpool(
  url: string,
  send: (record: SpoolRecord) => Promise<DrainOutcome | Delivery>,
  options: {
    policy?: SpoolPolicy;
    dir?: string;
    maxRecords?: number;
    deadlineMs?: number;
    waitForDrain?: boolean;
    replayRetained?: boolean;
    recovery?: { url: string; dir?: string };
    readCaptureStatus?: () => Promise<unknown>;
    releaseOnlyThrough?: number;
    /** Ineligible records stay queued without using the maxRecords budget. */
    eligible?: (record: SpoolRecord) => Promise<boolean>;
    /** Explicit transcript repair. Select under the drain lock, before deduplication. */
    recoverPrompt?: (record: SpoolRecord) => SpoolRecord | undefined;
  } = {},
): Promise<DrainResult> {
  const policy = options.policy ?? spoolPolicy();
  const result: DrainResult = { claimed: 0, delivered: 0, duplicates: 0, rejected: 0, expired: 0, corrupt: 0, unreadable: 0, remaining: 0 };
  const paths = spoolPaths(url, options.dir);
  const target = options.recovery ? spoolPaths(options.recovery.url, options.recovery.dir) : paths;
  const sameFile = paths.file === target.file;
  const migrating = options.replayRetained || (options.recovery && url !== options.recovery.url);
  if (!existsSync(paths.dir)) return { ...result, skipped: "empty" };
  try {
    ensureDir(paths.dir);
  } catch {}
  if (!tryLock(paths.drainLock, DRAIN_LOCK_STALE_MS) && !(options.waitForDrain && await waitForDrainLock(paths))) {
    return { ...result, skipped: "locked" };
  }
  const deadline = Date.now() + Math.min(options.deadlineMs || DRAIN_SEND_WINDOW_MS, DRAIN_SEND_WINDOW_MS);
  const ownsDrain = ownsFile(paths.drainLock, DRAIN_LOCK_STALE_MS);
  try {
    // An HTTP upgrade on the same port shares a queue with the destination's new acknowledgements.
    if (options.replayRetained && !sameFile) reconcileSent(url, null, { dir: paths.dir, policy });
    else if ((options.readCaptureStatus || options.replayRetained) && policy.enabled && queues(paths).some(queue => listSent(queue).length)) {
      const status = await options.readCaptureStatus?.() as { capture?: { durability?: unknown } } | undefined;
      if (!ownsDrain()) return { ...result, skipped: "locked" };
      const mark = parseSentMark(status?.capture?.durability);
      if (mark || options.replayRetained) {
        reconcileSent(url, mark?.bootId ?? null, {
          dir: paths.dir, policy, now: options.releaseOnlyThrough, releaseOnly: options.releaseOnlyThrough !== undefined,
        });
      }
    }
    // On older servers without boot status, don't replay the migrated prefix ahead of unsent records.
    const files = queues(paths).flatMap(queue => claimFiles(queue, sameFile && options.replayRetained));
    if (files.length === 0) return { ...result, skipped: "empty" };
    const records: Array<{ rec: SpoolRecord; bytes: number; valid: () => boolean }> = [];
    const read = new Map<string, () => boolean>();
    for (const file of files) {
      try {
        const valid = ownsFile(file);
        const parsed = parseLines(readFileSync(file, "utf-8"), (rec, bytes) => records.push({ rec, bytes, valid }), !!options.recoverPrompt);
        result.corrupt += parsed.corrupt;
        read.set(file, valid);
      } catch {
        result.unreadable++;
      }
    }
    result.claimed = records.length;
    // A scoped repair must not discard an unrelated, unreadable line.
    // Leave the claims intact for inspection and normal orphan recovery.
    if (options.recoverPrompt && (result.corrupt || result.unreadable)) {
      return { ...result, remaining: records.length, error: "Cannot read the complete capture queue." };
    }
    const changedClaim = () => ({ ...result, remaining: records.length, error: "Capture spool claim changed during drain." });
    const seen = new Set<string>();
    const now = Date.now();
    const maxRecords = options.maxRecords ?? Number.POSITIVE_INFINITY;
    const leftover: SpoolRecord[] = [];
    const blocked: SpoolRecord[] = [];
    let stopped = false;
    let processed = 0;
    for (const { rec, bytes, valid } of records) {
      // A v1 slot may have several owners, timestamps and spellings. Only
      // the exact matched copy may be acknowledged, even on duplicate ACKs.
      if (isExpired(rec, policy, now)) {
        if (options.recoverPrompt && !validQueueTime(rec)) leftover.push(rec);
        else result.expired++;
        continue;
      }
      const delivery = options.recoverPrompt ? options.recoverPrompt(withQueueAgent(rec, paths.dir)) : rec;
      if (!delivery) {
        leftover.push(rec);
        continue;
      }
      const id = spoolDeliveryKey(rec.eventId, rec.body);
      if (!options.recoverPrompt && seen.has(id)) {
        result.duplicates++;
        continue;
      }
      if (stopped || processed >= maxRecords || Date.now() >= deadline) {
        leftover.push(rec);
        continue;
      }
      if (options.eligible && (!(await options.eligible(rec).catch(() => false)) || Date.now() >= deadline)) {
        leftover.push(rec);
        continue;
      }
      if (!ownsDrain() || !valid()) return changedClaim();
      let outcome: DrainOutcome;
      let retry = rec;
      try {
        // A smaller current budget must still allow replay of an older admitted line.
        const replacement = {
          bytes: sameFile ? Math.min(bytes, MAX_RETAINED_RECORD_BYTES) : 0,
          valid: () => ownsDrain() && valid(),
        };
        let limit = policy.maxRecordBytes;
        if (!sameFile) limit = Math.min(limit, policy.maxBytes - heldBytes(target));
        else if (migrating) limit = Math.min(limit, replacement.bytes);
        else limit = Math.max(limit, replacement.bytes);
        const hold = rec.reason === "held" || (sameFile && bytes > policy.maxRecordBytes);
        const copy = policy.enabled && recoveryCopy(delivery.eventId, delivery.body, now, limit, hold ? "held" : "replay", delivery.spooledAt);
        if (policy.enabled && !copy) {
          outcome = "deferred";
        } else {
          processed++;
          const queued = withQueueAgent(delivery, paths.dir);
          // Apply deletion fences to every hook. An acknowledged non-turn
          // duplicate would otherwise renew its recovery copy past deletion.
          const sent = await send({ ...queued, body: { ...queued.body, spooledAt: delivery.spooledAt ?? null } });
          outcome = typeof sent === "string" ? sent : sent.outcome;
          if (copy && typeof sent !== "string" && sent.mark && (outcome === "delivered" || outcome === "duplicate")) {
            const writePolicy = sameFile && migrating ? { ...policy, maxRecordBytes: limit } : policy;
            const acknowledged = Date.now();
            copy.ackAtMs = acknowledged;
            if (saveRecoveryCopy(target, copy, sent.mark, writePolicy, acknowledged, replacement) !== "retained") {
              if (!options.recoverPrompt) retry = { ...copy, ackBytes: bytes };
              outcome = "deferred";
            }
          }
        }
      } catch (err) {
        outcome = "retry";
        result.error = err instanceof Error ? err.message : String(err);
      }
      // A rejection may reflect an old spool time before a forget fence.
      // Only an acknowledged delivery can suppress a later submission.
      if (outcome === "delivered" || outcome === "duplicate") seen.add(id);
      if (outcome === "delivered") result.delivered++;
      else if (outcome === "duplicate") result.duplicates++;
      else if (outcome === "rejected") result.rejected++;
      else if (outcome === "deferred") {
        result.error ??= "Recovery copy could not be retained. Check spool storage and AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES before retrying.";
        leftover.push(retry);
      } else if (outcome === "retry-record") {
        blocked.push({ ...rec, attempts: (rec.attempts ?? 0) + 1 });
      } else {
        stopped = true;
        leftover.push({ ...rec, attempts: (rec.attempts ?? 0) + 1 });
      }
    }
    // Even a one-record batch must make progress past a held prompt.
    for (const rec of blocked) leftover.push(rec);
    result.remaining = leftover.length;
    const finished = withLock(paths.lock, (locked) => {
      if (!ownsDrain() || [...read.values()].some(valid => !valid())) return false;
      // A scoped retry does not own any fresh appends made during HTTP.
      // Return leftovers as independent, immediately claimable segments.
      const requeue = locked && !options.recoverPrompt ? requeueLocked : requeueUnlocked;
      const prompts: SpoolRecord[] = [], ordinary: SpoolRecord[] = [];
      // Keep retrying turn-wide prompts behind other work, even when
      // a one-record drain moves between the two queue files.
      for (const rec of leftover) {
        const prompt = legacyTurnSlot(rec.eventId, rec.body);
        (prompt ? prompts : ordinary).push(rec);
      }
      requeue(paths, ordinary);
      requeue(promptPaths(paths), prompts);
      for (const file of read.keys()) {
        try {
          unlinkSync(file);
        } catch {}
      }
      return true;
    }, 2000);
    if (!finished) return changedClaim();
    writeStats(paths, (s) => {
      s.delivered += result.delivered;
      s.duplicates += result.duplicates;
      s.rejected += result.rejected;
      s.expired += result.expired;
      s.lastDrainAt = new Date().toISOString();
      s.lastDrainDelivered = result.delivered;
      s.lastDrainDuplicates = result.duplicates;
      s.lastDrainRejected = result.rejected;
      s.lastDrainRemaining = result.remaining;
      s.lastDrainUnreadable = result.unreadable;
      if (result.error) s.lastDrainError = result.error;
      else delete s.lastDrainError;
    });
    return result;
  } finally {
    if (ownsDrain()) releaseLock(paths.drainLock);
  }
}

export function spoolSummary(url: string, options: { policy?: SpoolPolicy; dir?: string } = {}): SpoolSummary {
  const policy = options.policy ?? spoolPolicy();
  const paths = spoolPaths(url, options.dir);
  let records = 0;
  let bytes = 0;
  let oldestAt: string | null = null;
  let unreadable = 0;
  const noteError = (err: unknown) => {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") unreadable++;
  };
  let entries: string[] = [];
  try {
    entries = readdirSync(paths.dir);
  } catch (err) {
    noteError(err);
  }
  const active = queues(paths);
  const files = active.flatMap(queue => [queue.file, ...listClaims(queue, entries).map(claim => claim.file)]);
  for (const file of files) {
    let raw: Buffer;
    try {
      raw = readFileSync(file);
    } catch (err) {
      noteError(err);
      continue;
    }
    // Match the on-disk quota even when the final UTF-8 character is torn.
    bytes += raw.length;
    for (const rec of parseLines(raw.toString("utf8")).records) {
      records++;
      if (!oldestAt || rec.spooledAt < oldestAt) oldestAt = rec.spooledAt;
    }
  }
  let retained = 0;
  let retainedBytes = 0;
  for (const seg of active.flatMap(queue => listSent(queue, entries))) {
    try {
      const raw = readFileSync(seg.file);
      retainedBytes += raw.length;
      retained += parseLines(raw.toString("utf8")).records.length;
    } catch {}
  }
  return {
    enabled: policy.enabled,
    path: paths.file,
    promptPath: promptPaths(paths).file,
    records,
    bytes,
    oldestAt,
    retained,
    retainedBytes,
    unreadable,
    maxBytes: policy.maxBytes,
    maxAgeHours: Math.round(policy.maxAgeMs / 3600_000),
    stats: readSpoolStats(paths),
  };
}
