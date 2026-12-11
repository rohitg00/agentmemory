import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import type { CodexSessionExclusion, ExportData, Session } from "../types.js";
import { CODEX_LIFECYCLE_V1, CODEX_LIFECYCLE_V2 } from "../version.js";

type Row = Record<string, unknown>;
export type SessionWithCodexBinding = Session & { codexNativeCapture?: unknown };

function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

function date(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function exactIdentity(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && value === value.trim() && value !== "*" && !value.includes("\0");
}

function isSessionExclusion(row: unknown): row is CodexSessionExclusion {
  const item = record(row);
  const match = record(item?.match);
  if (!item || item.version !== 1 || !exactIdentity(item.sessionId) || !exactIdentity(item.project) ||
      !date(item.forgottenAt) || match?.kind !== "session" || Object.keys(match).length !== 1 ||
      Object.keys(item).some(key => !["version", "id", "sessionId", "project", "forgottenAt", "match"].includes(key))) {
    return false;
  }
  const expectedId = createHash("sha256").update(JSON.stringify(["codex-forget-v1", item.sessionId, null])).digest("hex");
  return item.id === expectedId;
}

function cwdIdentity(value: unknown): string | undefined {
  if (typeof value !== "string" || value.includes("\0") || value.length > 4096) return undefined;
  if (/^[a-z]:[\\/]/i.test(value) || /^\\\\[^?.\\/][^\\/]*[\\/][^\\/]+/.test(value)) {
    return win32.normalize(value).replace(/[\\/]+$/, "").toLowerCase();
  }
  return value.startsWith("/") ? posix.resolve(value) : undefined;
}

function isPassiveBinding(session: Session, value: unknown): boolean {
  const binding = record(value);
  const source = record(binding?.source);
  if (!binding || !source || !exactIdentity(session.id) || !exactIdentity(session.project) ||
      !date(session.startedAt) || !["active", "completed", "abandoned"].includes(session.status) ||
      binding.version !== 1 ||
      binding.status !== "reconcile_required" || binding.indexPending !== true ||
      !date(binding.initializedAt) || source.sessionId !== session.id ||
      (source.source !== "cli" && source.source !== "vscode") || !date(source.createdAt)) return false;
  if (Object.keys(binding).some(key => !["version", "source", "initializedAt", "status", "indexPending", "captureCwd"].includes(key)) ||
      Object.keys(source).some(key => !["sessionId", "cwd", "relativePath", "createdAt", "source"].includes(key))) return false;
  const sourceCwd = cwdIdentity(source.cwd);
  const boundCwd = binding.captureCwd === undefined ? sourceCwd : cwdIdentity(binding.captureCwd);
  if (!sourceCwd || !boundCwd || boundCwd !== cwdIdentity(session.cwd)) return false;
  const path = source.relativePath;
  return typeof path === "string" && path.length <= 2048 &&
    /^(sessions|archived_sessions)[\\/]/.test(path) &&
    !path.split(/[\\/]/).some(part => !part || part === "." || part === ".." || /[:\0]/.test(part));
}

export function checkCodexLifecycleImport(data: ExportData, strategy: string):
  | { success: true; exclusions: Map<string, CodexSessionExclusion> }
  | { success: false; error: string } {
  const legacy = data.version === CODEX_LIFECYCLE_V1 || data.version === CODEX_LIFECYCLE_V2;
  const deny = (detail: string) => ({ success: false as const, error: detail });
  if (Object.hasOwn(data, "graphObservationResults")) {
    return deny("Import contains unsupported graph completion state");
  }
  const exclusions = new Map<string, CodexSessionExclusion>();
  if (Object.hasOwn(data, "codexCaptureExclusions")) {
    const rows = data.codexCaptureExclusions;
    if (!legacy || !Array.isArray(rows) || rows.length > 100_000) {
      return deny("Invalid Codex lifecycle exclusion collection");
    }
    for (const row of rows) {
      if (!isSessionExclusion(row) || exclusions.has(row.sessionId)) {
        return deny("Invalid, duplicate, or unsupported Codex session exclusion");
      }
      exclusions.set(row.sessionId, row);
    }
  }

  const boundSessions: Session[] = [];
  for (const session of data.sessions) {
    const row = session as Session & Row;
    if (["captureExcluded", "captureExclusionReason", "codexCaptureTurnId", "codexAgentReconciliation"]
        .some(key => Object.hasOwn(row, key)) || Object.keys(row).some(key => key.startsWith("semanticGraph"))) {
      return deny("Import contains unsupported Codex session lifecycle state");
    }
    if (!Object.hasOwn(row, "codexNativeCapture")) continue;
    if (!isPassiveBinding(session, row.codexNativeCapture)) return deny("Invalid or unsupported Codex source binding");
    boundSessions.push(session);
  }
  for (const observations of Object.values(data.observations)) {
    if (observations.some(row => Object.hasOwn(row, "codexSource") || Object.hasOwn(row, "emptyDeletion")
        || Object.hasOwn(row, "logicalBodyBinding"))) {
      return deny("Import contains unsupported Codex observation source or recovery state");
    }
  }

  // Ordinary re-exports keep passive bindings as session data. Relabeling cannot turn
  // them into a destructive import or bypass the checks for unsupported state.
  if ((legacy || boundSessions.length > 0) && strategy !== "skip") {
    return deny("Codex lifecycle imports require skip strategy");
  }
  if (legacy) {
    if (!date(data.exportedAt)) return deny("Invalid Codex lifecycle export timestamp");
    if (data.version === CODEX_LIFECYCLE_V1 && !boundSessions.length && !exclusions.size) {
      return deny("Codex lifecycle export has no supported source binding or exclusion");
    }
  }
  if (boundSessions.length > 0) {
    const summarized = new Set(data.summaries.map(summary => summary.sessionId));
    if (boundSessions.some(session => session.observationCount !== 0 || session.firstPrompt || session.summary ||
        summarized.has(session.id) || (Object.hasOwn(data.observations, session.id) && data.observations[session.id].length > 0))) {
      return deny("Codex lifecycle import requires metadata-only bound sessions");
    }
  }
  return { success: true, exclusions };
}
