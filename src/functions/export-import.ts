import { pinGraphState } from "../state/graph-generation.js";
import { persistGraphRecords, validateGraphRecords } from "../state/graph-ingestion.js";
import { MAX_IMPORT_OBS_PER_SESSION } from "../config.js";
import type { IIIClient } from "iii-sdk";
import {
  captureEventScope, hasExplicitlyDeletedCapture, isCaptureKey, markCaptureEventDeleted, withCaptureEventRecordLock,
  type CompletedEvent,
} from "../capture/event-record.js";
import { stableStringify } from "../capture/event-id.js";
import type {
  Session,
  CompressedObservation,
  Memory,
  SessionSummary,
  ProjectProfile,
  ExportData,
  Action,
  ActionEdge,
  Routine,
  Signal,
  Checkpoint,
  Sentinel,
  Sketch,
  Crystal,
  Facet,
  Lesson,
  Insight,
  ExportPagination,
  AccessLogExport,
  CaptureSessionForget,
  CodexArchivedMemory,
  CodexGraphObservationResult,
  CodexSourceExclusion,
} from "../types.js";
import { importOrigin } from "../types.js";
import { normalizeAccessLog } from "./access-tracker.js";
import { KV, generateId } from "../state/schema.js";
import { checkPayloadFrameSize, oversizedPayloadError, payloadByteLength, SAFE_PAYLOAD_BYTES } from "../state/frame-guard.js";
import { StateKV, collectAll } from "../state/kv.js";
import {
  addSessionToProjectIndex,
  removeSessionFromProjectIndex,
} from "../state/session-index.js";
import {
  hasStoredObservationKey,
  overlapsPendingCodexForget,
  indexObservationSession,
  lookupObservationSession,
  withObservationLocation,
  unindexObservationSession,
} from "../state/obs-index.js";
import { type StoredRestoration, observationEmbedText, updateMemoryLinks } from "../state/memory-utils.js";
import { withKeyedLock, withKeyedLocks, withReentrantKeyedLock } from "../state/keyed-mutex.js";
import { CODEX_LIFECYCLE_V1, CODEX_LIFECYCLE_V2, VERSION } from "../version.js";
import { isDeepStrictEqual } from "node:util";
import {
  canonicalCodexObservationId,
  checkCodexLifecycleImport,
  CODEX_SOURCE_EXCLUSION_LOCK,
  CODEX_TOOL_IMPORT_PENDING,
  codexHistoryCaptureKey,
  codexHistoryPreviewRevision,
  codexHistoryReservations,
  codexToolImportDigest,
  codexImportRevision,
  firstCodexHistoryPrompt,
  hasCodexSummarySourceRevision,
  isSourceBackedHistorySummary,
  isPassiveSessionSummary,
  matchesR306SummarySources,
  overlapsCodexSourceExclusions,
  ownsBoundCapture,
  r306SummaryObservation,
  r306SummarySourceDigest,
  type CodexHistoryPreviewPending,
  type SessionWithCodexBinding,
} from "./codex-lifecycle-import.js";
import { checkCodexArchiveImport } from "./codex-archive-import.js";
import { codexGraphTransferMetadata, validateCodexGraphTransfer } from "./codex-graph-transfer.js";
import { recordAudit } from "./audit.js";
import {
  indexRecords,
  needsMemoryIndexing,
  noteImportedObservation,
  clipEmbedInput,
  getVectorIndex,
  getEmbeddingProvider,
  getSearchIndex,
  vectorIndexRemove,
  flushIndexSave,
  unindexMemory,
} from "./search.js";
import { lessonLockKey, resetLessonIndex } from "./lessons.js";
import { logger } from "../logger.js";
import { budgetImportedObservationSources } from "./observation-source-budget.js";

// Bounded-concurrency chunk size for the import delete/write loops. A
// "replace" or "merge" of a large export (up to MAX_TOTAL_OBSERVATIONS,
// ~500k) would otherwise issue hundreds of thousands of sequential state
// round-trips and blow the 180s function timeout, leaving partial state.
// 20 keeps per-chunk fan-out low enough not to overwhelm the state
// backend while collapsing wallclock by ~20x versus the serial path.
const IMPORT_CHUNK_SIZE = 20;

type CaptureAddress = { sessionId: string; observationId: string; project?: string };


function portableHistoryObservation(row: CompressedObservation): CompressedObservation {
  if (!row.codexSource) return row;
  const { captureKey: _captureKey, captureImportedAt: _importedAt, ...portable } = row;
  return portable;
}

function sameCaptureAddress(a: CaptureAddress, b: CaptureAddress): boolean {
  return a.sessionId === b.sessionId && a.observationId === b.observationId && a.project === b.project;
}

// Run `fn` over `items` in fixed-size chunks, awaiting each chunk before
// starting the next. Preserves ordering guarantees across chunks (chunk N
// fully settles before chunk N+1 begins) while parallelizing within a
// chunk. Settle sibling writes before propagating a failure so mutation
// locks are not released while state writes are still pending.
async function runChunked<T>(
  items: readonly T[],
  fn: (item: T) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < items.length; i += IMPORT_CHUNK_SIZE) {
    const chunk = items.slice(i, i + IMPORT_CHUNK_SIZE);
    const results = await Promise.allSettled(chunk.map(fn));
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }
}

const EXPORT_OVERSIZE_HINT =
  "narrow the range with ?maxSessions / ?offset, page the rest with ?collectionLimit / ?collectionOffset, or ask for a subset with ?collections=";

const EXPORT_COLLECTIONS: ReadonlyArray<readonly [keyof ExportData, string]> = [
  ["graphNodes", KV.graphNodes],
  ["graphEdges", KV.graphEdges],
  ["semanticMemories", KV.semantic],
  ["proceduralMemories", KV.procedural],
  ["actions", KV.actions],
  ["actionEdges", KV.actionEdges],
  ["sentinels", KV.sentinels],
  ["sketches", KV.sketches],
  ["crystals", KV.crystals],
  ["facets", KV.facets],
  ["lessons", KV.lessons],
  ["insights", KV.insights],
  ["routines", KV.routines],
  ["signals", KV.signals],
  ["checkpoints", KV.checkpoints],
  ["accessLogs", KV.accessLog],
];

const EXPORT_COLLECTION_NAMES: ReadonlySet<string> = new Set([
  "sessions",
  "memories",
  "summaries",
  "codexCaptureExclusions",
  ...EXPORT_COLLECTIONS.map(([field]) => field),
]);

function parseCollections(raw: unknown): ReadonlySet<string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  const names = Array.isArray(raw) ? raw : String(raw).split(",");
  return new Set(
    names
      .map((name) => String(name).trim())
      .filter((name) => EXPORT_COLLECTION_NAMES.has(name)),
  );
}

export class ExportBudget {
  bytes = 0;

  constructor(private readonly limit = SAFE_PAYLOAD_BYTES) {}

  fits(items: readonly unknown[], key = ""): boolean {
    this.bytes += key.length + 6;
    return this.append(items);
  }

  append(items: readonly unknown[]): boolean {
    for (const item of items) {
      this.bytes += payloadByteLength(item) + 1;
      if (this.bytes > this.limit) return false;
    }
    return this.bytes <= this.limit;
  }
}

export function registerExportImportFunction(sdk: IIIClient, state: StateKV): void {
  sdk.registerFunction("mem::export",
    async (data?: {
      maxSessions?: number;
      offset?: number;
      collectionLimit?: number;
      collectionOffset?: number;
      collections?: string[] | string;
    }) => {
      const kv = await pinGraphState(state);
      const rawMax = Number(data?.maxSessions);
      const maxSessions = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(Math.floor(rawMax), 1000) : undefined;
      const rawOffset = Number(data?.offset);
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
      const rawCollectionLimit = Number(data?.collectionLimit);
      const collectionLimit =
        Number.isFinite(rawCollectionLimit) && rawCollectionLimit > 0
          ? Math.floor(rawCollectionLimit)
          : undefined;
      const rawCollectionOffset = Number(data?.collectionOffset);
      const collectionOffset =
        Number.isFinite(rawCollectionOffset) && rawCollectionOffset >= 0
          ? Math.floor(rawCollectionOffset)
          : 0;

      const selection = parseCollections(data?.collections);
      const isSelected = (name: string): boolean =>
        selection === undefined || selection.has(name);

      const collectionTotals: Record<string, number> = {};
      const sliceCollection = <T>(name: string, rows: T[]): T[] => {
        collectionTotals[name] = rows.length;
        if (!isSelected(name)) return [];
        if (collectionLimit === undefined) return rows;
        return rows.slice(collectionOffset, collectionOffset + collectionLimit);
      };

      const budget = new ExportBudget();
      const refuse = (collection: string) => {
        logger.warn("Export exceeds transport message limit", {
          bytesSoFar: budget.bytes,
          collection,
        });
        return {
          ...oversizedPayloadError(budget.bytes, EXPORT_OVERSIZE_HINT),
          stoppedAt: collection,
        };
      };
      const allSessions = await kv.list<SessionWithCodexBinding>(KV.sessions);
      const sessionWindow = maxSessions !== undefined
        ? allSessions.slice(offset, offset + maxSessions)
        : allSessions;
      const paginatedSessions = isSelected("sessions") ? sessionWindow : [];
      if (!budget.fits(paginatedSessions)) return refuse("sessions");

      const memorySnapshot = await withReentrantKeyedLock("mem:remember", async () => {
        const live = await collectAll<Memory>(kv, KV.memories);
        const selectedLive = sliceCollection("memories", live);
        if (!budget.fits(selectedLive)) return null;
        const restored = isSelected("memories") ? await collectAll<StoredRestoration>(kv, KV.restoredMemoryStates) : [];
        return { live, selectedLive, restored };
      });
      if (!memorySnapshot) return refuse("memories");
      const { live, selectedLive, restored } = memorySnapshot;

      const archived = isSelected("memories") ? await collectAll<CodexArchivedMemory>(kv, KV.archivedMemories) : [];
      const pairedStates = new Map<string, NonNullable<ExportData["archiveStates"]>[number]>(
        archived.map(row => [row.memory.id, row.archive]),
      );
      if (live.some(memory => pairedStates.has(memory.id))) {
        return { success: false, error: "Export overlaps active and archived memory state; retry the export" };
      }
      if (restored.length) {
        const active = new Set(live.map(row => row.id));
        for (const receipt of restored) {
          if (receipt.state === "deleting") {
            return { success: false, error: "Codex memory deletion is incomplete; retry the forget" };
          }
          if (receipt.state !== "restored" || !active.has(receipt.target.id) || pairedStates.has(receipt.target.id)) {
            return { success: false, error: "Incomplete Codex memory restoration; retry the original import" };
          }
          pairedStates.set(receipt.target.id, receipt);
        }
      }
      const memories = sliceCollection("memories", [...live, ...archived.map(row => row.memory)]);
      const archiveStates = memories.flatMap(row => {
        const state = pairedStates.get(row.id);
        return state ? [state] : [];
      });
      if (memories.length > selectedLive.length &&
          !budget.append(memories.slice(selectedLive.length))) return refuse("memories");
      if (archiveStates.length && !budget.fits(archiveStates, "archiveStates")) return refuse("archiveStates");

      const candidateSummaries = sliceCollection("summaries", await kv.list<SessionSummary>(KV.summaries));
      const listedSessions = new Map(allSessions.map(session => [session.id, session]));
      const selectedHistorySessions = new Set(paginatedSessions
        .filter(session => session.semanticGraphCompletionVersion === 1 && session.semanticGraphStatus === "pending")
        .map(session => session.id));
      const selectedSessionIds = new Set(paginatedSessions.map(session => session.id));
      const offPageSummaries = new Set<string>();
      const ordinarySummaryObservations = new Map<string, CompressedObservation[]>();
      let detachedHistorySummary = false;
      const uncheckedSummaries = candidateSummaries.filter(summary =>
        (hasCodexSummarySourceRevision(summary) || !listedSessions.has(summary.sessionId) ||
          listedSessions.get(summary.sessionId)?.codexNativeCapture) &&
        !selectedHistorySessions.has(summary.sessionId));
      // A summary can be published after the session inventory was read.
      await runChunked(uncheckedSummaries, async (summary) => {
        if (detachedHistorySummary) return;
        const id = summary.sessionId;
        const detached = await withKeyedLock(`obs:${id}`, async () => {
          const [session, currentSummary] = await Promise.all([
            kv.get<SessionWithCodexBinding>(KV.sessions, id),
            kv.get<SessionSummary>(KV.summaries, id),
          ]);
          // A normal summaries-only backup may have no session. A newly arrived
          // bound summary cannot be detached from its unlisted source session.
          if (!isDeepStrictEqual(currentSummary, summary)) return true;
          if (!listedSessions.has(id) && !hasCodexSummarySourceRevision(summary)) return !!session?.codexNativeCapture;
          if (!session) return true;
          const selected = selectedSessionIds.has(id);
          // Only suppress a summary when its unchanged owner belongs to another session page.
          if (maxSessions !== undefined && isSelected("sessions") && !selected) {
            if (!isDeepStrictEqual(session, listedSessions.get(id))) return true;
            offPageSummaries.add(id);
            return false;
          }
          if (session.semanticGraphCompletionVersion === 1 ||
              (selected && !isDeepStrictEqual(session, listedSessions.get(id)))) return true;
          // A passive summary travels on its owner's page. Validate it with the locked rows below.
          if (session.codexNativeCapture) return !selected;
          const rows = await collectAll<CompressedObservation>(kv, KV.observations(id));
          if (!matchesR306SummarySources(summary, session, rows) ||
              await hasExplicitlyDeletedCapture(kv, rows)) return true;
          if (selected) ordinarySummaryObservations.set(id, rows);
          return false;
        });
        detachedHistorySummary ||= detached;
      });
      if (detachedHistorySummary) {
        return { success: false, error: "Codex history summary export requires its session and observations" };
      }
      const summaries = candidateSummaries.filter(summary => !offPageSummaries.has(summary.sessionId));
      if (!budget.fits(summaries)) return refuse("summaries");
      const summariesBySession = new Map(summaries.map(summary => [summary.sessionId, summary]));

      const observations: Record<string, CompressedObservation[]> = {};
      const historyCounts = new Map<string, number>();
      const historyGraphResults = new Map<string, CodexGraphObservationResult[]>();
      for (const session of paginatedSessions) {
        if (session.codexToolImportPending) return { success: false, error: CODEX_TOOL_IMPORT_PENDING };
        if (session.codexHistoryPreviewPending) {
          return { success: false, error: "Codex history preview import is incomplete; retry the original backup" };
        }
        if (session.codexHistoryImportPending) {
          return { success: false, error: "Codex history import is incomplete; retry the original backup" };
        }
        const history = session.semanticGraphCompletionVersion === 1 && session.semanticGraphStatus === "pending";
        const readRows = () => collectAll<CompressedObservation>(kv, KV.observations(session.id));
        let obs: CompressedObservation[];
        if (history) {
          const snapshot = await withKeyedLock(`obs:${session.id}`, async () => {
            const current = await kv.get<Session>(KV.sessions, session.id);
            if (!isDeepStrictEqual(current, session)) {
              return { error: "Codex history preview changed; retry the export" };
            }
            const rows = await readRows();
            const selectedSummary = summariesBySession.get(session.id);
            if (selectedSummary || (isSelected("summaries") && collectionLimit === undefined)) {
              const currentSummary = await kv.get<SessionSummary>(KV.summaries, session.id);
              if (!isDeepStrictEqual(currentSummary, selectedSummary ?? null)) {
                return { error: "Codex history summary changed; retry the export" };
              }
            }
            // A failed forget can leave a row behind after its explicit deletion receipt was written.
            if (await hasExplicitlyDeletedCapture(kv, rows)) {
              return { error: "Cannot export imported Codex text history with a deleted capture; retry the forget" };
            }
            const graphResults = await kv.get<CodexGraphObservationResult[]>(KV.codexGraphResults, session.id) ?? [];
            return { rows, graphResults };
          });
          if (snapshot.error !== undefined) return { success: false, error: snapshot.error };
          if (!budget.fits(snapshot.graphResults, session.id)) return refuse("graphObservationResults");
          historyGraphResults.set(session.id, snapshot.graphResults);
          historyCounts.set(session.id, snapshot.rows.length);
          obs = snapshot.rows.map(portableHistoryObservation);
        } else {
          if (session.codexNativeCapture) {
            const snapshot = await withKeyedLock(`obs:${session.id}`, async () => {
              const rows = await readRows();
              if (!isDeepStrictEqual(session, await kv.get(KV.sessions, session.id)) ||
                  rows.length !== session.observationCount) {
                return { error: "Codex tool observations changed or are incomplete; retry the operation" };
              }
              const summary = summariesBySession.get(session.id);
              if ((summary || (isSelected("summaries") && collectionLimit === undefined)) &&
                  !isDeepStrictEqual(await kv.get(KV.summaries, session.id), summary ?? null)) {
                return { error: "Codex session summary changed; retry the export" };
              }
              if (await hasExplicitlyDeletedCapture(kv, rows)) {
                return { error: "Cannot export a deleted Codex tool capture; retry the forget" };
              }
              return { rows };
            });
            if (snapshot.error !== undefined) return { success: false, error: snapshot.error };
            obs = snapshot.rows;
          } else {
            obs = ordinarySummaryObservations.get(session.id) ?? await readRows();
          }
          if (obs.some(row => row?.codexSource !== undefined)) {
            return { success: false, error: "Cannot export imported Codex text history without its session binding" };
          }
        }
        if (obs.length === 0) continue;
        if (!budget.fits(obs, session.id)) return refuse("observations");
        observations[session.id] = obs;
      }

      const profiles: ProjectProfile[] = [];
      const uniqueProjects = [...new Set(paginatedSessions.map((s) => s.project))];
      const profileResults = await Promise.all(
        uniqueProjects.map((project) =>
          kv.get<ProjectProfile>(KV.profiles, project).catch(() => null),
        ),
      );
      for (const profile of profileResults) {
        if (profile) profiles.push(profile);
      }
      if (!budget.fits(profiles)) return refuse("profiles");

      const partial = collectionLimit !== undefined || selection !== undefined;
      const exportedMemoryIds = new Set(memories.map((m) => m.id));
      const accessLogsFor = (rows: AccessLogExport[]): AccessLogExport[] => {
        collectionTotals["accessLogs"] = rows.length;
        if (!isSelected("accessLogs")) return [];
        return rows.filter((row) => exportedMemoryIds.has(row.memoryId));
      };
      const collections: Partial<ExportData> = {};
      for (const [field, scope] of EXPORT_COLLECTIONS) {
        const rows = await collectAll<unknown>(kv, scope);
        const items =
          field === "accessLogs" && partial
            ? accessLogsFor(rows as AccessLogExport[])
            : sliceCollection(field, rows);
        if (items.length === 0) continue;
        if (!budget.fits(items, field)) return refuse(field);
        (collections as Record<string, unknown>)[field] = items;
      }

      const exportedObservationGroups = Object.values(observations);
      const includeExclusions = isSelected("codexCaptureExclusions");
      const checkSessions = includeExclusions || summaries.length > 0 || paginatedSessions.some(s => s.codexNativeCapture);
      const checkSources = includeExclusions || summaries.length > 0 ||
        exportedObservationGroups.some(rows => rows.some(row => canonicalCodexObservationId.test(row.id)));
      // A whole-session forget reserves both scopes before it can remove the original rows.
      const [sessionForgets, sourceGroups] = checkSessions || checkSources
        ? await withKeyedLock(CODEX_SOURCE_EXCLUSION_LOCK, () => Promise.all([
            checkSessions ? collectAll<CaptureSessionForget>(kv, KV.captureSessionForgets) : [],
            checkSources ? collectAll<CodexSourceExclusion[]>(kv, KV.codexSourceExclusions) : [],
          ]))
        : [[], []];
      if (includeExclusions && sessionForgets.some(row => row.pending && row.codexExclusion)) {
        return { success: false, error: "Codex session forget is incomplete; retry the forget" };
      }
      const sessionExclusions = sessionForgets.flatMap(row => row.codexExclusion ? [row.codexExclusion] : []);
      const sourceExclusions = sourceGroups.flat();
      if (sourceExclusions.length) {
        const excludedSessions = new Set(sourceExclusions.map(row => row.sessionId));
        if (overlapsCodexSourceExclusions(exportedObservationGroups.flat(), sourceExclusions) ||
            summaries.some(summary => excludedSessions.has(summary.sessionId) && !historyCounts.has(summary.sessionId))) {
          return { success: false, error: "Export conflicts with a Codex source exclusion" };
        }
      }
      const exclusions = includeExclusions
        ? sliceCollection("codexCaptureExclusions", [...sessionExclusions, ...sourceExclusions]) : [];
      if (exclusions.length > 0 && !budget.fits(exclusions, "codexCaptureExclusions")) return refuse("codexCaptureExclusions");

      const excludedIds = new Set(sessionExclusions.map(row => row.sessionId));
      if (paginatedSessions.some(row => excludedIds.has(row.id)) ||
          summaries.some(row => excludedIds.has(row.sessionId))) {
        return { success: false, error: "Export overlaps a Codex session exclusion; retry the export" };
      }
      const exportData: ExportData = {
        version: archiveStates.length > 0 ? CODEX_LIFECYCLE_V2 : exclusions.length > 0 || historyCounts.size > 0 ? CODEX_LIFECYCLE_V1 : VERSION,
        ...(historyCounts.size > 0 ? {
          graphObservationResults: Object.fromEntries(historyGraphResults),
        } : {}),
        ...(archiveStates.length > 0 ? { archiveStates } : {}),
        ...(exclusions.length > 0 ? { codexCaptureExclusions: exclusions } : {}),
        exportedAt: new Date().toISOString(),
        sessions: paginatedSessions.map(({ codexToolImportResume: _resume, ...session }) => historyCounts.has(session.id)
          ? { ...session, observationCount: historyCounts.get(session.id)! }
          : session),
        observations,
        memories,
        summaries,
        profiles: profiles.length > 0 ? profiles : undefined,
        ...collections,
      };

      if (maxSessions !== undefined) {
        exportData.pagination = {
          offset,
          limit: maxSessions,
          total: allSessions.length,
          hasMore: offset + maxSessions < allSessions.length,
        };
      }

      if (partial) {
        exportData.collectionPagination = {
          offset: collectionOffset,
          ...(collectionLimit !== undefined ? { limit: collectionLimit } : {}),
          ...(selection !== undefined ? { collections: [...selection] } : {}),
          totals: collectionTotals,
          hasMore:
            collectionLimit !== undefined &&
            Object.entries(collectionTotals).some(
              ([name, total]) =>
                name !== "accessLogs" &&
                isSelected(name) &&
                collectionOffset + collectionLimit < total,
            ),
        };
      }

      if (archiveStates.some(state => state.state === "restored")) {
        const check = checkCodexArchiveImport(exportData);
        if (!check.success) return check;
      }
      if (historyCounts.size > 0 || exclusions.length > 0 || paginatedSessions.some(s => s.codexNativeCapture)) {
        const lifecycle = checkCodexLifecycleImport(exportData, "skip");
        if (!lifecycle.success) {
          const scope = historyCounts.size > 0 ? "imported Codex text history" :
            exclusions.length > 0 ? "Codex capture exclusions" : "Codex session binding";
          return { success: false, error: "Cannot export " + scope + ": " + lifecycle.error };
        }
      }
      const oversized = checkPayloadFrameSize(exportData, EXPORT_OVERSIZE_HINT);
      if (oversized) {
        logger.warn("Export exceeds transport message limit", {
          bytes: oversized.bytes,
        });
        return oversized;
      }

      const totalObs = Object.values(observations).reduce(
        (sum, arr) => sum + arr.length,
        0,
      );
      logger.info("Export complete", {
        sessions: paginatedSessions.length,
        totalSessions: allSessions.length,
        observations: totalObs,
        memories: memories.length,
        summaries: summaries.length,
        collections: selection && [...selection],
      });

      return exportData;
    },
  );

  sdk.registerFunction("mem::import", 
    async (data: {
      exportData: ExportData;
      strategy?: "merge" | "replace" | "skip";
    }) => {
      const kv = await pinGraphState(state);
      if (
        !data?.exportData ||
        typeof data.exportData !== "object" ||
        typeof (data.exportData as { version?: unknown }).version !== "string"
      ) {
        return { success: false, error: "exportData with string version is required" };
      }
      const strategy = data.strategy || "merge";
      const importData = data.exportData;

      const supportedVersions = new Set(["0.3.0", "0.4.0", "0.5.0", "0.6.0", "0.6.1", "0.7.0", "0.7.2", "0.7.3", "0.7.4", "0.7.5", "0.7.6", "0.7.7", "0.7.9", "0.8.0", "0.8.1", "0.8.2", "0.8.3", "0.8.4", "0.8.5", "0.8.6", "0.8.7", "0.8.8", "0.8.9", "0.8.10", "0.8.11", "0.8.12", "0.8.13", "0.9.0", "0.9.1", "0.9.2", "0.9.3", "0.9.4", "0.9.5", "0.9.6", "0.9.7", "0.9.8", "0.9.9", "0.9.10", "0.9.11", "0.9.12", "0.9.13", "0.9.14", "0.9.15", "0.9.16", "0.9.17", "0.9.18", "0.9.19", "0.9.20", "0.9.21", "0.9.22", "0.9.23", "0.9.24", "0.9.25", "0.9.26", "0.9.27", "0.9.28", "0.9.29", "0.9.30", "0.9.31", "0.9.32", "0.9.33", "0.9.34", "0.9.35"]);
      const codexBackup = importData.version === CODEX_LIFECYCLE_V1 || importData.version === CODEX_LIFECYCLE_V2;
      if (!codexBackup && !supportedVersions.has(importData.version)) {
        return {
          success: false,
          error: `Unsupported export version: ${importData.version}`,
        };
      }
      const sessionPage = importData.pagination;
      const partialSessions =
        sessionPage !== undefined &&
        ((sessionPage.offset ?? 0) > 0 || sessionPage.hasMore === true);
      if (strategy === "replace" && (importData.collectionPagination || partialSessions)) {
        return {
          success: false,
          error:
            "replace needs a complete export; this one is a page or a selection of collections",
        };
      }

      const MAX_SESSIONS = 10_000;
      const MAX_MEMORIES = 50_000;
      const MAX_SUMMARIES = 10_000;
      const MAX_TOTAL_OBSERVATIONS = 500_000;
      const MAX_ACCESS_LOGS = 50_000;

      if (!Array.isArray(importData.sessions)) {
        return { success: false, error: "sessions must be an array" };
      }
      if (!Array.isArray(importData.memories)) {
        return { success: false, error: "memories must be an array" };
      }
      if (!Array.isArray(importData.summaries)) {
        return { success: false, error: "summaries must be an array" };
      }
      const memoryIds = new Set<string>();
      for (const memory of importData.memories) {
        const id = (memory as { id?: unknown } | null)?.id;
        if (typeof id !== "string") continue;
        if (memoryIds.has(id)) return { success: false, error: `Duplicate memory id in import: ${id.slice(0, 128)}` };
        memoryIds.add(id);
      }
      if (
        typeof importData.observations !== "object" ||
        importData.observations === null ||
        Array.isArray(importData.observations)
      ) {
        return { success: false, error: "observations must be an object" };
      }

      if (importData.sessions.length > MAX_SESSIONS) {
        return {
          success: false,
          error: `Too many sessions (max ${MAX_SESSIONS})`,
        };
      }
      if (importData.memories.length > MAX_MEMORIES) {
        return {
          success: false,
          error: `Too many memories (max ${MAX_MEMORIES})`,
        };
      }
      if (importData.summaries.length > MAX_SUMMARIES) {
        return {
          success: false,
          error: `Too many summaries (max ${MAX_SUMMARIES})`,
        };
      }
      const MAX_OBS_BUCKETS = 10_000;
      const obsBuckets = Object.keys(importData.observations);
      if (obsBuckets.length > MAX_OBS_BUCKETS) {
        return {
          success: false,
          error: `Too many observation buckets (max ${MAX_OBS_BUCKETS})`,
        };
      }

      let totalObservations = 0;
      for (const [sessionId, obs] of Object.entries(importData.observations)) {
        if (!Array.isArray(obs)) {
          return { success: false, error: "observation values must be arrays" };
        }
        if (obs.length > MAX_IMPORT_OBS_PER_SESSION) {
          return {
            success: false,
            error:
              `Too many observations in session ${sessionId}: ${obs.length} ` +
              `(max ${MAX_IMPORT_OBS_PER_SESSION}). MAX_OBS_PER_SESSION may be ` +
              `configured above this import ceiling; lower it to at most ` +
              `${MAX_IMPORT_OBS_PER_SESSION} or split the session before exporting.`,
          };
        }
        totalObservations += obs.length;
      }
      if (totalObservations > MAX_TOTAL_OBSERVATIONS) {
        return {
          success: false,
          error: `Too many total observations (max ${MAX_TOTAL_OBSERVATIONS})`,
        };
      }
      try {
        validateGraphRecords(importData.graphNodes ?? [], importData.graphEdges ?? []);
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
      const badRow = (rows: readonly unknown[], key: string) =>
        rows.findIndex((row) => {
          const id = row && typeof row === "object" ? (row as Record<string, unknown>)[key] : undefined;
          return typeof id !== "string" || id.length === 0;
        });
      for (const [sessionId, obs] of Object.entries(importData.observations)) {
        const index = badRow(obs, "id");
        if (index >= 0) {
          return { success: false, error: `observations.${sessionId}[${index}] must be an object with a string id` };
        }
      }
      const rowKeys: Record<string, string> = { summaries: "sessionId", profiles: "project", accessLogs: "memoryId" };
      for (const section of ["sessions", "memories", "summaries", "profiles", ...EXPORT_COLLECTIONS.map(([field]) => field)] as const) {
        const rows = importData[section];
        if (rows !== undefined && !Array.isArray(rows)) {
          return { success: false, error: `${section} must be an array` };
        }
        const key = rowKeys[section] ?? "id";
        const index = badRow(rows ?? [], key);
        if (index >= 0) {
          return { success: false, error: `${section}[${index}] must be an object with a string ${key}` };
        }
      }
      if ((importData.accessLogs?.length ?? 0) > MAX_ACCESS_LOGS) {
        return {
          success: false,
          error: `Too many access logs (max ${MAX_ACCESS_LOGS})`,
        };
      }

      const codexLifecycle = checkCodexLifecycleImport(importData, strategy);
      if (!codexLifecycle.success) return codexLifecycle;
      const codexArchive = checkCodexArchiveImport(importData);
      if (!codexArchive.success) return codexArchive;
      if (codexBackup &&
          Object.keys(importData).some(key => !EXPORT_COLLECTION_NAMES.has(key) &&
            !["version", "exportedAt", "observations", "profiles", "archiveStates", "graphObservationResults", "pagination", "collectionPagination"].includes(key))) {
        return { success: false, error: "Codex lifecycle export contains an unknown field" };
      }

      const stats = {
        sessions: 0,
        observations: 0,
        memories: 0,
        summaries: 0,
        skipped: 0,
        sourceTruncated: 0,
        sourceOmitted: 0,
      };

      const replaceSessions = strategy === "replace" ? await kv.list<Session>(KV.sessions) : [];
      const summarizedSessions = new Map(importData.summaries.map(summary => [summary.sessionId, summary]));
      const sessionIds = new Set([...obsBuckets, ...importData.sessions.map(session => session.id),
        ...summarizedSessions.keys(), ...replaceSessions.map(session => session.id),
        ...codexLifecycle.exclusions.keys(), ...codexLifecycle.sourceExclusions.keys()]);
      const suppliedCodexRows = Object.values(importData.observations)
        .flatMap(rows => rows.filter(row => canonicalCodexObservationId.test(row.id)));
      const suppliedExclusions = [...codexLifecycle.sourceExclusions.values()].flat();
      const keys = [...sessionIds].map(id => `obs:${id}`);
      // Serialize source exclusions with imports of canonical IDs across session buckets.
      if (suppliedCodexRows.length || suppliedExclusions.length) keys.push(CODEX_SOURCE_EXCLUSION_LOCK);
      let passiveLocationWriteFailures = 0;
      const locationFailures = new Set<string>();
      const observationIdsToIndex = new Map<string, string[]>();
      const memoryIdsToIndex: string[] = [];
      let recheckRestoredChains = codexArchive.restored.size > 0;
      let resume: { ids: string[]; revision: string } | undefined;
      const finishResume = async () => {
        if (!resume) return;
        const { ids, revision } = resume;
        await runChunked(ids, async id => {
          const current = await kv.get<SessionWithCodexBinding>(KV.sessions, id);
          if (current?.codexToolImportResume === revision) {
            await kv.update(KV.sessions, id, [{ type: "remove", path: "codexToolImportResume" }]);
          }
        });
      };
      const importSessionData = () => withKeyedLocks(keys, async () => {
        const importedSessions = new Map<string, SessionWithCodexBinding>(
          importData.sessions.map(session => [session.id, session]),
        );
        if (importedSessions.size !== importData.sessions.length) {
          return { success: false, error: "Import has duplicate session IDs" };
        }
        if (suppliedCodexRows.length || suppliedExclusions.length) {
          const saved = (await collectAll<CodexSourceExclusion[]>(kv, KV.codexSourceExclusions)).flat();
          if (overlapsCodexSourceExclusions(suppliedCodexRows, saved) ||
              await overlapsPendingCodexForget(kv, suppliedCodexRows)) {
            return { success: false, error: "Import targets an excluded Codex observation" };
          }
          if (suppliedExclusions.length) {
            const savedByObservationId = new Map(saved.map(row => [row.observationId, row]));
            if (suppliedExclusions.some(row => {
              const prior = savedByObservationId.get(row.observationId);
              return prior && (prior.sessionId !== row.sessionId || prior.project !== row.project);
            })) {
              return { success: false, error: "Codex source exclusion conflicts with an existing owner" };
            }
            const excludedIds = new Set(suppliedExclusions.map(row => row.observationId));
            if (await hasStoredObservationKey(kv, excludedIds)) {
              return { success: false, error: "Codex source exclusion conflicts with a stored observation" };
            }
          }
        }
        const forgottenSessions = new Map<string, CaptureSessionForget>();
        const storedSessions = new Map<string, SessionWithCodexBinding>();
        await runChunked([...sessionIds], async (sessionId) => {
          const forgotten = await kv.get<CaptureSessionForget>(KV.captureSessionForgets, sessionId);
          if (forgotten) forgottenSessions.set(sessionId, forgotten);
          const stored = await kv.get<SessionWithCodexBinding>(KV.sessions, sessionId);
          if (stored) storedSessions.set(sessionId, stored);
        });
        if ([...forgottenSessions.values()].some((forgotten) => forgotten.pending)) {
          return { success: false, error: "Import targets a session with an incomplete forget" };
        }
        // A published sibling can grow while a later session is still pending.
        // Bind that exception to this batch, keeping the per-session digest for standalone recovery.
        const passiveInputs = Object.entries(importData.observations).filter(([id, rows]) =>
          rows.length && importedSessions.get(id)?.codexNativeCapture && !codexLifecycle.historySessions.has(id));
        const batch = passiveInputs.length > 1 ? codexToolImportDigest(passiveInputs.flatMap(([, rows]) => rows)) : undefined;
        // A retry can overlap a reserved session even if it adds a new sibling
        // or omits the original companion records. Check before any writes.
        const ids = passiveInputs.map(([id]) => id);
        const revision = ids.length && (importData.memories.length || importData.summaries.length)
          ? codexImportRevision(importData) : undefined;
        const reservations = ids.map(id => storedSessions.get(id))
          .filter(session => session?.codexToolImportPending || session?.codexToolImportResume);
        // A sessions-only retry has a pending batch but no companion revision.
        if (reservations.some(session => session?.codexToolImportResume !== revision)) {
          return { success: false, error: "Retry the unfinished Codex backup before importing companion records" };
        }
        const published = revision !== undefined && reservations.length > 0;
        const resumingBatch = published || (batch && passiveInputs.some(([id]) =>
          storedSessions.get(id)?.codexToolImportPending?.endsWith(":" + batch)));
        const grownBindings = new Map<string, SessionSummary | null>();
        const graphResultsToStore = new Map<string, CodexGraphObservationResult[]>();
        const historyImports = new Map<string, Record<string, string>>();
        const retainedGraphResults = new Map<string, CodexGraphObservationResult[]>();
        const sourceExclusionsToStore = new Map<string, CodexSourceExclusion[]>();
        // Replace can remove a binding even if the backup has no row for that session.
        for (const sessionId of sessionIds) {
          const incoming = importedSessions.get(sessionId);
          const stored = storedSessions.get(sessionId);
          const exclusion = codexLifecycle.exclusions.get(sessionId);
          const priorExclusion = forgottenSessions.get(sessionId)?.codexExclusion;
          if ((exclusion || priorExclusion) && (incoming || summarizedSessions.has(sessionId) ||
              (Object.hasOwn(importData.observations, sessionId) && importData.observations[sessionId].length > 0))) {
            return { success: false, error: "Import targets an excluded Codex session" };
          }
          if (exclusion && ((priorExclusion && priorExclusion.project !== exclusion.project) || stored ||
              await kv.get<SessionSummary>(KV.summaries, sessionId) || await kv.count(KV.observations(sessionId)) > 0)) {
            return { success: false, error: "Codex session exclusion conflicts with destination state" };
          }
          const hasIncomingRows = Object.hasOwn(importData.observations, sessionId);
          const incomingSummary = summarizedSessions.get(sessionId);
          const declared = codexLifecycle.sourceExclusions.get(sessionId) ?? [];
          const sourceExclusionsOnly = declared.length > 0 && !incoming && !hasIncomingRows && !incomingSummary && !exclusion;
          const incomingBound = incoming && Object.hasOwn(incoming, "codexNativeCapture");
          const storedBound = stored && Object.hasOwn(stored, "codexNativeCapture");
          if ((incomingBound && forgottenSessions.has(sessionId)) ||
              (!sourceExclusionsOnly && stored && (incomingBound || storedBound) && (!incomingBound || !storedBound ||
                stored.project !== incoming.project || stored.cwd !== incoming.cwd || stored.agentId !== incoming.agentId ||
                stored.semanticGraphCompletionVersion !== incoming.semanticGraphCompletionVersion ||
                !isDeepStrictEqual(stored.codexNativeCapture, incoming.codexNativeCapture)))) {
            return { success: false, error: "Codex source binding conflicts with a stored or forgotten session" };
          }
          const progress = codexLifecycle.graphProgress.get(sessionId);
          if (progress) {
            const saved = await kv.get<CodexGraphObservationResult[]>(KV.codexGraphResults, sessionId);
            if ((progress.length > 0 && stored &&
                !isDeepStrictEqual(codexGraphTransferMetadata(stored), codexGraphTransferMetadata(incoming!))) ||
                (saved?.length && (!hasIncomingRows ||
                  ((progress.length > 0 || !stored) && !isDeepStrictEqual(saved, progress))))) {
              return { success: false, error: "Codex graph completion conflicts with stored history" };
            }
            if (saved?.length) retainedGraphResults.set(sessionId, saved);
            else if (progress.length > 0) graphResultsToStore.set(sessionId, progress);
          }
          const scope = KV.observations(sessionId);
          const incomingRows = hasIncomingRows ? importData.observations[sessionId] : [];
          const retained = (incoming || incomingRows.length || incomingSummary || declared.length || exclusion)
            ? await kv.get<CodexSourceExclusion[]>(KV.codexSourceExclusions, sessionId) ?? [] : [];
          const storedSummary = incomingBound || declared.length || retained.length
            ? await kv.get<SessionSummary>(KV.summaries, sessionId) : null;
          if (declared.length || retained.length) {
            const project = stored?.project ?? incoming?.project ?? priorExclusion?.project ??
              exclusion?.project ?? (retained[0] ?? declared[0]).project;
            const owners = [stored?.project, incoming?.project, priorExclusion?.project, exclusion?.project];
            if (owners.some(owner => owner !== undefined && owner !== project) ||
                [...retained, ...declared].some(marker => marker.project !== project)) {
              return { success: false, error: "Codex source exclusion conflicts with the session project" };
            }
            if (overlapsCodexSourceExclusions(incomingRows, [...retained, ...declared])) {
              return { success: false, error: "Import targets an excluded Codex observation" };
            }
            const storedRows = declared.length ? await collectAll<CompressedObservation>(kv, scope) : [];
            if (overlapsCodexSourceExclusions(storedRows, declared)) {
              return { success: false, error: "Codex source exclusion conflicts with a stored observation" };
            }
            const summary = storedSummary ?? incomingSummary;
            if (summary && !codexLifecycle.historySessions.has(sessionId)) {
              if (!sourceExclusionsOnly || !storedBound || stored.semanticGraphCompletionVersion !== 1 ||
                  stored.semanticGraphStatus !== "pending" ||
                  !isSourceBackedHistorySummary(summary, stored, storedRows.map(portableHistoryObservation)) ||
                  await hasExplicitlyDeletedCapture(kv, storedRows)) {
                return { success: false, error: "Codex source-excluded session requires a source-backed summary" };
              }
            }
            const retainedIds = new Set(retained.map(marker => marker.id));
            const pending = declared.filter(marker => !retainedIds.has(marker.id));
            if (pending.length) sourceExclusionsToStore.set(sessionId, [...retained, ...pending]);
          }
          // A partial import can store a summary or observations without a session header.
          if (incomingBound) {
            const retainsHistory = storedBound && codexLifecycle.historySessions.has(sessionId);
            const retainsTools = storedBound && !retainsHistory;
            const keepPublished = retainsTools && !stored.codexToolImportPending && incomingRows.length > 0 &&
              ((resumingBatch && stored.observationCount > incomingRows.length) ||
                (published && storedSummary && stored.observationCount === incomingRows.length));
            if ((!keepPublished && storedSummary && (!storedBound || (incomingSummary && !isDeepStrictEqual(storedSummary, incomingSummary)))) ||
                (retainsTools && !stored.codexToolImportPending && stored.firstPrompt !== incoming.firstPrompt &&
                  !(keepPublished && stored.observationCount > incomingRows.length && incoming.firstPrompt === undefined)) ||
                (retainsTools && stored.observationCount !== incomingRows.length && !keepPublished) ||
                ((!retainsTools || !incomingRows.length) && (!retainsHistory || !hasIncomingRows) && await kv.count(scope) > 0)) {
              return { success: false, error: "Codex source binding conflicts with stored observations or summary" };
            }
            if (keepPublished) {
              // Skip retains this sibling's current summary (including its absence).
              // Verify its actual sources with the original subset check below.
              grownBindings.set(sessionId, storedSummary);
              continue;
            }
            const summary = storedSummary ?? incomingSummary;
            const validSummary = codexLifecycle.historySessions.has(sessionId) ? isSourceBackedHistorySummary : isPassiveSessionSummary;
            if (summary && !validSummary(summary, stored ?? incoming, incomingRows)) {
              return { success: false, error: "Codex history summary requires its complete destination observations" };
            }
          } else if (incomingSummary && !incoming && forgottenSessions.has(sessionId)) {
            return { success: false, error: "Import targets a forgotten session summary without its source" };
          }
        }
        if (strategy === "merge") {
          for (const session of importData.sessions) {
            const stored = storedSessions.get(session.id);
            if (!stored || stored.project === session.project) continue;
            const rows = await collectAll<CompressedObservation>(kv, KV.observations(session.id));
            if (rows.some((row) => isCaptureKey(row.captureKey))) {
              return { success: false, error: "Import would reassign a capture event" };
            }
          }
        }
        const plannedObservations = new Map<string, CompressedObservation[]>();
        const unchangedTerms = new Set<CompressedObservation>();
        const unchangedEmbeddings = new Set<CompressedObservation>();
        const ordinarySummaryDigests = new Map<string, string>();
        const storedPreviewOwners = new Map<string, string>();
        const previewsToPublish = new Map<string, { source: CompressedObservation; pending: CodexHistoryPreviewPending }>();
        const importedCaptures = new Map<string, CaptureAddress & { sessionForgetEpoch?: string }>();
        const sharedTools = new Map<string, Set<string>>();
        const retainedTools = new Map<string, CompressedObservation[]>();
        const toolImports = new Map<string, string>();
        const receiptsToRestore = new Map<string, CompletedEvent>();
        for (const [sessionId, rows] of Object.entries(importData.observations)) {
          const nativeHistory = codexLifecycle.historySessions.has(sessionId);
          const observations = nativeHistory
            ? rows.map(row => ({ ...row, captureKey: codexHistoryCaptureKey(row) }))
            : rows;
          if (new Set(observations.map((row) => row.id)).size !== observations.length) {
            return { success: false, error: "Import has duplicate observation IDs in a session" };
          }
          const captured = observations.filter(
            (row): row is CompressedObservation & { captureKey: string } => isCaptureKey(row.captureKey),
          );
          const passive = !nativeHistory && importedSessions.get(sessionId)?.codexNativeCapture;
          const storedSession = captured.length ? storedSessions.get(sessionId) : undefined;
          if (captured.length) {
            const incomingProject = importedSessions.get(sessionId)?.project;
            if (strategy === "skip" && storedSession && incomingProject !== undefined && storedSession.project !== incomingProject) {
              return { success: false, error: "Import would reassign a capture event" };
            }
            const project = strategy === "replace" ? incomingProject : incomingProject ?? storedSession?.project;
            if (typeof project !== "string") {
              return { success: false, error: "Import has a capture without a destination session" };
            }
            const forgotten = forgottenSessions.get(sessionId);
            for (const { id: observationId, sessionId: storedSessionId, captureKey } of captured) {
              const prior = importedCaptures.get(captureKey);
              if (storedSessionId !== sessionId || (prior && (!passive || prior.sessionId !== sessionId))) {
                return { success: false, error: "Import has a duplicate or misplaced capture key" };
              }
              if (prior) {
                const ids = sharedTools.get(captureKey) ?? new Set([prior.observationId]);
                ids.add(observationId);
                sharedTools.set(captureKey, ids);
              } else {
                importedCaptures.set(captureKey, { sessionId, observationId, project, sessionForgetEpoch: forgotten?.epoch });
              }
            }
          }
          const existing = strategy === "replace" ? [] : await kv.list<CompressedObservation>(KV.observations(sessionId));
          if (nativeHistory && rows.length > existing.length) {
            historyImports.set(sessionId, codexHistoryReservations(rows,
              retainedGraphResults.get(sessionId) ?? graphResultsToStore.get(sessionId) ?? []));
          }
          if (passive && rows.length) {
            const stored = storedSessions.get(sessionId);
            if (!stored || stored.codexToolImportPending) {
              // Reserve the actual input, not just its size. Only the original set can fill missing slots.
              const revision = codexToolImportDigest(rows, importedSessions.get(sessionId)?.firstPrompt);
              if (stored && stored.codexToolImportPending?.split(":")[0] !== revision) {
                return { success: false, error: CODEX_TOOL_IMPORT_PENDING };
              }
              toolImports.set(sessionId, revision);
            } else if (existing.length !== stored.observationCount) {
              return { success: false, error: "Codex tool observations conflict with the stored session" };
            }
          }
          if (passive && existing.length) {
            // Only the pending session can fill gaps. Published siblings must still
            // contain every original row, even when later captures changed the count.
            const [required, available] = toolImports.has(sessionId) ? [existing, rows] : [rows, existing];
            const byId = new Map(available.map(row => [row.id, r306SummaryObservation(row)]));
            if (required.some(row => stableStringify(r306SummaryObservation(row)) !== stableStringify(byId.get(row.id)))) {
              return { success: false, error: "Codex tool observations conflict with the stored session" };
            }
            const currentSummary = grownBindings.get(sessionId);
            if (currentSummary && (!isPassiveSessionSummary(currentSummary, storedSessions.get(sessionId)!, existing) ||
                await hasExplicitlyDeletedCapture(kv, existing))) {
              return { success: false, error: "Codex session summary conflicts with current observations" };
            }
            for (const row of existing) {
              if (!isCaptureKey(row.captureKey)) continue;
              const members = retainedTools.get(row.captureKey) ?? [];
              members.push(row);
              retainedTools.set(row.captureKey, members);
            }
          }
          if (nativeHistory) {
            const inputById = new Map(rows.map(row => [row.id, row]));
            if (existing.some(row => row.captureKey !== codexHistoryCaptureKey(row) ||
                stableStringify(portableHistoryObservation(row)) !== stableStringify(inputById.get(row.id)))) {
              return { success: false, error: "Codex text history conflicts with stored observations" };
            }
            const stored = storedSessions.get(sessionId);
            if (stored?.firstPrompt || stored?.summary) {
              const owner = firstCodexHistoryPrompt(existing);
              if (owner) storedPreviewOwners.set(sessionId, owner.id);
            }
          }
          if (captured.length && existing.length) {
            const keysByObservation = new Map(captured.map((row) => [row.id, row.captureKey]));
            const conflicts = existing.some((row) => {
              if (!isCaptureKey(row.captureKey)) return false;
              const incoming = importedCaptures.get(row.captureKey);
              const replacingKey = strategy === "merge" ? keysByObservation.get(row.id) : undefined;
              return (replacingKey !== undefined && replacingKey !== row.captureKey) || (
                incoming?.sessionId === sessionId &&
                ((incoming.observationId !== row.id && !sharedTools.get(row.captureKey)?.has(row.id)) ||
                  (storedSession && incoming.project !== storedSession.project))
              );
            });
            if (conflicts) return { success: false, error: "Import would reassign a capture event" };
          }
          const importedAt = Date.now();
          const planned = budgetImportedObservationSources(observations.map(({ captureImportedAt: _previousImport, ...row }) => ({
            ...row, origin: importOrigin(row.origin, row.timestamp),
            ...(isCaptureKey(row.captureKey) ? { captureImportedAt: importedAt } : {}),
          })), existing, strategy);
          if (!planned.success) return planned;
          if (toolImports.has(sessionId) && codexToolImportDigest(planned.observations, importedSessions.get(sessionId)?.firstPrompt) !== toolImports.get(sessionId)) {
            return { success: false, error: "Codex tool import would change an original observation" };
          }
          if (nativeHistory && planned.observations.some((row, index) =>
              stableStringify(portableHistoryObservation(row)) !== stableStringify(rows[index]))) {
            return { success: false, error: "Codex text history import would change an original observation" };
          }
          const retainedGraph = retainedGraphResults.get(sessionId);
          if (retainedGraph) {
            // Skip retains the header and stored rows even when the backup omits graph results.
            const destination = new Map(planned.observations.map(row => [row.id, row]));
            for (const row of existing) destination.set(row.id, row);
            const owner = storedSessions.get(sessionId) ?? importedSessions.get(sessionId)!;
            if (!validateCodexGraphTransfer(owner, [...destination.values()], retainedGraph)) {
              return { success: false, error: "Codex graph completion conflicts with destination observations" };
            }
          }
          // Use the stored rows already read under the session locks. Keyword
          // fields and clipped embedding input can change independently.
          if (strategy === "merge" && existing.length) {
            const prior = new Map(existing.map(row => [row.id, row]));
            const terms = (row: CompressedObservation) => [
              row.timestamp, row.type, row.title, row.subtitle, row.narrative,
              row.facts, row.files, row.concepts, row.source,
            ];
            for (const row of planned.observations) {
              const old = prior.get(row.id);
              if (!old || old.sessionId !== sessionId) continue;
              if (isDeepStrictEqual(terms(old), terms(row))) unchangedTerms.add(row);
              if (clipEmbedInput(observationEmbedText(old)) === clipEmbedInput(observationEmbedText(row))) {
                unchangedEmbeddings.add(row);
              }
            }
          }
          plannedObservations.set(sessionId, planned.observations);
          stats.sourceTruncated += planned.sourceTruncated;
          stats.sourceOmitted += planned.sourceOmitted;
        }

        const summaryChecks = new Set(summarizedSessions.keys());
        if (strategy !== "replace") {
          for (const id of plannedObservations.keys()) {
            if (storedSessions.has(id)) summaryChecks.add(id);
          }
        }
        for (const id of summaryChecks) {
          if (codexLifecycle.historySessions.has(id)) continue;
          const incoming = importedSessions.get(id);
          const stored = storedSessions.get(id);
          const suppliedSummary = summarizedSessions.get(id);
          const incomingSummary = suppliedSummary && hasCodexSummarySourceRevision(suppliedSummary) ? suppliedSummary : undefined;
          // Skip keeps an existing summary. Merge keeps it when the input supplies no replacement.
          const keepsStoredSummary = strategy === "skip" || (strategy === "merge" && !suppliedSummary);
          const storedSummary = keepsStoredSummary && stored ? await kv.get<SessionSummary>(KV.summaries, id) : null;
          const retainedSummary = storedSummary && hasCodexSummarySourceRevision(storedSummary) ? storedSummary : undefined;
          if (!incomingSummary && !retainedSummary) continue;
          const owner = strategy === "replace" ? incoming : strategy === "skip" ? stored ?? incoming : incoming ?? stored;
          if (!owner) return { success: false, error: "r306 session summary requires its source session" };
          const existing = strategy === "replace" ? [] : await collectAll<CompressedObservation>(kv, KV.observations(id));
          const supplied = Object.hasOwn(importData.observations, id) ? importData.observations[id] : [];
          const original = new Map(existing.map(row => [row.id, row]));
          const destination = new Map(original);
          const planned = plannedObservations.get(id) ?? [];
          for (const [index, row] of supplied.entries()) {
            const retained = strategy === "skip" ? original.get(row.id) : undefined;
            if (retained) {
              if (stableStringify(r306SummaryObservation(row)) !== stableStringify(r306SummaryObservation(retained))) {
                return { success: false, error: "r306 session summary would change a stored original" };
              }
              continue;
            }
            original.set(row.id, row);
            destination.set(row.id, planned[index]!);
          }
          const persisted = [...destination.values()];
          const strategyLabel = strategy === "skip" ? "Skip" : "Merge";
          if (retainedSummary && !matchesR306SummarySources(retainedSummary, owner, persisted)) {
            return { success: false, error: `${strategyLabel} would invalidate the stored r306 summary` };
          }
          const deletedCapture = await hasExplicitlyDeletedCapture(kv, persisted);
          if (retainedSummary && deletedCapture) {
            return { success: false, error: `${strategyLabel} would preserve a stored r306 summary with a deleted source` };
          }
          if (!incomingSummary) continue;

          const originals = [...original.values()];
          const digest = r306SummarySourceDigest(originals);
          // A post-import backup can include its prior import timestamp in the complete source digest.
          const verified = matchesR306SummarySources(incomingSummary, owner, originals) ||
            (r306SummarySourceDigest(supplied) === digest && matchesR306SummarySources(incomingSummary, owner, supplied));
          if (!verified || r306SummarySourceDigest(persisted) !== digest || deletedCapture) {
            return { success: false, error: "r306 session summary requires its original observations" };
          }
          ordinarySummaryDigests.set(id, digest);
        }

        let captureError: string | undefined;
        await runChunked([...importedCaptures], async ([key, address]) => {
          if (captureError) return;
          const event = await kv.get<CompletedEvent>(captureEventScope(key), key);
          const retained = retainedTools.get(key);
          if (event?.sessionForgetEpoch !== address.sessionForgetEpoch ||
              (event?.state === "deleted" && (retained || event.removedByReplace !== true))) {
            captureError = "Import targets a deleted capture event";
          } else if (!event) {
            return;
          } else if (retained
              ? !retained.some(row => ownsBoundCapture(storedSessions.get(address.sessionId)!, row, event))
              : sharedTools.has(key) || event.key !== key || !sameCaptureAddress(event, address)) {
            captureError = "Import would reassign a capture event";
          } else if (event.state === "deleted") {
            receiptsToRestore.set(key, event);
          }
        });
        if (captureError) return { success: false, error: captureError };
        for (const id of codexLifecycle.historySessions) {
          const stored = storedSessions.get(id);
          const incoming = importedSessions.get(id)!;
          if (stored?.codexHistoryImportPending) {
            const rows = Object.hasOwn(importData.observations, id) ? importData.observations[id] : [];
            const reserved = { ...stored.codexHistoryImportPending };
            // Only an earlier, locally committed forget can release a reserved source.
            for (const marker of await kv.get<CodexSourceExclusion[]>(KV.codexSourceExclusions, id) ?? []) {
              delete reserved[marker.observationId];
            }
            const expected = codexHistoryReservations(rows, retainedGraphResults.get(id) ?? graphResultsToStore.get(id) ?? []);
            if (!isDeepStrictEqual(reserved, expected)) {
              return { success: false, error: "Retry the incomplete Codex history with its original sources" };
            }
            historyImports.set(id, reserved);
          }
          const source = incoming.firstPrompt || incoming.summary
            ? firstCodexHistoryPrompt(importData.observations[id] ?? []) : undefined;
          const captureKey = source && codexHistoryCaptureKey(source);
          const preview = source && captureKey ? { source, pending: {
            observationId: source.id, captureKey, revision: codexHistoryPreviewRevision(incoming, source),
          } } : undefined;
          if (stored?.codexHistoryPreviewPending) {
            if (!isDeepStrictEqual(preview?.pending, stored.codexHistoryPreviewPending)) {
              return { success: false, error: "Codex history preview conflicts with an incomplete import" };
            }
          } else if (stored) {
            if ((stored.firstPrompt ?? "") !== (incoming.firstPrompt ?? "") ||
                (stored.summary ?? "") !== (incoming.summary ?? "") ||
                source?.id !== storedPreviewOwners.get(id)) {
              return { success: false, error: "Codex history preview conflicts with the stored session" };
            }
            continue;
          }
          if (preview) previewsToPublish.set(id, preview);
        }

        // Reserve every participating binding until the companion writes finish.
        // New sessions receive the same proof with their initial pending header.
        if (revision) {
          let needed = published || toolImports.size > 0;
          await runChunked(importData.summaries, async summary => {
            if (!needed && !grownBindings.has(summary.sessionId) && !await kv.get(KV.summaries, summary.sessionId)) needed = true;
          });
          await runChunked(importData.memories, async memory => {
            const scope = codexArchive.archived.has(memory.id) ? KV.archivedMemories : KV.memories;
            if (!needed && !await kv.get(scope, memory.id)) needed = true;
          });
          if (needed) {
            resume = { ids, revision };
            await runChunked(ids, async id => {
              const stored = storedSessions.get(id);
              if (stored && !stored.codexToolImportResume) {
                await kv.update(KV.sessions, id, [{ type: "set", path: "codexToolImportResume", value: revision }]);
              }
            });
          }
        }

        if (strategy === "replace") {
          const existing = replaceSessions;
          const obsBySession: Array<{ session: Session; obs: CompressedObservation[] }> = [];
          for (let i = 0; i < existing.length; i += IMPORT_CHUNK_SIZE) {
            const chunk = existing.slice(i, i + IMPORT_CHUNK_SIZE);
            obsBySession.push(...(await Promise.all(chunk.map(async (session) => ({
              session,
              obs: await collectAll<CompressedObservation>(kv, KV.observations(session.id)),
            })))));
          }
          const retainedCaptures = new Set<string>();
          for (const { session, obs } of obsBySession) {
            for (const row of obs) {
              if (!row.captureKey) continue;
              const incoming = importedCaptures.get(row.captureKey);
              if (!incoming) continue;
              if (!sameCaptureAddress(incoming, { sessionId: session.id, observationId: row.id, project: session.project })) {
                return { success: false, error: "Import would reassign a capture event" };
              }
              retainedCaptures.add(row.captureKey);
            }
          }
          const memories = await collectAll<Memory>(kv, KV.memories);
          const summaries = await kv.list<SessionSummary>(KV.summaries);
          const actions = await kv.list<Action>(KV.actions);
          const actionEdges = await kv.list<ActionEdge>(KV.actionEdges);
          const routines = await kv.list<Routine>(KV.routines);
          const signals = await kv.list<Signal>(KV.signals);
          const checkpoints = await kv.list<Checkpoint>(KV.checkpoints);
          const sentinels = await kv.list<Sentinel>(KV.sentinels);
          const sketches = await kv.list<Sketch>(KV.sketches);
          const crystals = await kv.list<Crystal>(KV.crystals);
          const facets = await kv.list<Facet>(KV.facets);
          const lessons = await kv.list<Lesson>(KV.lessons);
          const insights = await collectAll<Insight>(kv, KV.insights);
          const semanticRows = await collectAll<{ id: string }>(kv, KV.semantic);
          const proceduralRows = await collectAll<{ id: string }>(kv, KV.procedural);
          const profiles = await kv.list<ProjectProfile>(KV.profiles);
          const accessLogs = await kv.list<AccessLogExport>(KV.accessLog);
          // Collect observation deletes across all sessions, then run them in
          // one bounded pass: a runChunked nested inside a runChunked callback
          // multiplies in-flight deletes to chunk-size squared.
          const obsDeletes = obsBySession.flatMap(({ session, obs }) =>
            obs.map((o) => ({ sessionId: session.id, observationId: o.id, project: session.project, captureKey: o.captureKey })),
          );
          await runChunked(obsDeletes, async ({ sessionId, observationId, project, captureKey }) => {
            if (!captureKey || !retainedCaptures.has(captureKey)) {
              await markCaptureEventDeleted(kv, { id: observationId, sessionId, project, captureKey }, "replace");
              await kv.delete(KV.observations(sessionId), observationId);
            }
            await unindexObservationSession(kv, observationId).catch(() => {});
            getSearchIndex().remove(observationId);
            vectorIndexRemove(observationId);
          });
          // Keep the session inventory intact until a retry no longer needs it to find observations.
          await runChunked(existing, async (session) => {
            await kv.delete(KV.sessions, session.id);
            await kv.delete(KV.summaryRepairs, session.id);
            await removeSessionFromProjectIndex(kv, session.project, session.id).catch(() => {});
          });
          await runChunked(memories, async (m) => {
            await kv.delete(KV.memories, m.id);
            updateMemoryLinks(state, { id: m.id });
            getSearchIndex().remove(m.id);
            vectorIndexRemove(m.id);
          });
          await flushIndexSave();
          await runChunked(summaries, (s) => kv.delete(KV.summaries, s.sessionId));
          await runChunked(actions, (a) =>
            kv.delete(KV.actions, a.id),
          );
          await runChunked(actionEdges, (e) =>
            kv.delete(KV.actionEdges, e.id),
          );
          await runChunked(routines, (r) =>
            kv.delete(KV.routines, r.id),
          );
          await runChunked(signals, (s) =>
            kv.delete(KV.signals, s.id),
          );
          await runChunked(checkpoints, (c) =>
            kv.delete(KV.checkpoints, c.id),
          );
          await runChunked(sentinels, (s) =>
            kv.delete(KV.sentinels, s.id),
          );
          await runChunked(sketches, (s) =>
            kv.delete(KV.sketches, s.id),
          );
          await runChunked(crystals, (c) =>
            kv.delete(KV.crystals, c.id),
          );
          await runChunked(facets, (f) =>
            kv.delete(KV.facets, f.id),
          );
          await runChunked(lessons, (l) =>
            kv.delete(KV.lessons, l.id),
          );
          resetLessonIndex();
          await runChunked(insights, (i) =>
            kv.delete(KV.insights, i.id),
          );
          await runChunked(semanticRows, (s) =>
            kv.delete(KV.semantic, s.id),
          );
          await runChunked(proceduralRows, (p) =>
            kv.delete(KV.procedural, p.id),
          );
          await runChunked(profiles, (profile) =>
            kv.delete(KV.profiles, profile.project),
          );
          await runChunked(accessLogs, (a) =>
            kv.delete(KV.accessLog, a.memoryId),
          );
        }

        // Write the source exclusion before installing the rest of the backup.
        await runChunked([...codexLifecycle.exclusions.values()], async (exclusion) => {
          const previous = forgottenSessions.get(exclusion.sessionId);
          if (previous?.codexExclusion && Date.parse(previous.codexExclusion.forgottenAt) >= Date.parse(exclusion.forgottenAt)) return;
          await kv.set<CaptureSessionForget>(KV.captureSessionForgets, exclusion.sessionId, {
            epoch: previous?.epoch ?? generateId("forget"),
            codexExclusion: exclusion,
          });
        });

        await runChunked([...sourceExclusionsToStore], ([id, rows]) => kv.set(KV.codexSourceExclusions, id, rows));

        await runChunked(importData.sessions, async (session) => {
          const pending = historyImports.get(session.id);
          if (strategy === "skip" && storedSessions.has(session.id)) {
            if (pending && !storedSessions.get(session.id)?.codexHistoryImportPending) {
              await kv.update(KV.sessions, session.id, [{ type: "set", path: "codexHistoryImportPending", value: pending }]);
            }
            stats.skipped++;
            return;
          }
          // Reserve every original before any row is written, including histories without a preview.
          const reserved = pending ? { ...session, codexHistoryImportPending: pending } : session;
          const preview = previewsToPublish.get(session.id);
          if (preview) {
            const { firstPrompt: _prompt, summary: _preview, ...header } = reserved;
            await kv.set(KV.sessions, session.id, { ...header, codexHistoryPreviewPending: preview.pending });
          } else if (toolImports.has(session.id)) {
            const revision = toolImports.get(session.id)!;
            const { firstPrompt: _prompt, ...header } = session;
            await kv.set(KV.sessions, session.id, {
              ...header, codexToolImportPending: batch ? revision + ":" + batch : revision,
              ...(resume ? { codexToolImportResume: resume.revision } : {}),
            });
          } else {
            await kv.set(KV.sessions, session.id, reserved);
          }
          stats.sessions++;
          await addSessionToProjectIndex(kv, session.project, {
            id: session.id,
            startedAt: session.startedAt,
            ...(session.agentId ? { agentId: session.agentId } : {}),
          }).catch(() => {});
        });

        // The header reserves the complete source set and its graph evidence before either is stored.
        await runChunked([...graphResultsToStore], ([id, rows]) => kv.set(KV.codexGraphResults, id, rows));

        for (const [sessionId, obs] of plannedObservations) {
          const passive = importedSessions.get(sessionId)?.codexNativeCapture && !codexLifecycle.historySessions.has(sessionId);
          const saveLocation = async (id: string) => {
            try {
              await indexObservationSession(kv, id, sessionId);
              noteImportedObservation(id);
              return true;
            } catch {
              locationFailures.add(id);
              if (passive) passiveLocationWriteFailures++;
              return false;
            }
          };
          const idsToIndex: string[] = [];
          await runChunked(obs, async (o) => {
            const receipt = o.captureKey && receiptsToRestore.get(o.captureKey);
            const existing = strategy === "skip"
              ? await kv.get<CompressedObservation>(KV.observations(sessionId), o.id)
              : null;
            if (existing) {
              stats.skipped++;
              if (existing.id !== o.id || existing.sessionId !== sessionId || existing.captureKey !== o.captureKey) return;
              if (!receipt) {
                // Check ownership and repair the durable entry as one operation.
                // A warm search hit is not proof the location write succeeded.
                await withObservationLocation(o.id, async () => {
                  const index = getSearchIndex();
                  let owner: string | null;
                  try {
                    owner = await lookupObservationSession(kv, o.id, { throwOnError: true });
                  } catch (err) {
                    if (passive) throw err;
                    locationFailures.add(o.id);
                    return;
                  }
                  if (owner !== null && owner !== sessionId) return;
                  // Only a confirmed durable owner may replace another session's stale search hit.
                  if (owner === null) {
                    if (index.has(o.id) && index.sessionOf(o.id) !== sessionId) return;
                    await saveLocation(o.id);
                  }
                  const vectors = getVectorIndex();
                  if (index.sessionOf(o.id) !== sessionId ||
                      (vectors && getEmbeddingProvider() && vectors.get(o.id)?.sessionId !== sessionId)) {
                    idsToIndex.push(o.id);
                  }
                });
                return;
              }
            } else {
              await kv.set(KV.observations(sessionId), o.id, o);
              noteImportedObservation(o.id);
              stats.observations++;
            }
            await withObservationLocation(o.id, async () => {
              const saved = await saveLocation(o.id);
              // Do not serve the old owner's text while publication is queued
              // or if its owner recheck fails. A failed location write alone
              // gives no authority to remove another session's search entry.
              const index = getSearchIndex();
              const owner = index.sessionOf(o.id);
              if (index.layerOf(o.id) === "observation" && (saved || owner === sessionId) &&
                  (owner !== sessionId || (!existing && !unchangedTerms.has(o)))) {
                index.remove(o.id);
              }
              const vector = getVectorIndex()?.get(o.id);
              if (vector && (saved || vector.sessionId === sessionId) &&
                  (vector.sessionId !== sessionId || (!existing && !unchangedEmbeddings.has(o)))) {
                vectorIndexRemove(o.id);
              }
            });
            idsToIndex.push(o.id);
            if (receipt) {
              // Clearing the marker before storing the row would allow a delayed capture to recreate it.
              await withCaptureEventRecordLock(receipt.key, async () => {
                const scope = captureEventScope(receipt.key);
                const current = await kv.get<CompletedEvent>(scope, receipt.key);
                if (!isDeepStrictEqual(current, receipt)) return;
                const { state, deletedAt, removedByReplace, ...restored } = receipt;
                await kv.set(scope, receipt.key, restored);
              });
            }
          });
          if (toolImports.has(sessionId)) {
            const preview = importedSessions.get(sessionId)?.firstPrompt;
            await kv.update(KV.sessions, sessionId, [
              ...(preview !== undefined ? [{ type: "set" as const, path: "firstPrompt", value: preview }] : []),
              { type: "remove", path: "codexToolImportPending" },
            ]);
          }
          if (idsToIndex.length) observationIdsToIndex.set(sessionId, idsToIndex);
        }

        await runChunked([...historyImports.keys()], async id => {
          await kv.update(KV.sessions, id, [{ type: "remove", path: "codexHistoryImportPending" }]);
        });

        // Publish derived header text only after the exact source was stored.
        // On failure the source revision remains reserved for an exact retry.
        for (const [id, preview] of previewsToPublish) {
          const row = await kv.get<CompressedObservation>(KV.observations(id), preview.source.id);
          const header = await kv.get<SessionWithCodexBinding>(KV.sessions, id);
          if (!header || !isDeepStrictEqual(header.codexHistoryPreviewPending, preview.pending) || !row ||
              row.captureKey !== preview.pending.captureKey ||
              stableStringify(portableHistoryObservation(row)) !== stableStringify(preview.source)) {
            throw new Error("Cannot publish Codex history preview without its stored source");
          }
          const { codexHistoryPreviewPending: _pending, ...session } = header;
          const { firstPrompt, summary } = importedSessions.get(id)!;
          await kv.set(KV.sessions, id, {
            ...session,
            ...(firstPrompt !== undefined ? { firstPrompt } : {}),
            ...(summary !== undefined ? { summary } : {}),
          });
        }

        await runChunked(importData.summaries, async (summary) => {
          if (grownBindings.has(summary.sessionId)) {
            stats.skipped++;
            return;
          }
          if (strategy === "skip") {
            const existing = await kv
              .get<SessionSummary>(KV.summaries, summary.sessionId)
              .catch(() => null);
            if (existing) {
              stats.skipped++;
              return;
            }
          }
          const sourceDigest = ordinarySummaryDigests.get(summary.sessionId);
          await kv.set(KV.summaries, summary.sessionId, sourceDigest ? { ...summary, sourceDigest } : summary);
          stats.summaries++;
        });
        if (!importData.memories.length) await finishResume();

        return null;
      });
      const restoredLogs: AccessLogExport[] = [];
      const otherLogs: AccessLogExport[] = [];
      for (const log of importData.accessLogs ?? []) {
        if (!log.memoryId || !memoryIds.has(log.memoryId)) continue;
        if (codexArchive.restored.has(log.memoryId)) restoredLogs.push(log);
        else otherLogs.push(log);
      }
      const importAccessLog = async (raw: AccessLogExport) => {
        const log = normalizeAccessLog(raw);
        const restored = codexArchive.restored.has(log.memoryId);
        const write = async () => {
          if (strategy === "skip") {
            const read = kv.get(KV.accessLog, log.memoryId);
            const existing = restored ? await read : await read.catch(() => null);
            if (existing) {
              stats.skipped++;
              return;
            }
          }
          await kv.set(KV.accessLog, log.memoryId, log);
        };
        // Match recordAccess and forget: a restored log's lookup and write must not interleave.
        return restored ? withKeyedLock(`mem:access:${log.memoryId}`, write) : write();
      };
      const importMemoryData = () => withReentrantKeyedLock("mem:remember", async () => {
        if (strategy === "replace" && ((await kv.list(KV.archivedMemories)).length ||
            (await kv.list(KV.restoredMemoryStates)).length)) {
          return { success: false, error: "Replace cannot preserve archived memory originals" };
        }
        const retained = new Set<string>();
        let conflict: string | undefined;
        await runChunked(importData.memories, async (memory) => {
          const incoming = codexArchive.archived.get(memory.id);
          const prior = await kv.get<CodexArchivedMemory>(KV.archivedMemories, memory.id);
          if (prior && (!incoming || !isDeepStrictEqual(prior, incoming))) {
            conflict = "Import conflicts with a retained archived memory";
            return;
          }
          if (incoming && await kv.get<Memory>(KV.memories, memory.id)) {
            conflict = "Archive import conflicts with an active memory";
            return;
          }
          const restoration = codexArchive.restored.get(memory.id);
          const receipt = await kv.get<StoredRestoration>(KV.restoredMemoryStates, memory.id);
          if (receipt?.state === "deleting") {
            conflict = "Codex memory deletion is incomplete; retry the forget";
            return;
          }
          if (receipt && !isDeepStrictEqual(receipt, restoration)) {
            conflict = "Import conflicts with a retained memory restoration";
            return;
          }
          if (restoration) {
            const live = await kv.get<Memory>(KV.memories, memory.id);
            if (live && (!receipt || !isDeepStrictEqual(live, memory))) {
              conflict = "Restoration conflicts with an active memory";
              return;
            }
          }
          if (prior) retained.add(memory.id);
        });
        if (conflict) return { success: false, error: conflict };
        const sessionError = await importSessionData();
        if (sessionError) return sessionError;

        await runChunked([...codexArchive.archived.values()], async (row) => {
          if (retained.has(row.memory.id)) {
            stats.skipped++;
            return;
          }
          await kv.set(KV.archivedMemories, row.memory.id, row);
          unindexMemory(row.memory.id);
          stats.memories++;
        });

        await runChunked(importData.memories.filter(memory => !codexArchive.archived.has(memory.id)), async (memory) => {
          const restoration = codexArchive.restored.get(memory.id);
          if (restoration) {
            // Publish the receipt first so a failed write cannot leave an unmarked active original.
            if (!await kv.get(KV.memories, memory.id)) {
              await kv.set(KV.restoredMemoryStates, memory.id, restoration);
              await kv.set(KV.memories, memory.id, memory);
              stats.memories++;
            } else {
              stats.skipped++;
            }
            updateMemoryLinks(state, memory);
            if (memory.isLatest && needsMemoryIndexing(memory.id)) memoryIdsToIndex.push(memory.id);
            return;
          }
          if (strategy === "skip") {
            const existing = await kv.get<Memory>(KV.memories, memory.id);
            if (existing) {
              stats.skipped++;
              if (existing.id === memory.id) updateMemoryLinks(state, existing);
              if (existing.supersedes?.length) recheckRestoredChains = true;
              if (existing.id === memory.id && existing.isLatest !== false && needsMemoryIndexing(memory.id)) {
                memoryIdsToIndex.push(memory.id);
              }
              return;
            }
          }
          // Preserve an existing vector if merge only changes metadata. Compare
          // the same clipped input and session used by deferred publication.
          const vector = strategy === "merge" ? getVectorIndex()?.get(memory.id) : undefined;
          const prior = vector ? await kv.get<Memory>(KV.memories, memory.id) : null;
          const embedText = (row: Memory) => clipEmbedInput(observationEmbedText({
            title: row.title, concepts: row.concepts, narrative: row.content,
          }));
          const sessionId = Array.isArray(memory.sessionIds) ? memory.sessionIds[0] ?? "memory" : "memory";
          const keepVector = vector && prior && prior.id === memory.id &&
            vector.sessionId === sessionId && embedText(prior) === embedText(memory);
          // Older exports + hand-edited dumps can omit this field.
          await kv.set(KV.memories, memory.id, {
            ...memory, sessionIds: Array.isArray(memory.sessionIds) ? memory.sessionIds : [],
            origin: importOrigin(memory.origin, memory.createdAt),
          });
          stats.memories++;
          updateMemoryLinks(state, memory);
          if (memory.supersedes?.length) recheckRestoredChains = true;
          if (memory.isLatest === false) unindexMemory(memory.id);
          else {
            if (strategy === "merge" && !keepVector) vectorIndexRemove(memory.id);
            memoryIdsToIndex.push(memory.id);
          }
        });
        // A forget must not finish before the restored memory's last access-log write.
        await runChunked(restoredLogs, importAccessLog);
        if (resume) await withKeyedLocks(resume.ids.map(id => `obs:${id}`), finishResume);
        return null;
      });
      const preflightError = importData.memories.length || strategy === "replace"
        ? await importMemoryData()
        : await importSessionData();
      if (preflightError) return preflightError;

      if (strategy === "replace" || importData.graphNodes || importData.graphEdges) {
        const graph = await persistGraphRecords(kv, importData.graphNodes ?? [], importData.graphEdges ?? [], {
          mode: strategy === "skip" ? "skip" : "merge",
          replace: strategy === "replace",
        });
        stats.skipped += graph.nodesSkipped + graph.edgesSkipped;
      }
      if (importData.semanticMemories) {
        await runChunked(importData.semanticMemories, async (sem) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.semantic, sem.id).catch(() => null);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.semantic, sem.id, sem);
        });
      }
      if (importData.proceduralMemories) {
        await runChunked(importData.proceduralMemories, async (proc) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.procedural, proc.id).catch(() => null);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.procedural, proc.id, proc);
        });
      }
      if (importData.profiles) {
        await runChunked(importData.profiles, async (profile) => {
          if (strategy === "skip") {
            const existing = await kv
              .get<ProjectProfile>(KV.profiles, profile.project)
              .catch(() => null);
            if (existing) {
              stats.skipped++;
              return;
            }
          }
          await kv.set(KV.profiles, profile.project, profile);
        });
      }

      if (importData.actions) {
        await runChunked(importData.actions, async (action) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.actions, action.id).catch(() => null);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.actions, action.id, action);
        });
      }
      if (importData.actionEdges) {
        await runChunked(importData.actionEdges, async (edge) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.actionEdges, edge.id).catch(() => null);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.actionEdges, edge.id, edge);
        });
      }
      if (importData.routines) {
        await runChunked(importData.routines, async (routine) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.routines, routine.id).catch(() => null);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.routines, routine.id, routine);
        });
      }
      if (importData.signals) {
        await runChunked(importData.signals, async (signal) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.signals, signal.id).catch(() => null);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.signals, signal.id, signal);
        });
      }
      if (importData.checkpoints) {
        await runChunked(importData.checkpoints, async (checkpoint) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.checkpoints, checkpoint.id).catch(() => null);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.checkpoints, checkpoint.id, checkpoint);
        });
      }
      if (importData.sentinels) {
        await runChunked(importData.sentinels, async (sentinel) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.sentinels, sentinel.id).catch(() => null);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.sentinels, sentinel.id, sentinel);
        });
      }
      if (importData.sketches) {
        await runChunked(importData.sketches, async (sketch) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.sketches, sketch.id).catch(() => null);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.sketches, sketch.id, sketch);
        });
      }
      if (importData.crystals) {
        await runChunked(importData.crystals, async (crystal) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.crystals, crystal.id).catch(() => null);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.crystals, crystal.id, crystal);
        });
      }
      if (importData.facets) {
        await runChunked(importData.facets, async (facet) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.facets, facet.id).catch(() => null);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.facets, facet.id, facet);
        });
      }
      if (importData.lessons) {
        await runChunked(importData.lessons, (lesson) =>
          withKeyedLock(lessonLockKey(lesson.id), async () => {
            if (strategy === "skip") {
              const existing = await kv.get(KV.lessons, lesson.id).catch(() => null);
              if (existing) { stats.skipped++; return; }
            }
            await kv.set(KV.lessons, lesson.id, lesson);
          }),
        );
        resetLessonIndex();
      }
      if (importData.insights) {
        await runChunked(importData.insights, async (insight) => {
          if (strategy === "skip") {
            const existing = await kv.get(KV.insights, insight.id).catch(() => null);
            if (existing) { stats.skipped++; return; }
          }
          await kv.set(KV.insights, insight.id, insight);
        });
      }
      await runChunked(otherLogs, importAccessLog);

      // Imported rows are now in KV but invisible to search: the boot
      // rebuild gate only fires when BM25 is empty, so on any existing
      // install (non-empty persisted index) imported observations and
      // memories never surface via mem::search / smart-search until a
      // manual rebuild. Add them to BM25 (synchronous) and enqueue the
      // vector embeddings in batches (one embedBatch call per chunk)
      // rather than one giant Promise.all over 500k docs. Indexing
      // failures are logged, not fatal — the KV writes already committed
      // and the restart rebuild is the backstop.
      try {
        await indexRecords({
          kv, idsBySession: observationIdsToIndex,
          onLocationReadFailure: id => locationFailures.add(id),
        }, {
          kv, ids: memoryIdsToIndex,
          recheckRestoredChains,
        });
      } catch (err) {
        logger.warn("Import indexing failed; restart rebuild will recover", {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      logger.info("Import complete", { strategy, ...stats });
      await recordAudit(kv, "import", "mem::import", [], {
        strategy,
        stats,
      });
      return {
        success: true, strategy, ...stats,
        ...(passiveLocationWriteFailures ? { passiveLocationWriteFailures } : {}),
        ...(locationFailures.size ? {
          observationLocationFailures: locationFailures.size,
          warning: "Some observation locations could not be confirmed. Retry the same backup with skip after storage recovers.",
        } : {}),
      };
    },
  );
}
