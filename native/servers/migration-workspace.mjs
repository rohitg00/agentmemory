import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { timestamp } from "./migration-extra.mjs";
import "tsx/esm";

const { decodeWorkspaceImage } = await import("../../src/state/workspace-recovery.ts");
const { input, name } = await import("../../src/functions/workspace-schema.ts");
const { scrubImportText, stripImportData } = await import("../../src/functions/privacy.ts");
const hash = text => createHash("sha256").update(text).digest("hex");
const digest = /^[a-f0-9]{64}$/;
const recoveryDir = ".workspace-recovery";

function requireValid(ok) {
  if (!ok) throw new Error("Invalid workspace record or recovery image");
}

export function isWorkspaceScope(scope) {
  if (!scope.startsWith("mem:workspace:")) return false;
  requireValid(/^mem:workspace:[0-9a-f]{64}(:jobs)?$/.test(scope));
  return true;
}

// These images can contain committed writes newer than the .bin checkpoint.
export function workspaceScopes(root) {
  const files = new Map();
  const dir = join(root, recoveryDir);
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return files;
  requireValid(stat.isDirectory());
  for (const part of readdirSync(dir)) {
    const folder = join(dir, part);
    requireValid(digest.test(part) && lstatSync(folder).isDirectory());
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      const file = lstatSync(path, { bigint: true });
      requireValid(file.isFile() && file.size <= 4 * 1024 * 1024 &&
        (name === ".pending" || /^[a-f0-9]{64}\.json$/.test(name)));
      files.set(join(part, name), { name, path, stamp: [file.ino, file.size, file.ctimeNs].join(":") });
    }
  }
  return files;
}

function recover(entry, expected) {
  try {
    const text = readFileSync(entry.path, "utf8");
    const scope = expected ?? JSON.parse(text.split("\n", 1)[0]).scope;
    requireValid(isWorkspaceScope(scope));
    return { scope, row: decodeWorkspaceImage(scope, entry.name, text).value };
  } catch {
    // JSON parser and schema diagnostics can include private data.
    throw new Error("Invalid workspace recovery image");
  }
}

const fields = op => input.options.find(schema => schema.shape.op.value === op).shape;
const save = fields("save"), schedule = fields("schedule"), checkpoint = fields("checkpoint");
const date = z.string().refine(timestamp);
const common = { author: name, createdAt: date, fingerprint: z.string().regex(digest) };
const note = { id: name.regex(/^(evt_[0-9a-f]{64}|note_[0-9a-z]+_[0-9a-f]{12})$/), supersedes: save.supersedes };
const record = z.union([
  z.strictObject({ ...note, forgottenAt: date }),
  z.strictObject({ ...note, ...common, session: save.session.unwrap(), messages: save.messages, summary: save.summary }),
]);
const job = z.strictObject({
  ...common, id: checkpoint.id, content: schedule.content.optional(), requirements: schedule.requirements.removeDefault(),
  runAt: schedule.runAt, expiresAt: schedule.expiresAt, attempts: checkpoint.step, revision: checkpoint.revision,
  lease: z.strictObject({ worker: name, receipt: checkpoint.receipt, until: schedule.runAt }).optional(),
  checkpoint: z.strictObject({ step: checkpoint.revision, revision: checkpoint.revision, worker: name,
    savedAt: schedule.runAt, progress: checkpoint.progress, next: checkpoint.next, checks: checkpoint.checks }).optional(),
  completedAt: schedule.runAt.optional(), cancelledAt: schedule.runAt.optional(), finalStep: checkpoint.step.optional(),
}).refine(row => {
  if (row.runAt >= row.expiresAt || row.lease?.until > row.expiresAt || row.checkpoint?.revision > row.revision) return false;
  if (row.lease && !row.attempts || row.checkpoint && !row.lease) return false;
  if ("completedAt" in row || "cancelledAt" in row) {
    return !row.content && !row.checkpoint && row.finalStep !== undefined &&
      ("completedAt" in row ? !!row.lease && !("cancelledAt" in row) : !row.lease);
  }
  return !!row.content && row.finalStep === undefined && !!row.lease === (row.attempts > 0);
});

function safeText(text) {
  if (text === undefined) return true;
  if (!text.isWellFormed()) return false;
  const clean = scrubImportText(text);
  // Node fingerprints the original spelling. Allow only line-ending and NFC
  // differences, and reject secrets in either spelling without rewriting it.
  return clean === text || (clean === text.replace(/\r\n?/g, "\n").normalize("NFC") && stripImportData(text) === text);
}

function validate(scope, id, row) {
  const parsed = (scope.endsWith(":jobs") ? job : record).safeParse(row);
  requireValid(parsed.success && parsed.data.id === id);
  const value = parsed.data;
  if (value.messages) {
    const { session, messages, supersedes, summary } = value;
    requireValid(messages.every(m => m.timestamp === undefined || Math.abs(m.timestamp) <= 9_223_372_036_854));
    const signature = summary === undefined && !supersedes ? [session, messages] : [session, messages, summary, supersedes];
    requireValid(value.fingerprint === hash(JSON.stringify(signature)));
  }
  // A steered job deliberately retains its original scheduling fingerprint.
  if (value.content && value.revision === 1) {
    requireValid(value.fingerprint === hash(JSON.stringify([value.content, value.runAt, value.expiresAt, value.requirements])));
  }
  if (value.lease) {
    const { worker, receipt, until } = value.lease;
    value.lease = { worker, receiptSha256: hash(receipt), until };
  }
  const texts = [value.session, value.summary, value.content, value.author, value.lease?.worker, value.checkpoint?.worker,
    value.checkpoint?.progress, value.checkpoint?.next, ...(value.requirements ?? []),
    ...(value.messages ?? []).flatMap(m => [m.role, m.content]),
    ...(value.checkpoint?.checks ?? []).flatMap(c => [c.name, c.evidence])];
  requireValid(texts.every(safeText));
  return value;
}

export async function migrateWorkspaces(kv, scopes, source, records, track) {
  const pending = workspaceScopes(source);
  let migrated = false;
  async function put(kind, key, value) {
    track(kind, key, value);
    await kv.set("mem:native:" + kind, key, value);
    migrated = true;
  }
  for (const scope of scopes) {
    if (!isWorkspaceScope(scope)) continue;
    const dir = hash(scope);
    for await (const [id, current] of records(kv, scope)) {
      const key = join(dir, hash(id) + ".json");
      const image = pending.get(key);
      const latest = image && recover(image, scope).row;
      pending.delete(key);
      // Mirror Node's restore rule. Old backups cannot undo a terminal transition.
      requireValid(current.id === id);
      const terminal = "forgottenAt" in current || "completedAt" in current || "cancelledAt" in current;
      await put(scope.slice(4), id, validate(scope, id, terminal || !latest ? current : latest));
    }
  }
  for (const [key, entry] of pending) {
    if (entry.name === ".pending") continue;
    const { scope, row } = recover(entry);
    requireValid(key === join(hash(scope), entry.name));
    await put(scope.slice(4), row.id, validate(scope, row.id, row));
  }
  if (migrated) await put("workspace:migrated", "schema", { id: "schema", format: "node-v1" });
}
