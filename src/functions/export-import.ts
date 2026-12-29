import { archiveGraphKey, collectGraphRows, projectScoped } from "../state/graph-project.js";
import { allSources, protectedSources, exportGraphSources } from "../state/graph-provenance.js";
import { pinGraphState } from "../state/graph-generation.js";
import { sliceUtf16Safe } from "../utils/utf16.js";
import { persistGraphRecords, validateGraphImport } from "../state/graph-ingestion.js";
import { loadAgentScope, MAX_IMPORT_OBS_PER_SESSION } from "../config.js";
import type { IIIClient } from "iii-sdk";
import { clearDeletedTurnPages, markCaptureEventDeleted, reconcileTurnPages } from "../capture/event-record.js";
import type {
  Session,
  GraphNode,
  GraphEdge,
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
  AccessLogExport,
} from "../types.js";
import { importOrigin } from "../types.js";
import { normalizeAccessLog } from "./access-tracker.js";
import { fingerprintId, KV } from "../state/schema.js";
import { stableStringify } from "../capture/event-id.js";
import { checkPayloadFrameSize, oversizedPayloadError, payloadByteLength, SAFE_PAYLOAD_BYTES } from "../state/frame-guard.js";
import { StateKV, collectAll } from "../state/kv.js";
import {
  addSessionToProjectIndex,
  removeSessionFromProjectIndex,
} from "../state/session-index.js";
import {
  indexObservationSession,
  unindexObservationSession,
} from "../state/obs-index.js";
import { withKeyedLock, withKeyedLocks } from "../state/keyed-mutex.js";
import { beginSemanticReplace, resetSemanticProgress } from "../state/semantic-progress.js";
import type { SearchIndexRevision } from "../state/search-index.js";
import { EXPORT_VERSIONS, VERSION } from "../version.js";
import { recordAudit, safeAudit } from "./audit.js";
import {
  describeEmbeddingProvider,
  indexRecords,
  repairRetainedIndex,
  getSearchIndex,
  vectorIndexRemove,
  flushIndexSave,
  unindexMemory,
} from "./search.js";
import { lessonLockKey, resetLessonIndex } from "./lessons.js";
import { nameSession } from "./session-title.js";
import { logger } from "../logger.js";
import { conflictsWithRetained, readTurnText, restoreObservation, RETAINED_CONFLICT, validateTurnTextData, type TurnTextLoader } from "./observation-source.js";
import { budgetImportedObservationSources } from "./observation-source-budget.js";

// Bounded-concurrency chunk size for the import delete/write loops. A
// "replace" or "merge" of a large export (up to MAX_TOTAL_OBSERVATIONS,
// ~500k) would otherwise issue hundreds of thousands of sequential state
// round-trips and blow the 180s function timeout, leaving partial state.
// 20 keeps per-chunk fan-out low enough not to overwhelm the state
// backend while collapsing wallclock by ~20x versus the serial path.
const IMPORT_CHUNK_SIZE = 20;

// Run `fn` over `items` in fixed-size chunks, awaiting each chunk before
// starting the next. Preserves ordering guarantees across chunks (chunk N
// fully settles before chunk N+1 begins) while parallelizing within a
// chunk. Settle sibling writes before propagating a failure so mutation
// locks are not released while state writes are still pending.
async function runChunked<T>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < items.length; i += IMPORT_CHUNK_SIZE) {
    const chunk = items.slice(i, i + IMPORT_CHUNK_SIZE);
    const results = await Promise.allSettled(chunk.map((item, j) => fn(item, i + j)));
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }
}

const EXPORT_OVERSIZE_HINT =
  "narrow the range with ?maxSessions / ?offset, page observations within sessions with ?observationLimit / ?observationOffset, page the rest with ?collectionLimit / ?collectionOffset, or ask for a subset with ?collections=";

export const EXPORT_COLLECTIONS: ReadonlyArray<readonly [keyof ExportData, string]> = [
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
];

const EXPORT_COLLECTION_NAMES: ReadonlySet<string> = new Set([
  "sessions",
  "memories",
  "summaries",
  "accessLogs",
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
      observationLimit?: number;
      observationOffset?: number;
      collections?: string[] | string;
    }) => {
      const kv = await pinGraphState(state);
      const rawMax = Number(data?.maxSessions);
      const maxSessions = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(Math.floor(rawMax), 1000) : undefined;
      const rawOffset = Number(data?.offset);
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
      const observationLimit = data?.observationLimit;
      const observationOffset = data?.observationOffset ?? 0;
      if ((observationLimit !== undefined && (!Number.isSafeInteger(observationLimit) || observationLimit < 1)) ||
          !Number.isSafeInteger(observationOffset) || observationOffset < 0) {
        return { success: false, error: "Invalid observation pagination" };
      }
      const pageObservations = observationLimit !== undefined || observationOffset > 0;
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
      const allSessions = await kv.list<Session>(KV.sessions);
      const sessionWindow = maxSessions !== undefined
        ? allSessions.slice(offset, offset + maxSessions)
        : allSessions;
      const paginatedSessions = isSelected("sessions") ? sessionWindow : [];
      if (!budget.fits(paginatedSessions)) return refuse("sessions");

      const memories = sliceCollection("memories", await collectAll<Memory>(kv, KV.memories));
      if (!budget.fits(memories)) return refuse("memories");

      const summaries = sliceCollection(
        "summaries",
        await kv.list<SessionSummary>(KV.summaries),
      );
      if (!budget.fits(summaries)) return refuse("summaries");

      const turnTextData: NonNullable<ExportData["turnTextData"]> = Object.create(null);
      const observations: Record<string, CompressedObservation[]> = Object.create(null);
      const observationPagination: NonNullable<ExportData["observationPagination"]> = Object.create(null);
      for (const session of paginatedSessions) {
        let obs = await collectAll<CompressedObservation>(kv, KV.observations(session.id));
        if (pageObservations) {
          const total = obs.length;
          obs.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
          obs = obs.slice(observationOffset, observationLimit === undefined ? undefined : observationOffset + observationLimit);
          const next = observationOffset + obs.length;
          observationPagination[session.id] = {
            offset: observationOffset, limit: observationLimit ?? null, returned: obs.length, total,
            hasMore: next < total, nextOffset: next < total ? next : null,
          };
        }
        if (obs.length === 0) continue;
        if (!budget.fits(obs, session.id)) return refuse("observations");
        for (const row of obs) {
          if (!row.turnText) continue;
          const text = await readTurnText(kv, row);
          if (!budget.fits([text], session.id + ":" + row.id)) return refuse("turnTextData");
          (turnTextData[session.id] ??= Object.create(null))[row.id] = text;
        }
        observations[session.id] = obs;
      }

      const profiles: ProjectProfile[] = [];
      const uniqueProjects = [...new Set(paginatedSessions.map((s) => s.project))];
      const profileResults = await Promise.all(
        uniqueProjects.map((project) =>
          kv.get<ProjectProfile>(KV.profiles, project),
        ),
      );
      for (const profile of profileResults) {
        if (profile) profiles.push(profile);
      }
      if (!budget.fits(profiles)) return refuse("profiles");

      const partial = collectionLimit !== undefined || selection !== undefined;
      const collections: Partial<ExportData> = {};
      const endpoints = new Set<string>();
      const scopedPage = projectScoped() && collectionLimit !== undefined && isSelected("graphNodes") && isSelected("graphEdges");
      if (scopedPage) {
        const edges = await collectGraphRows<GraphEdge>(kv, KV.graphEdges, rows => sliceCollection("graphEdges", rows));
        for (const edge of edges) {
          if ("globalGraph" in edge && edge.globalGraph) continue;
          endpoints.add(archiveGraphKey({ project: edge.project, id: edge.sourceNodeId }));
          endpoints.add(archiveGraphKey({ project: edge.project, id: edge.targetNodeId }));
        }
        if (!budget.fits(edges, "graphEdges")) return refuse("graphEdges");
        if (edges.length) collections.graphEdges = edges;
      }
      for (const [field, scope] of EXPORT_COLLECTIONS) {
        if (scopedPage && field === "graphEdges") continue;
        const items = field === "graphNodes" || field === "graphEdges"
          ? await collectGraphRows<GraphNode | GraphEdge>(kv, scope, rows => {
            const selected = sliceCollection(field, rows);
            if (!endpoints.size || field !== "graphNodes") return selected;
            const page = new Set(selected);
            for (const row of rows) if (endpoints.has(archiveGraphKey(row))) page.add(row);
            return [...page];
          })
          : sliceCollection(field, await collectAll<unknown>(kv, scope));
        if (field === "graphNodes" || field === "graphEdges") await exportGraphSources(kv, items);
        if (items.length === 0) continue;
        if (!budget.fits(items, field)) return refuse(field);
        (collections as Record<string, unknown>)[field] = items;
      }

      // Access logs travel with their targets so each page can be restored independently.
      const logs = await collectAll<AccessLogExport>(kv, KV.accessLog);
      collectionTotals["accessLogs"] = logs.length;
      if (isSelected("accessLogs") && logs.length) {
        let pageLogs = logs;
        if (pageObservations || partial || paginatedSessions.length < allSessions.length) {
          const targets = new Set(memories.map((m) => m.id));
          for (const lesson of collections.lessons ?? []) targets.add(lesson.id);
          for (const bucket of Object.values(observations)) {
            for (const obs of bucket) targets.add(obs.id);
          }
          pageLogs = logs.filter((log) => targets.has(log.memoryId));
        }
        if (pageLogs.length) {
          if (!budget.fits(pageLogs, "accessLogs")) return refuse("accessLogs");
          collections.accessLogs = pageLogs;
        }
      }

      const exportData: ExportData = {
        version: VERSION,
        exportedAt: new Date().toISOString(),
        sessions: paginatedSessions,
        observations,
        ...(Object.keys(turnTextData).length ? { turnTextData } : {}),
        ...(pageObservations ? { observationPagination } : {}),
        memories,
        summaries,
        profiles: profiles.length > 0 ? profiles : undefined,
        ...([...(collections.graphNodes ?? []), ...(collections.graphEdges ?? [])].some(row => row.sourceObservationIds?.length > 32)
          ? { graphProvenance: "all" as const } : {}),
        ...(projectScoped() && (collections.graphNodes || collections.graphEdges) ? { graphScope: "project" as const } : {}),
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

  sdk.registerFunction("mem::import", createImporter(state));
}

// Page generations are assigned by the destination and can change on each publication.
function canonicalRecoveryRow(record: unknown): unknown {
  if (!record || typeof record !== "object" || !("turnText" in record)) return record;
  const ref = record.turnText;
  if (!ref || typeof ref !== "object" || !("gen" in ref)) return record;
  const { gen: _generation, ...manifest } = ref;
  return { ...record, turnText: manifest };
}

const withOrigin = (rows: CompressedObservation[]) =>
  rows.map((row) => ({ ...row, origin: importOrigin(row.origin, row.timestamp) }));

interface SavedRow {
  id?: string;
  sessionId?: string;
  project?: string;
  compressedAt?: string;
  updatedAt?: string;
  createdAt?: string;
}

/** The first collection with a live record that `saved` does not hold as it is now, or null. */
function findUnsaved(
  saved: ExportData,
  live: Partial<Record<keyof ExportData, readonly SavedRow[]>>,
  observations: ReadonlyArray<{ session: Session; obs: CompressedObservation[] }>,
  graph: { graphNodes: string[]; graphEdges: string[] },
): string | null {
  const keyOf = (row: SavedRow) => row.id ?? row.sessionId ?? row.project;
  const revisionOf = (row: SavedRow) => row.compressedAt ?? row.updatedAt ?? row.createdAt;
  const holdsAll = (savedRows: readonly SavedRow[], rows: readonly SavedRow[]) => {
    const held = new Map(savedRows.map((row) => [keyOf(row), revisionOf(row)]));
    return rows.every((row) => held.has(keyOf(row)) && held.get(keyOf(row)) === revisionOf(row));
  };
  for (const [name, rows] of Object.entries(live)) {
    if (!holdsAll((saved[name as keyof ExportData] ?? []) as SavedRow[], rows)) return name;
  }
  if (!observations.every(({ session, obs }) => holdsAll(saved.observations[session.id] ?? [], obs))) return "observations";
  // A graph row changes whenever something mentions it again, so only new ones count.
  for (const name of ["graphNodes", "graphEdges"] as const) {
    const held = new Set(saved[name]?.map(archiveGraphKey));
    if (graph[name].some((id) => !held.has(id))) return name;
  }
  return null;
}

// Snapshot restore calls this directly because archives can exceed one engine message.
// The record ceilings guard outside payloads and do not apply to snapshots.
// `checkOnly` stops after the validation, before anything is written. With `undo`,
// the state saved just before, a replace deletes nothing that it does not hold. It
// adds the memories and observations that it deletes to `removed`.
export function createImporter(
  state: StateKV,
  snapshot?: {
    checkOnly?: boolean;
    loadTurnText?: TurnTextLoader;
    undo?: ExportData;
    removed?: Array<Memory | CompressedObservation>;
    stageProjectHistory?: (root: StateKV) => Promise<void>;
  },
) {
  const ceiling = (max: number) => (snapshot ? Infinity : max);
  return (
    async (data: {
      exportData: ExportData;
      strategy?: "merge" | "replace" | "skip";
      expectedEmbeddingProvider?: string;
      fileImport?: boolean;
    }) => {
      if (data?.expectedEmbeddingProvider !== undefined && data.expectedEmbeddingProvider !== describeEmbeddingProvider()) {
        return { success: false, error: "embedding_provider_changed" };
      }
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

      if (!EXPORT_VERSIONS.includes(importData.version)) {
        return {
          success: false,
          error: `Unsupported export version: ${importData.version}`,
        };
      }
      const sessionPage = importData.pagination;
      const partialSessions =
        sessionPage !== undefined &&
        ((sessionPage.offset ?? 0) > 0 || sessionPage.hasMore === true);
      if (strategy === "replace" && (importData.collectionPagination || importData.observationPagination || partialSessions)) {
        return {
          success: false,
          error:
            "replace needs a complete export; this one is a page or a selection of collections",
        };
      }

      const MAX_SESSIONS = ceiling(10_000);
      const MAX_MEMORIES = ceiling(50_000);
      const MAX_SUMMARIES = ceiling(10_000);
      const MAX_TOTAL_OBSERVATIONS = ceiling(500_000);
      const MAX_ACCESS_LOGS = ceiling(50_000);

      if (!Array.isArray(importData.sessions)) {
        return { success: false, error: "sessions must be an array" };
      }
      if (!Array.isArray(importData.memories)) {
        return { success: false, error: "memories must be an array" };
      }
      if (!Array.isArray(importData.summaries)) {
        return { success: false, error: "summaries must be an array" };
      }
      const scope = data.fileImport === true ? loadAgentScope() : null;
      if (scope?.mode === "isolated" && importData.memories.some(memory => memory?.agentId !== scope.agentId)) {
        return { success: false, error: "import_agent_mismatch" };
      }
      const memoryIds = new Set<string>();
      for (const memory of importData.memories) {
        const id = (memory as { id?: unknown } | null)?.id;
        if (typeof id !== "string") continue;
        if (memoryIds.has(id)) return { success: false, error: `Duplicate memory id in import: ${sliceUtf16Safe(id, 128)}` };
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
      const MAX_OBS_BUCKETS = ceiling(10_000);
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
        if (obs.length > ceiling(MAX_IMPORT_OBS_PER_SESSION)) {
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
      const graphOptions = {
        mode: strategy === "skip" ? "skip" : "merge",
        graphScope: importData.graphScope,
        replace: strategy === "replace",
        preserveHistory: !!snapshot || importData.graphProvenance === "all",
        stageProjectHistory: snapshot?.stageProjectHistory,
      } as const;
      try {
        if (strategy === "replace" && ((projectScoped() && (!snapshot || importData.graphScope !== "project")) || await protectedSources(kv) && !allSources())) {
          return { success: false, error: "Global replace cannot shrink protected graph provenance" };
        }
        await validateGraphImport(kv, importData.graphNodes ?? [], importData.graphEdges ?? [], graphOptions);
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
      for (const section of ["sessions", "memories", "summaries", "profiles", "accessLogs", ...EXPORT_COLLECTIONS.map(([field]) => field)] as const) {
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
      const invalid = await validateTurnTextData(importData.observations, importData.turnTextData, snapshot?.loadTurnText);
      if (invalid) return { success: false, error: invalid };
      if (snapshot?.checkOnly && strategy === "merge" && await conflictsWithRetained(kv, importData.observations)) {
        return { success: false, error: RETAINED_CONFLICT };
      }
      if (snapshot?.checkOnly) {
        for (const rows of Object.values(importData.observations)) {
          const planned = budgetImportedObservationSources(withOrigin(rows), [], strategy);
          if (!planned.success) return planned;
        }
        return { success: true };
      }

      const writtenSessions: string[] = [];
      let pendingRepairs = 0;
      const stats = {
        sessions: 0,
        observations: 0,
        memories: 0,
        summaries: 0,
        skipped: 0,
        sourceTruncated: 0,
        sourceOmitted: 0,
      };

      const logsByTarget = new Map(importData.accessLogs?.map((log) => [log.memoryId, log]));
      const restoreTarget = async (
        scope: string,
        row: Memory | CompressedObservation | Lesson,
        onWrite?: () => void | Promise<void>,
        source: unknown = row,
        publish?: () => Promise<unknown>,
      ) => {
        const { id } = row;
        const existing = strategy === "skip" ? await kv.get(scope, id) : null;
        if (existing) {
          stats.skipped++;
          if (publish && "sessionId" in row && row.sessionId) {
            await reconcileTurnPages(kv, row.sessionId, id, (store, live) => {
              // Defer embedding until withKeyedLocks releases the outermost session.
              const outer = storeKeys.reduce((a, b) => a < b ? a : b);
              return repairRetainedIndex(store, live, outer);
            }).catch(() => {
              // Keep the local row and its repair marker. Access history and independent rows can still recover.
              pendingRepairs++;
            });
          }
        }
        const write = async () => {
          if (publish) await publish();
          else await kv.set(scope, id, row);
          await onWrite?.();
        };
        // A missing log alone cannot distinguish a partial import from local data.
        const key = fingerprintId("import_access", stableStringify([scope, id]));
        const log = logsByTarget.get(id);
        if (!log) {
          if (existing) return;
          if (await kv.get(KV.config, key)) await kv.delete(KV.config, key);
          await write();
          return;
        }

        const history = normalizeAccessLog(log);
        await withKeyedLock(`mem:access:${id}`, async () => {
          const pending = existing ? await kv.get<string>(KV.config, key) : null;
          if (existing && !pending) return;
          const receipt = fingerprintId("pair", stableStringify([
            importData.exportedAt, source, canonicalRecoveryRow(existing ?? row), history,
          ]));
          if (existing) {
            if (pending !== receipt) return;
          } else {
            // Stage recovery before changing the target. Only an identical local
            // row would match the receipt even if its overwrite were rejected.
            const previous = strategy === "skip" ? null : await kv.get(scope, id);
            const identical = previous != null &&
              stableStringify(canonicalRecoveryRow(previous)) === stableStringify(canonicalRecoveryRow(row));
            if (identical) await write();
            await kv.set(KV.config, key, receipt);
            if (!identical) await write();
          }
          if (strategy === "skip" && await kv.get(KV.accessLog, id)) {
            if (!existing) stats.skipped++;
          } else {
            await kv.set(KV.accessLog, id, history);
          }
          await kv.delete(KV.config, key);
        });
      };

      const replaceSessions = strategy === "replace" ? await kv.list<Session>(KV.sessions) : [];
      const sessionKeys = [...obsBuckets, ...importData.sessions.map((session) => session.id),
        ...importData.summaries.map((summary) => summary.sessionId), ...replaceSessions.map((session) => session.id)]
        .map((id) => `obs:${id}`);
      const indexObs: CompressedObservation[] = [];
      const indexMems = new Map<Memory, SearchIndexRevision>();
      // A memory that is forgotten between the read and the delete would give up its image twice.
      const storeKeys = strategy === "replace" ? ["mem:remember", ...sessionKeys] : sessionKeys;
      let endSemanticReplace: (() => void) | undefined;
      const writeSessions = () => withKeyedLocks(storeKeys, async () => {
        if (strategy === "merge" && await conflictsWithRetained(kv, importData.observations)) {
          return { success: false as const, error: RETAINED_CONFLICT };
        }
        const plannedObservations = new Map<string, CompressedObservation[]>();
        for (const [sessionId, observations] of Object.entries(importData.observations)) {
          const existing = strategy === "replace" ? [] : await kv.list<CompressedObservation>(KV.observations(sessionId));
          const planned = budgetImportedObservationSources(withOrigin(observations), existing, strategy);
          if (!planned.success) return planned;
          plannedObservations.set(sessionId, planned.observations);
          stats.sourceTruncated += planned.sourceTruncated;
          stats.sourceOmitted += planned.sourceOmitted;
        }

        if (strategy === "replace") {
          // Before the rows are listed, so that a consolidation run cannot add one after.
          endSemanticReplace = await beginSemanticReplace();
          const existing = replaceSessions;
          const obsBySession: Array<{ session: Session; obs: CompressedObservation[] }> = [];
          for (let i = 0; i < existing.length; i += IMPORT_CHUNK_SIZE) {
            const chunk = existing.slice(i, i + IMPORT_CHUNK_SIZE);
            obsBySession.push(...(await Promise.all(chunk.map(async (session) => ({
              session,
              obs: await collectAll<CompressedObservation>(kv, KV.observations(session.id)),
            })))));
          }

          const memories = await collectAll<Memory>(kv, KV.memories);
          const summaries = await collectAll<SessionSummary>(kv, KV.summaries);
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
          const unsaved = snapshot?.undo && findUnsaved(snapshot.undo, {
            sessions: existing, memories, summaries, actions, actionEdges, routines, signals, checkpoints,
            sentinels, sketches, crystals, facets, lessons, insights,
            semanticMemories: semanticRows, proceduralMemories: proceduralRows, profiles,
          }, obsBySession, {
            graphNodes: projectScoped() ? (await collectGraphRows<{ id: string }>(kv, KV.graphNodes)).map(archiveGraphKey) : await kv.listKeys(KV.graphNodes),
            graphEdges: projectScoped() ? (await collectGraphRows<{ id: string }>(kv, KV.graphEdges)).map(archiveGraphKey) : await kv.listKeys(KV.graphEdges),
          });
          if (unsaved) {
            return {
              success: false as const,
              error: `records (${unsaved}) were saved or changed while the restore was starting. Nothing was changed. End the active sessions, then try again.`,
            };
          }
          for (const rows of [memories, ...obsBySession.map(({ obs }) => obs)]) {
            for (const row of rows) snapshot?.removed?.push(row);
          }
          // Replaced facts must be derived again, and a run that read them must not write.
          // This goes first: if it fails, nothing has been deleted.
          await resetSemanticProgress(kv);
          // Collect observation deletes across all sessions, then run them in
          // one bounded pass: a runChunked nested inside a runChunked callback
          // multiplies in-flight deletes to chunk-size squared.
          const obsDeletes = obsBySession.flatMap(({ session, obs }) =>
            obs.map((o) => ({ sessionId: session.id, obsId: o.id, captureKey: o.captureKey, turnText: o.turnText })),
          );
          await runChunked(obsDeletes, async (d) => {
            await markCaptureEventDeleted(kv, { id: d.obsId, sessionId: d.sessionId, captureKey: d.captureKey, turnText: d.turnText });
            await kv.delete(KV.observations(d.sessionId), d.obsId);
            await clearDeletedTurnPages(kv, d.sessionId, d.obsId, d.turnText);
            await unindexObservationSession(kv, d.obsId).catch(() => {});
            getSearchIndex().remove(d.obsId);
            vectorIndexRemove(d.obsId);
          });
          // Keep the session inventory intact until a retry no longer needs it to find observations.
          await runChunked(existing, async (session) => {
            await kv.delete(KV.summaryRepairs, session.id);
            await kv.delete(KV.graphCoverage, session.id);
            await kv.delete(KV.sessions, session.id);
            await removeSessionFromProjectIndex(kv, session.project, session.id).catch(() => {});
          });
          await runChunked(memories, async (m) => {
            await kv.delete(KV.memories, m.id);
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
            withKeyedLock(`mem:sentinel:${s.id}`, () => kv.delete(KV.sentinels, s.id)),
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

        await runChunked(importData.sessions, async (session) => {
          if (strategy === "skip") {
            const existing = await kv.get<Session>(KV.sessions, session.id).catch(() => null);
            if (existing) {
              stats.skipped++;
              return;
            }
          }
          await kv.set(KV.sessions, session.id, session);
          writtenSessions.push(session.id);
          stats.sessions++;
          await addSessionToProjectIndex(kv, session.project, {
            id: session.id,
            startedAt: session.startedAt,
            ...(session.agentId ? { agentId: session.agentId } : {}),
          }).catch(() => {});
        });

        for (const [sessionId, obs] of plannedObservations) {
          const restore = (o: CompressedObservation, index: number) => {
            let published = o;
            return restoreTarget(KV.observations(sessionId), o, async () => {
              await indexObservationSession(kv, o.id, sessionId).catch(() => {});
              stats.observations++;
              indexObs.push(published);
            }, importData.observations[sessionId]![index], o.turnText ? async () => {
              published = await restoreObservation(kv, o, importData.turnTextData, snapshot?.loadTurnText, async committed => {
                // Only a confirmed publication invalidates the previous search entry.
                getSearchIndex().remove(o.id);
                vectorIndexRemove(o.id);
                indexObs.push(committed);
                await indexObservationSession(kv, o.id, sessionId).catch(() => {});
              });
            } : undefined);
          };
          // Keep at most one retained body in flight, including during a snapshot replace.
          if (obs.some(o => o.turnText)) {
            for (const [index, row] of obs.entries()) await restore(row, index);
          } else await runChunked(obs, restore);
        }

        await runChunked(importData.summaries, async (summary) => {
          if (strategy === "skip") {
            const existing = await kv
              .get<SessionSummary>(KV.summaries, summary.sessionId)
              .catch(() => null);
            if (existing) {
              stats.skipped++;
              return;
            }
          }
          await kv.set(KV.summaries, summary.sessionId, summary);
          stats.summaries++;
        });

        return null;
      });
      try {
        const preflightError = await writeSessions();
        if (preflightError) return preflightError;
        // Sessions from an older version have no title, and the naming at start runs only once per store.
        // A session that "skip" left as it was keeps its row unchanged.
        await runChunked(writtenSessions, async (id) => {
          await nameSession(kv, id);
        });

        await runChunked(importData.memories, memory =>
          withKeyedLock(`mem:memory:${memory.id}`, async () => {
            // Older exports + hand-edited dumps can omit sessionIds.
            const restored = {
              ...memory,
              sessionIds: Array.isArray(memory.sessionIds) ? memory.sessionIds : [],
              origin: importOrigin(memory.origin, memory.createdAt),
            };
            await restoreTarget(KV.memories, restored, () => {
              stats.memories++;
              if (restored.isLatest === false) unindexMemory(restored.id);
              else indexMems.set(restored, getSearchIndex().watchRevision(restored.id));
            });
          }),
        );

        if (strategy === "replace" || importData.graphNodes || importData.graphEdges) {
          const graph = await persistGraphRecords(kv, importData.graphNodes ?? [], importData.graphEdges ?? [], graphOptions);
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
          await runChunked(importData.sentinels, (sentinel) =>
            withKeyedLock(`mem:sentinel:${sentinel.id}`, async () => {
              if (strategy === "skip") {
                const existing = await kv.get(KV.sentinels, sentinel.id).catch(() => null);
                if (existing) { stats.skipped++; return; }
              }
              await kv.set(KV.sentinels, sentinel.id, sentinel);
            }),
          );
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
            withKeyedLock(lessonLockKey(lesson.id), () => restoreTarget(KV.lessons, lesson)),
          ).finally(resetLessonIndex);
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
      } finally {
        endSemanticReplace?.();
        // Keep slow embeddings behind all restore writes. runChunked settles
        // siblings before throwing, so these lists contain only committed rows.
        if (indexObs.length || indexMems.size) {
          try {
            // A sync or deletion during the restore owns the newer search entry.
            const current: Memory[] = [];
            for (const [memory, revision] of indexMems) {
              if (revision.isCurrent()) current.push(memory);
            }
            await indexRecords(indexObs, current, kv);
          } catch (err) {
            logger.warn("Import indexing failed; restart rebuild will recover", {
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            for (const revision of indexMems.values()) revision.release();
          }
        }
      }

      if (pendingRepairs > 0) {
        const error = "Skipped turns still need repair. Other records may have been imported. Resolve the local data or storage error and retry.";
        logger.warn(error, { pendingRepairs });
        await safeAudit(kv, "import", "mem::import", [], { strategy, stats, pendingRepairs });
        return { success: false, error, strategy, ...stats, pendingRepairs };
      }
      logger.info("Import complete", { strategy, ...stats });
      // A restore still has stores to write, so a failed audit entry must not end it here.
      await (snapshot ? safeAudit : recordAudit)(kv, "import", "mem::import", [], { strategy, stats });
      return { success: true, strategy, ...stats };
    }
  );
}
