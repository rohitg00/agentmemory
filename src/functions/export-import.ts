import { filterGraphSources, retryPendingForget, trackGraphRestore, validateRestoreOwners, withRestoreOwnership } from "./graph.js";
import { beginReplacementJournal, finishSelectiveForget, observationVersion, validatePendingDuplicates, withForgetBarrier } from "./remember.js";
import { pinGraphState } from "../state/graph-generation.js";
import { persistGraphRecords, recoverStoredClock, validateGraphRecords } from "../state/graph-ingestion.js";
import { loadAgentScope, MAX_IMPORT_OBS_PER_SESSION } from "../config.js";
import type { IIIClient } from "iii-sdk";
import { markCaptureEventDeleted } from "../capture/event-record.js";
import type {
  Session,
  PendingForget,
  CompressedObservation,
  Memory,
  SessionSummary,
  ProjectProfile,
  ExportData,
  GraphEdge,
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
  withObservationHandoffs,
} from "../state/obs-index.js";
import { withKeyedLock, withKeyedLocks } from "../state/keyed-mutex.js";
import type { SearchIndexRevision } from "../state/search-index.js";
import { VERSION } from "../version.js";
import { recordAudit } from "./audit.js";
import {
  describeEmbeddingProvider,
  indexRecords,
  getSearchIndex,
  vectorIndexRemove,
  flushIndexSave,
  unindexMemory,
} from "./search.js";
import { lessonLockKey, resetLessonIndex } from "./lessons.js";
import { nameSession } from "./session-title.js";
import { logger } from "../logger.js";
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

      const observations: Record<string, CompressedObservation[]> = {};
      for (const session of paginatedSessions) {
        const obs = await collectAll<CompressedObservation>(kv, KV.observations(session.id));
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
      const collections: Partial<ExportData> = {};
      for (const [field, scope] of EXPORT_COLLECTIONS) {
        const rows = await collectAll<unknown>(kv, scope);
        const page = sliceCollection(field, rows);
        const items = field === "graphEdges" ? (page as GraphEdge[]).map(recoverStoredClock) : page;
        if (items.length === 0) continue;
        if (!budget.fits(items, field)) return refuse(field);
        (collections as Record<string, unknown>)[field] = items;
      }

      // Access logs travel with their targets so each page can be restored independently.
      const logs = await collectAll<AccessLogExport>(kv, KV.accessLog);
      collectionTotals["accessLogs"] = logs.length;
      if (isSelected("accessLogs") && logs.length) {
        let pageLogs = logs;
        if (partial || paginatedSessions.length < allSessions.length) {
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
    (data: {
      exportData: ExportData;
      strategy?: "merge" | "replace" | "skip";
      expectedEmbeddingProvider?: string;
      fileImport?: boolean;
    }) => withRestoreOwnership(state, async (kv) => {
      if (data?.expectedEmbeddingProvider !== undefined && data.expectedEmbeddingProvider !== describeEmbeddingProvider()) {
        return { success: false, error: "embedding_provider_changed" };
      }
      if (
        !data?.exportData ||
        typeof data.exportData !== "object" ||
        typeof (data.exportData as { version?: unknown }).version !== "string"
      ) {
        return { success: false, error: "exportData with string version is required" };
      }
      const strategy = data.strategy || "merge";
      const importData = data.exportData;

      const supportedVersions = new Set(["0.3.0", "0.4.0", "0.5.0", "0.6.0", "0.6.1", "0.7.0", "0.7.2", "0.7.3", "0.7.4", "0.7.5", "0.7.6", "0.7.7", "0.7.9", "0.8.0", "0.8.1", "0.8.2", "0.8.3", "0.8.4", "0.8.5", "0.8.6", "0.8.7", "0.8.8", "0.8.9", "0.8.10", "0.8.11", "0.8.12", "0.8.13", "0.9.0", "0.9.1", "0.9.2", "0.9.3", "0.9.4", "0.9.5", "0.9.6", "0.9.7", "0.9.8", "0.9.9", "0.9.10", "0.9.11", "0.9.12", "0.9.13", "0.9.14", "0.9.15", "0.9.16", "0.9.17", "0.9.18", "0.9.19", "0.9.20", "0.9.21", "0.9.22", "0.9.23", "0.9.24", "0.9.25", "0.9.26", "0.9.27", "0.9.28", "0.9.29", "0.9.30", "0.9.31", "0.9.32", "0.9.33", "0.9.34", "0.9.35", "0.9.36", "0.9.37", "0.9.38", "0.9.39"]);
      if (!supportedVersions.has(importData.version)) {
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
      const scope = data.fileImport === true ? loadAgentScope() : null;
      if (scope?.mode === "isolated" && importData.memories.some(memory => memory?.agentId !== scope.agentId)) {
        return { success: false, error: "import_agent_mismatch" };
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

      const writtenSessions: string[] = [];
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
      type AccessReceipt = string | { pair: string; retained: string };
      const logFingerprint = (value: unknown) => fingerprintId("history", stableStringify(value));
      // A memory owns its access key until retirement, even without a log.
      const retainedHistory = new Map<string, AccessLogExport | null>();
      const deferredHistory = new Map<string, { key: string; pair: string; history: AccessLogExport }>();
      let journal: Awaited<ReturnType<typeof beginReplacementJournal>> | undefined;
      const restoreTarget = async (
        scope: string,
        row: Memory | CompressedObservation | Lesson,
        onWrite?: () => void | Promise<void>,
        source: unknown = row,
        observationSession?: string,
        replacementRow?: () => CompressedObservation | undefined,
      ) => {
        const { id } = row;
        const existing = strategy === "skip" ? await kv.get(scope, id) : null;
        if (existing) {
          stats.skipped++;
          // A previous replacement may have written this observation before
          // retiring the memory that owns its search key. Retry only an exact
          // match, without treating it as another observation write.
          const matches = () => {
            const stored = stableStringify(existing);
            if (stored === stableStringify(row)) return true;
            const replacement = replacementRow?.();
            return replacement && stored === stableStringify(replacement);
          };
          if (observationSession && matches()) {
            await withKeyedLock(`mem:memory:${id}`, async () => {
              const index = getSearchIndex();
              const blocked = await kv.get(KV.memories, id);
              if (!blocked && index.has(id)) return;
              indexObs.get(id)?.revision?.release();
              indexObs.set(id, { row: existing as CompressedObservation,
                revision: blocked ? undefined : index.watchRevision(id) });
            });
          }
        }
        const write = async () => {
          if (observationSession) {
            await withKeyedLock("graph:persist", async () => {
              await trackGraphRestore(kv, id, observationSession, observationVersion(row), journal?.intents,
                strategy === "merge" ? row as CompressedObservation : undefined, () => kv.set(scope, id, row));
            });
          } else {
            await kv.set(scope, id, row);
          }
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
          const pending = existing ? await kv.get<AccessReceipt>(KV.config, key) : null;
          if (existing && !pending) return;
          const receipt = fingerprintId("pair", stableStringify([
            importData.exportedAt, source, existing ?? row, history,
          ]));
          if (existing) {
            if ((typeof pending === "string" ? pending : pending?.pair) !== receipt) return;
          } else {
            // Stage recovery before changing the target. Only an identical local
            // row would match the receipt even if its overwrite were rejected.
            const previous = strategy === "skip" ? null : await kv.get(scope, id);
            const identical = previous != null && stableStringify(previous) === stableStringify(row);
            if (identical) await write();
            const retained = observationSession ? retainedHistory.get(id) : undefined;
            await kv.set(KV.config, key, retained !== undefined ? { pair: receipt, retained: logFingerprint(retained) } : receipt);
            if (!identical) await write();
          }
          // An incoming observation can share a log key with a local memory.
          // Keep the old history and the recovery receipt until publication.
          if (observationSession && retainedHistory.has(id)) {
            deferredHistory.set(id, { key, pair: receipt, history });
            return;
          }
          // Only the unchanged log of a removed memory is safe to replace.
          // A publication failure may still leave its original owner alive.
          const handoff = pending && typeof pending !== "string" ? pending : null;
          if (handoff && await kv.get(KV.memories, id)) return;
          const current = strategy === "skip" ? await kv.get(KV.accessLog, id) : null;
          if (current && (!handoff || handoff.retained !== logFingerprint(current))) {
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
      const graphRows = [...(importData.graphNodes ?? []), ...(importData.graphEdges ?? [])];
      if (strategy === "replace") {
        // Include orphan buckets in the ordered lock set. These reads are
        // hints only. Validation rechecks markers under the graph lock.
        const sources = new Set(graphRows.flatMap(row => row.sourceObservationIds ?? []));
        try {
          for (const id of sources) {
            const marker = await kv.get<{ sessionId?: string }>(KV.forgottenObservations, id);
            if (marker?.sessionId) sessionKeys.push(`obs:${marker.sessionId}`);
          }
        } catch (error) {
          return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
      }
      const indexObs = new Map<string, { row: CompressedObservation; revision?: SearchIndexRevision }>();
      const indexMems = new Map<Memory, SearchIndexRevision>();
      const mergeGraph = strategy !== "replace" && graphRows.length > 0;
      const reconcileGraph = async (plannedWrites?: ReadonlyMap<string, CompressedObservation[]>) => {
        if (!journal) await retryPendingForget(kv);
        const graph = await withKeyedLock("graph:persist", async () => {
          // Filtering can trim rows. Preserve the original archive for retry.
          const nodes = (importData.graphNodes ?? []).map(row => ({ ...row }));
          const edges = (importData.graphEdges ?? []).map(row => ({ ...row }));
          const replace = strategy === "replace";
          // The durable journal includes sessions outside this archive's locks.
          // Preview their sources and existing merge targets without publishing.
          const pending = !replace && plannedWrites
            ? new Map((await collectAll<PendingForget>(kv, KV.pendingForget)).map(intent => [intent.sessionId, intent]))
            : journal?.intents;
          await filterGraphSources(kv, nodes, edges, undefined, undefined, [], {
            allowEmpty: true, freshGeneration: replace, journal: pending, retryOnPending: !replace, plannedWrites,
          });
          if (plannedWrites && !replace) return;
          return persistGraphRecords(kv, nodes, edges, {
            mode: strategy === "skip" ? "skip" : "merge",
            replace, preflightReplacement: !!plannedWrites,
          });
        });
        if (!plannedWrites && graph) stats.skipped += graph.nodesSkipped + graph.edgesSkipped;
      };
      const staging = new Set<string>();
      const writeSessions = async () => {
        const retired = new Set(replaceSessions.map(session => session.id));
        try {
          await validateRestoreOwners(kv, importData.observations, strategy === "skip", graphRows,
            strategy === "replace" ? retired : undefined);
        } catch (error) {
          return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
        const importedRows = (sessionId: string) => importData.observations[sessionId]!.map((row) => ({
          ...row, sessionId, origin: importOrigin(row.origin, row.timestamp),
        }));
        const plannedObservations = new Map<string, CompressedObservation[]>();
        for (const sessionId of Object.keys(importData.observations)) {
          const existing = strategy === "replace" ? [] : await kv.list<CompressedObservation>(KV.observations(sessionId));
          const planned = budgetImportedObservationSources(importedRows(sessionId), existing, strategy);
          if (!planned.success) return planned;
          plannedObservations.set(sessionId, planned.observations);
          stats.sourceTruncated += planned.sourceTruncated;
          stats.sourceOmitted += planned.sourceOmitted;
        }
        if (strategy === "replace") {
          try {
            await validatePendingDuplicates(state, plannedObservations);
          } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
          }
        }
        if (mergeGraph) {
          try {
            await reconcileGraph(plannedObservations);
          } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) };
          }
        }
        for (const [sessionId, rows] of plannedObservations) await finishSelectiveForget(state, sessionId, rows);

        const replacementCounts = new Map<string, number>();
        let replacedMemories: Memory[] = [];
        if (strategy === "replace") {
          journal = await beginReplacementJournal(state);
          // Registered buckets are cleared. Unregistered buckets survive, so
          // count the union by storage key while all observation locks are held.
          for (const { id } of importData.sessions) {
            const ids = new Set((plannedObservations.get(id) ?? []).map(row => row.id));
            if (!retired.has(id)) {
              for (const row of await collectAll<{ id: string }>(kv, KV.observations(id))) ids.add(row.id);
            }
            replacementCounts.set(id, ids.size);
          }
          if (graphRows.length) await reconcileGraph(plannedObservations);
          const existing = replaceSessions;
          const obsBySession: Array<{ session: Session; obs: CompressedObservation[] }> = [];
          for (let i = 0; i < existing.length; i += IMPORT_CHUNK_SIZE) {
            const chunk = existing.slice(i, i + IMPORT_CHUNK_SIZE);
            obsBySession.push(...(await Promise.all(chunk.map(async (session) => ({
              session,
              obs: await collectAll<CompressedObservation>(kv, KV.observations(session.id)),
            })))));
          }
          replacedMemories = await collectAll<Memory>(kv, KV.memories);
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
          const accessLogs = await collectAll<AccessLogExport>(kv, KV.accessLog);
          for (const memory of replacedMemories) retainedHistory.set(memory.id, null);
          for (const rows of plannedObservations.values()) {
            for (const row of rows) if (retainedHistory.has(row.id)) staging.add(row.id);
          }
          const otherLogs = accessLogs.filter(log => {
            if (!retainedHistory.has(log.memoryId)) return true;
            retainedHistory.set(log.memoryId, log);
            return false;
          });
          // Collect observation deletes across all sessions, then run them in
          // one bounded pass: a runChunked nested inside a runChunked callback
          // multiplies in-flight deletes to chunk-size squared.
          const obsDeletes: Array<{ sessionId: string; obsId: string; captureKey?: string }> = [];
          await runChunked(obsBySession, async ({ session, obs }) => {
            await kv.delete(KV.sessions, session.id);
            await kv.delete(KV.summaryRepairs, session.id);
            await removeSessionFromProjectIndex(
              kv,
              session.project,
              session.id,
            ).catch(() => {});
            for (const o of obs) {
              obsDeletes.push({ sessionId: session.id, obsId: o.id, captureKey: o.captureKey });
            }
          });
          await runChunked(obsDeletes, async (d) => {
            await markCaptureEventDeleted(kv, { id: d.obsId, sessionId: d.sessionId, captureKey: d.captureKey });
            await kv.delete(KV.observations(d.sessionId), d.obsId);
            await unindexObservationSession(kv, d.obsId).catch(() => {});
            // A failed replacement can leave this observation behind while
            // the live memory still owns both search entries until retirement.
            if (!retainedHistory.has(d.obsId)) {
              getSearchIndex().remove(d.obsId);
              vectorIndexRemove(d.obsId);
            }
          });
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
          await runChunked(otherLogs, (a) =>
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
          const count = replacementCounts.get(session.id);
          await kv.set(KV.sessions, session.id, count === undefined ? session : { ...session, observationCount: count });
          writtenSessions.push(session.id);
          stats.sessions++;
          await addSessionToProjectIndex(kv, session.project, {
            id: session.id,
            startedAt: session.startedAt,
            ...(session.agentId ? { agentId: session.agentId } : {}),
          }).catch(() => {});
        });

        for (const [sessionId, obs] of plannedObservations) {
          // Skip excludes existing rows from its source budget. Reconstruct
          // the original replacement plan once, only on a source mismatch.
          let replacement: ReturnType<typeof budgetImportedObservationSources> | undefined;
          const archive = importData.observations[sessionId]!;
          const replacementAt = (index: number) => {
            replacement ??= budgetImportedObservationSources(importedRows(sessionId), [], "replace");
            return replacement.success ? replacement.observations[index] : undefined;
          };
          await runChunked(obs, (o, index) =>
            restoreTarget(KV.observations(sessionId), o, async () => {
              await indexObservationSession(kv, o.id, sessionId).catch(() => {});
              stats.observations++;
              // The old memory owns both the access log and the search key
              // until retirement. A failed publication must preserve both.
              indexObs.get(o.id)?.revision?.release();
              indexObs.set(o.id, { row: o,
                revision: retainedHistory.has(o.id) ? undefined : getSearchIndex().watchRevision(o.id) });
            }, archive[index], sessionId, o.source ? () => replacementAt(index) : undefined),
          );
          if (journal) {
            await journal.complete(sessionId, obs);
            continue;
          }
          await finishSelectiveForget(state, sessionId);
          const session = await kv.get<Session>(KV.sessions, sessionId);
          if (session) {
            const observationCount = (await collectAll(kv, KV.observations(sessionId))).length;
            if (session.observationCount !== observationCount) {
              await kv.set(KV.sessions, sessionId, { ...session, observationCount });
            }
          }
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

        // Publish while the replacement still holds its observation locks.
        // Otherwise a concurrent deletion could invalidate a confirmed write.
        if (strategy === "replace") {
          await reconcileGraph();
          // A late graph failure must still leave consolidated memories intact.
          await runChunked(replacedMemories, m =>
            withKeyedLock(`mem:memory:${m.id}`, () => withKeyedLock(`mem:access:${m.id}`, async () => {
              // Mesh can publish a newer row while the graph is being replaced.
              const live = await kv.get<Memory>(KV.memories, m.id);
              if (!live || stableStringify(live) !== stableStringify(m)) return;
              // A read can create or update history during publication. Pin
              // the final owner's log for skip recovery before transferring it.
              const transfer = deferredHistory.get(m.id);
              if (transfer) {
                const current = await kv.get(KV.accessLog, m.id);
                const retained = logFingerprint(current);
                if (retained !== logFingerprint(retainedHistory.get(m.id))) {
                  await kv.set(KV.config, transfer.key, { pair: transfer.pair, retained });
                }
              }
              await kv.delete(KV.memories, m.id);
              getSearchIndex().remove(m.id);
              vectorIndexRemove(m.id);
              // Start watching the transferred key while the session is locked.
              const observation = indexObs.get(m.id);
              if (observation) observation.revision = getSearchIndex().watchRevision(m.id);
              if (transfer) {
                await kv.set(KV.accessLog, m.id, transfer.history);
                await kv.delete(KV.config, transfer.key);
              } else await kv.delete(KV.accessLog, m.id);
            })),
          );
          await flushIndexSave();
        }
        return null;
      };
      const writeMemories = async () => {
        await runChunked(importData.memories, memory =>
          withKeyedLock(`mem:memory:${memory.id}`, async () => {
            // Any row still present after retirement belongs to a concurrent writer.
            if (strategy === "replace" && await kv.get(KV.memories, memory.id)) {
              stats.skipped++;
              return;
            }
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
      };
      let deferredObservationIndexes = 0;
      try {
        // Match selective forget's lock order. New intents must wait from
        // graph preview until publication, including those in other sessions.
        const preflightError = await withKeyedLocks(sessionKeys, () => mergeGraph ? withForgetBarrier(async () => {
          const error = await writeSessions();
          if (error) return error;
          await writeMemories();
          await reconcileGraph();
          return null;
        }) : strategy === "replace" ? withObservationHandoffs(state, staging, writeSessions) : writeSessions());
        if (preflightError) return preflightError;
        // Naming reacquires the session lock. Leave skipped sessions alone.
        await runChunked(writtenSessions, async (id) => {
          await nameSession(kv, id);
        });
        if (!mergeGraph) await writeMemories();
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
        journal?.close();
        // Keep slow embeddings behind all restore writes. runChunked settles
        // siblings before throwing, so these lists contain only committed rows.
        if (indexObs.size || indexMems.size) {
          try {
            // A sync or deletion during the restore owns the newer search entry.
            const current: Memory[] = [];
            for (const [memory, revision] of indexMems) {
              if (revision.isCurrent()) current.push(memory);
            }
            const observations: CompressedObservation[] = [];
            for (const { row, revision } of indexObs.values()) {
              if (!revision) deferredObservationIndexes++;
              else if (revision.isCurrent()) observations.push(row);
            }
            if (deferredObservationIndexes) logger.warn(
              "Memory owns an imported observation search key. Retry with skip after resolving the ID collision.",
              { deferredObservationIndexes },
            );
            await indexRecords(observations, current);
          } catch (err) {
            logger.warn("Import indexing failed; restart rebuild will recover", {
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            for (const { revision } of indexObs.values()) revision?.release();
            for (const revision of indexMems.values()) revision.release();
          }
        }
      }

      const result = { ...stats, ...(deferredObservationIndexes ? { deferredObservationIndexes } : {}) };
      logger.info("Import complete", { strategy, ...result });
      await recordAudit(kv, "import", "mem::import", [], {
        strategy,
        stats: result,
      });
      return { success: true, strategy, ...result };
    }),
  );
}
