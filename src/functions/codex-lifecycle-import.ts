import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import type { CodexGraphObservationResult, CodexSessionExclusion, CodexSourceExclusion, CompressedObservation, ExportData, Session, SessionSummary } from "../types.js";
import { CODEX_LIFECYCLE_V1, CODEX_LIFECYCLE_V2 } from "../version.js";
import { captureKey, isValidEventId, observationIdFor, stableStringify } from "../capture/event-id.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { hasExplicitlyDeletedCapture, isCaptureKey, type CompletedEvent } from "../capture/event-record.js";
import { summaryCovers, summaryObservations } from "./summary-state.js";
import { validateCodexGraphTransfer } from "./codex-graph-transfer.js";

export const CODEX_TEXT_HISTORY_CAPTURE_ERROR = "Cannot add observations to imported Codex text history";
export const CODEX_TOOL_IMPORT_PENDING = "Codex tool import is incomplete; retry the original backup";
export const CODEX_SOURCE_EXCLUSION_LOCK = "codex:source-exclusion-import";
export const canonicalCodexObservationId = /^obs_codex_[a-f0-9]{64}$/;

// Snapshot retries compare the reserved header exactly until publication.
export function snapshotPending(session: SessionWithCodexBinding): boolean {
  return session.codexToolImportPending?.startsWith("snapshot-") === true;
}

type Row = Record<string, unknown>;
export interface CodexHistoryPreviewPending {
  observationId: string;
  captureKey: string;
  revision: string;
}
export type SessionWithCodexBinding = Session & {
  codexNativeCapture?: unknown;
  codexHistoryPreviewPending?: CodexHistoryPreviewPending;
  codexHistoryImportPending?: Record<string, string>;
  codexToolImportPending?: string;
  codexToolImportResume?: string;
};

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

function codexExclusionId(sessionId: string, observationId?: string): string {
  return digest(JSON.stringify(["codex-forget-v1", sessionId, observationId ?? null]));
}

export function makeCodexSessionExclusion(session: SessionWithCodexBinding): CodexSessionExclusion {
  if (!isPassiveBinding(session, session.codexNativeCapture)) throw new Error("Invalid Codex session binding");
  return {
    version: 1, id: codexExclusionId(session.id), sessionId: session.id,
    project: session.project, forgottenAt: new Date().toISOString(), match: { kind: "session" },
  };
}

export function makeCodexSourceExclusion(
  session: Session, observationId: string, sourceKey: string, forgottenAt = new Date().toISOString(),
): CodexSourceExclusion {
  const marker: CodexSourceExclusion = {
    version: 1, id: codexExclusionId(session.id, observationId), sessionId: session.id,
    project: session.project, forgottenAt, observationId, match: { kind: "source", sourceKey },
  };
  if (!supportedExclusion(marker)) throw new Error("Invalid Codex source exclusion");
  return marker;
}

function supportedExclusion(row: unknown): CodexSessionExclusion | CodexSourceExclusion | undefined {
  const item = record(row);
  const match = record(item?.match);
  if (!item || item.version !== 1 || !exactIdentity(item.sessionId) || !exactIdentity(item.project) ||
      !date(item.forgottenAt) || !match ||
      Object.keys(item).some(key => !["version", "id", "sessionId", "project", "forgottenAt", "observationId", "match"].includes(key))) {
    return undefined;
  }
  if (match.kind === "session") {
    if (Object.hasOwn(item, "observationId") || Object.keys(match).length !== 1) return undefined;
  } else if (match.kind !== "source" || Object.keys(match).length !== 2 ||
      typeof match.sourceKey !== "string" || !/^[a-f0-9]{64}$/.test(match.sourceKey) ||
      item.observationId !== "obs_codex_" + match.sourceKey) {
    return undefined;
  }
  const expectedId = codexExclusionId(item.sessionId, typeof item.observationId === "string" ? item.observationId : undefined);
  return item.id === expectedId ? row as CodexSessionExclusion | CodexSourceExclusion : undefined;
}

export function ownsBoundCapture(
  session: Session, row: Partial<CompressedObservation>, receipt: CompletedEvent,
): boolean {
  if (!isCaptureKey(row.captureKey) || receipt.key !== row.captureKey || receipt.sessionId !== session.id ||
      row.sessionId !== session.id || !row.id || receipt.observationId !== row.id) return false;
  // Only a local capture can prove that its project label changed.
  // Use the stored row, never the incoming backup, for both derivations.
  if (session.semanticGraphCompletionVersion !== 1 && row.codexSource === undefined &&
      !canonicalCodexObservationId.test(row.id) && isPassiveObservation(row) &&
      row.captureImportedAt === undefined && receipt.eventId !== "") {
    return isValidEventId(receipt.eventId) &&
      captureKey(receipt.project, session.id, receipt.eventId) === row.captureKey &&
      observationIdFor(row.captureKey, row.timestamp, Date.parse(receipt.acceptedAt)) === row.id;
  }
  return receipt.project === session.project;
}

export function overlapsCodexSourceExclusions(rows: readonly CompressedObservation[], exclusions: readonly CodexSourceExclusion[]): boolean {
  const ids = new Set(exclusions.map(row => row.observationId));
  return rows.some(row => ids.has(row.id) || (row.codexSource && ids.has("obs_codex_" + row.codexSource.key)));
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

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function codexHistoryCaptureKey(row: { sessionId: string; codexSource?: { key: string } }): string | undefined {
  return row.codexSource && "cap_" + digest(JSON.stringify(["codex-history-import", row.sessionId, row.codexSource.key])).slice(0, 40);
}

function isNativeTextObservation(row: CompressedObservation, session: Session): boolean {
  const source = record(row.codexSource);
  if (!source || source.version !== 1 || (source.nativeMessageId !== null && !exactIdentity(source.nativeMessageId)) ||
      (source.kind !== "user" && source.kind !== "assistant_final") ||
      !date(source.timestamp) || source.timestamp !== row.timestamp ||
      !Number.isSafeInteger(source.ordinal) || Number(source.ordinal) < 1 ||
      !Number.isSafeInteger(source.byteOffset) || Number(source.byteOffset) < 0 ||
      Object.keys(source).some(key => !["version", "key", "nativeMessageId", "kind", "timestamp", "ordinal", "byteOffset", "textDigest"].includes(key))) return false;
  // r306 hashes the recorded timestamp string for positions, including its fractional precision.
  const identity = source.nativeMessageId ?? ["legacy-position", source.timestamp, source.ordinal, source.byteOffset];
  const key = digest(JSON.stringify(["codex-native-v1", session.id, source.kind, identity]));
  const retained = row.source;
  const user = source.kind === "user";
  return row.sessionId === session.id && row.project === session.project && row.agentId === session.agentId &&
    row.id === "obs_codex_" + key && source.key === key && row.captureKey === undefined &&
    row.captureImportedAt === undefined && row.captureAcceptedAt === undefined && row.imageRef === undefined && row.imageData === undefined &&
    (row.modality === undefined || row.modality === "text") &&
    typeof row.narrative === "string" && source.textDigest === digest(row.narrative) &&
    retained?.truncated === false &&
    (user ? retained.hookType === "prompt_submit" && retained.userPrompt === row.narrative
      : retained.hookType === "post_tool_use" && retained.toolName === "assistant_response" && retained.toolOutput === row.narrative);
}

export function firstCodexHistoryPrompt(rows: readonly CompressedObservation[]): CompressedObservation | undefined {
  let first: CompressedObservation | undefined;
  let firstOrdinal = Infinity;
  let ambiguous = false;
  for (const row of rows) {
    const source = row.codexSource;
    if (source?.kind !== "user") continue;
    if (source.ordinal < firstOrdinal) {
      first = row;
      firstOrdinal = source.ordinal;
      ambiguous = false;
    } else if (source.ordinal === firstOrdinal) {
      ambiguous = true;
    }
  }
  return ambiguous ? undefined : first;
}

export function codexHistoryPreviewRevision(session: Session, source: CompressedObservation): string {
  return digest(stableStringify([source, session.firstPrompt ?? null, session.summary ?? null]));
}

function hasSupportedHistoryPreview(session: Session, rows: readonly CompressedObservation[]): boolean {
  const present = [session.firstPrompt, session.summary].filter(value => value !== undefined && value !== "");
  if (present.length === 0) return true;
  const first = firstCodexHistoryPrompt(rows);
  if (!first) return false;
  // r306 trims session titles and collapses whitespace when repairing a source preview.
  const previews = [first.narrative.trim().slice(0, 200), first.narrative.replace(/\s+/g, " ").trim().slice(0, 200)];
  return present.every(value => typeof value === "string" && previews.includes(value));
}

type CodexHistorySummary = SessionSummary & { visibilityRevision: 2; sourceDigest?: string };

export function hasCodexSummarySourceRevision(summary: SessionSummary): summary is CodexHistorySummary {
  return (summary as Partial<CodexHistorySummary>).visibilityRevision === 2;
}

function r306SummaryRows(rows: readonly CompressedObservation[]): CompressedObservation[] {
  return rows.filter(row => row.title).sort((a, b) => a.id.localeCompare(b.id));
}

export function r306SummaryObservation(row: CompressedObservation): CompressedObservation {
  // This timestamp controls the destination's capture replay horizon, not the original.
  const { captureImportedAt: _importedAt, ...observation } = row;
  return observation;
}

export function passivePromptPreview(row: Partial<CompressedObservation>): string | undefined {
  if (row.origin?.channel !== "user" || row.source?.hookType !== "prompt_submit" ||
      typeof row.source.userPrompt !== "string") return undefined;
  return row.source.userPrompt.replace(/\s+/g, " ").trim().slice(0, 200);
}

// A shared key alone cannot distinguish captures made across a receipt expiry.
// A fallback ID uses the original durable acceptance time, never the import
// time, a value decoded from the ID itself, or the order of the observations.
export function hasPassiveCaptureAddress(row: CompressedObservation, key: string): boolean {
  if (row.captureKey !== key || row.codexSource !== undefined || !isPassiveObservation(row) ||
      typeof row.timestamp !== "string" || row.origin?.capturedAt !== row.timestamp) return false;
  const direct = observationIdFor(key, row.timestamp, 0);
  const accepted = row.captureAcceptedAt;
  if (direct !== observationIdFor(key, undefined, 0)) return accepted === undefined && row.id === direct;
  return typeof accepted === "number" && Number.isSafeInteger(accepted) && accepted > 0 &&
    Number.isFinite(new Date(accepted).getTime()) && row.id === observationIdFor(key, undefined, accepted);
}

function isPassiveObservation(row: Partial<CompressedObservation>): boolean {
  if (row.origin?.channel === "user" || row.origin?.channel === "agent") {
    const question = row.origin.channel === "user";
    const hook = question ? "prompt_submit" : "stop";
    if (row.source !== undefined) {
      if (row.source?.hookType !== hook) return false;
      const text = question ? row.source.userPrompt : row.source.assistantResponse;
      if (text !== undefined) return typeof text === "string";
      if (!row.source.truncated) return false;
    }
    // At the source budget, the local synthetic row can survive without its
    // raw text. Its narrative is not evidence for a firstPrompt preview.
    return row.title === hook && row.type === (question ? "conversation" : "other") &&
      typeof row.narrative === "string" && typeof row.timestamp === "string" && row.origin.capturedAt === row.timestamp;
  }
  return row.origin?.channel === "tool" &&
    (!row.source || ["pre_tool_use", "post_tool_use", "post_tool_failure"].includes(row.source.hookType));
}

// The caller holds the session lock. Multiple questions may support the same
// normalized prefix, including an incoming row already stored during cap eviction.
export async function passiveHeaderAfterRemoval(
  kv: StateKV, session: Session, row: Partial<CompressedObservation>, count: number,
): Promise<Session> {
  const header = { ...session, observationCount: count - 1 };
  if (header.firstPrompt !== undefined && passivePromptPreview(row) === header.firstPrompt) {
    for (const other of await kv.list<CompressedObservation>(KV.observations(session.id))) {
      if (other.id !== row.id && other.sessionId === session.id &&
          passivePromptPreview(other) === header.firstPrompt && !await hasExplicitlyDeletedCapture(kv, [other])) return header;
    }
    delete header.firstPrompt;
  }
  return header;
}

// Include untitled rows and ignore only destination replay timestamps and list order.
export function codexToolImportDigest(rows: readonly CompressedObservation[], preview?: string): string {
  const hashes = rows.map(row => digest(stableStringify(r306SummaryObservation(row)))).sort().join("");
  return digest(preview !== undefined ? hashes + ":" + preview : hashes);
}

export function codexHistoryReservations(
  rows: readonly CompressedObservation[], progress: readonly CodexGraphObservationResult[],
): Record<string, string> {
  const results = new Map(progress.map(result => [result.id, result]));
  return Object.fromEntries(rows.map(row => {
    const graph = results.get(row.id);
    const source = codexToolImportDigest([row]);
    return [row.id, graph ? source + ":" + digest(stableStringify(graph)) : source];
  }));
}

export function codexImportRevision(data: ExportData): string {
  // Source order is immaterial to the pending row set. Keep the companion
  // records and every original field in the proof.
  const observations = Object.fromEntries(Object.entries(data.observations).map(([id, rows]) =>
    [id, rows.map(row => digest(stableStringify(row))).sort()]));
  const sessions = data.sessions.map(session => digest(stableStringify(session))).sort();
  return digest(stableStringify({ ...data, sessions, observations }));
}

export function r306SummarySourceDigest(rows: readonly CompressedObservation[]): string {
  return digest(stableStringify(r306SummaryRows(rows).map(r306SummaryObservation)));
}

export function matchesR306SummarySources(source: SessionSummary, session: Session, rows: readonly CompressedObservation[]): boolean {
  if (!hasCodexSummarySourceRevision(source) || source.sessionId !== session.id || source.project !== session.project) return false;
  const original = r306SummaryRows(rows);
  return original.length > 0 && source.observationCount === original.length &&
    original.every(row => row.sessionId === session.id) &&
    (source.sourceDigest === r306SummarySourceDigest(original) || source.sourceDigest === digest(stableStringify(original)));
}

export function isSourceBackedHistorySummary(source: SessionSummary, session: Session, rows: CompressedObservation[]): boolean {
  return matchesR306SummarySources(source, session, rows) && coversSummarySources(source, session, rows, true);
}

export function isPassiveSessionSummary(source: SessionSummary, session: Session, rows: CompressedObservation[]): boolean {
  // Local summaries carry the standard summary watermark, never native graph or lifecycle metadata.
  return source.sessionId === session.id && source.project === session.project &&
    Object.keys(source).every(key => ["sessionId", "project", "createdAt", "title", "narrative", "keyDecisions",
      "filesModified", "concepts", "observationCount", "coveredThrough", "coveredFingerprint"].includes(key)) &&
    // The local producer fingerprints only titled observations. Native history still requires every source.
    coversSummarySources(source, session, rows, false);
}

function coversSummarySources(
  source: SessionSummary, session: Session, rows: CompressedObservation[], requireAllRows: boolean,
): boolean {
  const covered = summaryObservations(rows);
  const last = covered.at(-1);
  return Boolean(last && (!requireAllRows || covered.length === rows.length) && date(source.createdAt) &&
    typeof source.title === "string" && source.title.trim() &&
    typeof source.narrative === "string" && source.narrative.trim() &&
    [source.keyDecisions, source.filesModified, source.concepts].every(
      items => Array.isArray(items) && items.every(item => typeof item === "string"),
    ) && source.coveredThrough === (last.compressedAt ?? last.timestamp) &&
    summaryCovers(session, covered, source));
}

export function checkCodexLifecycleImport(data: ExportData, strategy: string):
  | { success: true; exclusions: Map<string, CodexSessionExclusion>; historySessions: Set<string>;
      graphProgress: Map<string, CodexGraphObservationResult[]>;
      sourceExclusions: Map<string, CodexSourceExclusion[]> }
  | { success: false; error: string } {
  const legacy = data.version === CODEX_LIFECYCLE_V1 || data.version === CODEX_LIFECYCLE_V2;
  const deny = (detail: string) => ({ success: false as const, error: detail });
  const hasGraphResults = Object.hasOwn(data, "graphObservationResults");
  const graphResults = record(data.graphObservationResults);
  if (hasGraphResults && (!legacy || !graphResults || Object.keys(graphResults).length === 0 ||
      Object.values(graphResults).some(rows => !Array.isArray(rows)))) {
    return deny("Import contains unsupported graph completion state");
  }
  const historySessions = new Set<string>();
  const graphProgress = new Map<string, CodexGraphObservationResult[]>();
  const exclusions = new Map<string, CodexSessionExclusion>();
  const sourceExclusions = new Map<string, CodexSourceExclusion[]>();
  if (Object.hasOwn(data, "codexCaptureExclusions")) {
    const rows = data.codexCaptureExclusions;
    if (!legacy || !Array.isArray(rows) || rows.length > 100_000) {
      return deny("Invalid Codex lifecycle exclusion collection");
    }
    const ids = new Set<string>();
    const observationIds = new Set<string>();
    for (const row of rows) {
      const exclusion = supportedExclusion(row);
      if (!exclusion || ids.has(exclusion.id)) {
        return deny("Invalid, duplicate, or unsupported Codex capture exclusion");
      }
      ids.add(exclusion.id);
      if ("observationId" in exclusion) {
        if (observationIds.has(exclusion.observationId)) return deny("Conflicting owners for a Codex source exclusion");
        observationIds.add(exclusion.observationId);
        const pending = sourceExclusions.get(exclusion.sessionId) ?? [];
        pending.push(exclusion);
        sourceExclusions.set(exclusion.sessionId, pending);
      } else {
        exclusions.set(exclusion.sessionId, exclusion);
      }
    }
    const sessions = new Map(data.sessions.map(session => [session.id, session]));
    for (const [id, sources] of sourceExclusions) {
      const project = sessions.get(id)?.project ?? exclusions.get(id)?.project ?? sources[0].project;
      if (sources.some(row => row.project !== project)) return deny("Data conflicts with a Codex source exclusion");
    }
    if (sourceExclusions.size &&
        overlapsCodexSourceExclusions(Object.values(data.observations).flat(), [...sourceExclusions.values()].flat())) {
      return deny("Data conflicts with a Codex source exclusion");
    }
  }

  const boundSessions: Session[] = [];
  for (const session of data.sessions) {
    const row = session as Session & Row;
    if (["captureExcluded", "captureExclusionReason", "codexCaptureTurnId", "codexAgentReconciliation",
        "codexHistoryPreviewPending", "codexHistoryImportPending", "codexToolImportPending", "codexToolImportResume"]
        .some(key => Object.hasOwn(row, key))) {
      return deny("Import contains unsupported Codex session lifecycle state");
    }
    const graphPending = Object.keys(row).some(key => key.startsWith("semanticGraph"));
    if (graphPending) {
      const observations = Object.hasOwn(data.observations, session.id) ? data.observations[session.id] : [];
      if (!legacy || row.semanticGraphCompletionVersion !== 1 || row.semanticGraphStatus !== "pending" ||
          !Object.hasOwn(graphResults ?? {}, session.id) || !isPassiveBinding(session, row.codexNativeCapture) ||
          session.observationCount !== observations.length ||
          observations.some(observation => !isNativeTextObservation(observation, session)) ||
          !hasSupportedHistoryPreview(session, observations)) {
        return deny("Invalid or unsupported Codex text history");
      }
      const progress = validateCodexGraphTransfer(session, observations, graphResults![session.id] as unknown[]);
      if (!progress) return deny("Import contains unsupported graph completion state or mismatched source");
      graphProgress.set(session.id, progress);
      historySessions.add(session.id);
    } else if (Object.hasOwn(row, "codexNativeCapture")) {
      if (!isPassiveBinding(session, row.codexNativeCapture)) return deny("Invalid or unsupported Codex source binding");
      boundSessions.push(session);
    }
  }
  if (graphResults && Object.keys(graphResults).some(sessionId => !historySessions.has(sessionId))) {
    return deny("Import contains unsupported graph completion state");
  }
  for (const [sessionId, observations] of Object.entries(data.observations)) {
    if (observations.some(row => (Object.hasOwn(row, "codexSource") && !historySessions.has(sessionId)) ||
        Object.hasOwn(row, "emptyDeletion") || Object.hasOwn(row, "logicalBodyBinding"))) {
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
    if (data.version === CODEX_LIFECYCLE_V1 && !boundSessions.length && !exclusions.size && !sourceExclusions.size && !historySessions.size) {
      return deny("Codex lifecycle export has no supported source binding or exclusion");
    }
  }
  if (data.summaries.some(summary => sourceExclusions.has(summary.sessionId) && !historySessions.has(summary.sessionId))) {
    return deny("Codex source-excluded session requires a source-backed summary");
  }
  if (boundSessions.length > 0 || historySessions.size > 0) {
    const summarized = new Map<string, SessionSummary>();
    const sessionsById = new Map(data.sessions.map(session => [session.id, session]));
    for (const summary of data.summaries) {
      const id = summary.sessionId;
      if (historySessions.has(id) && (summarized.has(id) ||
          !Object.hasOwn(data.observations, id) ||
          !isSourceBackedHistorySummary(summary, sessionsById.get(id)!, data.observations[id]))) {
        return deny("Codex history summary requires its complete original observations");
      }
      if (summarized.has(id) && boundSessions.some(s => s.id === id)) return deny("Duplicate Codex session summary");
      summarized.set(id, summary);
    }
    for (const session of boundSessions) {
      const rows = Object.hasOwn(data.observations, session.id) ? data.observations[session.id] : [];
      // The first prompt is a preview of a retained local question, never a standalone source.
      if ((Object.hasOwn(session, "firstPrompt") && (typeof session.firstPrompt !== "string" ||
          !session.firstPrompt.trim() || !rows.some(row => passivePromptPreview(row) === session.firstPrompt))) ||
          session.summary || session.observationCount !== rows.length) {
        return deny("Codex lifecycle import requires metadata-only bound sessions");
      }
      const summary = summarized.get(session.id);
      if (summary && !isPassiveSessionSummary(summary, session, rows)) {
        return deny("Codex session summary requires its complete local observations");
      }
      if (rows.some(row => row.sessionId !== session.id || canonicalCodexObservationId.test(row.id) ||
          !isPassiveObservation(row) ||
          ("project" in row && row.project !== session.project) ||
          (row.captureKey !== undefined && !isCaptureKey(row.captureKey)))) {
        return deny("Invalid ordinary tool observation on a passive Codex binding");
      }
      // The same check runs on export so an old, ambiguous pair cannot be
      // published as a restorable backup. Single legacy captures remain valid.
      const first = new Map<string, CompressedObservation>();
      for (const row of rows) {
        const key = row.captureKey;
        const prior = key && first.get(key);
        if ((prior || row.captureAcceptedAt !== undefined) &&
            (!key || !hasPassiveCaptureAddress(row, key) || (prior && !hasPassiveCaptureAddress(prior, key)))) {
          return deny("Cannot verify a reused Codex capture key");
        }
        if (key && !prior) first.set(key, row);
      }
    }
  }
  return { success: true, exclusions, sourceExclusions, historySessions, graphProgress };
}
