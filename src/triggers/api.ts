import { InvocationError, TriggerAction, type IIIClient } from "iii-sdk";
import { workspaceRequest } from "../functions/workspace.js";
import type { CreateRoutineInput, RunRoutineInput } from "../functions/routines.js";
import { DEDUP_WINDOW_MS, getDedupSkippedCount } from "../functions/dedup.js";
import type { HttpRequest } from "@iii-dev/helpers/http";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import type { Session, CompressedObservation, HookPayload, CommitLink, SessionSummary, HealthSnapshot, AuditQueryResult, AuditMigrationState, Lesson } from "../types.js";
import { publicSession } from "../types.js";
import { AUDIT_MIGRATION_STATE_KEY, recordAudit } from "../functions/audit.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { KV } from "../state/schema.js";
import { isSearchLayer, type SearchLayer } from "../state/search-layer.js";
import { EVIDENCE_BUDGET_ERROR, invalidEvidenceBudget } from "../functions/recall-evidence.js";
import { checkPayloadFrameSize, oversizedPayloadError, payloadByteLength, SAFE_PAYLOAD_BYTES } from "../state/frame-guard.js";
import { insightHttpResponse } from "../state/insight-response.js";
import { StateKV, collectAll } from "../state/kv.js";
import { pinGraphState } from "../state/graph-generation.js";
import { addSessionToProjectIndex } from "../state/session-index.js";
import { getLatestHealth } from "../health/monitor.js";
import type { MetricsStore } from "../eval/metrics-store.js";
import type { ResilientProvider } from "../providers/resilient.js";
import { III_PINNED_VERSION, VERSION } from "../version.js";
import { CONSOLIDATION_COUNTS_REUSE_MS, CONSOLIDATION_LAST_RUN_KEY, PROCEDURAL_MIN_SESSIONS_PER_PATTERN, describeConsolidation, patternFrequency, type ConsolidationRunRecord, type ConsolidationStatus } from "../functions/consolidation-status.js";
import { UNINDEXED_SCAN_REUSE_MS, evaluateStatus, prefersHtml, renderStatusHtml, singleFlight, type GraphStatsInput, type StatusReport } from "../functions/status.js";
import {
  findUnindexedObservations,
  getKeywordRebuildEpoch,
  isKeywordRebuildInProgress,
  getIndexPersistenceStatus,
  describeEmbeddingProvider,
  getPendingVectorBackfillCount,
  getVectorBackfillState,
  getVectorBackfillReason,
  getVectorsOffReason,
  getSearchIndex,
  getVectorIndex,
  isBm25RebuildIncomplete,
  getKeywordRetryStatus,
  parseCreatedBefore,
  parseExcludeObservationIds,
  rankMemoryIds,
} from "../functions/search.js";
import {
  LIST_PAGE_MAX,
  encodeCursor,
  matchesText,
  pageAfterCursor,
  pageByOffset,
  parseListQuery,
  parseTimeBounds,
  inTimeRange,
  sortByKeyDesc,
} from "../state/list-query.js";
import { checkRequestGuard, configuredAllowedOrigins, timingSafeCompare } from "../auth.js";
import { stripPrivateData } from "../functions/privacy.js";
import { isSlotsEnabled, isReflectEnabled } from "../functions/slots.js";
import { renderViewerDocument } from "../viewer/document.js";
import { getBoundViewerPort, getViewerSkipped } from "../viewer/server.js";
import { MAX_FILES_UPPER_BOUND } from "../functions/replay.js";
import { allSources, graphInputError } from "../state/graph-provenance.js";
import { archiveGraphKey, meshGraphDelta, projectScoped, requiresGraphSyncV2 } from "../state/graph-project.js";
import { isRebindSessionId } from "../replay/profile.js";
import { capAgentId, safeAgentId, safeSessionId, sanitizeUtf16Deep, toWellFormedUtf16 } from "../utils/utf16.js";
import { describeGraphNode } from "../functions/graph-node.js";
import type { IndexedGraphQuery } from "../functions/graph-index-query.js";
import { GRAPH_BATCH_MAX_OBSERVATIONS } from "../functions/graph-extraction.js";
import { COMPACT_SCOPES, GRAPH_BUILD_BUDGET_MS, type GraphBuildResult, type GraphCompactScope } from "../functions/graph.js";
import { getGraphCompactBootStatus } from "../functions/graph-compact-boot.js";
import { scopesNearSaveLimit } from "../state/scope-size.js";
import { getGraphIndexMigrationStatus } from "../state/graph-index-migration.js";
import { GraphIndexError } from "../state/graph-retrieval-index.js";
import { registerGraphIndexApi } from "./graph-index-api.js";
import { normalizeRememberFields, rememberFieldsError } from "../mcp/remember-arguments.js";
import { LESSON_SOURCE_IDS_MAX, normalizeLessonSourceIds } from "../functions/lessons.js";
import { logger } from "../logger.js";
import { getLiveEventsStats } from "../viewer/live-events.js";
import { isValidEventId, legacyTurnSlot } from "../capture/event-id.js";
import { getCaptureController, isSpoolTimestamp, type CaptureResult } from "../functions/capture.js";
import { withoutObservationSource } from "../functions/observation-source.js";
import { clearSessionFinalize, scheduleSessionFinalize } from "../functions/session-finalize.js";
import { SESSION_OWNER_ERROR, captureSessionFingerprint, sessionOwnerConflict } from "../functions/session-owner.js";
import { givenTitle, sessionTitle, summaryTitle } from "../functions/session-title.js";
import { getSummaryTriggerTimeoutMs, requestSummaryRefresh } from "../functions/summary-state.js";
import { maintenanceCommand } from "../maintenance/command.js";
import { registerCompressionApi } from "./compression.js";
import {
  claudeConfigDir,
  getFinalizeIdleMs,
  isGraphAutoExtractEnabled,
  isGraphExtractionEnabled,
  isConsolidationEnabled,
  getConsolidationIntervalMs,
  getConsolidationCooldownMs,
  getConsolidationDecayDays,
  isAutoCompressEnabled,
  isContextInjectionEnabled,
  describeLlmRoute,
  detectLlmProviderKind,
  llmOptInHint,
  embeddingOptInHint,
  getAgentId,
  getEnvVar,
  isAgentScopeIsolated,
  loadConfig,
} from "../config.js";

type Response = {
  status_code: number;
  headers?: Record<string, string>;
  body: unknown;
};

function contextAgentFilter(agentId: string | undefined, scope: unknown): string | undefined {
  // Clients can tag writes without narrowing shared recall. An explicit identity
  // still scopes isolated reads even on a daemon without its own AGENT_ID.
  if (scope === "default" && getEnvVar("AGENTMEMORY_AGENT_SCOPE") !== "isolated") return undefined;
  return agentId;
}

function parseOptionalInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : parseInt(String(raw), 10);
  return Number.isFinite(n) ? n : undefined;
}

let restOriginPorts: () => Array<number | null | undefined> = () => [];

export function setRestOriginPorts(resolve: () => Array<number | null | undefined>): void {
  restOriginPorts = resolve;
}

export function checkRestRequest(
  method: string | undefined,
  headers: Record<string, string | string[] | undefined> | undefined,
): Response | null {
  return checkRequestGuard({
    method,
    headers,
    allowedOrigins: configuredAllowedOrigins(restOriginPorts()),
  });
}

export function checkAuth(
  req: HttpRequest,
  secret: string | undefined,
): Response | null {
  const rejected = checkRestRequest(req.method, req.headers);
  if (rejected) return rejected;
  if (!secret) return null;
  const auth = req.headers?.["authorization"] || req.headers?.["Authorization"];
  if (
    typeof auth !== "string" ||
    !timingSafeCompare(auth, `Bearer ${secret}`)
  ) {
    return { status_code: 401, body: { error: "unauthorized" } };
  }
  return null;
}

function requireConfiguredSecret(
  secret: string | undefined,
  feature: string,
): Response | null {
  if (secret) return null;
  return {
    status_code: 503,
    body: { error: `${feature} requires AGENTMEMORY_SECRET` },
  };
}

function flagDisabledResponse(opts: {
  error: string;
  flag: string;
  enableHow: string;
  docsHref: string;
}): Response {
  return {
    status_code: 503,
    body: opts,
  };
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function graphFailureResponse(err: unknown): Response {
  const message = errorText(err);
  if (/invalid (?:or expired )?(?:graph (?:source |posting )?|owner )cursor/i.test(message)) {
    return { status_code: 400, body: { error: "Invalid graph source cursor" } };
  }
  if (/mem::graph-(?:query|stats)\W+not found|function_not_found\W+mem::graph-(?:query|stats)/i.test(message)) {
    return graphDisabledResponse();
  }
  return { status_code: 500, body: { error: message } };
}

// The engine names the reason in `code`. Anything else, such as a timeout, means that
// the function is there.
function isNotRegistered(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === undefined || code === "function_not_found";
}

function graphDisabledResponse(): Response {
  return flagDisabledResponse({
    error: "Knowledge graph not enabled",
    flag: "GRAPH_EXTRACTION_ENABLED",
    enableHow: "Set GRAPH_EXTRACTION_ENABLED=true and restart. Requires an LLM provider key.",
    docsHref: "https://github.com/rohitg00/agentmemory#knowledge-graph",
  });
}

function consolidationDisabledResponse(): Response {
  return flagDisabledResponse({
    error: "Consolidation pipeline not enabled",
    flag: "CONSOLIDATION_ENABLED",
    enableHow: "Set CONSOLIDATION_ENABLED=true and restart. Requires an LLM provider key.",
    docsHref: "https://github.com/rohitg00/agentmemory#consolidation",
  });
}

export function slotsDisabledResponse(): Response {
  return flagDisabledResponse({
    error: "Memory slots not enabled",
    flag: "AGENTMEMORY_SLOTS",
    enableHow: "Set AGENTMEMORY_SLOTS=true (in ~/.agentmemory/.env or the shell) and restart.",
    docsHref: "https://github.com/rohitg00/agentmemory#memory-slots",
  });
}

function reflectDisabledResponse(): Response {
  return flagDisabledResponse({
    error: "Slot reflection not enabled",
    flag: "AGENTMEMORY_REFLECT",
    enableHow: "Set AGENTMEMORY_REFLECT=true (in ~/.agentmemory/.env or the shell) and restart. Requires AGENTMEMORY_SLOTS=true.",
    docsHref: "https://github.com/rohitg00/agentmemory#memory-slots",
  });
}

export function captureStatusCode(result: CaptureResult): number {
  if (result.status === "duplicate") return 200;
  if (result.status === "accepted") return result.state === "completed" ? 201 : 202;
  if (result.error === "turn_text_too_large") return 413;
  return result.retryable ? 503 : 422;
}

export function captureResponseBody(
  result: CaptureResult,
  durability?: { bootId: string; durableAfterMs: number } | null,
): Record<string, unknown> {
  if (result.status === "rejected") return { ...result, success: false };
  if (!durability || (result.status === "duplicate" && result.deleted)) return { ...result };
  return { ...result, bootId: durability.bootId, acceptedAt: new Date().toISOString(), durableAfterMs: durability.durableAfterMs };
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseOptionalFiniteNumber(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseOptionalPositiveInt(value: unknown): number | undefined | null {
  const parsed = parseOptionalFiniteNumber(value);
  if (parsed === undefined || parsed === null) return parsed;
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return parsed;
}

export function buildConfigFlags() {
  return [
    {
      key: "AGENTMEMORY_GRAPH_AUTO_EXTRACT",
      label: "Automatic graph extraction",
      enabled: isGraphAutoExtractEnabled(),
      default: true,
      affects: ["Graph"],
      needsLlm: false,
      description: "Update the graph at session end. Manual extraction and graph builds remain available when off.",
      enableHow: "Set AGENTMEMORY_GRAPH_AUTO_EXTRACT=true and restart.",
      docsHref: "https://github.com/rohitg00/agentmemory#knowledge-graph",
    },
    {
      key: "GRAPH_EXTRACTION_ENABLED",
      label: "Model-based graph extraction",
      enabled: isGraphExtractionEnabled(),
      default: false,
      affects: ["Graph", "Dashboard"],
      needsLlm: true,
      description: "Extracts entities and relations from observations into a knowledge graph.",
      enableHow: "Set GRAPH_EXTRACTION_ENABLED=true and provide an LLM key, then restart.",
      docsHref: "https://github.com/rohitg00/agentmemory#knowledge-graph",
    },
    {
      key: "CONSOLIDATION_ENABLED",
      label: "Memory consolidation",
      enabled: isConsolidationEnabled(),
      default: false,
      affects: ["Dashboard", "Memories", "Crystals"],
      needsLlm: true,
      description: "Periodically summarizes sessions into semantic facts + procedures.",
      enableHow: "Set CONSOLIDATION_ENABLED=true and provide an LLM key, then restart.",
      docsHref: "https://github.com/rohitg00/agentmemory#consolidation",
    },
    {
      key: "AGENTMEMORY_AUTO_COMPRESS",
      label: "LLM-powered observation compression",
      enabled: isAutoCompressEnabled(),
      default: false,
      affects: ["Memories", "Timeline"],
      needsLlm: true,
      description: "Every observation is compressed by the LLM for richer summaries (costs tokens). OFF uses zero-LLM synthetic compression.",
      enableHow: "Set AGENTMEMORY_AUTO_COMPRESS=true and provide an LLM key.",
      docsHref: "https://github.com/rohitg00/agentmemory#environment-variables",
    },
    {
      key: "AGENTMEMORY_INJECT_CONTEXT",
      label: "In-conversation context injection",
      enabled: isContextInjectionEnabled(),
      default: false,
      affects: ["Hooks"],
      needsLlm: false,
      description: "Hooks write recalled context into Claude Code's conversation. OFF captures in the background without injecting.",
      enableHow: "Set AGENTMEMORY_INJECT_CONTEXT=true and restart.",
      docsHref: "https://github.com/rohitg00/agentmemory#environment-variables",
    },
  ];
}

function sessionSortKey(s: Session): string {
  return s.startedAt || "";
}

const SUMMARY_GET_MAX = 100;

async function summariesBySession(kv: StateKV): Promise<Map<string, SessionSummary>> {
  const summaries = await kv.list<SessionSummary>(KV.summaries);
  return new Map(summaries.filter((summary) => summary?.sessionId).map((summary) => [summary.sessionId, summary]));
}

function observationSortKey(o: CompressedObservation): string {
  return o.timestamp || "";
}

function memorySortKey(m: { updatedAt?: string; createdAt?: string }): string {
  return m.updatedAt || m.createdAt || "";
}

type FacetCount = { value: string; count: number };

function memoryFacets(
  memories: Array<{ isLatest?: boolean; project?: string; agentId?: string; type?: string }>,
): { projects: FacetCount[]; agents: FacetCount[]; types: FacetCount[] } {
  const tally = (pick: (m: (typeof memories)[number]) => string | undefined) => {
    const counts = new Map<string, number>();
    for (const m of memories) {
      if (m.isLatest === false) continue;
      const value = pick(m);
      if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  };
  return {
    projects: tally((m) => m.project),
    agents: tally((m) => m.agentId),
    types: tally((m) => m.type),
  };
}

function sessionFacets(
  sessions: Array<{ project?: string; agentId?: string; status?: string }>,
): { projects: FacetCount[]; agents: FacetCount[]; statuses: FacetCount[] } {
  const tally = (pick: (s: (typeof sessions)[number]) => string | undefined) => {
    const counts = new Map<string, number>();
    for (const s of sessions) {
      const value = pick(s);
      if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  };
  return {
    projects: tally((s) => s.project),
    agents: tally((s) => s.agentId),
    statuses: tally((s) => s.status),
  };
}

const STATUS_CHECK_TIMEOUT_MS = 5000;

async function valueWithin<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work.catch(() => null), expiry]);
  } finally {
    clearTimeout(timer);
  }
}

async function probeStateStore(kv: StateKV): Promise<{ ok: boolean; latencyMs?: number }> {
  const started = performance.now();
  const answered = await valueWithin(
    kv.get(KV.health, "_probe").then(() => true),
    STATUS_CHECK_TIMEOUT_MS,
  );
  if (!answered) return { ok: false };
  return { ok: true, latencyMs: Math.round((performance.now() - started) * 100) / 100 };
}

type UnindexedScan = Awaited<ReturnType<typeof findUnindexedObservations>>;
type UnindexedScanEntry = { epoch: number; run: () => Promise<UnindexedScan>; last: { at: number; value: UnindexedScan } | null };
const unindexedScans = new WeakMap<StateKV, UnindexedScanEntry>();

function unindexedScanFor(kv: StateKV) {
  let entry = unindexedScans.get(kv);
  if (!entry || entry.epoch !== getKeywordRebuildEpoch()) {
    const created: UnindexedScanEntry = {
      epoch: getKeywordRebuildEpoch(),
      run: singleFlight(async () => {
        const value = await findUnindexedObservations(kv);
        created.last = { at: Date.now(), value };
        return value;
      }, UNINDEXED_SCAN_REUSE_MS),
      last: null,
    };
    unindexedScans.set(kv, created);
    entry = created;
  }
  return entry;
}

export interface StatusReporterDeps {
  metricsStore?: MetricsStore;
  provider?: ResilientProvider | { circuitState?: unknown };
}

export function createStatusReporter(sdk: IIIClient, kv: StateKV, deps: StatusReporterDeps) {
  return async function statusReport(options: { health?: HealthSnapshot | null; scanMaxAgeMs?: number } = {}): Promise<StatusReport> {
    const idx = getSearchIndex();
    const keywordRebuildRunning = isKeywordRebuildInProgress();
    const keywordRetry = getKeywordRetryStatus();
    const scan = unindexedScanFor(kv);
    const cached = scan.last && options.scanMaxAgeMs !== undefined && Date.now() - scan.last.at < options.scanMaxAgeMs
      ? scan.last.value
      : null;
    const [health, functionMetrics, graph, unindexed, auditMigrationState, stateStore, capture, graphIndex, largeScopes] = await Promise.all([
      options.health !== undefined ? Promise.resolve(options.health) : valueWithin(getLatestHealth(kv), STATUS_CHECK_TIMEOUT_MS),
      deps.metricsStore ? valueWithin(deps.metricsStore.getAll(), STATUS_CHECK_TIMEOUT_MS) : Promise.resolve([]),
      valueWithin(
        sdk.trigger({ function_id: "mem::graph-stats", payload: {} }) as Promise<GraphStatsInput>,
        STATUS_CHECK_TIMEOUT_MS,
      ),
      keywordRebuildRunning ? Promise.resolve(null) : cached ? Promise.resolve(cached) : valueWithin(scan.run(), STATUS_CHECK_TIMEOUT_MS),
      valueWithin(
        kv.get<AuditMigrationState>(KV.auditMonths, AUDIT_MIGRATION_STATE_KEY),
        STATUS_CHECK_TIMEOUT_MS,
      ),
      probeStateStore(kv),
      valueWithin(getCaptureController()?.status() ?? Promise.resolve(null), STATUS_CHECK_TIMEOUT_MS),
      valueWithin(getGraphIndexMigrationStatus(kv), STATUS_CHECK_TIMEOUT_MS),
      valueWithin(scopesNearSaveLimit(kv), STATUS_CHECK_TIMEOUT_MS),
    ]);
    const observationsIndexed = [...idx.observationCountsBySession().values()].reduce((a, n) => a + n, 0);
    const documentKinds = idx.documentKindCounts();
    const circuit =
      deps.provider && "circuitState" in deps.provider
        ? (deps.provider.circuitState as { state?: string; failures?: number } | null)
        : null;
    const config = loadConfig();
    return evaluateStatus({
      now: new Date(),
      version: VERSION,
      enginePinnedVersion: III_PINNED_VERSION,
      uptimeSeconds: Math.round(process.uptime()),
      stateBackend: kv.backend === "redis" ? "redis" : "file",
      ports: {
        rest: config.restPort ?? null,
        viewer: getViewerSkipped() ? null : (getBoundViewerPort() ?? null),
      },
      health: health
        ? {
            status: health.status,
            alerts: health.alerts,
            notes: health.notes,
            connectionState: health.connectionState,
            memory: health.memory,
            eventLoopLagMs: health.eventLoopLagMs,
            cpuPercent: health.cpu?.percent,
          }
        : null,
      circuitBreaker: circuit,
      llmRoute: describeLlmRoute(config.provider),
      functionMetrics: functionMetrics ?? [],
      provider: detectLlmProviderKind(),
      providerHint: llmOptInHint(),
      embeddingProvider: describeEmbeddingProvider(),
      embeddingHint: embeddingOptInHint(),
      flags: buildConfigFlags(),
      index: {
        bm25Documents: idx.size,
        vectorDocuments: getVectorIndex()?.size ?? null,
        observationsIndexed,
        memoriesIndexed: documentKinds.memories,
        lessonsIndexed: documentKinds.lessons,
        missingObservations: unindexed ? unindexed.missing.length : null,
        sessions: unindexed ? unindexed.sessions : null,
        bm25Incomplete: isBm25RebuildIncomplete(),
        bm25FailedSessions: keywordRetry.failedSessions,
        bm25NextRetryAt: keywordRetry.nextRetryAt,
        keywordRebuildRunning,
        pendingVectorBackfill: getPendingVectorBackfillCount(),
        vectorBackfillState: getVectorBackfillState(),
        vectorBackfillReason: getVectorBackfillReason(),
      },
      graph,
      graphIndex,
      graphCompaction: getGraphCompactBootStatus(),
      graphAutoExtractEnabled: isGraphAutoExtractEnabled(),
      graphExtractionEnabled: isGraphExtractionEnabled(),
      auditLegacy: auditMigrationState
        ? { status: auditMigrationState.status, sizeBytes: auditMigrationState.legacySizeBytes }
        : null,
      indexPersistence: getIndexPersistenceStatus(),
      stateStore,
      largeScopes: largeScopes ?? null,
      vectorsOffReason: getVectorsOffReason(),
      capture: capture ?? null,
      observeDedup: { skippedSinceStart: getDedupSkippedCount(), windowSeconds: Math.round(DEDUP_WINDOW_MS / 1000) },
    });
  };
}

async function countConsolidationSummaries(kv: StateKV): Promise<number> {
  return typeof kv.count === "function" ? kv.count(KV.summaries) : (await kv.list(KV.summaries)).length;
}

export function createConsolidationStatusReader(kv: StateKV) {
  const counts = singleFlight(async () => {
    const [summaries, memories, semantic, procedural, relations] = await Promise.all([
      countConsolidationSummaries(kv).catch(() => 0),
      collectAll<import("../types.js").Memory>(kv, KV.memories).catch(() => []),
      collectAll(kv, KV.semantic).catch(() => []),
      collectAll(kv, KV.procedural).catch(() => []),
      collectAll(kv, KV.relations).catch(() => []),
    ]);
    return {
      summaries,
      recurringPatterns: memories.filter(
        (m) =>
          m.isLatest &&
          m.type === "pattern" &&
          patternFrequency(m) >= PROCEDURAL_MIN_SESSIONS_PER_PATTERN,
      ).length,
      semanticFacts: semantic.length,
      procedures: procedural.length,
      relations: relations.length,
    };
  }, CONSOLIDATION_COUNTS_REUSE_MS);
  return async function consolidationStatus(known: { lastRun?: ConsolidationRunRecord | null } = {}): Promise<ConsolidationStatus> {
    const [current, lastRun] = await Promise.all([
      counts(),
      known.lastRun !== undefined
        ? Promise.resolve(known.lastRun)
        : kv.get<ConsolidationRunRecord>(KV.config, CONSOLIDATION_LAST_RUN_KEY).catch(() => null),
    ]);
    return describeConsolidation({
      now: new Date(),
      enabled: isConsolidationEnabled(),
      llmConfigured: detectLlmProviderKind() === "llm",
      ...current,
      lastRun: lastRun ?? null,
      schedule: {
        intervalMs: getConsolidationIntervalMs(),
        cooldownMs: getConsolidationCooldownMs(),
        decayDays: getConsolidationDecayDays(),
      },
    });
  };
}

function statusViewerUrl(req: HttpRequest, viewerPort: number | null): string {
  const hostHeader = req.headers?.["host"] ?? req.headers?.["Host"];
  const host = typeof hostHeader === "string" ? hostHeader.replace(/:\d+$/, "") : "";
  if (viewerPort && host && /^[A-Za-z0-9.\-[\]:]+$/.test(host)) return `http://${host}:${viewerPort}/#health`;
  return "/agentmemory/viewer#health";
}

const RECORD_PAGE_BYTES = SAFE_PAYLOAD_BYTES - 1024 * 1024;

async function listRecordPage<T extends { id: string }>(
  kv: StateKV,
  scope: string,
  params: HttpRequest["query_params"],
): Promise<{ items: T[]; nextCursor?: string }> {
  const query = parseListQuery(params);
  const limit = query.limit ?? LIST_PAGE_MAX;
  let items: T[];
  let more: boolean;
  let storageCursor: string | undefined;
  if (typeof kv.listPage === "function") {
    const page = await kv.listPage<T>(scope, { limit, cursor: query.cursor });
    items = page.items;
    more = page.nextCursor !== undefined;
    storageCursor = page.nextCursor;
  } else {
    const sorted = sortByKeyDesc(await collectAll<T>(kv, scope), (item) => item.id, (item) => item.id);
    const page = pageAfterCursor(sorted, (item) => item.id, (item) => item.id, query.cursor, limit);
    items = page.page;
    more = page.nextCursor !== null;
  }
  let bytes = 0;
  let kept = 0;
  while (kept < items.length) {
    const size = payloadByteLength(items[kept]) + 1;
    if (kept > 0 && bytes + size > RECORD_PAGE_BYTES) break;
    bytes += size;
    kept++;
  }
  if (kept < items.length) {
    items = items.slice(0, kept);
    more = true;
    storageCursor = undefined;
  }
  const last = items[items.length - 1];
  const nextCursor = storageCursor ?? (more && last ? encodeCursor({ key: last.id, id: last.id }) : undefined);
  return { items, ...(nextCursor ? { nextCursor } : {}) };
}

export async function handleWorkspace(sdk: IIIClient, req: HttpRequest): Promise<Response> {
  const payload = workspaceRequest(req.headers?.authorization ?? req.headers?.Authorization, req.body);
  if (payload === undefined) return { status_code: 401, body: { error: "Workspace token required" } };
  if (payload === null) return { status_code: 400, body: { error: "Invalid workspace request" } };
  if (payloadByteLength(payload) > 1024 * 1024) {
    return { status_code: 413, body: { error: "Workspace write exceeds 1 MiB" } };
  }
  try {
    return await sdk.trigger({ function_id: "mem::workspace", payload });
  } catch {
    return { status_code: 503, body: { error: "Workspace unavailable" } };
  }
}

export function registerApiTriggers(
  sdk: IIIClient,
  kv: StateKV,
  secret?: string,
  metricsStore?: MetricsStore,
  provider?: ResilientProvider | { circuitState?: unknown },
): void {
  registerGraphIndexApi(sdk, secret, checkAuth);
  sdk.registerTrigger({ type: "http", function_id: "api::graph-index-status", config: { api_path: "/agentmemory/graph/index", http_method: "GET" } });
  sdk.registerTrigger({ type: "http", function_id: "api::graph-index-incomplete", config: { api_path: "/agentmemory/graph/index/incomplete", http_method: "GET" } });
  sdk.registerTrigger({ type: "http", function_id: "api::graph-index-migrate", config: { api_path: "/agentmemory/graph/index/migrate", http_method: "POST" } });
  sdk.registerTrigger({ type: "http", function_id: "api::graph-index-resume", config: { api_path: "/agentmemory/graph/index/resume", http_method: "POST" } });
  sdk.registerFunction(
    "middleware::api-auth",
    async (input: {
      request?: { method?: string; headers?: Record<string, string | undefined> };
    }) => {
      const headers = input?.request?.headers || {};
      const rejected = checkRestRequest(input?.request?.method, headers);
      if (rejected) return { action: "respond", response: rejected };
      if (!secret) return { action: "continue" };
      const auth = headers["authorization"] || headers["Authorization"];
      if (
        typeof auth !== "string" ||
        !timingSafeCompare(auth, `Bearer ${secret}`)
      ) {
        return {
          action: "respond",
          response: { status_code: 401, body: { error: "unauthorized" } },
        };
      }
      return { action: "continue" };
    },
  );

  // Config is boot-static, so read it once rather than rebuilding the merged env per request.
  const bootConfig = loadConfig();
  setRestOriginPorts(() => [bootConfig.restPort, bootConfig.viewerPort, getBoundViewerPort()]);
  const instanceInfo = () => ({
    service: "agentmemory",
    viewerPort: getBoundViewerPort(),
    viewerSkipped: getViewerSkipped(),
  });

  sdk.registerFunction("api::workspace", async (req: HttpRequest): Promise<Response> => {
    const rejected = checkAuth(req, undefined) ?? requireConfiguredSecret(secret, "Workspace access");
    if (rejected) return rejected;
    return handleWorkspace(sdk, req);
  });
  sdk.registerTrigger({
    type: "http", function_id: "api::workspace",
    config: { api_path: "/agentmemory/workspace", http_method: "POST" },
  });

  sdk.registerFunction("api::liveness",
    async (): Promise<Response> => ({
      status_code: 200,
      body: { status: "ok", ...instanceInfo() },
    }),
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::liveness",
    config: { api_path: "/agentmemory/livez", http_method: "GET" },
  });

  sdk.registerFunction("api::config-flags",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const providerKind = detectLlmProviderKind();
      const embeddingProvider = describeEmbeddingProvider();
      const flags = buildConfigFlags();
      return {
        status_code: 200,
        body: {
          version: VERSION,
          provider: providerKind,
          providerHint: llmOptInHint(),
          embeddingProvider,
          embeddingHint: embeddingOptInHint(),
          supportsImportEmbeddingCheck: true,
          isolatedImportAgentId: isAgentScopeIsolated() ? getAgentId() : null,
          flags,
        },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::config-flags",
    config: {
      api_path: "/agentmemory/config/flags",
      http_method: "GET",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::health", 
    async (): Promise<Response> => {
      const health = await getLatestHealth(kv);
      const functionMetrics = metricsStore ? await metricsStore.getAll() : [];
      const circuitBreaker =
        provider && "circuitState" in provider ? provider.circuitState : null;

      const status = health?.status || "healthy";
      const statusCode = status === "critical" ? 503 : 200;

      return {
        status_code: statusCode,
        body: {
          status,
          version: VERSION,
          health: health || null,
          functionMetrics,
          circuitBreaker,
          ...instanceInfo(),
        },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::health",
    config: {
      api_path: "/agentmemory/health",
      http_method: "GET",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::metrics-reset",
    async (req: HttpRequest<{ functionId?: unknown }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const raw = req.body?.functionId;
      const functionId = raw === undefined ? undefined : asNonEmptyString(raw);
      if (functionId === null || (functionId && functionId.length > 256)) {
        return { status_code: 400, body: { error: "functionId must be a non-empty string" } };
      }
      if (!metricsStore) return { status_code: 503, body: { error: "metrics unavailable" } };
      let outcome: { reset: string[]; failed: string[] };
      try {
        outcome = await metricsStore.reset(functionId);
      } catch {
        return { status_code: 503, body: { error: "metrics could not be listed; nothing was reset" } };
      }
      const { reset, failed } = outcome;
      if (reset.length > 0 || failed.length > 0) {
        await recordAudit(kv, "metrics_reset", "api::metrics-reset", reset, { scope: functionId ? "function" : "all", failed });
      }
      if (failed.length > 0) {
        return { status_code: 503, body: { success: false, error: "some metrics could not be reset", reset, failed } };
      }
      return { status_code: 200, body: { success: true, reset } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::metrics-reset",
    config: {
      api_path: "/agentmemory/metrics/reset",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  const statusReport = createStatusReporter(sdk, kv, { metricsStore, provider });

  sdk.registerFunction("api::status",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const report = await statusReport();
      const accept = req.headers?.["accept"] ?? req.headers?.["Accept"];
      const format = req.query_params?.["format"];
      if (prefersHtml(typeof accept === "string" ? accept : undefined, typeof format === "string" ? format : undefined)) {
        const nonce = randomBytes(16).toString("base64");
        return {
          status_code: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
            "Cache-Control": "no-store",
          },
          body: renderStatusHtml(report, nonce, { viewerUrl: statusViewerUrl(req, report.service.ports.viewer) }),
        };
      }
      if (secret && process.env.AGENTMEMORY_VECTOR_BACKEND === "cuda") {
        const vectors = getVectorIndex();
        Object.assign(report.index, { vectorBackend: vectors?.backend ?? null, cudaScoredRows: vectors?.cudaScoredRows ?? 0 });
      }
      return { status_code: 200, headers: { "Cache-Control": "no-store" }, body: { ...report, liveEvents: getLiveEventsStats() } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::status",
    config: { api_path: "/agentmemory/status", http_method: "GET" },
  });

  sdk.registerFunction("api::observe",
    async (req: HttpRequest<Partial<HookPayload> & { spooledAt?: string; legacySessionJson?: unknown }>): Promise<Response> => {
      const body = req.body ?? {};
      const hookType = asNonEmptyString(body.hookType);
      const rawSessionId = asNonEmptyString(body.sessionId);
      const project = asNonEmptyString(body.project);
      const cwd = asNonEmptyString(body.cwd);
      const timestamp = asNonEmptyString(body.timestamp);
      const rawAgentId = asNonEmptyString(body.agentId);
      const agentId = rawAgentId ? capAgentId(rawAgentId) : undefined;
      if (!hookType || !rawSessionId || !project || !cwd || !timestamp) {
        return {
          status_code: 400,
          body: {
            status: "rejected",
            error:
              "hookType, sessionId, project, cwd, and timestamp are required strings",
          },
        };
      }
      const sessionId = safeSessionId(rawSessionId);
      const eventId = body.eventId;
      if (eventId !== undefined && !isValidEventId(eventId)) {
        return {
          status_code: 400,
          body: {
            status: "rejected",
            error: "eventId must be 8 to 128 characters of letters, digits, '_', '.', ':' or '-'",
          },
        };
      }
      // Preserve the original address for the worker's v1 lookup. Only
      // a turn-wide ID may be rewritten when RPC repairs the strings.
      const slot = legacyTurnSlot(eventId, body);
      const legacy = !!slot && eventId === slot;
      const contentPrompt = !!slot && !legacy && hookType === "prompt_submit";
      const original = slot ? body.sessionId! : rawSessionId;
      // Only a canonical v2 prompt can supply its alternate spelling.
      // Never let a client overwrite the pre-repair address below.
      if (body.legacySessionJson !== undefined &&
          (!contentPrompt || body.sessionId !== sessionId ||
            typeof body.legacySessionJson !== "string")) {
        return { status_code: 422, body: { status: "rejected", error: "Invalid legacy session", retryable: false } };
      }
      if (body.spooledAt !== undefined && !isSpoolTimestamp(body.spooledAt)) {
        return {
          status_code: 422,
          body: { status: "rejected", error: "Invalid spool timestamp", retryable: false },
        };
      }
      const payload = sanitizeUtf16Deep({
        hookType: hookType as HookPayload["hookType"],
        sessionId: slot && !contentPrompt ? safeSessionId(original) : sessionId,
        project: slot ? body.project! : project,
        cwd,
        timestamp,
        data: body.data,
        ...(agentId ? { agentId } : {}),
      } satisfies HookPayload);
      const result = await sdk.trigger<unknown, CaptureResult>({
        function_id: "mem::capture",
        payload: {
          payload,
          eventId: legacy ? legacyTurnSlot(eventId, payload, true) ?? eventId : eventId,
          // Preserve the original spelling for content IDs and when the
          // hash of an ill-formed ID would hide surrounding whitespace.
          legacySessionJson: original !== rawSessionId && (contentPrompt || rawSessionId !== sessionId)
            ? JSON.stringify(original) : body.legacySessionJson,
          ...(body.spooledAt !== undefined ? { spooledAt: body.spooledAt } : {}),
        },
      });
      return {
        status_code: captureStatusCode(result),
        body: captureResponseBody(result, getCaptureController()?.durability() ?? null),
      };
    },
  );

  sdk.registerFunction("api::capture",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const status = req.query_params?.["status"];
      const limit = Number(req.query_params?.["limit"]) || 50;
      const [summary, list] = await Promise.all([
        getCaptureController()?.status() ?? Promise.resolve(null),
        sdk.trigger({
          function_id: "mem::capture-list",
          payload: {
            ...(status === "pending" || status === "retrying" || status === "dead" ? { status } : {}),
            limit,
          },
        }),
      ]);
      return { status_code: 200, headers: { "Cache-Control": "no-store" }, body: { capture: summary, ...(list as object) } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::capture",
    config: { api_path: "/agentmemory/capture", http_method: "GET" },
  });

  sdk.registerFunction("api::capture-retry",
    async (req: HttpRequest<{ eventId?: string; all?: boolean }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as { eventId?: unknown; all?: unknown };
      const eventId = asNonEmptyString(body.eventId);
      if (!eventId && body.all !== true) {
        return { status_code: 400, body: { error: "pass an eventId, or all: true to retry every dead or waiting capture" } };
      }
      const result = await sdk.trigger({
        function_id: "mem::capture-retry",
        payload: eventId ? { eventId } : { all: true },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::capture-retry",
    config: { api_path: "/agentmemory/capture/retry", http_method: "POST" },
  });

  sdk.registerFunction("api::capture-drain",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::capture-drain", payload: {} });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::capture-drain",
    config: { api_path: "/agentmemory/capture/drain", http_method: "POST" },
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::observe",
    config: {
      api_path: "/agentmemory/observe",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  // A pre-follow-up daemon has no such route and cannot consume the
  // request under the older turn-wide key.
  sdk.registerTrigger({
    type: "http",
    function_id: "api::observe",
    config: {
      api_path: "/agentmemory/codex/observe",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::context",
    async (
      req: HttpRequest<{
        sessionId: string;
        project: string;
        budget?: number;
        agentId?: string;
        contextScope?: "default";
      }>,
    ): Promise<Response> => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const rawSessionId = asNonEmptyString(body.sessionId);
      const rawProject = asNonEmptyString(body.project);
      if (!rawSessionId || !rawProject) {
        return {
          status_code: 400,
          body: { error: "sessionId and project are required strings" },
        };
      }
      const sessionId = safeSessionId(rawSessionId);
      const project = toWellFormedUtf16(rawProject);
      const budget = parseOptionalPositiveInt(body.budget);
      if (budget === null) {
        return {
          status_code: 400,
          body: { error: "budget must be a positive integer" },
        };
      }
      // Propagate agentId so mem::context applies the same cross-agent
      // isolation filter as mem::search. Honors body.agentId, ?agentId=,
      // or the worker's AGENT_ID fallback under AGENTMEMORY_AGENT_SCOPE=isolated.
      const queryAgentId =
        typeof (req as { query_params?: Record<string, string> })
          .query_params?.["agentId"] === "string"
          ? (req as { query_params: Record<string, string> })
              .query_params["agentId"]
          : undefined;
      const bodyAgentId =
        typeof body.agentId === "string" && body.agentId.trim().length > 0
          ? (body.agentId as string).trim()
          : undefined;
      const payload: {
        sessionId: string;
        project: string;
        budget?: number;
        agentId?: string;
      } = {
        sessionId,
        project,
      };
      if (budget !== undefined) payload.budget = budget;
      const agentId = contextAgentFilter(bodyAgentId, body.contextScope) ?? queryAgentId;
      if (agentId !== undefined) payload.agentId = agentId;
      const result = await sdk.trigger({ function_id: "mem::context", payload });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::context",
    config: {
      api_path: "/agentmemory/context",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::search",
    async (
      req: HttpRequest<{
        query: string;
        limit?: number;
        project?: string;
        cwd?: string;
        format?: string;
        token_budget?: number;
        targetLayer?: SearchLayer;
        agentId?: string;
        excludeObservationIds?: string[];
        createdBefore?: string;
      }>,
    ): Promise<Response> => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.targetLayer !== undefined && !isSearchLayer(body.targetLayer)) {
        return { status_code: 400, body: { error: "targetLayer must be one of: all, memory, observation" } };
      }
      const queryAgentId =
        typeof (req as { query_params?: Record<string, string> })
          .query_params?.["agentId"] === "string"
          ? (req as { query_params: Record<string, string> })
              .query_params["agentId"]
          : undefined;
      if (typeof body.query !== "string" || !body.query.trim()) {
        return { status_code: 400, body: { error: "query is required and must be a non-empty string" } };
      }
      if (
        body.limit !== undefined &&
        (!Number.isInteger(body.limit) || (body.limit as number) < 1)
      ) {
        return { status_code: 400, body: { error: "limit must be a positive integer" } };
      }
      for (const field of ["project", "cwd", "agentId"] as const) {
        if (body[field] !== undefined && typeof body[field] !== "string") {
          return { status_code: 400, body: { error: `${field} must be a string` } };
        }
      }
      if (
        body.format !== undefined &&
        (typeof body.format !== "string" ||
          !["full", "compact", "narrative", "evidence"].includes(body.format.trim().toLowerCase()))
      ) {
        return {
          status_code: 400,
          body: { error: "format must be one of: full, compact, narrative, evidence" },
        };
      }
      if (
        body.token_budget !== undefined &&
        (!Number.isInteger(body.token_budget) || (body.token_budget as number) < 1)
      ) {
        return {
          status_code: 400,
          body: { error: "token_budget must be a positive integer" },
        };
      }
      if (typeof body.format === "string" && body.format.trim().toLowerCase() === "evidence" &&
          invalidEvidenceBudget(body.token_budget as number | undefined)) {
        return { status_code: 400, body: { error: EVIDENCE_BUDGET_ERROR } };
      }
      if (body.excludeObservationIds !== undefined && !Array.isArray(body.excludeObservationIds)) {
        return { status_code: 400, body: { error: "excludeObservationIds must be an array of non-empty strings" } };
      }
      const parsedExclude = parseExcludeObservationIds(body.excludeObservationIds);
      if ("error" in parsedExclude) {
        return { status_code: 400, body: { error: parsedExclude.error } };
      }
      if (body.createdBefore !== undefined && typeof body.createdBefore !== "string") {
        return { status_code: 400, body: { error: "createdBefore must be an ISO 8601 timestamp" } };
      }
      const parsedCutoff = parseCreatedBefore(body.createdBefore);
      if ("error" in parsedCutoff) {
        return { status_code: 400, body: { error: parsedCutoff.error } };
      }
      const bodyAgentId =
        typeof body.agentId === "string" && body.agentId.trim().length > 0
          ? (body.agentId as string).trim()
          : undefined;
      const payload = {
        query: body.query.trim(),
        limit: body.limit as number | undefined,
        project: body.project as string | undefined,
        cwd: body.cwd as string | undefined,
        format:
          typeof body.format === "string"
            ? body.format.trim().toLowerCase()
            : undefined,
        token_budget: body.token_budget as number | undefined,
        agentId: bodyAgentId ?? queryAgentId,
        callerAgentId: typeof body.callerAgentId === "string" ? body.callerAgentId : undefined,
        targetLayer: body.targetLayer ?? "all",
        ...(parsedExclude.ids !== undefined && { excludeObservationIds: parsedExclude.ids }),
        ...(parsedCutoff.iso !== undefined && { createdBefore: parsedCutoff.iso }),
      };
      const result = await sdk.trigger({ function_id: "mem::search", payload: payload });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::search",
    config: {
      api_path: "/agentmemory/search",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  registerCompressionApi(sdk, secret);
  sdk.registerTrigger({
    type: "http",
    function_id: "api::compression-status",
    config: {
      http_method: "GET",
      api_path: "/agentmemory/compression",
    },
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::compression-retry",
    config: {
      http_method: "POST",
      api_path: "/agentmemory/compression/retry",
    },
  });

  sdk.registerFunction("api::maintenance-status", async (req: HttpRequest): Promise<Response> => {
    const denied = checkAuth(req, secret) ?? requireConfiguredSecret(secret, "Maintenance");
    if (denied) return denied;
    const rawOffset = req.query_params?.["offset"] ?? "0";
    const offset = typeof rawOffset === "string" && /^\d+$/.test(rawOffset) ? Number(rawOffset) : NaN;
    if (!Number.isSafeInteger(offset)) {
      return { status_code: 400, body: { error: "offset must be a non-negative integer" } };
    }
    try {
      const body = await sdk.trigger({ function_id: "mem::maintenance-status", payload: { offset } });
      return { status_code: 200, headers: { "Cache-Control": "no-store" }, body };
    } catch {
      return { status_code: 503, body: { error: "Maintenance status unavailable" } };
    }
  });
  sdk.registerTrigger({
    type: "http", function_id: "api::maintenance-status",
    config: { api_path: "/agentmemory/maintenance", http_method: "GET" },
  });

  sdk.registerFunction("api::maintenance-control", async (req: HttpRequest): Promise<Response> => {
    const denied = checkAuth(req, secret) ?? requireConfiguredSecret(secret, "Maintenance");
    if (denied) return denied;
    const command = maintenanceCommand.safeParse(req.body);
    if (!command.success) {
      return { status_code: 400, body: { error: "Use retry or run with one job id, or retry_failed without an id" } };
    }
    try {
      const result = await sdk.trigger({
        function_id: "mem::maintenance-control", payload: { command: command.data },
      }) as { accepted: number; disabled?: boolean };
      if (result.disabled) return { status_code: 409, body: { error: "Background maintenance controls are off" } };
      return { status_code: result.accepted ? 202 : 200, body: result };
    } catch {
      return { status_code: 503, body: { error: "Maintenance control unavailable. Refresh the queue before retrying." } };
    }
  });
  sdk.registerTrigger({
    type: "http", function_id: "api::maintenance-control",
    config: { api_path: "/agentmemory/maintenance", http_method: "POST" },
  });

  sdk.registerFunction("api::compress-file", 
    async (req: HttpRequest<{ filePath: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const filePath = asNonEmptyString(body.filePath);
      if (!filePath) {
        return {
          status_code: 400,
          body: { error: "filePath is required and must be a non-empty string" },
        };
      }
      const result = await sdk.trigger({
        function_id: "mem::compress-file",
        payload: { filePath },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::compress-file",
    config: { api_path: "/agentmemory/compress-file", http_method: "POST" },
  });

  sdk.registerFunction("api::replay::load",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const rawSessionId = asNonEmptyString(req.query_params?.["sessionId"]);
      if (!rawSessionId) {
        return { status_code: 400, body: { error: "sessionId is required" } };
      }
      const sessionId = safeSessionId(rawSessionId);
      const result = await sdk.trigger({
        function_id: "mem::replay::load",
        payload: { sessionId },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::replay::load",
    config: { api_path: "/agentmemory/replay/load", http_method: "GET" },
  });

  sdk.registerFunction("api::replay::sessions",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const sessions = await kv.list<Session>(KV.sessions);
      sessions.sort((a, b) =>
        (b.startedAt || "").localeCompare(a.startedAt || ""),
      );
      return { status_code: 200, body: { success: true, sessions: sessions.map((session) => ({ ...publicSession(session), title: sessionTitle(session) })) } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::replay::sessions",
    config: { api_path: "/agentmemory/replay/sessions", http_method: "GET" },
  });

  sdk.registerFunction("api::replay::import-source", async (req: HttpRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret) ?? requireConfiguredSecret(secret, "Replay source lookup");
    if (authErr) return authErr;
    // The viewer adds its own bearer to loopback requests but does not forward this header.
    const source = req.headers?.["x-agentmemory-source"] ?? req.headers?.["X-Agentmemory-Source"];
    if (source !== "cli") return { status_code: 403, body: { error: "Use a direct CLI request for replay source lookup" } };
    return {
      status_code: 200,
      headers: { "Cache-Control": "no-store" },
      body: { path: resolve(claudeConfigDir(), "projects"), supportsProfileRebind: true },
    };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::replay::import-source",
    config: { api_path: "/agentmemory/replay/import-source", http_method: "GET" },
  });

  type ReplayImportRequest = { path?: string; maxFiles?: number; rebindProfile?: boolean; rebindSessionId?: string; agentId?: string };
  sdk.registerFunction("api::replay::import",
    async (
      req: HttpRequest<ReplayImportRequest>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const payload: ReplayImportRequest = {};
      if (body.agentId !== undefined) {
        const agentId = asNonEmptyString(body.agentId);
        if (!agentId || agentId.length > 128) {
          return { status_code: 400, body: { error: "agentId must be a non-empty string of at most 128 characters" } };
        }
        // Without a configured bearer, only the daemon can supply the agent identity.
        if (secret) payload.agentId = agentId;
      }
      if (body.path !== undefined) {
        if (typeof body.path !== "string" || body.path.trim().length === 0) {
          return {
            status_code: 400,
            body: { error: "path must be a non-empty string" },
          };
        }
        payload.path = body.path.trim();
      }
      if (body.rebindProfile !== undefined && typeof body.rebindProfile !== "boolean") {
        return { status_code: 400, body: { error: "rebindProfile must be a boolean" } };
      }
      if (body.rebindProfile === true) {
        if (!payload.path) {
          return { status_code: 400, body: { error: "rebindProfile requires an explicit file path" } };
        }
        payload.rebindProfile = true;
      }
      if (body.rebindSessionId !== undefined) {
        if (!payload.rebindProfile || !isRebindSessionId(body.rebindSessionId)) {
          return { status_code: 400, body: { error: "rebindSessionId requires rebindProfile=true and a sess_ ID with 16 lowercase hexadecimal digits" } };
        }
        payload.rebindSessionId = body.rebindSessionId;
      }
      if (body.maxFiles !== undefined) {
        const n = body.maxFiles as number;
        if (
          !Number.isInteger(n) ||
          n < 1 ||
          n > MAX_FILES_UPPER_BOUND
        ) {
          return {
            status_code: 400,
            body: {
              error: `maxFiles must be an integer between 1 and ${MAX_FILES_UPPER_BOUND}`,
            },
          };
        }
        payload.maxFiles = n;
      }
      const result = await sdk.trigger({
        function_id: "mem::replay::import-jsonl",
        payload,
      });
      return { status_code: 202, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::replay::import",
    config: { api_path: "/agentmemory/replay/import-jsonl", http_method: "POST" },
  });

  sdk.registerFunction("api::session::start",
    async (
      req: HttpRequest<{ sessionId: string; project: string; cwd: string; agentId?: string; contextScope?: "default" }>,
    ): Promise<Response> => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const rawSessionId = asNonEmptyString(body.sessionId);
      const rawProject = asNonEmptyString(body.project);
      const rawCwd = asNonEmptyString(body.cwd);
      if (!rawSessionId || !rawProject || !rawCwd) {
        return {
          status_code: 400,
          body: {
            error: "sessionId, project, and cwd are required non-empty strings",
          },
        };
      }
      const sessionId = safeSessionId(rawSessionId);
      const project = toWellFormedUtf16(rawProject);
      const cwd = toWellFormedUtf16(rawCwd);
      const title = typeof body.title === "string" ? givenTitle(stripPrivateData(toWellFormedUtf16(body.title))) : undefined;
      // allow session/start to override AGENT_ID from request body
      // (multi-agent runtimes that route many roles through one server
      // process). Falls back to the AGENT_ID env on the server.
      const requestAgentId =
        typeof body.agentId === "string" && body.agentId.trim().length > 0
          ? capAgentId(body.agentId)
          : undefined;
      const agentId = requestAgentId ?? getAgentId();
      const freshSession: Session = {
        id: sessionId,
        project,
        cwd,
        startedAt: new Date().toISOString(),
        status: "active",
        observationCount: 0,
        ...(title ? { title, summary: title, firstPrompt: title } : {}),
        ...(agentId ? { agentId } : {}),
      };
      const session = await withKeyedLock(`obs:${sessionId}`, async () => {
        const existing = await kv.get<Session>(KV.sessions, sessionId);
        if (sessionOwnerConflict(existing, project, agentId)) return null;
        const resumed = existing?.id === sessionId && existing.project === project && existing.agentId === agentId;
        const preserveCaptureFingerprint = existing?.id === sessionId && existing.agentId === agentId &&
          (existing.project !== project || existing.captureSessionFingerprint !== undefined);
        const firstCwd = existing?.firstCwd ?? existing?.cwd;
        const merged: Session = {
          ...freshSession,
          ...(resumed ? { firstStartedAt: existing.firstStartedAt ?? existing.startedAt } : {}),
          ...(resumed && firstCwd !== cwd ? { firstCwd } : {}),
          ...(preserveCaptureFingerprint ? { captureSessionFingerprint: captureSessionFingerprint(existing) } : {}),
          ...(existing?.replayProfileId ? { replayProfileId: existing.replayProfileId } : {}),
          ...(existing?.replaySourceId ? { replaySourceId: existing.replaySourceId } : {}),
          observationCount: existing?.observationCount ?? freshSession.observationCount,
          title: title ?? existing?.title,
          titleAt: title ? undefined : existing?.titleAt,
          agentTitleAt: title ? undefined : existing?.agentTitleAt,
          fallbackTitle: existing?.fallbackTitle,
          firstPrompt: freshSession.firstPrompt ?? existing?.firstPrompt,
          firstPromptAt: title ? undefined : existing?.firstPromptAt,
          forgottenAt: existing?.forgottenAt,
          summary: freshSession.summary ?? existing?.summary,
          commitShas: existing?.commitShas ?? freshSession.commitShas,
        };
        await kv.set(KV.sessions, sessionId, merged);
        return merged;
      });
      if (!session) {
        return { status_code: 409, body: { error: SESSION_OWNER_ERROR } };
      }
      await addSessionToProjectIndex(kv, project, {
        id: sessionId,
        startedAt: session.startedAt,
        ...(session.agentId ? { agentId: session.agentId } : {}),
      }).catch((err) => {
        logger.warn("session index update failed", {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      const contextAgentId = contextAgentFilter(agentId, body.contextScope);
      const contextResult = await sdk.trigger<
        { sessionId: string; project: string; agentId?: string },
        { context: string }
      >({
        function_id: "mem::context",
        payload: { sessionId, project, ...(contextAgentId ? { agentId: contextAgentId } : {}) },
      });
      return {
        status_code: 200,
        body: { session: publicSession(session), context: contextResult.context },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::session::start",
    config: {
      api_path: "/agentmemory/session/start",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::session::end",
    async (req: HttpRequest<{ sessionId: string; project?: string; agentId?: string; final?: boolean }>): Promise<Response> => {
      const body = req.body as Record<string, unknown> | undefined;
      const rawSessionId = asNonEmptyString(body?.sessionId);
      if (!rawSessionId) {
        return {
          status_code: 400,
          body: { error: "sessionId is required and must be a non-empty string" },
        };
      }
      const sessionId = safeSessionId(rawSessionId);
      const rawProject = asNonEmptyString(body?.project);
      const project = rawProject ? toWellFormedUtf16(rawProject) : undefined;
      const agentId = asNonEmptyString(body?.agentId) ?? undefined;
      const endResult = await withKeyedLock(`obs:${sessionId}`, async () => {
        const session = await kv.get<Session>(KV.sessions, sessionId);
        if (!session || session.id !== sessionId) return "not_found" as const;
        if (sessionOwnerConflict(session, project, agentId)) return "conflict" as const;
        if (session.status === "completed") return "already_completed" as const;
        if (body?.final === false && getFinalizeIdleMs() > 0) {
          const updates: Array<{ type: "set" | "remove"; path: string; value?: unknown }> = [
            { type: "set", path: "updatedAt", value: new Date().toISOString() },
          ];
          if (session.status === "abandoned") {
            updates.push({ type: "set", path: "status", value: "active" });
            updates.push({ type: "remove", path: "endedAt" });
          }
          await kv.update(KV.sessions, sessionId, updates);
          return "deferred" as const;
        }
        await requestSummaryRefresh(kv, sessionId);
        await kv.update(KV.sessions, sessionId, [
          { type: "set", path: "endedAt", value: new Date().toISOString() },
          { type: "set", path: "status", value: "completed" },
        ]);
        return "ended" as const;
      });
      if (endResult === "conflict") {
        return { status_code: 409, body: { error: SESSION_OWNER_ERROR } };
      }
      if (endResult === "deferred") {
        const finalizeAt = await scheduleSessionFinalize(kv, sessionId);
        return {
          status_code: 200,
          body: {
            success: true,
            ended: false,
            reason: "deferred",
            finalizeAt: new Date(finalizeAt).toISOString(),
          },
        };
      }
      if (endResult !== "ended") {
        return {
          status_code: 200,
          body: { success: true, ended: false, reason: endResult },
        };
      }
      await clearSessionFinalize(kv, sessionId).catch(() => {});
      // Fan out session-stopped lifecycle (non-blocking).
      try {
        void sdk.trigger({
          function_id: "event::session::stopped",
          payload: { sessionId },
          action: TriggerAction.Void(),
        });
      } catch (err) {
        logger.warn("event::session::stopped trigger failed", {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return { status_code: 200, body: { success: true, ended: true } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::session::end",
    config: {
      api_path: "/agentmemory/session/end",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::summarize", 
    async (req: HttpRequest<{ sessionId: string }>): Promise<Response> => {
      const rawSessionId = asNonEmptyString((req.body as Record<string, unknown>)?.sessionId);
      if (!rawSessionId) {
        return { status_code: 400, body: { error: "sessionId is required" } };
      }
      const sessionId = safeSessionId(rawSessionId);
      const result = await sdk.trigger({
        function_id: "mem::summarize",
        payload: { sessionId },
        timeoutMs: getSummaryTriggerTimeoutMs(),
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::summarize",
    config: {
      api_path: "/agentmemory/summarize",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::session::commit",
    async (req: HttpRequest): Promise<Response> => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const sha = asNonEmptyString(body.sha);
      if (!sha) {
        return {
          status_code: 400,
          body: { error: "sha is required and must be a non-empty string" },
        };
      }
      const rawSessionId = asNonEmptyString(body.sessionId);
      const sessionId = rawSessionId ? safeSessionId(rawSessionId) : undefined;
      const branch = asNonEmptyString(body.branch) ?? undefined;
      const repo = asNonEmptyString(body.repo) ?? undefined;
      const rawMessage = asNonEmptyString(body.message);
      const message = rawMessage ? stripPrivateData(rawMessage) : undefined;
      const author = asNonEmptyString(body.author) ?? undefined;
      const authoredAt = asNonEmptyString(body.authoredAt) ?? undefined;
      const files = Array.isArray(body.files)
        ? (body.files as unknown[]).filter(
            (f): f is string => typeof f === "string" && f.length > 0,
          )
        : undefined;

      const link = await withKeyedLock(`commit:${sha}`, async () => {
        const existing = await kv.get<CommitLink>(KV.commits, sha);
        const sessionSet = new Set<string>(existing?.sessionIds ?? []);
        if (sessionId) sessionSet.add(sessionId);
        const merged: CommitLink = {
          sha,
          shortSha: existing?.shortSha ?? sha.slice(0, 7),
          branch: branch ?? existing?.branch,
          repo: repo ?? existing?.repo,
          message: message ?? existing?.message,
          author: author ?? existing?.author,
          authoredAt: authoredAt ?? existing?.authoredAt,
          files: files ?? existing?.files,
          sessionIds: Array.from(sessionSet),
          linkedAt: existing?.linkedAt ?? new Date().toISOString(),
        };
        await kv.set(KV.commits, sha, merged);
        return merged;
      });

      if (sessionId) {
        await withKeyedLock(`obs:${sessionId}`, async () => {
          const session = await kv.get<Session>(KV.sessions, sessionId);
          if (!session) return;
          const shaSet = new Set<string>(session.commitShas ?? []);
          shaSet.add(sha);
          session.commitShas = Array.from(shaSet);
          await kv.set(KV.sessions, sessionId, session);
        });
      }

      return { status_code: 200, body: { commit: link } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::session::commit",
    config: {
      api_path: "/agentmemory/session/commit",
      http_method: "POST",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::session::by-commit",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const sha = asNonEmptyString(req.query_params?.["sha"]);
      if (!sha) {
        return {
          status_code: 400,
          body: { error: "sha is required and must be a non-empty string" },
        };
      }
      const link = await kv.get<CommitLink>(KV.commits, sha);
      if (!link) {
        return {
          status_code: 404,
          body: { error: "no sessions linked to this commit" },
        };
      }
      const fetched = await Promise.all(
        (link.sessionIds ?? []).map((sid) => kv.get<Session>(KV.sessions, sid)),
      );
      const sessions = fetched.filter((s): s is Session => s !== null).map(publicSession);
      return { status_code: 200, body: { commit: link, sessions } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::session::by-commit",
    config: {
      api_path: "/agentmemory/session/by-commit",
      http_method: "GET",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::commits",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const branch = asNonEmptyString(req.query_params?.["branch"]);
      const repo = asNonEmptyString(req.query_params?.["repo"]);
      const rawLimit = parseOptionalInt(req.query_params?.["limit"]);
      const limit = Math.max(1, Math.min(500, rawLimit ?? 100));
      const all = await kv.list<CommitLink>(KV.commits);
      const filtered = all
        .filter((c) => !branch || c.branch === branch)
        .filter((c) => !repo || c.repo === repo)
        .sort((a, b) => ((a.linkedAt ?? "") < (b.linkedAt ?? "") ? 1 : -1))
        .slice(0, limit);
      return { status_code: 200, body: { commits: filtered } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::commits",
    config: {
      api_path: "/agentmemory/commits",
      http_method: "GET",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::sessions",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const sessions = await kv.list<Session>(KV.sessions);
      const validSessions = sessions.filter(
        (session): session is Session =>
          !!session &&
          typeof session === "object" &&
          typeof session.id === "string" &&
          session.id.length > 0,
      );
      const normalizedAgentId =
        typeof req.query_params?.["agentId"] === "string"
          ? safeAgentId(req.query_params["agentId"].trim())
          : undefined;
      const wildcardAgent = normalizedAgentId === "*";
      const explicitAgentId =
        normalizedAgentId && !wildcardAgent ? normalizedAgentId : undefined;
      const callerAgentId =
        typeof req.query_params?.["callerAgentId"] === "string" && req.query_params["callerAgentId"].trim()
          ? capAgentId(req.query_params["callerAgentId"])
          : undefined;
      const filterAgentId = wildcardAgent
        ? undefined
        : explicitAgentId ??
          (isAgentScopeIsolated() ? getAgentId() : callerAgentId);
      const listQuery = parseListQuery(req.query_params);
      const time = parseTimeBounds(req.query_params);
      if ("error" in time) return { status_code: 400, body: { error: time.error } };
      const { startedAfter, startedBefore, endedAfter, endedBefore } = time.bounds;
      let filtered = filterAgentId
        ? validSessions.filter((s) => s.agentId === filterAgentId)
        : validSessions;
      const facets =
        req.query_params?.["facets"] === "true"
          ? sessionFacets(
              !wildcardAgent && isAgentScopeIsolated()
                ? validSessions.filter((s) => s.agentId === getAgentId())
                : validSessions,
            )
          : undefined;
      if (listQuery.project) filtered = filtered.filter((s) => s.project === listQuery.project);
      if (listQuery.status) filtered = filtered.filter((s) => s.status === listQuery.status);
      filtered = filtered.filter(
        (s) =>
          inTimeRange(s.startedAt, startedAfter, startedBefore) &&
          inTimeRange(s.endedAt, endedAfter, endedBefore),
      );
      // A session can be listed under the title of its summary, so a search reads all summaries first, in one call.
      const allSummaries = listQuery.q ? await summariesBySession(kv) : undefined;
      if (allSummaries) {
        filtered = filtered.filter((s) =>
          matchesText(listQuery.q, s.id, s.project, s.cwd, s.title, sessionTitle(s, allSummaries.get(s.id)), s.firstPrompt, s.agentId),
        );
      }
      let nextCursor: string | null = null;
      if (listQuery.limit !== undefined || listQuery.cursor) {
        const paged = pageAfterCursor(
          sortByKeyDesc(filtered, sessionSortKey, (s) => s.id),
          sessionSortKey,
          (s) => s.id,
          listQuery.cursor,
          listQuery.limit ?? LIST_PAGE_MAX,
        );
        filtered = paged.page;
        nextCursor = paged.nextCursor;
      }
      // An unpaged list reads the summaries in one call. A store whose summaries
      // are too large for one response still gets them below.
      const pageSummaries = allSummaries ??
        (filtered.length > SUMMARY_GET_MAX ? await summariesBySession(kv).catch(() => undefined) : undefined);
      // Bounded fan-out: each kv.get is a full engine invocation, so
      // Promise.all over hundreds of sessions saturates the invocation
      // pool. Batch in chunks of 10 (parallel within a chunk, sequential
      // across chunks); the summaries array stays index-aligned with
      // `filtered`.
      const summaries: Array<SessionSummary | null> = [];
      for (let batch = 0; batch < filtered.length; batch += 10) {
        const chunk = filtered.slice(batch, batch + 10);
        const results = await Promise.all(
          chunk.map((s) =>
            pageSummaries ? pageSummaries.get(s.id) ?? null : kv.get<SessionSummary>(KV.summaries, s.id).catch(() => null),
          ),
        );
        summaries.push(...results);
      }
      const rows = filtered.map((s, i) => {
        const summary = summaries[i];
        return {
          ...publicSession(s),
          // The viewer and the Rex palette name a session after its summary, so that title follows the same rules as the row's.
          ...(summary ? { summary: { ...summary, title: summaryTitle(s, summary) ?? "" } } : {}),
          title: sessionTitle(s, summary),
        };
      });
      return {
        status_code: 200,
        body: { sessions: rows, nextCursor, ...(facets ? { facets } : {}) },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::sessions",
    config: { api_path: "/agentmemory/sessions", http_method: "GET" },
  });

  sdk.registerFunction("api::observations",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const rawSessionId = asNonEmptyString(req.query_params?.["sessionId"]);
      if (!rawSessionId)
        return { status_code: 400, body: { error: "sessionId required" } };
      const sessionId = safeSessionId(rawSessionId);
      const observations = await kv.list<CompressedObservation>(
        KV.observations(sessionId),
      );
      const normalizedAgentId =
        typeof req.query_params?.["agentId"] === "string"
          ? req.query_params["agentId"].trim()
          : undefined;
      const wildcardAgent = normalizedAgentId === "*";
      const explicitAgentId =
        normalizedAgentId && !wildcardAgent ? normalizedAgentId : undefined;
      const filterAgentId = wildcardAgent
        ? undefined
        : explicitAgentId ??
          (isAgentScopeIsolated() ? getAgentId() : undefined);
      const listQuery = parseListQuery(req.query_params);
      let filtered = filterAgentId
        ? observations.filter((o) => o.agentId === filterAgentId)
        : observations;
      if (listQuery.type) filtered = filtered.filter((o) => o.type === listQuery.type);
      if (listQuery.q) {
        filtered = filtered.filter((o) =>
          matchesText(listQuery.q, o.title, o.subtitle, o.narrative, ...(o.facts ?? []), ...(o.files ?? [])),
        );
      }
      const minImportance = Number(req.query_params?.["minImportance"]);
      if (Number.isFinite(minImportance)) {
        filtered = filtered.filter((o) => (o.importance ?? 0) >= minImportance);
      }
      if (listQuery.limit === undefined && !listQuery.cursor) {
        return { status_code: 200, body: { observations: filtered.map(withoutObservationSource), total: filtered.length, nextCursor: null } };
      }
      const total = filtered.length;
      const paged = pageAfterCursor(
        sortByKeyDesc(filtered, observationSortKey, (o) => o.id),
        observationSortKey,
        (o) => o.id,
        listQuery.cursor,
        listQuery.limit ?? LIST_PAGE_MAX,
      );
      return {
        status_code: 200,
        body: { observations: paged.page.map(withoutObservationSource), total, nextCursor: paged.nextCursor },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::observations",
    config: { api_path: "/agentmemory/observations", http_method: "GET" },
  });

  sdk.registerFunction("api::observations-locate",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const raw = req.query_params?.["ids"];
      const ids = (Array.isArray(raw) ? raw.join(",") : String(raw ?? ""))
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean)
        .slice(0, 200);
      if (ids.length === 0) return { status_code: 400, body: { error: "ids required" } };
      const index = getSearchIndex();
      const sessions: Record<string, string> = {};
      for (const id of ids) {
        const sessionId = index.sessionOf(id);
        if (sessionId && !id.startsWith("mem_") && sessionId !== "lesson") sessions[id] = sessionId;
      }
      return { status_code: 200, body: { sessions } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::observations-locate",
    config: { api_path: "/agentmemory/observations/locate", http_method: "GET" },
  });

  sdk.registerFunction("api::file-context", 
    async (
      req: HttpRequest<{ sessionId: string; files: string[] }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::file-context", payload: req.body });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::file-context",
    config: { api_path: "/agentmemory/file-context", http_method: "POST" },
  });

  sdk.registerFunction("api::enrich",
    async (
      req: HttpRequest<{
        sessionId: string;
        files: string[];
        terms?: string[];
        toolName?: string;
        project?: string;
        enrichTimeoutMs?: number;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (
        !req.body?.sessionId ||
        typeof req.body.sessionId !== "string" ||
        !Array.isArray(req.body?.files) ||
        req.body.files.length === 0 ||
        !req.body.files.every((f: unknown) => typeof f === "string")
      ) {
        return {
          status_code: 400,
          body: {
            error: "sessionId (string) and files (string[]) are required",
          },
        };
      }
      if (
        req.body.terms !== undefined &&
        (!Array.isArray(req.body.terms) ||
          !req.body.terms.every((t: unknown) => typeof t === "string"))
      ) {
        return {
          status_code: 400,
          body: { error: "terms must be an array of strings" },
        };
      }
      if (
        req.body.project !== undefined &&
        (typeof req.body.project !== "string" || !req.body.project.trim())
      ) {
        return {
          status_code: 400,
          body: { error: "project must be a non-empty string" },
        };
      }
      if (req.body.enrichTimeoutMs !== undefined &&
        (!Number.isSafeInteger(req.body.enrichTimeoutMs) || req.body.enrichTimeoutMs < 1 || req.body.enrichTimeoutMs > 2_147_483_647)) {
        return { status_code: 400, body: { error: "enrichTimeoutMs must be a positive integer" } };
      }
      const result = await sdk.trigger({
        function_id: "mem::enrich",
        payload: {
          sessionId: req.body.sessionId,
          files: req.body.files,
          ...(req.body.terms !== undefined && { terms: req.body.terms }),
          ...(req.body.toolName !== undefined && { toolName: req.body.toolName }),
          ...(req.body.project !== undefined && { project: req.body.project }),
          ...(req.body.enrichTimeoutMs !== undefined && { enrichTimeoutMs: req.body.enrichTimeoutMs }),
        },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::enrich",
    config: { api_path: "/agentmemory/enrich", http_method: "POST" },
  });

  sdk.registerFunction("api::remember",
    async (
      req: HttpRequest<{
        content: string;
        type?: string;
        concepts?: string[];
        files?: string[];
        ttlDays?: number;
        sourceObservationIds?: string[];
        project?: string;
        agentId?: string;
        callerAgentId?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (
        !req.body?.content ||
        typeof req.body.content !== "string" ||
        !req.body.content.trim()
      ) {
        return { status_code: 400, body: { error: "content is required" } };
      }
      if (
        req.body.project !== undefined &&
        (typeof req.body.project !== "string" || !req.body.project.trim())
      ) {
        return { status_code: 400, body: { error: "project must be a non-empty string" } };
      }
      const fieldError = rememberFieldsError(req.body);
      if (fieldError) return { status_code: 400, body: { error: fieldError } };
      const result = await sdk.trigger({
        function_id: "mem::remember",
        payload: {
          content: req.body.content,
          ...(req.body.type !== undefined && { type: req.body.type }),
          ...normalizeRememberFields(req.body),
          ...(req.body.project !== undefined && { project: req.body.project }),
          ...(typeof req.body.agentId === "string" && req.body.agentId.trim()
            ? { agentId: req.body.agentId.trim() }
            : {}),
          ...(typeof req.body.callerAgentId === "string" && req.body.callerAgentId.trim()
            ? { callerAgentId: req.body.callerAgentId.trim() }
            : {}),
        },
      });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::remember",
    config: { api_path: "/agentmemory/remember", http_method: "POST" },
  });

  sdk.registerFunction("api::forget", 
    async (
      req: HttpRequest<{
        sessionId?: string;
        observationIds?: string[];
        memoryId?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.sessionId && !req.body?.memoryId) {
        return {
          status_code: 400,
          body: { error: "sessionId or memoryId is required" },
        };
      }
      const { sessionId: rawSessionId, observationIds, memoryId } = req.body;
      const sessionId = typeof rawSessionId === "string" ? safeSessionId(rawSessionId) : rawSessionId;
      if (observationIds !== undefined && (
        !Array.isArray(observationIds) || observationIds.length === 0 ||
        !observationIds.every((id) => typeof id === "string" && id.trim())
      )) {
        // Dropping a malformed list would turn this into a whole-session delete.
        return {
          status_code: 400,
          body: { error: "observationIds must be a non-empty array of observation IDs. Omit it to delete the whole session." },
        };
      }
      const result = await sdk.trigger({
        function_id: "mem::forget",
        payload: { sessionId, observationIds, memoryId },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::forget",
    config: { api_path: "/agentmemory/forget", http_method: "POST" },
  });

  sdk.registerFunction("api::consolidate", 
    async (
      req: HttpRequest<{ project?: string; minObservations?: number }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const { project, minObservations } = req.body ?? {};
      if (project !== undefined && (typeof project !== "string" || !project.trim())) {
        return { status_code: 400, body: { error: "project must be a non-empty string" } };
      }
      if (minObservations !== undefined && (!Number.isInteger(minObservations) || minObservations < 1)) {
        return { status_code: 400, body: { error: "minObservations must be a positive integer" } };
      }
      try {
        const result = await sdk.trigger({
          function_id: "mem::consolidate",
          payload: { project, minObservations },
        });
        return { status_code: 200, body: result };
      } catch (err) {
        return { status_code: 500, body: { error: errorText(err) } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::consolidate",
    config: { api_path: "/agentmemory/consolidate", http_method: "POST" },
  });

  sdk.registerFunction("api::patterns",
    async (req: HttpRequest<{ project?: string; limit?: number }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({
        function_id: "mem::patterns",
        payload: { project: req.body?.project, limit: req.body?.limit },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::patterns",
    config: { api_path: "/agentmemory/patterns", http_method: "POST" },
  });

  sdk.registerFunction("api::generate-rules",
    async (req: HttpRequest<{ project?: string; review?: boolean; agentId?: string; limit?: number }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const { project, review, agentId, limit } = req.body ?? {};
      if (agentId !== undefined && review !== true) {
        return { status_code: 400, body: { error: "agentId requires review: true" } };
      }
      const result = await sdk.trigger({ function_id: "mem::generate-rules", payload: { project, review, agentId, limit } });
      if (result && typeof result === "object" && "error" in result) return { status_code: 400, body: result };
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::generate-rules",
    config: { api_path: "/agentmemory/generate-rules", http_method: "POST" },
  });

  sdk.registerFunction("api::migrate",
    async (
      req: HttpRequest<{ dbPath?: string; step?: string; dryRun?: boolean }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const hasStep =
        typeof req.body?.step === "string" && req.body.step.trim().length > 0;
      const hasDbPath =
        typeof req.body?.dbPath === "string" && req.body.dbPath.trim().length > 0;
      if (!hasStep && !hasDbPath) {
        return {
          status_code: 400,
          body: { error: "Either step (string) or dbPath (string) is required" },
        };
      }
      const result = await sdk.trigger({
        function_id: "mem::migrate",
        payload: {
          ...(req.body.step !== undefined && { step: req.body.step }),
          ...(req.body.dbPath !== undefined && { dbPath: req.body.dbPath }),
          ...(req.body.dryRun !== undefined && { dryRun: req.body.dryRun }),
        },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::migrate",
    config: { api_path: "/agentmemory/migrate", http_method: "POST" },
  });

  sdk.registerFunction("api::evict", 
    async (req: HttpRequest<{ dryRun?: boolean }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const dryRun =
        req.query_params?.["dryRun"] === "true" || req.body?.dryRun === true;
      const result = await sdk.trigger({ function_id: "mem::evict", payload: { dryRun } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::evict",
    config: { api_path: "/agentmemory/evict", http_method: "POST" },
  });

  sdk.registerFunction("api::smart-search",
    async (
      req: HttpRequest<{
        query?: string;
        expandIds?: Array<string | { obsId: string; sessionId?: string }>;
        limit?: number;
        project?: string;
        includeLessons?: boolean;
        targetLayer?: SearchLayer;
        agentId?: string;
        callerAgentId?: string;
        contextScope?: "default";
        sessionId?: string;
        source?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (req.body?.targetLayer !== undefined && !isSearchLayer(req.body.targetLayer)) {
        return { status_code: 400, body: { error: "targetLayer must be one of: all, memory, observation" } };
      }
      const body = req.body ?? {};
      for (const field of ["query", "project", "agentId", "callerAgentId", "sessionId", "source"] as const) {
        if (body[field] !== undefined && typeof body[field] !== "string") {
          return { status_code: 400, body: { error: `${field} must be a string` } };
        }
      }
      if (body.includeLessons !== undefined && typeof body.includeLessons !== "boolean") {
        return { status_code: 400, body: { error: "includeLessons must be a boolean" } };
      }
      if (body.expandIds !== undefined && (
        !Array.isArray(body.expandIds) || !body.expandIds.every((entry) => {
          if (typeof entry === "string") return entry.trim().length > 0;
          return entry && typeof entry === "object" &&
            typeof entry.obsId === "string" && entry.obsId.trim().length > 0 &&
            (entry.sessionId === undefined || (typeof entry.sessionId === "string" && entry.sessionId.trim().length > 0));
        })
      )) {
        return { status_code: 400, body: { error: "expandIds must be an array of non-empty IDs or objects with obsId and optional sessionId strings" } };
      }
      const expandIds = body.expandIds?.map((entry) => {
        if (typeof entry === "string") return entry.trim();
        if (entry.sessionId !== undefined) return { obsId: entry.obsId.trim(), sessionId: entry.sessionId.trim() };
        return entry.obsId.trim();
      });
      if (!body.query?.trim() && !expandIds?.length) {
        return {
          status_code: 400,
          body: { error: "query or expandIds is required" },
        };
      }
      const headers = (req.headers || {}) as Record<string, string | string[] | undefined>;
      const sourceHeader = headers["x-agentmemory-source"] ?? headers["X-Agentmemory-Source"];
      const sourceFromHeader = Array.isArray(sourceHeader) ? sourceHeader[0] : sourceHeader;
      // Whitelist payload fields explicitly — REST endpoints never pass
      // the raw request body through to sdk.trigger (AGENTS.md security
      // section). Drops unknown fields so a misbehaving client can't
      // inject downstream-only options.
      const payload = {
        query: body.query?.trim() || undefined,
        expandIds,
        limit: req.body?.limit,
        project: req.body?.project,
        includeLessons: req.body?.includeLessons,
        targetLayer: req.body?.targetLayer ?? "all",
        agentId: contextAgentFilter(body.agentId, body.contextScope),
        callerAgentId: req.body?.callerAgentId,
        sessionId: req.body?.sessionId,
        source: req.body?.source ?? sourceFromHeader,
      };
      const result = await sdk.trigger({ function_id: "mem::smart-search", payload });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::smart-search",
    config: { api_path: "/agentmemory/smart-search", http_method: "POST" },
  });

  sdk.registerFunction("api::diagnostic-followup",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({
        function_id: "mem::diagnostic::followup-stats",
        payload: {},
      });
      return {
        status_code: 200,
        body: {
          ...(result as Record<string, unknown>),
          caveat:
            "Directional signal: overcounts on legitimate query refinement. " +
            "Tune via AGENTMEMORY_FOLLOWUP_WINDOW_SECONDS.",
        },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::diagnostic-followup",
    config: {
      api_path: "/agentmemory/diagnostics/followup",
      http_method: "GET",
      middleware_function_ids: ["middleware::api-auth"],
    },
  });

  sdk.registerFunction("api::timeline", 
    async (
      req: HttpRequest<{
        anchor: string;
        project?: string;
        before?: number;
        after?: number;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.anchor) {
        return { status_code: 400, body: { error: "anchor is required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::timeline", payload: req.body });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::timeline",
    config: { api_path: "/agentmemory/timeline", http_method: "POST" },
  });

  sdk.registerFunction("api::profile", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const project = req.query_params["project"] as string;
      if (!project) {
        return {
          status_code: 400,
          body: { error: "project query param is required" },
        };
      }
      const refresh = req.query_params["refresh"] === "true";
      const result = await sdk.trigger({ function_id: "mem::profile", payload: { project, refresh } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::profile",
    config: { api_path: "/agentmemory/profile", http_method: "GET" },
  });

  sdk.registerFunction("api::export",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      // mem::export already supports maxSessions/offset internally,
      // but the HTTP endpoint hardcoded an empty payload — so /export on a
      // real corpus (40 sessions × 34K observations × 8K memories) hit the
      // iii engine invocation timeout and `agentmemory status` reported 0.
      // Pass through the query-string pagination so callers can chunk.
      const payload: {
        maxSessions?: number;
        offset?: number;
        collectionLimit?: number;
        collectionOffset?: number;
        observationLimit?: number;
        observationOffset?: number;
        collections?: string;
      } = {};
      const rawMax = req.query_params?.["maxSessions"];
      const rawOffset = req.query_params?.["offset"];
      const rawCollectionLimit = req.query_params?.["collectionLimit"];
      const rawCollectionOffset = req.query_params?.["collectionOffset"];
      const rawCollections = req.query_params?.["collections"];
      const rawObservationLimit = req.query_params?.["observationLimit"];
      const rawObservationOffset = req.query_params?.["observationOffset"];
      if (rawObservationLimit !== undefined) {
        const n = Number(rawObservationLimit);
        if (!Number.isSafeInteger(n) || n <= 0) return { status_code: 400, body: { error: "Invalid observationLimit" } };
        payload.observationLimit = n;
      }
      if (rawObservationOffset !== undefined) {
        const n = Number(rawObservationOffset);
        if (!Number.isSafeInteger(n) || n < 0) return { status_code: 400, body: { error: "Invalid observationOffset" } };
        payload.observationOffset = n;
      }
      if (typeof rawMax === "string") {
        const n = Number(rawMax);
        if (Number.isInteger(n) && n > 0) payload.maxSessions = n;
      }
      if (typeof rawOffset === "string") {
        const n = Number(rawOffset);
        if (Number.isInteger(n) && n >= 0) payload.offset = n;
      }
      if (typeof rawCollectionLimit === "string") {
        const n = Number(rawCollectionLimit);
        if (Number.isInteger(n) && n > 0) payload.collectionLimit = n;
      }
      if (typeof rawCollectionOffset === "string") {
        const n = Number(rawCollectionOffset);
        if (Number.isInteger(n) && n >= 0) payload.collectionOffset = n;
      }
      if (typeof rawCollections === "string") {
        payload.collections = rawCollections;
      }
      const result = await sdk.trigger({
        function_id: "mem::export",
        payload,
      });
      const resp = result as { success?: boolean; oversized?: boolean };
      if (resp?.success === false && resp?.oversized === true) {
        return { status_code: 413, body: result };
      }
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::export",
    config: { api_path: "/agentmemory/export", http_method: "GET" },
  });

  sdk.registerFunction("api::import", 
    async (
      req: HttpRequest<{
        exportData: unknown;
        strategy?: "merge" | "replace" | "skip";
        expectedEmbeddingProvider?: string;
        fileImport?: boolean;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.exportData || typeof req.body.exportData !== "object") {
        return { status_code: 400, body: { error: "exportData is required" } };
      }
      const expectedEmbeddingProvider = req.body.expectedEmbeddingProvider;
      if (expectedEmbeddingProvider !== undefined && typeof expectedEmbeddingProvider !== "string") {
        return { status_code: 400, body: { error: "expectedEmbeddingProvider must be a string" } };
      }
      const fileImport = req.body.fileImport;
      if (fileImport !== undefined && typeof fileImport !== "boolean") {
        return { status_code: 400, body: { error: "fileImport must be a boolean" } };
      }
      const result = await sdk.trigger({
        function_id: "mem::import",
        payload: {
          exportData: req.body.exportData, strategy: req.body.strategy, expectedEmbeddingProvider,
          ...(fileImport === true && { fileImport: true }),
        },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::import",
    config: { api_path: "/agentmemory/import", http_method: "POST" },
  });

  sdk.registerFunction("api::relations", 
    async (
      req: HttpRequest<{ sourceId: string; targetId: string; type: string }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.sourceId || !req.body?.targetId || !req.body?.type) {
        return {
          status_code: 400,
          body: { error: "sourceId, targetId, and type are required" },
        };
      }
      const result = await sdk.trigger({ function_id: "mem::relate", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::relations",
    config: { api_path: "/agentmemory/relations", http_method: "POST" },
  });

  sdk.registerFunction("api::evolve", 
    async (
      req: HttpRequest<{
        memoryId: string;
        newContent: string;
        newTitle?: string;
        newType?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.memoryId || !req.body?.newContent) {
        return {
          status_code: 400,
          body: { error: "memoryId and newContent are required" },
        };
      }
      const result = await sdk.trigger<unknown, { success?: boolean; code?: string }>({
        function_id: "mem::evolve",
        payload: req.body,
      });
      if (result && result.success === false) {
        const status =
          result.code === "not_found" ? 404 : result.code === "not_latest" ? 409 : 400;
        return { status_code: status, body: result };
      }
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::evolve",
    config: { api_path: "/agentmemory/evolve", http_method: "POST" },
  });

  sdk.registerFunction("api::auto-forget", 
    async (req: HttpRequest<{ dryRun?: boolean }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const dryRun =
        req.query_params?.["dryRun"] === "true" || req.body?.dryRun === true;
      const result = await sdk.trigger({ function_id: "mem::auto-forget", payload: { dryRun } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::auto-forget",
    config: { api_path: "/agentmemory/auto-forget", http_method: "POST" },
  });

  sdk.registerFunction("api::claude-bridge-read", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::claude-bridge-read", payload: {} });
        return { status_code: 200, body: result };
      } catch {
        return {
          status_code: 404,
          body: { error: "Claude bridge not enabled" },
        };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::claude-bridge-read",
    config: { api_path: "/agentmemory/claude-bridge/read", http_method: "GET" },
  });

  sdk.registerFunction("api::claude-bridge-sync", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::claude-bridge-sync", payload: {} });
        return { status_code: 200, body: result };
      } catch {
        return {
          status_code: 404,
          body: { error: "Claude bridge not enabled" },
        };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::claude-bridge-sync",
    config: {
      api_path: "/agentmemory/claude-bridge/sync",
      http_method: "POST",
    },
  });

  sdk.registerFunction("api::graph-query",
    async (req: HttpRequest<IndexedGraphQuery>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const inputError = graphInputError({ ...req.body }) ?? (projectScoped() && !req.body?.project ? "Graph project is required" : undefined);
      if (inputError) return { status_code: 400, body: { error: inputError } };
      // Whitelist payload fields explicitly; AGENTS.md security rule:
      // REST endpoints never pass raw req.body through to sdk.trigger.
      const payload = {
        ...(typeof req.body?.project === "string" ? { project: req.body.project } : {}),
        ...(typeof req.body?.sourceKind === "string" ? { sourceKind: req.body.sourceKind } : {}),
        ...(typeof req.body?.sourceId === "string" ? { sourceId: req.body.sourceId } : {}),
        ...(typeof req.body?.sourceCursor === "string" ? { sourceCursor: req.body.sourceCursor } : {}),
        startNodeId: req.body?.startNodeId,
        nodeType: req.body?.nodeType,
        maxDepth: req.body?.maxDepth,
        query: req.body?.query,
        limit: req.body?.limit,
        offset: req.body?.offset,
        ...(typeof req.body?.overview === "boolean" ? { overview: req.body.overview } : {}),
      };
      try {
        const hint = "request one graph source page";
        const large = checkPayloadFrameSize(req.body, hint);
        if (large) return { status_code: 413, body: large };
        const result = await sdk.trigger({ function_id: "mem::graph-query", payload });
        const overflow = checkPayloadFrameSize(result, hint);
        if (overflow) return { status_code: 413, body: overflow };
        return { status_code: 200, body: result };
      } catch (err) {
        return graphFailureResponse(err);
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-query",
    config: { api_path: "/agentmemory/graph/query", http_method: "POST" },
  });

  sdk.registerFunction("api::graph-stats", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const project = req.query_params?.["project"];
        if (Array.isArray(project) || graphInputError({ project }) || (projectScoped() && !project)) {
          return { status_code: 400, body: { error: "Invalid or missing graph project" } };
        }
        const result = await sdk.trigger({ function_id: "mem::graph-stats", payload: typeof project === "string" ? { project } : {} });
        return { status_code: 200, body: result };
      } catch (err) {
        return graphFailureResponse(err);
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-stats",
    config: { api_path: "/agentmemory/graph/stats", http_method: "GET" },
  });

  sdk.registerFunction("api::graph-node",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const id = asNonEmptyString(req.query_params?.["id"]);
      if (!id) return { status_code: 400, body: { error: "id required" } };
      const cursor = req.query_params?.["cursor"];
      const limit = parseOptionalPositiveInt(req.query_params?.["limit"]);
      if (cursor !== undefined && typeof cursor !== "string") return { status_code: 400, body: { error: "cursor must be a string" } };
      if (limit === null || (limit !== undefined && limit > 200)) return { status_code: 400, body: { error: "limit must be an integer between 1 and 200" } };
      try {
        const project = req.query_params?.["project"];
        if (Array.isArray(project) || graphInputError({ project }) || (projectScoped() && !project)) {
          return { status_code: 400, body: { error: "Invalid or missing graph project" } };
        }
        const detail = await describeGraphNode(kv, id, { project, cursor: cursor || undefined, limit });
        if (!detail) return { status_code: 404, body: { error: "graph node not found", id } };
        if ("error" in detail) return { status_code: 503, body: detail };
        return { status_code: 200, body: detail };
      } catch (error) {
        if (error instanceof GraphIndexError && error.message === "Invalid or expired graph posting cursor") {
          return { status_code: 400, body: { error: "Invalid or expired graph cursor" } };
        }
        return { status_code: 503, body: { error: "Graph node index is unavailable" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-node",
    config: { api_path: "/agentmemory/graph/node", http_method: "GET" },
  });

  sdk.registerFunction("api::graph-snapshot-rebuild",
    async (req: HttpRequest<{ force?: boolean; repairIndexes?: boolean }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({
          function_id: "mem::graph-snapshot-rebuild",
          payload: {
            ...(typeof req.query_params?.["project"] === "string" ? { project: req.query_params["project"] } : {}),
            ...(req.body?.force === true ? { force: true } : {}),
            ...(req.body?.repairIndexes === true ? { repairIndexes: true } : {}),
          },
        });
        return { status_code: 200, body: result };
      } catch {
        return graphDisabledResponse();
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-snapshot-rebuild",
    config: { api_path: "/agentmemory/graph/snapshot-rebuild", http_method: "POST" },
  });

  sdk.registerFunction("api::graph-reset",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({
          function_id: "mem::graph-reset",
          payload: {},
        });
        if ((result as { success?: boolean })?.success === false) return { status_code: 409, body: result };
        return { status_code: 200, body: result };
      } catch {
        return graphDisabledResponse();
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-reset",
    config: { api_path: "/agentmemory/graph/reset", http_method: "POST" },
  });

  sdk.registerFunction("api::graph-compact",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      // The HTTP adapter represents both an empty POST and invalid JSON as null.
      const length = req.headers?.["content-length"] ?? req.headers?.["Content-Length"];
      const transfer = req.headers?.["transfer-encoding"] ?? req.headers?.["Transfer-Encoding"];
      const omitted = !transfer && (length === "0" || (req.body === undefined && length === undefined));
      const body = (omitted ? req.body ?? {} : req.body) as Record<string, unknown>;
      if (!body || typeof body !== "object" || Array.isArray(body) ||
          Object.keys(req.query_params ?? {}).length > 0 ||
          Object.keys(body).some((key) => !["scope", "offset", "limit", "dryRun", "project"].includes(key))) {
        return { status_code: 400, body: { error: "Use a JSON body with only scope, offset, limit, dryRun and project" } };
      }
      const inputError = graphInputError({ project: body.project }) ?? (projectScoped() && !body.project ? "Graph project is required" : undefined);
      if (inputError) return { status_code: 400, body: { error: inputError } };
      const { scope, offset, limit, dryRun } = body;
      if (scope !== undefined && !COMPACT_SCOPES.includes(scope as GraphCompactScope)) {
        return { status_code: 400, body: { error: "scope must be nodes, edges, history or snapshot" } };
      }
      if (offset !== undefined && !(Number.isInteger(offset) && (offset as number) >= 0)) {
        return { status_code: 400, body: { error: "offset must be a non-negative integer" } };
      }
      if (limit !== undefined && !(Number.isInteger(limit) && (limit as number) >= 1)) {
        return { status_code: 400, body: { error: "limit must be a positive integer" } };
      }
      if (dryRun !== undefined && typeof dryRun !== "boolean") {
        return { status_code: 400, body: { error: "dryRun must be a boolean" } };
      }
      try {
        const result = await sdk.trigger<unknown, { success?: boolean; code?: string }>({
          function_id: "mem::graph-compact",
          payload: { scope, offset, limit, dryRun, ...(body.project !== undefined ? { project: body.project } : {}) },
        });
        if (result?.success === false) {
          if (dryRun && result.code === "pending-import") {
            return { status_code: 409, body: { error: "Graph import pending. Complete recovery before previewing compaction." } };
          }
          if (dryRun && result.code === "graph-changed") {
            return { status_code: 409, body: { error: "Graph changed during preview. Retry compaction preview." } };
          }
          return { status_code: 500, body: { error: "Graph compaction failed" } };
        }
        return { status_code: 200, body: result };
      } catch (err) {
        if (err instanceof InvocationError && err.code === "TIMEOUT") {
          return {
            status_code: 504,
            body: { error: "Graph compaction timed out; pass scope, offset and limit to run it in slices" },
          };
        }
        return { status_code: 500, body: { error: "Graph compaction failed" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-compact",
    config: { api_path: "/agentmemory/graph/compact", http_method: "POST" },
  });

  sdk.registerFunction("api::graph-extract",
    async (req: HttpRequest<{ observations: unknown[] }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (
        !Array.isArray(req.body?.observations) ||
        req.body.observations.length === 0
      ) {
        return {
          status_code: 400,
          body: { error: "observations array is required" },
        };
      }
      try {
        const result = await sdk.trigger({
          function_id: "mem::graph-extract",
          payload: { observations: req.body.observations },
        });
        return { status_code: 200, body: result };
      } catch (err) {
        if (isNotRegistered(err)) return graphDisabledResponse();
        return { status_code: 500, body: { success: false, error: `The extraction gave no result and can still be running: ${errorText(err)}. What it stores is kept.` } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-extract",
    config: { api_path: "/agentmemory/graph/extract", http_method: "POST" },
  });

  sdk.registerFunction("api::graph-build",
    async (req: HttpRequest<{ batchSize?: number; timeBudgetMs?: number; cursor?: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const cursor = req.body?.cursor;
      if (cursor !== undefined && !asNonEmptyString(cursor)) {
        return { status_code: 400, body: { error: "cursor must be the string that the previous call returned" } };
      }
      const batchSize = Math.max(1, Math.min(GRAPH_BATCH_MAX_OBSERVATIONS, Math.floor(Number(req.body?.batchSize)) || GRAPH_BATCH_MAX_OBSERVATIONS));
      const budgetMs = Math.max(1000, Math.floor(Number(req.body?.timeBudgetMs)) || GRAPH_BUILD_BUDGET_MS);
      try {
        const result = await sdk.trigger<unknown, GraphBuildResult>({
          function_id: "mem::graph-build",
          payload: { batchSize, budgetMs, ...(cursor !== undefined ? { cursor } : {}) },
        });
        return { status_code: result?.busy ? 409 : result?.success === false ? 500 : 200, body: result };
      } catch (err) {
        if (isNotRegistered(err)) return graphDisabledResponse();
        return { status_code: 500, body: { success: false, error: `The build gave no result: ${errorText(err)}. What it stored is kept. Call it again to continue.` } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-build",
    config: { api_path: "/agentmemory/graph/build", http_method: "POST" },
  });

  // Import graphify's structural graph (graphify-out/graph.json) into the
  // memory graph. Deterministic, no LLM call; idempotent via the graph
  // name-index upsert.
  sdk.registerFunction("api::graph-import-graphify",
    async (req: HttpRequest<{ path?: string; cwd?: string; project?: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const { path, cwd } = req.body ?? {};
      if (
        (path !== undefined && typeof path !== "string") ||
        (cwd !== undefined && typeof cwd !== "string")
      ) {
        return {
          status_code: 400,
          body: { error: "path and cwd must be strings when provided" },
        };
      }
      try {
        const result = await sdk.trigger({
          function_id: "mem::graph::import-graphify",
          payload: {
            ...(typeof req.body?.project === "string" ? { project: req.body.project } : {}),
            ...(path !== undefined ? { path } : {}),
            ...(cwd !== undefined ? { cwd } : {}),
          },
        });
        return { status_code: 200, body: result };
      } catch {
        return graphDisabledResponse();
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::graph-import-graphify",
    config: { api_path: "/agentmemory/graph/import-graphify", http_method: "POST" },
  });

  sdk.registerFunction("api::consolidate-pipeline",
    async (req: HttpRequest<{ tier?: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::consolidate-pipeline", payload: req.body || {},
         });
        return { status_code: 200, body: result };
      } catch {
        return consolidationDisabledResponse();
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::consolidate-pipeline",
    config: {
      api_path: "/agentmemory/consolidate-pipeline",
      http_method: "POST",
    },
  });

  sdk.registerFunction("api::team-share", 
    async (
      req: HttpRequest<{ itemId: string; itemType: string; project?: string }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.itemId || !req.body?.itemType) {
        return {
          status_code: 400,
          body: { error: "itemId and itemType are required" },
        };
      }
      try {
        const result = await sdk.trigger({ function_id: "mem::team-share", payload: req.body });
        return { status_code: 201, body: result };
      } catch {
        return { status_code: 404, body: { error: "Team memory not enabled" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::team-share",
    config: { api_path: "/agentmemory/team/share", http_method: "POST" },
  });

  sdk.registerFunction("api::team-feed", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const parsedLimit = parseOptionalInt(req.query_params?.["limit"]);
        const limit = parsedLimit ?? 20;
        const result = await sdk.trigger({ function_id: "mem::team-feed", payload: { limit } });
        return { status_code: 200, body: result };
      } catch {
        return { status_code: 404, body: { error: "Team memory not enabled" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::team-feed",
    config: { api_path: "/agentmemory/team/feed", http_method: "GET" },
  });

  sdk.registerFunction("api::team-profile", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::team-profile", payload: {} });
        return { status_code: 200, body: result };
      } catch {
        return { status_code: 404, body: { error: "Team memory not enabled" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::team-profile",
    config: { api_path: "/agentmemory/team/profile", http_method: "GET" },
  });

  sdk.registerFunction("api::audit",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const params = req.query_params || {};
      const parsedLimit = parseOptionalInt(params["limit"]);
      const dateFrom = asNonEmptyString(params["dateFrom"]);
      const dateTo = asNonEmptyString(params["dateTo"]);
      for (const [name, value] of [["dateFrom", dateFrom], ["dateTo", dateTo]] as const) {
        if (value && Number.isNaN(new Date(value).getTime())) {
          return { status_code: 400, body: { error: `invalid date: ${name}` } };
        }
      }
      const result = await sdk.trigger<unknown, AuditQueryResult>({ function_id: "mem::audit-query", payload: {
        operation: asNonEmptyString(params["operation"]),
        dateFrom,
        dateTo,
        query: asNonEmptyString(params["q"]),
        limit: Math.min(Math.max(parsedLimit ?? 50, 1), 1000),
      } });
      return {
        status_code: 200,
        body: {
          entries: result.entries,
          legacyFrozen: result.legacyFrozen,
          legacyFrozenBytes: result.legacyFrozenBytes,
          success: true,
        },
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::audit",
    config: { api_path: "/agentmemory/audit", http_method: "GET" },
  });

  sdk.registerFunction("api::governance-delete", 
    async (
      req: HttpRequest<{ memoryIds: string[]; reason?: string }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.memoryIds || !Array.isArray(req.body.memoryIds)) {
        return {
          status_code: 400,
          body: { error: "memoryIds array is required" },
        };
      }
      const { memoryIds, reason } = req.body;
      const result = await sdk.trigger({
        function_id: "mem::governance-delete",
        payload: { memoryIds, reason },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::governance-delete",
    config: {
      api_path: "/agentmemory/governance/memories",
      http_method: "DELETE",
    },
  });

  sdk.registerFunction("api::governance-bulk", 
    async (
      req: HttpRequest<{
        type?: string[];
        dateFrom?: string;
        dateTo?: string;
        project?: string;
        qualityBelow?: number;
        dryRun?: boolean;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::governance-bulk", payload: req.body || {} });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::governance-bulk",
    config: {
      api_path: "/agentmemory/governance/bulk-delete",
      http_method: "POST",
    },
  });

  sdk.registerFunction("api::snapshots", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::snapshot-list", payload: {} });
        return { status_code: 200, body: result };
      } catch {
        return { status_code: 404, body: { error: "Snapshots not enabled" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::snapshots",
    config: { api_path: "/agentmemory/snapshots", http_method: "GET" },
  });

  sdk.registerFunction("api::snapshot-create", 
    async (req: HttpRequest<{ message?: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      try {
        const result = await sdk.trigger({ function_id: "mem::snapshot-create", payload: req.body || {},
         });
        return { status_code: 201, body: result };
      } catch {
        return { status_code: 404, body: { error: "Snapshots not enabled" } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::snapshot-create",
    config: { api_path: "/agentmemory/snapshot/create", http_method: "POST" },
  });

  sdk.registerFunction("api::snapshot-restore", 
    async (req: HttpRequest<{ commitHash: string; mode?: string; force?: boolean }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (typeof req.body?.commitHash !== "string" || !req.body.commitHash) {
        return { status_code: 400, body: { error: "commitHash is required" } };
      }
      const mode = typeof req.body.mode === "string" ? req.body.mode : undefined;
      if (req.body.mode !== undefined && mode !== "merge" && mode !== "replace") {
        return { status_code: 400, body: { error: "mode must be merge or replace" } };
      }
      try {
        const result = await sdk.trigger({ function_id: "mem::snapshot-restore", payload: {
          commitHash: req.body.commitHash,
          mode,
          force: req.body.force === true,
        } });
        return { status_code: 200, body: result };
      } catch (err) {
        if (isNotRegistered(err)) return { status_code: 404, body: { error: "Snapshots not enabled" } };
        return { status_code: 500, body: {
          success: false,
          error: `The restore gave no result and can still be running: ${errorText(err)}. Before a replace changes anything, it saves the store as "Before restoring ${req.body.commitHash}", which GET /agentmemory/snapshots lists.`,
        } };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::snapshot-restore",
    config: { api_path: "/agentmemory/snapshot/restore", http_method: "POST" },
  });

  sdk.registerFunction("api::memories",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const memories = await collectAll<import("../types.js").Memory>(kv, KV.memories);
      const latest = req.query_params?.["latest"] === "true";
      // agentId filter. Request param wins, env AGENT_ID (when
      // scope=isolated) is the fallback. Shared mode keeps the tag but
      // does not restrict the list endpoint. Pass agentId=* to opt out
      // of the env scope entirely. includeOrphans=true surfaces
      // pre-AGENT_ID memories whose agentId is undefined.
      const normalizedAgentId =
        typeof req.query_params?.["agentId"] === "string"
          ? req.query_params["agentId"].trim()
          : undefined;
      const wildcardAgent = normalizedAgentId === "*";
      const explicitAgentId =
        normalizedAgentId && !wildcardAgent ? normalizedAgentId : undefined;
      const includeOrphans =
        req.query_params?.["includeOrphans"] === "true";
      const filterAgentId = wildcardAgent
        ? undefined
        : explicitAgentId ?? (isAgentScopeIsolated() ? getAgentId() : undefined);
      let filtered = latest ? memories.filter((m) => m.isLatest) : memories;
      if (filterAgentId) {
        filtered = filtered.filter(
          (m) =>
            m.agentId === filterAgentId ||
            (includeOrphans && m.agentId === undefined),
        );
      }
      const facets =
        req.query_params?.["facets"] === "true" ? memoryFacets(filtered) : undefined;
      const listQuery = parseListQuery(req.query_params);
      if (listQuery.project) filtered = filtered.filter((m) => m.project === listQuery.project);
      if (listQuery.type) filtered = filtered.filter((m) => m.type === listQuery.type);
      const rawFromSession = asNonEmptyString(req.query_params?.["sessionId"]);
      const fromSession = rawFromSession ? safeSessionId(rawFromSession) : null;
      if (fromSession) {
        const needsObservations = filtered.some(
          (m) => !(m.sessionIds ?? []).includes(fromSession) && (m.sourceObservationIds?.length ?? 0) > 0,
        );
        const sessionObsIds = needsObservations
          ? new Set(
              (await kv.list<CompressedObservation>(KV.observations(fromSession)).catch(() => []))
                .map((o) => o.id),
            )
          : new Set<string>();
        filtered = filtered.filter(
          (m) =>
            (m.sessionIds ?? []).includes(fromSession) ||
            (m.sourceObservationIds ?? []).some((id) => sessionObsIds.has(id)),
        );
      }
      let searchMode: "hybrid" | "keyword" | undefined;
      if (listQuery.q) {
        const ranked = await rankMemoryIds(listQuery.q, LIST_PAGE_MAX);
        searchMode = ranked.mode;
        const byId = new Map(filtered.map((m) => [m.id, m]));
        filtered = ranked.ids
          .map((id) => byId.get(id))
          .filter((m): m is import("../types.js").Memory => m !== undefined);
      }

      // viewer + `agentmemory status` were hitting this endpoint to
      // count memories. On a real corpus (8K+ memories) the unbounded
      // response either timed out at the iii engine boundary ("Invocation
      // stopped") or arrived too large for the viewer to render — so the
      // UI showed 0 memories despite a healthy store. Two opt-in modes:
      //   ?count=true       — totals only, no payload
      //   ?limit=N&offset=M — page slice (default unlimited for back-compat)
      if (req.query_params?.["count"] === "true") {
        // Match the SAME scope that the list path applies — returning
        // unfiltered totals here would leak cross-agent counts to a
        // caller that's blocked from the underlying rows.
        return {
          status_code: 200,
          body: {
            total: filtered.length,
            latestCount: filtered.filter((m) => m.isLatest).length,
          },
        };
      }

      const rawLimit = req.query_params?.["limit"];
      const rawOffset = req.query_params?.["offset"];
      const parsedLimit =
        typeof rawLimit === "string" ? Number(rawLimit) : Number.NaN;
      const parsedOffset =
        typeof rawOffset === "string" ? Number(rawOffset) : Number.NaN;
      const limit =
        Number.isInteger(parsedLimit) && parsedLimit > 0
          ? Math.min(parsedLimit, 5000)
          : undefined;
      const offset =
        Number.isInteger(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
      let sliced = filtered;
      let nextCursor: string | null = null;
      if (listQuery.q) {
        if (limit !== undefined || listQuery.cursor) {
          const paged = pageByOffset(
            filtered,
            listQuery.cursor ?? (offset > 0 ? encodeCursor({ offset }) : undefined),
            limit ?? LIST_PAGE_MAX,
          );
          sliced = paged.page;
          nextCursor = paged.nextCursor;
        }
      } else {
        sortByKeyDesc(filtered, memorySortKey, (m) => m.id);
        if (listQuery.cursor) {
          const paged = pageAfterCursor(
            filtered,
            memorySortKey,
            (m) => m.id,
            listQuery.cursor,
            limit ?? LIST_PAGE_MAX,
          );
          sliced = paged.page;
          nextCursor = paged.nextCursor;
        } else if (limit !== undefined) {
          sliced = filtered.slice(offset, offset + limit);
          const last = sliced[sliced.length - 1];
          nextCursor =
            last && offset + limit < filtered.length
              ? encodeCursor({ key: memorySortKey(last), id: last.id })
              : null;
        }
      }

      const body = {
        memories: sliced,
        total: filtered.length,
        offset,
        limit: limit ?? null,
        nextCursor,
        ...(searchMode ? { search: { query: listQuery.q, mode: searchMode } } : {}),
        ...(facets ? { facets } : {}),
      };
      const oversized = checkPayloadFrameSize(body, "use ?limit and ?cursor to page");
      if (oversized) return { status_code: 413, body: oversized };
      return { status_code: 200, body };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::memories",
    config: { api_path: "/agentmemory/memories", http_method: "GET" },
  });

  sdk.registerFunction("api::memory-by-id",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const id = req.path_params?.["id"];
      if (!id || typeof id !== "string") {
        return { status_code: 400, body: { error: "id path parameter is required" } };
      }
      const memory = await kv.get<import("../types.js").Memory>(KV.memories, id);
      if (!memory) {
        return { status_code: 404, body: { error: `memory not found: ${id}` } };
      }
      return { status_code: 200, body: { memory } };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::memory-by-id",
    config: { api_path: "/agentmemory/memories/:id", http_method: "GET" },
  });

  sdk.registerFunction("api::semantic-list",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const page = await listRecordPage<import("../types.js").SemanticMemory>(kv, KV.semantic, req.query_params);
      const body = { semantic: page.items, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
      const oversized = checkPayloadFrameSize(body, "use ?limit and ?cursor to page");
      if (oversized) return { status_code: 413, body: oversized };
      return { status_code: 200, body };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::semantic-list",
    config: { api_path: "/agentmemory/semantic", http_method: "GET" },
  });

  sdk.registerFunction("api::procedural-list",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const page = await listRecordPage<import("../types.js").ProceduralMemory>(kv, KV.procedural, req.query_params);
      const body = { procedural: page.items, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
      const oversized = checkPayloadFrameSize(body, "use ?limit and ?cursor to page");
      if (oversized) return { status_code: 413, body: oversized };
      return { status_code: 200, body };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::procedural-list",
    config: { api_path: "/agentmemory/procedural", http_method: "GET" },
  });

  const consolidationStatus = createConsolidationStatusReader(kv);

  sdk.registerFunction("api::consolidation-status",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      return { status_code: 200, body: await consolidationStatus() };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::consolidation-status",
    config: { api_path: "/agentmemory/consolidation/status", http_method: "GET" },
  });

  sdk.registerFunction("api::relations-list",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const relations = await collectAll<import("../types.js").MemoryRelation>(kv, KV.relations);
      const body = { relations };
      const oversized = checkPayloadFrameSize(body, "export relations with /mesh/export, which pages");
      if (oversized) return { status_code: 413, body: oversized };
      return { status_code: 200, body };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::relations-list",
    config: { api_path: "/agentmemory/relations", http_method: "GET" },
  });

  sdk.registerFunction("api::vision-search",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const queryText = asNonEmptyString(body["queryText"]);
      const queryImageRef = asNonEmptyString(body["queryImageRef"]);
      const queryImageBase64 = asNonEmptyString(body["queryImageBase64"]);
      const sessionId = asNonEmptyString(body["sessionId"]);
      if (!queryText && !queryImageRef && !queryImageBase64) {
        return {
          status_code: 400,
          body: { error: "queryText, queryImageRef, or queryImageBase64 required" },
        };
      }
      const topKRaw = body["topK"] ?? body["limit"];
      const topKParsed = parseOptionalPositiveInt(topKRaw);
      if (topKParsed === null) {
        return { status_code: 400, body: { error: "topK must be a positive integer" } };
      }
      const payload: Record<string, unknown> = {};
      if (queryText) payload["queryText"] = queryText;
      if (queryImageRef) payload["queryImageRef"] = queryImageRef;
      if (queryImageBase64) payload["queryImageBase64"] = queryImageBase64;
      if (sessionId) payload["sessionId"] = sessionId;
      if (topKParsed !== undefined) payload["topK"] = Math.min(50, topKParsed);
      const result = await sdk.trigger({ function_id: "mem::vision-search", payload });
      const resp = result as { success?: boolean; error?: string };
      if (resp?.success === false) {
        return { status_code: resp.error?.includes("disabled") ? 503 : 400, body: resp };
      }
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::vision-search",
    config: { api_path: "/agentmemory/vision-search", http_method: "POST" },
  });

  sdk.registerFunction("api::vision-embed",
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const imageRef = asNonEmptyString(body["imageRef"]);
      const sessionId = asNonEmptyString(body["sessionId"]);
      const observationId = asNonEmptyString(body["observationId"]);
      if (!imageRef) {
        return { status_code: 400, body: { error: "imageRef is required" } };
      }
      const payload: Record<string, unknown> = { imageRef };
      if (sessionId) payload["sessionId"] = sessionId;
      if (observationId) payload["observationId"] = observationId;
      const result = await sdk.trigger({ function_id: "mem::vision-embed", payload });
      const resp = result as { success?: boolean; error?: string };
      if (resp?.success === false) {
        return { status_code: resp.error?.includes("disabled") ? 503 : 400, body: resp };
      }
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::vision-embed",
    config: { api_path: "/agentmemory/vision-embed", http_method: "POST" },
  });

  sdk.registerFunction("api::slot-list", async (req: HttpRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    const result = await sdk.trigger({ function_id: "mem::slot-list", payload: {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-list",
    config: { api_path: "/agentmemory/slots", http_method: "GET" },
  });

  sdk.registerFunction("api::slot-get", async (req: HttpRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    const label = asNonEmptyString(req.query_params?.["label"]);
    if (!label) return { status_code: 400, body: { error: "label query param required" } };
    const result = await sdk.trigger({ function_id: "mem::slot-get", payload: { label } });
    const resp = result as { success?: boolean; error?: string };
    if (resp?.success === false) {
      return { status_code: resp.error?.includes("not found") ? 404 : 400, body: resp };
    }
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-get",
    config: { api_path: "/agentmemory/slot", http_method: "GET" },
  });

  sdk.registerFunction("api::slot-create", async (req: HttpRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = asNonEmptyString(body["label"]);
    if (!label) return { status_code: 400, body: { error: "label required" } };
    // Reject malformed inputs instead of silently dropping them.
    if (body["content"] !== undefined && typeof body["content"] !== "string") {
      return { status_code: 400, body: { error: "content must be a string" } };
    }
    if (body["description"] !== undefined && typeof body["description"] !== "string") {
      return { status_code: 400, body: { error: "description must be a string" } };
    }
    if (body["pinned"] !== undefined && typeof body["pinned"] !== "boolean") {
      return { status_code: 400, body: { error: "pinned must be a boolean" } };
    }
    if (
      body["scope"] !== undefined &&
      body["scope"] !== "project" &&
      body["scope"] !== "global"
    ) {
      return { status_code: 400, body: { error: "scope must be 'project' or 'global'" } };
    }
    const sizeLimit = parseOptionalPositiveInt(body["sizeLimit"]);
    if (sizeLimit === null) {
      return { status_code: 400, body: { error: "sizeLimit must be a positive integer" } };
    }
    if (sizeLimit !== undefined && sizeLimit > 20000) {
      return { status_code: 400, body: { error: "sizeLimit must be <= 20000" } };
    }
    const payload: Record<string, unknown> = { label };
    if (typeof body["content"] === "string") payload["content"] = body["content"];
    if (typeof body["description"] === "string") payload["description"] = body["description"];
    if (sizeLimit !== undefined) payload["sizeLimit"] = sizeLimit;
    if (typeof body["pinned"] === "boolean") payload["pinned"] = body["pinned"];
    if (body["scope"] === "project" || body["scope"] === "global") payload["scope"] = body["scope"];
    const result = await sdk.trigger({ function_id: "mem::slot-create", payload });
    const resp = result as { success?: boolean; error?: string };
    if (resp?.success === false) {
      return { status_code: resp.error?.includes("exists") ? 409 : 400, body: resp };
    }
    return { status_code: 201, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-create",
    config: { api_path: "/agentmemory/slot", http_method: "POST" },
  });

  sdk.registerFunction("api::slot-append", async (req: HttpRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = asNonEmptyString(body["label"]);
    const text = typeof body["text"] === "string" ? body["text"] : null;
    if (!label || !text) return { status_code: 400, body: { error: "label and text required" } };
    const result = await sdk.trigger({ function_id: "mem::slot-append", payload: { label, text } });
    const resp = result as { success?: boolean; error?: string };
    if (resp?.success === false) {
      const notFound = resp.error?.includes("not found");
      const overLimit = resp.error?.includes("exceed");
      return { status_code: notFound ? 404 : overLimit ? 413 : 400, body: resp };
    }
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-append",
    config: { api_path: "/agentmemory/slot/append", http_method: "POST" },
  });

  sdk.registerFunction("api::slot-replace", async (req: HttpRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const label = asNonEmptyString(body["label"]);
    const content = body["content"];
    if (!label || typeof content !== "string") {
      return { status_code: 400, body: { error: "label and content (string) required" } };
    }
    const result = await sdk.trigger({ function_id: "mem::slot-replace", payload: { label, content } });
    const resp = result as { success?: boolean; error?: string };
    if (resp?.success === false) {
      const notFound = resp.error?.includes("not found");
      const overLimit = resp.error?.includes("exceed");
      return { status_code: notFound ? 404 : overLimit ? 413 : 400, body: resp };
    }
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-replace",
    config: { api_path: "/agentmemory/slot/replace", http_method: "POST" },
  });

  sdk.registerFunction("api::slot-delete", async (req: HttpRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    const label = asNonEmptyString(req.query_params?.["label"]);
    if (!label) return { status_code: 400, body: { error: "label query param required" } };
    const result = await sdk.trigger({ function_id: "mem::slot-delete", payload: { label } });
    const resp = result as { success?: boolean; error?: string };
    if (resp?.success === false) {
      return { status_code: resp.error?.includes("not found") ? 404 : 400, body: resp };
    }
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-delete",
    config: { api_path: "/agentmemory/slot", http_method: "DELETE" },
  });

  sdk.registerFunction("api::slot-reflect", async (req: HttpRequest): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!isSlotsEnabled()) return slotsDisabledResponse();
    if (!isReflectEnabled()) return reflectDisabledResponse();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawSessionId = asNonEmptyString(body["sessionId"]);
    if (!rawSessionId) return { status_code: 400, body: { error: "sessionId required" } };
    const sessionId = safeSessionId(rawSessionId);
    const maxObservations = parseOptionalPositiveInt(body["maxObservations"]);
    if (maxObservations === null) return { status_code: 400, body: { error: "maxObservations must be a positive integer" } };
    const payload: Record<string, unknown> = { sessionId };
    if (maxObservations !== undefined) payload["maxObservations"] = maxObservations;
    const result = await sdk.trigger({ function_id: "mem::slot-reflect", payload });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({
    type: "http",
    function_id: "api::slot-reflect",
    config: { api_path: "/agentmemory/slot/reflect", http_method: "POST" },
  });

  sdk.registerFunction("api::action-create",
    async (
      req: HttpRequest<{
        title: string;
        description?: string;
        priority?: number;
        createdBy?: string;
        project?: string;
        tags?: string[];
        parentId?: string;
        edges?: Array<{ type: string; targetActionId: string }>;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.title) {
        return { status_code: 400, body: { error: "title is required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::action-create", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::action-create",
    config: { api_path: "/agentmemory/actions", http_method: "POST" },
  });

  sdk.registerFunction("api::action-update", 
    async (
      req: HttpRequest<{
        actionId: string;
        status?: string;
        title?: string;
        description?: string;
        priority?: number;
        result?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.actionId) {
        return { status_code: 400, body: { error: "actionId is required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::action-update", payload: req.body });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::action-update",
    config: { api_path: "/agentmemory/actions/update", http_method: "POST" },
  });

  sdk.registerFunction("api::action-list", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const listQuery = parseListQuery(req.query_params);
      const result = await sdk.trigger({ function_id: "mem::action-list", payload: {
        status: req.query_params?.["status"],
        project: req.query_params?.["project"],
        parentId: req.query_params?.["parentId"],
        limit: listQuery.limit,
        cursor: listQuery.cursor,
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::action-list",
    config: { api_path: "/agentmemory/actions", http_method: "GET" },
  });

  sdk.registerFunction("api::action-get", 
    async (req: HttpRequest<{ actionId: string }>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const actionId = req.query_params?.["actionId"] as string;
      if (!actionId) {
        return { status_code: 400, body: { error: "actionId required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::action-get", payload: { actionId } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::action-get",
    config: { api_path: "/agentmemory/actions/get", http_method: "GET" },
  });

  sdk.registerFunction("api::action-edge", 
    async (
      req: HttpRequest<{
        sourceActionId: string;
        targetActionId: string;
        type: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.sourceActionId || !req.body?.targetActionId || !req.body?.type) {
        return { status_code: 400, body: { error: "sourceActionId, targetActionId, and type are required" } };
      }
      const result = await sdk.trigger<typeof req.body, { success: boolean; error?: string }>({
        function_id: "mem::action-edge-create",
        payload: req.body,
      });
      if (!result.success) return { status_code: 400, body: result };
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::action-edge",
    config: { api_path: "/agentmemory/actions/edges", http_method: "POST" },
  });

  sdk.registerFunction("api::frontier", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const parsedLimit = parseOptionalInt(req.query_params?.["limit"]);
      const result = await sdk.trigger({ function_id: "mem::frontier", payload: {
        project: req.query_params?.["project"],
        agentId: req.query_params?.["agentId"],
        limit: parsedLimit,
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::frontier",
    config: { api_path: "/agentmemory/frontier", http_method: "GET" },
  });

  sdk.registerFunction("api::next", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::next", payload: {
        project: req.query_params?.["project"],
        agentId: req.query_params?.["agentId"],
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::next",
    config: { api_path: "/agentmemory/next", http_method: "GET" },
  });

  sdk.registerFunction("api::lease-acquire", 
    async (
      req: HttpRequest<{ actionId: string; agentId: string; ttlMs?: number }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.actionId || !req.body?.agentId) {
        return { status_code: 400, body: { error: "actionId and agentId are required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::lease-acquire", payload: req.body });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::lease-acquire",
    config: { api_path: "/agentmemory/leases/acquire", http_method: "POST" },
  });

  sdk.registerFunction("api::lease-release", 
    async (
      req: HttpRequest<{ actionId: string; agentId: string; result?: string; leaseId?: string }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.actionId || !req.body?.agentId) {
        return { status_code: 400, body: { error: "actionId and agentId are required" } };
      }
      if (req.body.leaseId !== undefined && (typeof req.body.leaseId !== "string" || req.body.leaseId.length === 0)) {
        return { status_code: 400, body: { error: "leaseId must be a non-empty string" } };
      }
      if (req.body.result !== undefined && typeof req.body.result !== "string") {
        return { status_code: 400, body: { error: "result must be a string" } };
      }
      const { actionId, agentId, result: releaseResult, leaseId } = req.body;
      const result = await sdk.trigger({
        function_id: "mem::lease-release",
        payload: { actionId, agentId, result: releaseResult, leaseId },
      });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::lease-release",
    config: { api_path: "/agentmemory/leases/release", http_method: "POST" },
  });

  sdk.registerFunction("api::lease-renew", 
    async (
      req: HttpRequest<{ actionId: string; agentId: string; ttlMs?: number }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.actionId || !req.body?.agentId) {
        return { status_code: 400, body: { error: "actionId and agentId are required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::lease-renew", payload: req.body });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::lease-renew",
    config: { api_path: "/agentmemory/leases/renew", http_method: "POST" },
  });

  sdk.registerFunction("api::routine-create",
    async (req: HttpRequest<Partial<CreateRoutineInput>>): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (
        typeof req.body?.name !== "string" || !req.body.name.trim() ||
        !Array.isArray(req.body.steps) || req.body.steps.length === 0
      ) {
        return {
          status_code: 400,
          body: { error: "name and steps are required" },
        };
      }
      const { name, description, steps, tags, frozen, sourceProceduralIds } = req.body;
      const result = await sdk.trigger<CreateRoutineInput, { success: boolean; error?: string }>({
        function_id: "mem::routine-create",
        payload: { name, description, steps, tags, frozen, sourceProceduralIds },
      });
      if (!result.success) return { status_code: 400, body: result };
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::routine-create",
    config: { api_path: "/agentmemory/routines", http_method: "POST" },
  });

  sdk.registerFunction("api::routine-list", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::routine-list", payload: {
        frozen: req.query_params?.["frozen"] === "true" ? true : undefined,
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::routine-list",
    config: { api_path: "/agentmemory/routines", http_method: "GET" },
  });

  sdk.registerFunction("api::routine-run", 
    async (
      req: HttpRequest<RunRoutineInput>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.routineId) {
        return { status_code: 400, body: { error: "routineId is required" } };
      }
      const { routineId, project, initiatedBy, overrides } = req.body;
      const result = await sdk.trigger<RunRoutineInput, { success: boolean; error?: string }>({
        function_id: "mem::routine-run",
        payload: { routineId, project, initiatedBy, overrides },
      });
      if (!result.success) return { status_code: 400, body: result };
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::routine-run",
    config: { api_path: "/agentmemory/routines/run", http_method: "POST" },
  });

  sdk.registerFunction("api::routine-status", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const runId = req.query_params?.["runId"] as string;
      if (!runId) {
        return { status_code: 400, body: { error: "runId query param required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::routine-status", payload: { runId } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::routine-status",
    config: { api_path: "/agentmemory/routines/status", http_method: "GET" },
  });

  sdk.registerFunction("api::signal-send", 
    async (
      req: HttpRequest<{
        from: string;
        to?: string;
        content: string;
        type?: string;
        replyTo?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.from || !req.body?.content) {
        return { status_code: 400, body: { error: "from and content are required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::signal-send", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::signal-send",
    config: { api_path: "/agentmemory/signals/send", http_method: "POST" },
  });

  sdk.registerFunction("api::signal-read", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const agentId = req.query_params?.["agentId"] as string;
      if (!agentId) {
        return { status_code: 400, body: { error: "agentId query param required" } };
      }
      const limit = parseOptionalPositiveInt(req.query_params?.["limit"]);
      if (limit === null) {
        return { status_code: 400, body: { error: "limit must be a positive integer" } };
      }
      const result = await sdk.trigger({ function_id: "mem::signal-read", payload: {
        agentId,
        unreadOnly: req.query_params?.["unreadOnly"] === "true",
        threadId: req.query_params?.["threadId"],
        limit,
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::signal-read",
    config: { api_path: "/agentmemory/signals", http_method: "GET" },
  });

  sdk.registerFunction("api::checkpoint-create", 
    async (
      req: HttpRequest<{
        name: string;
        description?: string;
        type?: string;
        linkedActionIds?: string[];
        expiresInMs?: number;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.name) {
        return { status_code: 400, body: { error: "name is required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::checkpoint-create", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::checkpoint-create",
    config: { api_path: "/agentmemory/checkpoints", http_method: "POST" },
  });

  sdk.registerFunction("api::checkpoint-resolve", 
    async (
      req: HttpRequest<{
        checkpointId: string;
        status: string;
        resolvedBy?: string;
        result?: unknown;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.checkpointId || !req.body?.status) {
        return { status_code: 400, body: { error: "checkpointId and status are required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::checkpoint-resolve", payload: req.body });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::checkpoint-resolve",
    config: { api_path: "/agentmemory/checkpoints/resolve", http_method: "POST" },
  });

  sdk.registerFunction("api::checkpoint-list", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::checkpoint-list", payload: {
        status: req.query_params?.["status"],
        type: req.query_params?.["type"],
      } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::checkpoint-list",
    config: { api_path: "/agentmemory/checkpoints", http_method: "GET" },
  });

  sdk.registerFunction("api::mesh-register", 
    async (
      req: HttpRequest<{ url: string; name: string; sharedScopes?: string[] }>,
    ): Promise<Response> => {
      const secretErr = requireConfiguredSecret(secret, "mesh");
      if (secretErr) return secretErr;
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      if (!req.body?.url || !req.body?.name) {
        return { status_code: 400, body: { error: "url and name are required" } };
      }
      const result = await sdk.trigger({ function_id: "mem::mesh-register", payload: req.body });
      return { status_code: 201, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::mesh-register",
    config: { api_path: "/agentmemory/mesh/peers", http_method: "POST" },
  });

  sdk.registerFunction("api::mesh-list", 
    async (req: HttpRequest): Promise<Response> => {
      const secretErr = requireConfiguredSecret(secret, "mesh");
      if (secretErr) return secretErr;
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::mesh-list", payload: {} });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::mesh-list",
    config: { api_path: "/agentmemory/mesh/peers", http_method: "GET" },
  });

  sdk.registerFunction("api::mesh-sync", 
    async (
      req: HttpRequest<{ peerId?: string; direction?: string }>,
    ): Promise<Response> => {
      const secretErr = requireConfiguredSecret(secret, "mesh");
      if (secretErr) return secretErr;
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::mesh-sync", payload: req.body || {} });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::mesh-sync",
    config: { api_path: "/agentmemory/mesh/sync", http_method: "POST" },
  });

  sdk.registerFunction("api::mesh-receive", 
    async (req: HttpRequest): Promise<Response> => {
      const secretErr = requireConfiguredSecret(secret, "mesh");
      if (secretErr) return secretErr;
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const result = await sdk.trigger({ function_id: "mem::mesh-receive", payload: req.body || {} });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::mesh-receive",
    config: { api_path: "/agentmemory/mesh/receive", http_method: "POST" },
  });

  sdk.registerFunction("api::mesh-export", 
    async (req: HttpRequest): Promise<Response> => {
      const secretErr = requireConfiguredSecret(secret, "mesh");
      if (secretErr) return secretErr;
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const since = req.query_params?.["since"] as string;
      if (since) {
        const parsed = new Date(since).getTime();
        if (Number.isNaN(parsed)) {
          return { status_code: 400, body: { error: "Invalid 'since' date format" } };
        }
      }
      const project = req.query_params?.["project"] as string | undefined;
      const rawLimit = Number(req.query_params?.["limit"]);
      const pageLimit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(Math.floor(rawLimit), 5000) : 500;
      const cursorRaw = req.query_params?.["cursor"] as string | undefined;
      const paged = req.query_params?.["limit"] !== undefined || cursorRaw !== undefined;
      const requested = req.query_params?.["collections"];
      if (requested !== undefined && typeof requested !== "string") {
        return { status_code: 400, body: { error: "collections must be a comma-separated string" } };
      }
      const selected = requested?.split(",");
      const include = (name: string) => !selected || selected.includes(name);
      if (req.query_params?.["capabilities"] === "1") {
        return { status_code: 200, body: { graphSync: "v2", graphProtocol: projectScoped() ? "project-v1" : "global", provenance: allSources() ? "all" : "bounded" } };
      }
      let scopedGraph = false;
      let needsFull = false;
      let needsV2 = false;
      const sinceTime = since ? new Date(since).getTime() : 0;
      const df = <T>(items: T[], field: "updatedAt" | "createdAt") =>
        items.filter((i) => new Date((i as Record<string, unknown>)[field] as string).getTime() > sinceTime);
      let memories = await collectAll<import("../types.js").Memory>(kv, KV.memories);
      let actions = await kv.list<import("../types.js").Action>(KV.actions);
      if (project) {
        memories = memories.filter((m) => m.project === project);
        actions = actions.filter((a) => a.project === project);
      }
      const collections: Array<[string, unknown[]]> = [
        ["memories", df(memories, "updatedAt")],
        ["actions", df(actions, "updatedAt")],
      ];
      if (!project) {
        const graphState = await pinGraphState(kv);
        const semantic = await collectAll<import("../types.js").SemanticMemory>(kv, KV.semantic);
        const procedural = await collectAll<import("../types.js").ProceduralMemory>(kv, KV.procedural);
        const relations = await collectAll<import("../types.js").MemoryRelation>(kv, KV.relations);
        const { graphNodes, graphEdges } = await meshGraphDelta(graphState, sinceTime, include("graph:nodes"), include("graph:edges"));
        needsV2 = requiresGraphSyncV2(graphNodes, graphEdges, sinceTime);
        scopedGraph = projectScoped() && graphNodes.length + graphEdges.length > 0;
        needsFull = [...graphNodes, ...graphEdges].some(row => row.sourceObservationIds?.length > 32);
        collections.push(
          ["semantic", df(semantic, "updatedAt")],
          ["procedural", df(procedural, "updatedAt")],
          ["relations", df(relations, "createdAt")],
          ["graphNodes", graphNodes],
          ["graphEdges", graphEdges],
        );
      }
      if (needsV2 && req.query_params?.["graphSync"] !== "v2") {
        return { status_code: 409, body: { error: "Upgrade the receiver to graphSync v2 before syncing graph revisions." } };
      }
      if (needsFull && req.query_params?.["provenance"] !== "all") {
        return { status_code: 409, body: { error: "Full graph provenance requires an all-mode receiver." } };
      }
      if (scopedGraph && req.query_params?.["graphProtocol"] !== "project-v1") {
        return { status_code: 409, body: { error: "Project graph sync requires a project-v1 receiver." } };
      }
      for (const entry of collections) {
        if (entry[0] !== "graphNodes" && entry[0] !== "graphEdges" && !include(entry[0])) entry[1] = [];
      }
      const rowId = (row: unknown) => {
        const r = row as { id?: unknown; sourceId?: unknown; targetId?: unknown; type?: unknown };
        if (r.id !== undefined && r.id !== null) {
          if (projectScoped() && "sourceObservationIds" in r && ("properties" in r || "sourceNodeId" in r)) {
            return archiveGraphKey(row as { id: string });
          }
          return String(r.id);
        }
        if (r.sourceId !== undefined) return `${String(r.sourceId)}:${String(r.targetId)}:${String(r.type)}`;
        return "";
      };
      for (const [, rows] of collections) {
        rows.sort((a, b) => (rowId(a) < rowId(b) ? -1 : rowId(a) > rowId(b) ? 1 : 0));
      }
      let cursorPos: { c: number; after?: string } | null = null;
      if (cursorRaw) {
        try {
          const parsed = JSON.parse(Buffer.from(cursorRaw, "base64url").toString("utf8"));
          if (
            parsed && typeof parsed === "object" &&
            Number.isInteger(parsed.c) && parsed.c >= 0 && parsed.c < collections.length &&
            (parsed.after === undefined || typeof parsed.after === "string")
          ) {
            cursorPos = { c: parsed.c, ...(parsed.after !== undefined ? { after: parsed.after } : {}) };
          }
        } catch {}
        if (!cursorPos) return { status_code: 400, body: { error: "invalid_cursor" } };
      }
      for (const [name, rows] of collections) {
        const unexportable = rows.some((row) => payloadByteLength(row) > SAFE_PAYLOAD_BYTES);
        if (unexportable) {
          return { status_code: 413, body: oversizedPayloadError(SAFE_PAYLOAD_BYTES + 1, `use ?since, ?project, or ?collections to exclude the oversized ${name} record`) };
        }
      }
      if (!paged) {
        const full: Record<string, unknown> = Object.fromEntries(collections);
        if (scopedGraph) full.graphScope = "project";
        if (needsFull) full.graphProvenance = "all";
        const oversized = checkPayloadFrameSize(
          full,
          "use ?limit and ?cursor to page, ?since to fetch only changes after a timestamp, or ?project to scope the export",
        );
        if (oversized) return { status_code: 413, body: oversized };
        return { status_code: 200, body: full };
      }
      let limit = pageLimit;
      let body: Record<string, unknown> = {};
      let nextCursor: string | undefined;
      for (;;) {
        body = Object.fromEntries(collections.map(([name]) => [name, []]));
        if (scopedGraph) body.graphScope = "project";
        if (needsFull) body.graphProvenance = "all";
        nextCursor = undefined;
        let remaining = limit;
        let ci = cursorPos ? cursorPos.c : 0;
        let after = cursorPos?.after;
        for (; ci < collections.length && remaining > 0; ci++) {
          const [name, rows] = collections[ci]!;
          let start = 0;
          if (after !== undefined) {
            const resumeAfter = after;
            start = rows.findIndex((row) => rowId(row) > resumeAfter);
            if (start < 0) { after = undefined; continue; }
          }
          const take = Math.min(remaining, rows.length - start);
          const slice = take > 0 ? rows.slice(start, start + take) : [];
          body[name] = slice;
          remaining -= take;
          after = undefined;
          if (start + take < rows.length) {
            nextCursor = Buffer.from(JSON.stringify({ c: ci, after: rowId(slice[slice.length - 1]) })).toString("base64url");
            break;
          }
        }
        if (!nextCursor && remaining === 0) {
          for (let c = ci; c < collections.length; c++) {
            if (collections[c]![1].length > 0) {
              nextCursor = Buffer.from(JSON.stringify({ c })).toString("base64url");
              break;
            }
          }
        }
        const oversized = checkPayloadFrameSize(
          body,
          "use ?since to fetch only changes after a timestamp, ?cursor to page, or ?project to scope the export",
        );
        if (!oversized) break;
        if (limit <= 1) return { status_code: 413, body: oversized };
        limit = Math.max(1, Math.floor(limit / 2));
      }
      if (nextCursor) body.nextCursor = nextCursor;
      return { status_code: 200, body };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::mesh-export",
    config: { api_path: "/agentmemory/mesh/export", http_method: "GET" },
  });

  sdk.registerFunction("api::flow-compress", 
    async (
      req: HttpRequest<{
        runId?: string;
        actionIds?: string[];
        project?: string;
        agentId?: string;
      }>,
    ): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const body = req.body ?? {};
      try {
        const result = await sdk.trigger({
          function_id: "mem::flow-compress",
          payload: { runId: body.runId, actionIds: body.actionIds, project: body.project, agentId: body.agentId },
        });
        return { status_code: 200, body: result };
      } catch {
        return {
          status_code: 404,
          body: { error: "Flow compression requires a provider" },
        };
      }
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::flow-compress",
    config: { api_path: "/agentmemory/flow/compress", http_method: "POST" },
  });

  sdk.registerFunction("api::branch-detect", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const cwd = (req.query_params?.["cwd"] as string) || process.cwd();
      const result = await sdk.trigger({ function_id: "mem::detect-worktree", payload: { cwd } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::branch-detect",
    config: { api_path: "/agentmemory/branch/detect", http_method: "GET" },
  });

  sdk.registerFunction("api::branch-worktrees", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const cwd = (req.query_params?.["cwd"] as string) || process.cwd();
      const result = await sdk.trigger({ function_id: "mem::list-worktrees", payload: { cwd } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::branch-worktrees",
    config: { api_path: "/agentmemory/branch/worktrees", http_method: "GET" },
  });

  sdk.registerFunction("api::branch-sessions", 
    async (req: HttpRequest): Promise<Response> => {
      const authErr = checkAuth(req, secret);
      if (authErr) return authErr;
      const cwd = (req.query_params?.["cwd"] as string) || process.cwd();
      const result = await sdk.trigger({ function_id: "mem::branch-sessions", payload: { cwd } });
      return { status_code: 200, body: result };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::branch-sessions",
    config: { api_path: "/agentmemory/branch/sessions", http_method: "GET" },
  });

  sdk.registerFunction("api::viewer", 
    async (req: HttpRequest): Promise<Response> => {
      const denied = checkAuth(req, secret);
      if (denied) {
        const viewerUrl = statusViewerUrl(req, getBoundViewerPort());
        if (denied.status_code === 401 && viewerUrl.startsWith("http")) {
          return { status_code: 302, headers: { Location: viewerUrl.replace(/#health$/, "") }, body: "" };
        }
        return denied;
      }
      const rendered = renderViewerDocument();
      if (rendered.found) {
        return {
          status_code: 200,
          headers: {
            "Content-Type": "text/html",
            "Content-Security-Policy": rendered.csp,
          },
          body: rendered.html,
        };
      }
      return {
        status_code: 404,
        headers: {
          "Content-Type": "text/html",
        },
        body: "<!DOCTYPE html><html><body><h1>agentmemory</h1><p>viewer not found</p></body></html>",
      };
    },
  );
  sdk.registerTrigger({
    type: "http",
    function_id: "api::viewer",
    config: { api_path: "/agentmemory/viewer", http_method: "GET" },
  });

  sdk.registerFunction("api::sentinel-create",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.name) return { status_code: 400, body: { error: "name is required" } };
    const result = await sdk.trigger({ function_id: "mem::sentinel-create", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sentinel-create", config: { api_path: "/agentmemory/sentinels", http_method: "POST" } });

  sdk.registerFunction("api::sentinel-trigger",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.sentinelId) return { status_code: 400, body: { error: "sentinelId is required" } };
    const result = await sdk.trigger({ function_id: "mem::sentinel-trigger", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sentinel-trigger", config: { api_path: "/agentmemory/sentinels/trigger", http_method: "POST" } });

  sdk.registerFunction("api::sentinel-check",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const result = await sdk.trigger({ function_id: "mem::sentinel-check", payload: {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sentinel-check", config: { api_path: "/agentmemory/sentinels/check", http_method: "POST" } });

  sdk.registerFunction("api::sentinel-cancel",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.sentinelId) return { status_code: 400, body: { error: "sentinelId is required" } };
    const result = await sdk.trigger({ function_id: "mem::sentinel-cancel", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sentinel-cancel", config: { api_path: "/agentmemory/sentinels/cancel", http_method: "POST" } });

  sdk.registerFunction("api::sentinel-list",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    const result = await sdk.trigger({ function_id: "mem::sentinel-list", payload: { status: params.status, type: params.type } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sentinel-list", config: { api_path: "/agentmemory/sentinels", http_method: "GET" } });

  sdk.registerFunction("api::sketch-create",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.title) return { status_code: 400, body: { error: "title is required" } };
    const result = await sdk.trigger({ function_id: "mem::sketch-create", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sketch-create", config: { api_path: "/agentmemory/sketches", http_method: "POST" } });

  sdk.registerFunction("api::sketch-add",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.sketchId || !body?.title) return { status_code: 400, body: { error: "sketchId and title are required" } };
    const result = await sdk.trigger({ function_id: "mem::sketch-add", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sketch-add", config: { api_path: "/agentmemory/sketches/add", http_method: "POST" } });

  sdk.registerFunction("api::sketch-promote",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.sketchId) return { status_code: 400, body: { error: "sketchId is required" } };
    const result = await sdk.trigger({ function_id: "mem::sketch-promote", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sketch-promote", config: { api_path: "/agentmemory/sketches/promote", http_method: "POST" } });

  sdk.registerFunction("api::sketch-discard",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.sketchId) return { status_code: 400, body: { error: "sketchId is required" } };
    const result = await sdk.trigger({ function_id: "mem::sketch-discard", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sketch-discard", config: { api_path: "/agentmemory/sketches/discard", http_method: "POST" } });

  sdk.registerFunction("api::sketch-list",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    const result = await sdk.trigger({ function_id: "mem::sketch-list", payload: { status: params.status, project: params.project } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sketch-list", config: { api_path: "/agentmemory/sketches", http_method: "GET" } });

  sdk.registerFunction("api::sketch-gc",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const result = await sdk.trigger({ function_id: "mem::sketch-gc", payload: {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::sketch-gc", config: { api_path: "/agentmemory/sketches/gc", http_method: "POST" } });

  sdk.registerFunction("api::crystallize",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.actionIds) return { status_code: 400, body: { error: "actionIds is required" } };
    const result = await sdk.trigger({ function_id: "mem::crystallize", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::crystallize", config: { api_path: "/agentmemory/crystals/create", http_method: "POST" } });

  sdk.registerFunction("api::crystal-list",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    const limit = parseOptionalPositiveInt(params.limit);
    if (limit === null) {
      return {
        status_code: 400,
        body: { error: "invalid numeric parameter: limit" },
      };
    }
    const crystalId = params.crystalId === undefined ? undefined : asNonEmptyString(params.crystalId);
    if (crystalId === null) return { status_code: 400, body: { error: "crystalId must be a nonempty string" } };
    const result = await sdk.trigger({
      function_id: "mem::crystal-list",
      payload: { crystalId, project: params.project, sessionId: params.sessionId, limit },
    });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::crystal-list", config: { api_path: "/agentmemory/crystals", http_method: "GET" } });

  sdk.registerFunction("api::auto-crystallize",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    const result = await sdk.trigger({ function_id: "mem::auto-crystallize", payload: body || {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::auto-crystallize", config: { api_path: "/agentmemory/crystals/auto", http_method: "POST" } });

  sdk.registerFunction("api::diagnose",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    const result = await sdk.trigger({ function_id: "mem::diagnose", payload: body || {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::diagnose", config: { api_path: "/agentmemory/diagnostics", http_method: "POST" } });

  sdk.registerFunction("api::heal",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    const result = await sdk.trigger({ function_id: "mem::heal", payload: body || {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::heal", config: { api_path: "/agentmemory/diagnostics/heal", http_method: "POST" } });

  sdk.registerFunction("api::facet-tag",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.targetId || !body?.dimension || !body?.value) return { status_code: 400, body: { error: "targetId, dimension, and value are required" } };
    const result = await sdk.trigger({ function_id: "mem::facet-tag", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::facet-tag", config: { api_path: "/agentmemory/facets", http_method: "POST" } });

  sdk.registerFunction("api::facet-untag",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.targetId || !body?.dimension) return { status_code: 400, body: { error: "targetId and dimension are required" } };
    const result = await sdk.trigger({ function_id: "mem::facet-untag", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::facet-untag", config: { api_path: "/agentmemory/facets/remove", http_method: "POST" } });

  sdk.registerFunction("api::facet-query",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    const result = await sdk.trigger({ function_id: "mem::facet-query", payload: body || {} });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::facet-query", config: { api_path: "/agentmemory/facets/query", http_method: "POST" } });

  sdk.registerFunction("api::facet-get",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    if (!params.targetId) return { status_code: 400, body: { error: "targetId query param is required" } };
    const result = await sdk.trigger({ function_id: "mem::facet-get", payload: { targetId: params.targetId } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::facet-get", config: { api_path: "/agentmemory/facets", http_method: "GET" } });

  sdk.registerFunction("api::facet-stats",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    const result = await sdk.trigger({ function_id: "mem::facet-stats", payload: { targetType: params.targetType } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::facet-stats", config: { api_path: "/agentmemory/facets/stats", http_method: "GET" } });

  sdk.registerFunction("api::verify",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.id || typeof body.id !== "string") return { status_code: 400, body: { error: "id is required" } };
    const result = await sdk.trigger({ function_id: "mem::verify", payload: { id: body.id } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::verify", config: { api_path: "/agentmemory/verify", http_method: "POST" } });

  sdk.registerFunction("api::cascade-update",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.supersededMemoryId || typeof body.supersededMemoryId !== "string") {
      return { status_code: 400, body: { error: "supersededMemoryId is required" } };
    }
    const result = await sdk.trigger({ function_id: "mem::cascade-update", payload: { supersededMemoryId: body.supersededMemoryId } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::cascade-update", config: { api_path: "/agentmemory/cascade-update", http_method: "POST" } });

  sdk.registerFunction("api::lesson-save",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.content || typeof body.content !== "string") return { status_code: 400, body: { error: "content is required" } };
    const tags = typeof body.tags === "string" ? (body.tags as string).split(",").map((t: string) => t.trim()).filter(Boolean) : Array.isArray(body.tags) ? body.tags : [];
    const sourceIds = normalizeLessonSourceIds(body.sourceIds);
    if (!sourceIds) {
      return { status_code: 400, body: { error: `sourceIds must be an array of at most ${LESSON_SOURCE_IDS_MAX} ids (session, memory, observation or crystal ids) without spaces` } };
    }
    const result = (await sdk.trigger({
      function_id: "mem::lesson-save",
      payload: {
        content: body.content,
        context: body.context || "",
        confidence: typeof body.confidence === "number" ? body.confidence : undefined,
        project: typeof body.project === "string" ? body.project : undefined,
        tags,
        source: "manual",
        sourceIds,
      },
    })) as { action?: string };
    const statusCode = result?.action === "created" ? 201 : 200;
    return { status_code: statusCode, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::lesson-save", config: { api_path: "/agentmemory/lessons", http_method: "POST" } });

  sdk.registerFunction("api::lesson-list",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    const minConfidence = parseOptionalFiniteNumber(params.minConfidence);
    if (minConfidence === null) {
      return {
        status_code: 400,
        body: { error: "invalid numeric parameter: minConfidence" },
      };
    }
    const limit = parseOptionalPositiveInt(params.limit);
    if (limit === null) {
      return {
        status_code: 400,
        body: { error: "invalid numeric parameter: limit" },
      };
    }
    const result = await sdk.trigger({ function_id: "mem::lesson-list", payload: {
      project: params.project,
      source: params.source,
      minConfidence,
      limit,
    } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::lesson-list", config: { api_path: "/agentmemory/lessons", http_method: "GET" } });

  sdk.registerFunction("api::lesson-search",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.query || typeof body.query !== "string") return { status_code: 400, body: { error: "query is required" } };
    const result = await sdk.trigger({ function_id: "mem::lesson-recall", payload: body });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::lesson-search", config: { api_path: "/agentmemory/lessons/search", http_method: "POST" } });

  sdk.registerFunction("api::lesson-get", async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    const lessonId = typeof body?.lessonId === "string" ? body.lessonId.trim() : "";
    if (!lessonId) return { status_code: 400, body: { error: "lessonId is required" } };
    if (body.project !== undefined && typeof body.project !== "string") {
      return { status_code: 400, body: { error: "project must be a string" } };
    }
    const project = typeof body.project === "string" ? body.project.trim() : "";
    const lesson = await kv.get<Lesson>(KV.lessons, lessonId);
    if (!lesson || lesson.deleted) return { status_code: 404, body: { error: "lesson not found" } };
    if (lesson.project !== undefined && lesson.project !== project) {
      return { status_code: 404, body: { error: "lesson not found" } };
    }
    return { status_code: 200, body: { success: true, lesson } };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::lesson-get", config: { api_path: "/agentmemory/lessons/get", http_method: "POST" } });

  sdk.registerFunction("api::lesson-strengthen",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.lessonId || typeof body.lessonId !== "string") return { status_code: 400, body: { error: "lessonId is required" } };
    const result = await sdk.trigger({ function_id: "mem::lesson-strengthen", payload: { lessonId: body.lessonId } });
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::lesson-strengthen", config: { api_path: "/agentmemory/lessons/strengthen", http_method: "POST" } });

  sdk.registerFunction("api::lesson-delete",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    const lessonId = typeof body?.lessonId === "string" ? body.lessonId.trim() : "";
    if (!lessonId) return { status_code: 400, body: { error: "lessonId is required" } };
    const result = await sdk.trigger({ function_id: "mem::lesson-delete", payload: { lessonId } });
    const resp = result as { success?: boolean; error?: string };
    if (resp?.success === false && resp.error === "lesson not found") {
      return { status_code: 404, body: { error: "lesson not found" } };
    }
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::lesson-delete", config: { api_path: "/agentmemory/lessons/delete", http_method: "POST" } });

  sdk.registerFunction("api::obsidian-export", async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = (req.body as Record<string, unknown>) || {};
    const vaultDir = asNonEmptyString(body.vaultDir);
    if (!vaultDir) {
      return {
        status_code: 400,
        body: { error: "vaultDir must be a non-empty string" },
      };
    }
    const types = typeof body.types === "string" ? body.types.split(",").map((t: string) => t.trim()).filter(Boolean) : undefined;
    if (body.principles === true && body.types !== undefined) {
      return { status_code: 400, body: { error: "Omit types for a principles export" } };
    }
    const result = await sdk.trigger({ function_id: "mem::obsidian-export", payload: {
      vaultDir, types, principles: body.principles, project: body.project,
    } });
    if (result && typeof result === "object" && "error" in result && (body.principles !== undefined || body.project !== undefined)) {
      return { status_code: 400, body: result };
    }
    return { status_code: 200, body: result };
  });
  sdk.registerTrigger({ type: "http", function_id: "api::obsidian-export", config: { api_path: "/agentmemory/obsidian/export", http_method: "POST" } });

  sdk.registerFunction("api::reflect",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = (req.body as Record<string, unknown>) || {};
    const result = await sdk.trigger({ function_id: "mem::reflect", payload: {
      project: typeof body.project === "string" ? body.project : undefined,
      maxClusters: body.maxClusters,
    } });
    return insightHttpResponse(result);
  });
  sdk.registerTrigger({ type: "http", function_id: "api::reflect", config: { api_path: "/agentmemory/reflect", http_method: "POST" } });

  sdk.registerFunction("api::insight-list",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const params = req.query_params || {};
    const minConfidence = parseOptionalFiniteNumber(params.minConfidence);
    if (minConfidence === null) {
      return {
        status_code: 400,
        body: { error: "invalid numeric parameter: minConfidence" },
      };
    }
    const limit = parseOptionalPositiveInt(params.limit);
    if (limit === null) {
      return {
        status_code: 400,
        body: { error: "invalid numeric parameter: limit" },
      };
    }
    const result = await sdk.trigger({ function_id: "mem::insight-list", payload: {
      project: params.project,
      minConfidence,
      limit,
    } });
    return insightHttpResponse(result);
  });
  sdk.registerTrigger({ type: "http", function_id: "api::insight-list", config: { api_path: "/agentmemory/insights", http_method: "GET" } });

  sdk.registerFunction("api::insight-search",  async (req: HttpRequest) => {
    const denied = checkAuth(req, secret);
    if (denied) return denied;
    const body = req.body as Record<string, unknown>;
    if (!body?.query || typeof body.query !== "string") return { status_code: 400, body: { error: "query is required" } };
    const result = await sdk.trigger({ function_id: "mem::insight-search", payload: {
      query: body.query,
      project: typeof body.project === "string" ? body.project : undefined,
      minConfidence: body.minConfidence,
      limit: body.limit,
    } });
    return insightHttpResponse(result);
  });
  sdk.registerTrigger({ type: "http", function_id: "api::insight-search", config: { api_path: "/agentmemory/insights/search", http_method: "POST" } });
}
