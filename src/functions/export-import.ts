import { pinGraphState } from "../state/graph-generation.js";
import { persistGraphRecords, validateGraphRecords } from "../state/graph-ingestion.js";
import { loadAgentScope, MAX_IMPORT_OBS_PER_SESSION } from "../config.js";
import type { IIIClient } from "iii-sdk";
import { markCaptureEventDeleted } from "../capture/event-record.js";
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
  AccessLogExport,
} from "../types.js";
import { importOrigin } from "../types.js";
import { normalizeAccessLog } from "./access-tracker.js";
import { fingerprintId, generateId, KV } from "../state/schema.js";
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
import { VERSION } from "../version.js";
import { recordAudit } from "./audit.js";
import {
  describeEmbeddingProvider,
  indexRecordKeywords,
  indexVectorJobs,
  getSearchIndex,
  vectorIndexRemove,
  flushIndexSave,
  unindexMemory,
  type VectorBackfillJob,
} from "./search.js";
import { lessonLockKey, resetLessonIndex } from "./lessons.js";
import { nameSession } from "./session-title.js";
import { logger } from "../logger.js";
import { budgetImportedObservationSources } from "./observation-source-budget.js";
import {
  clearDeferredReleasePolicy,
  createImageReferenceScan,
  endImagePins,
  imageReferencePaths,
  memoryImageOwner,
  observationImageOwner,
  pinImageRef,
  reconcileDeferredEmbeddingLink,
  releaseImageRef,
  retryImageRefReleases,
  unlinkUnusedImage,
  unpinImageRef,
  writeOwnedImageRow,
  type ImageReferenceScan,
} from "./image-refs.js";

async function unpinImportedImages(
  kv: StateKV,
  sdk: IIIClient,
  ownerId: string,
  paths: string[],
  scan: ImageReferenceScan = createImageReferenceScan(kv),
): Promise<void> {
  await runChunked(paths, async (path) => {
    try {
      await unpinImageRef(kv, sdk, ownerId, path, { scan });
    } catch (error) {
      logger.warn("Could not release imported image pin", {
        imageRef: path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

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
        const items = sliceCollection(field, rows);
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
        Array.isArray(data.exportData) ||
        typeof (data.exportData as { version?: unknown }).version !== "string"
      ) {
        return { success: false, error: "exportData with string version is required" };
      }
      if (data.strategy !== undefined && !["merge", "replace", "skip"].includes(data.strategy)) {
        return { success: false, error: "strategy must be merge, replace, or skip" };
      }
      const strategy = data.strategy ?? "merge";
      const importData = data.exportData;
      const imagePinOwnerId = generateId("import_pin");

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
        const seenObs = new Set<string>();
        const duplicate = obs.findIndex((o) => seenObs.has(o.id) || !seenObs.add(o.id));
        if (duplicate >= 0) {
          return { success: false, error: `observations.${sessionId}[${duplicate}] has a duplicate id` };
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
      const restoreTarget = async (
        scope: string,
        row: Memory | CompressedObservation | Lesson,
        onWrite?: () => void | Promise<void>,
        source: unknown = row,
        imageOwnerId?: string,
        imageScan?: ImageReferenceScan,
      ) => {
        const { id } = row;
        const existing = strategy === "skip" ? await kv.get(scope, id) : null;
        if (existing) stats.skipped++;
        const write = async () => {
          if (imageOwnerId) {
            await writeOwnedImageRow(kv, sdk, scope, id, imageOwnerId, row, imageScan, { onCommitted: onWrite });
          } else {
            await kv.set(scope, id, row);
            await onWrite?.();
          }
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
            importData.exportedAt, source, existing ?? row, history,
          ]));
          if (existing) {
            if (pending !== receipt) return;
          } else {
            // Stage recovery before changing the target. Only an identical local
            // row would match the receipt even if its overwrite were rejected.
            const previous = strategy === "skip" ? null : await kv.get(scope, id);
            const identical = previous != null && stableStringify(previous) === stableStringify(row);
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

      const indexObs: CompressedObservation[] = [];
      const indexMems: Memory[] = [];
      const vectorJobs: VectorBackfillJob[] = [];
      const imagePins: string[] = [];
      const deferredUnlinks = new Set<string>();
      const deferredReleases: Array<{ ownerId: string; path: string; attemptId: string }> = [];
      const deferredEmbeddingLinks: Array<{ ownerId: string; path: string }> = [];
      let replaceCommitted = false;
      const memoryLockKeys = importData.memories.map((memory) => `mem:memory:${memory.id}`);
      const writeSessions = () => withKeyedLocks(["mem:remember", ...memoryLockKeys], async () => {
        const replaceSessions = strategy === "replace" ? await kv.list<Session>(KV.sessions) : [];
        const sessionKeys = [...obsBuckets, ...importData.sessions.map((session) => session.id),
          ...importData.summaries.map((summary) => summary.sessionId), ...replaceSessions.map((session) => session.id)]
          .map((id) => `obs:${id}`);
        return withKeyedLocks(sessionKeys, async () => {
        const imageScan = createImageReferenceScan(kv);
        try {
        const plannedObservations = new Map<string, CompressedObservation[]>();
        const kept = new Set<string>();
        for (const [sessionId, observations] of Object.entries(importData.observations)) {
          const existing = strategy === "replace" ? [] : await kv.list<CompressedObservation>(KV.observations(sessionId));
          if (strategy === "skip") for (const row of existing) kept.add(observationImageOwner(sessionId, row.id));
          const planned = budgetImportedObservationSources(observations.map((row) => ({
            ...row, origin: importOrigin(row.origin, row.timestamp),
          })), existing, strategy);
          if (!planned.success) return planned;
          plannedObservations.set(sessionId, planned.observations);
          stats.sourceTruncated += planned.sourceTruncated;
          stats.sourceOmitted += planned.sourceOmitted;
        }

        // Skip leaves existing rows alone, so their images need no pin.
        if (strategy === "skip") {
          await runChunked(importData.memories.filter((memory) => imageReferencePaths(memory).length > 0), async (memory) => {
            if (await kv.get(KV.memories, memory.id).catch(() => null)) kept.add(memoryImageOwner(memory.id));
          });
        }
        const incomingImages = new Set([
          ...[...plannedObservations].flatMap(([sessionId, rows]) =>
            rows.filter((row) => !kept.has(observationImageOwner(sessionId, row.id))).flatMap(imageReferencePaths)),
          ...importData.memories.filter((memory) => !kept.has(memoryImageOwner(memory.id))).flatMap(imageReferencePaths),
        ]);
        await runChunked([...incomingImages], async (path) => {
          imagePins.push(path);
          await pinImageRef(kv, imagePinOwnerId, path);
        });
        // Retried only once incoming images are pinned (and in replace mode,
        // after preflight reads succeed), so a pending release cannot unlink a
        // file this import is about to restore or mutate state on preflight error.
        const runPendingReleaseRetries = async () => {
          try {
            await retryImageRefReleases(kv, sdk, Date.now(), imageScan);
          } catch (err) {
            logger.warn("Image reference release retries failed before import", {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        };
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
          await runPendingReleaseRetries();
          // Observation deletes across all sessions run in one bounded pass: a
          // runChunked nested inside a runChunked callback multiplies in-flight
          // deletes to chunk-size squared.
          const obsDeletes = obsBySession.flatMap(({ session, obs }) =>
            obs.map((o) => ({ sessionId: session.id, obsId: o.id, captureKey: o.captureKey, images: imageReferencePaths(o) })));
          await runChunked(obsDeletes, async (d) => {
            await markCaptureEventDeleted(kv, { id: d.obsId, sessionId: d.sessionId, captureKey: d.captureKey });
            await kv.delete(KV.observations(d.sessionId), d.obsId);
            for (const path of d.images) {
              const ownerId = observationImageOwner(d.sessionId, d.obsId);
              deferredUnlinks.add(path);
              deferredEmbeddingLinks.push({ ownerId, path });
              const pendingAttemptId = await releaseImageRef(kv, sdk, ownerId, path, imageScan, {
                unlinkUnused: false,
                preserveEmbeddings: true,
              });
              if (pendingAttemptId) {
                deferredReleases.push({ ownerId, path, attemptId: pendingAttemptId });
              }
            }
            await unindexObservationSession(kv, d.obsId).catch(() => {});
            getSearchIndex().remove(d.obsId);
            vectorIndexRemove(d.obsId);
          });
          // Sessions go only after all their observations, so a row whose delete
          // failed stays reachable for image reconciliation and a retry.
          await runChunked(obsBySession, async ({ session }) => {
            await kv.delete(KV.sessions, session.id);
            await kv.delete(KV.summaryRepairs, session.id);
            await removeSessionFromProjectIndex(
              kv,
              session.project,
              session.id,
            ).catch(() => {});
          });
          await runChunked(memories, async (m) => {
            await kv.delete(KV.memories, m.id);
            for (const path of imageReferencePaths(m)) {
              const ownerId = memoryImageOwner(m.id);
              deferredUnlinks.add(path);
              const pendingAttemptId = await releaseImageRef(kv, sdk, ownerId, path, imageScan, {
                unlinkUnused: false,
                preserveEmbeddings: true,
              });
              if (pendingAttemptId) {
                deferredReleases.push({ ownerId, path, attemptId: pendingAttemptId });
              }
            }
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
        } else {
          await runPendingReleaseRetries();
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
            await runChunked(obs, (o, index) =>
              restoreTarget(
                KV.observations(sessionId),
                o,
                async () => {
                  await indexObservationSession(kv, o.id, sessionId).catch(() => {});
                  stats.observations++;
                  indexObs.push(o);
                },
                importData.observations[sessionId]![index],
                observationImageOwner(sessionId, o.id),
                imageScan,
              ),
            );
          }

          await runChunked(importData.memories, (memory) => {
            // Older exports + hand-edited dumps can omit sessionIds.
            const restored = {
              ...memory,
              sessionIds: Array.isArray(memory.sessionIds) ? memory.sessionIds : [],
              origin: importOrigin(memory.origin, memory.createdAt),
            };
            return restoreTarget(
              KV.memories,
              restored,
              () => {
                stats.memories++;
                if (restored.isLatest === false) unindexMemory(restored.id);
                else indexMems.push(restored);
              },
              undefined,
              memoryImageOwner(restored.id),
              imageScan,
            );
          });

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

          replaceCommitted = true;
          return null;
        } finally {
          if (replaceCommitted && deferredEmbeddingLinks.length > 0) {
            await runChunked(deferredEmbeddingLinks, async ({ ownerId, path }) => {
              try {
                await reconcileDeferredEmbeddingLink(kv, ownerId, path);
              } catch (err) {
                logger.warn("Could not reconcile replaced image embedding link", {
                  ownerId,
                  imageRef: path,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            });
          }
          if (replaceCommitted && deferredReleases.length > 0) {
            await runChunked(deferredReleases, async ({ ownerId, path, attemptId }) => {
              try {
                await clearDeferredReleasePolicy(kv, ownerId, path, attemptId);
              } catch (err) {
                logger.warn("Could not clear deferred image release policy", {
                  ownerId,
                  imageRef: path,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            });
          }
          // Publish committed keywords and capture vector revisions while still
          // holding the memory and observation locks so concurrent mutations
          // cannot interleave before revision tracking begins.
          if (indexObs.length || indexMems.length) {
            try {
              const prepared = await indexRecordKeywords(indexObs, indexMems);
              for (const job of prepared.vectorJobs) vectorJobs.push(job);
            } catch (err) {
              logger.warn("Import keyword indexing failed; restart rebuild will recover", {
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          await unpinImportedImages(kv, sdk, imagePinOwnerId, imagePins, imageScan);
          endImagePins(imagePinOwnerId);
        }
        });
      });
      try {
        const preflightError = await writeSessions();
        if (preflightError) return preflightError;
        // Sessions from an older version have no title, and the naming at start runs only once per store.
        // A session that "skip" left as it was keeps its row unchanged.
        await runChunked(writtenSessions, async (id) => {
          await nameSession(kv, id);
        });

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
        if (deferredUnlinks.size > 0) {
          const cleanupScan = createImageReferenceScan(kv);
          await runChunked([...deferredUnlinks], async (path) => {
            try {
              await unlinkUnusedImage(kv, sdk, path, cleanupScan);
            } catch (err) {
              logger.warn("Could not unlink replaced image", {
                imageRef: path,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          });
        }
      } finally {
        // Keep slow embeddings behind all restore writes. Keyword entries and
        // revision watches were already committed inside writeSessions locks.
        if (vectorJobs.length) {
          try {
            await indexVectorJobs(vectorJobs);
          } catch (err) {
            logger.warn("Import indexing failed; restart rebuild will recover", {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      logger.info("Import complete", { strategy, ...stats });
      await recordAudit(kv, "import", "mem::import", [], {
        strategy,
        stats,
      });
      return { success: true, strategy, ...stats };
    },
  );
}
