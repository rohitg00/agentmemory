import type { IndexLegStatus, IndexPersistenceStatus } from "../state/index-persistence.js";
import type { VectorBackfillState } from "./search.js";
import { describeGraphCompactBoot, type GraphCompactBootStatus } from "./graph-compact-boot.js";
import type { CaptureStatus } from "./capture.js";
import type { GraphIndexMigrationStatus } from "../state/graph-index-migration.js";
import { RECENT_WINDOW } from "../eval/metrics-store.js";
import { STATE_SCOPE_SAVE_LIMIT_BYTES, type ScopeSize } from "../state/scope-size.js";
import { KV } from "../state/schema.js";

export type StatusLevel = "ok" | "info" | "warn" | "error";

export interface StatusProblem {
  level: Exclude<StatusLevel, "ok">;
  code: string;
  message: string;
  fix?: string;
}

export interface FunctionMetricInput {
  functionId: string;
  totalCalls: number;
  successCount: number;
  failureCount: number;
  avgLatencyMs: number;
  recent?: string;
  lastCallAt?: string;
}

export interface StatusFlag {
  key: string;
  label: string;
  enabled: boolean;
  needsLlm: boolean;
  enableHow: string;
}

export interface GraphStatsInput {
  totalNodes?: number | null;
  totalEdges?: number | null;
  available?: boolean;
  coverage?: "complete" | "partial" | "unknown";
  fromSnapshot?: boolean;
  updatedAt?: string;
  dirty?: boolean;
  warning?: string;
  fromIndex?: boolean;
}

export interface StatusInputs {
  now: Date;
  version: string;
  enginePinnedVersion: string;
  uptimeSeconds: number;
  stateBackend: "file" | "redis";
  ports: { rest: number | null; viewer: number | null };
  health: {
    status?: string;
    alerts?: string[];
    notes?: string[];
    connectionState?: string;
    memory?: { heapUsed: number; heapTotal: number; heapLimit?: number; rss: number };
    eventLoopLagMs?: number;
    cpuPercent?: number;
  } | null;
  circuitBreaker: { state?: string; failures?: number } | null;
  llmRoute?: string | null;
  functionMetrics: FunctionMetricInput[];
  provider: string;
  providerHint?: string | null;
  embeddingProvider: string;
  embeddingHint?: string | null;
  flags: StatusFlag[];
  index: {
    bm25Documents: number;
    vectorDocuments: number | null;
    observationsIndexed: number;
    memoriesIndexed?: number;
    lessonsIndexed?: number;
    missingObservations: number | null;
    sessions: number | null;
    bm25Incomplete: boolean;
    bm25FailedSessions?: number;
    bm25NextRetryAt?: string | null;
    keywordRebuildRunning?: boolean;
    pendingVectorBackfill: number;
    vectorBackfillState?: VectorBackfillState;
    vectorBackfillReason?: string | null;
  };
  graph: GraphStatsInput | null;
  graphExtractionEnabled: boolean;
  graphAutoExtractEnabled?: boolean;
  graphCompaction?: GraphCompactBootStatus | null;
  graphIndex?: GraphIndexMigrationStatus | null;
  auditLegacy: { status: string; sizeBytes?: number } | null;
  indexPersistence?: IndexPersistenceStatus | null;
  stateStore?: { ok: boolean; latencyMs?: number } | null;
  largeScopes?: ScopeSize[] | null;
  // Set when the saved vectors do not fit the embedding model, so search runs on keywords.
  vectorsOffReason?: string | null;
  capture?: CaptureStatus | null;
  observeDedup?: ObserveDedupStatus | null;
}

export interface ObserveDedupStatus {
  skippedSinceStart: number;
  windowSeconds: number;
}

export interface IndexBreakdown {
  observations: number;
  memories: number;
  lessons: number;
}

export interface StatusReport {
  status: StatusLevel;
  headline: string;
  checkedAt: string;
  service: {
    version: string;
    enginePinnedVersion: string;
    uptimeSeconds: number;
    stateBackend: StatusInputs["stateBackend"];
    stateStore: { ok: boolean; latencyMs?: number } | null;
    ports: StatusInputs["ports"];
  };
  health: StatusInputs["health"];
  provider: {
    llm: string;
    route: string | null;
    hint: string | null;
    embeddings: string;
    embeddingHint: string | null;
    circuitBreaker: StatusInputs["circuitBreaker"];
    offWithoutLlm: string[];
  };
  index: StatusInputs["index"] & { breakdown: IndexBreakdown | null };
  indexPersistence: IndexPersistenceStatus | null;
  graph: (GraphStatsInput & { ageSeconds: number | null; extractionEnabled: boolean; autoExtractEnabled: boolean }) | null;
  graphCompaction: GraphCompactBootStatus | null;
  graphIndex: GraphIndexMigrationStatus | null;
  capture: CaptureStatus | null;
  observeDedup: ObserveDedupStatus | null;
  functions: Array<FunctionMetricInput & { failureRate: number; offWithoutLlm: boolean }>;
  flags: Array<StatusFlag & { inactiveReason?: string }>;
  problems: StatusProblem[];
}

const FAILURE_RATE_THRESHOLD = 0.2;

function failureWindow(m: FunctionMetricInput): { calls: number; failures: number } {
  if (!m.recent) return { calls: m.totalCalls, failures: m.failureCount };
  return { calls: m.recent.length, failures: m.recent.split("").filter((c) => c === "0").length };
}

function isFailing(m: FunctionMetricInput & { offWithoutLlm: boolean }): boolean {
  if (m.offWithoutLlm) return false;
  const { calls, failures } = failureWindow(m);
  return calls >= FAILURE_MIN_CALLS && failures / calls >= FAILURE_RATE_THRESHOLD;
}
const FAILURE_MIN_CALLS = 5;
const GRAPH_SNAPSHOT_STALE_SECONDS = 24 * 60 * 60;
const LEVEL_RANK: Record<StatusLevel, number> = { ok: 0, info: 1, warn: 2, error: 3 };

const FUNCTION_FIXES: Record<string, string> = {
  "mem::summarize":
    "Summaries come from your LLM provider. Check the provider key, model name and rate limits in ~/.agentmemory/.env, then look for provider errors in the server log.",
  "mem::compress":
    "Compression calls your LLM provider. Check the provider key and model, or set AGENTMEMORY_AUTO_COMPRESS=false to use zero-LLM compression.",
  "mem::graph-extract":
    "Graph extraction calls your LLM provider. Check the provider key and model, or set GRAPH_EXTRACTION_ENABLED=false.",
};

export const LLM_KEY_FIX =
  "Set AGENTMEMORY_LLM_PROVIDER and that provider's key (for example AGENTMEMORY_LLM_PROVIDER=anthropic and ANTHROPIC_API_KEY) in ~/.agentmemory/.env and restart.";

export const OFF_WITHOUT_LLM = [
  "session summaries",
  "consolidation into semantic facts and procedures",
  "typed graph extraction",
  "LLM observation compression",
  "skill extraction from finished sessions",
];

export const BM25_EXPLAINER =
  "The keyword index holds observations, memories and lessons, so its total is larger than the observation count.";

export function describeHealthAlert(slug: string): { level: "warn" | "error"; message: string; fix: string } {
  let m: RegExpExecArray | null;
  if ((m = /^memory_(warn|critical)_(\d+)%_rss(\d+)mb$/.exec(slug))) {
    return {
      level: m[1] === "critical" ? "error" : "warn",
      message: `Memory ${m[1] === "critical" ? "critically high" : "high"}: ${m[2]}% of the heap limit in use, process memory ${m[3]} MB.`,
      fix: "Restart agentmemory to release memory. If it climbs back, raise the limit with NODE_OPTIONS=--max-old-space-size=4096.",
    };
  }
  if ((m = /^cpu_(warn|critical)_(\d+)%$/.exec(slug))) {
    return {
      level: m[1] === "critical" ? "error" : "warn",
      message: `CPU ${m[1] === "critical" ? "critically high" : "high"}: ${m[2]}%.`,
      fix: "Usually a burst of observations or a rebuild. If it stays high with no agent running, check the server log for a loop.",
    };
  }
  if ((m = /^event_loop_lag_(warn|critical)_(\d+)ms$/.exec(slug))) {
    return {
      level: m[1] === "critical" ? "error" : "warn",
      message: `The worker is ${m[2]} ms behind on its work (event loop delay), so requests answer slowly.`,
      fix: "It usually clears after an import or index rebuild finishes. If it persists, restart agentmemory.",
    };
  }

  if (slug === "connection_reconnecting") {
    return {
      level: "warn",
      message: "The connection to the iii engine dropped and is reconnecting.",
      fix: "Wait a few seconds. If it does not recover, check that the engine is running with npx -y @agentmemory/agentmemory@latest status.",
    };
  }
  if ((m = /^connection_(.+)$/.exec(slug))) {
    return {
      level: "error",
      message: `The connection to the iii engine is ${m[1]}, so nothing can be stored or searched.`,
      fix: "Restart agentmemory. Run npx -y @agentmemory/agentmemory@latest doctor if the engine does not start.",
    };
  }
  return { level: "warn", message: slug, fix: "Look for this alert in the server log." };
}

export function isOffWithoutLlm(functionId: string, providerKind: string): boolean {
  return providerKind === "noop" && functionId in FUNCTION_FIXES;
}

export function markLlmFunctions<T extends { functionId: string }>(
  metrics: T[],
  providerKind: string,
): Array<T & { offWithoutLlm: boolean }> {
  return metrics.map((m) => ({ ...m, offWithoutLlm: isOffWithoutLlm(m.functionId, providerKind) }));
}

function secondsBetween(later: Date, earlierIso: string | undefined): number | null {
  if (!earlierIso) return null;
  const earlier = Date.parse(earlierIso);
  if (Number.isNaN(earlier)) return null;
  return Math.max(0, Math.round((later.getTime() - earlier) / 1000));
}

function describeBackfillState(state: VectorBackfillState, reason?: string | null): string {
  if (state === "waiting-for-opt-in") return "paused, waiting for opt-in";
  if (state === "paused") return reason ? `paused, retried on the next start. ${reason}` : "paused, retried on the next start";
  return state;
}

function bm25RetryDetail(index: { bm25FailedSessions?: number; bm25NextRetryAt?: string | null }): string {
  const parts: string[] = [];
  if (index.bm25FailedSessions) parts.push(`${index.bm25FailedSessions} sessions failed to load`);
  if (index.bm25NextRetryAt) parts.push(`next retry at ${index.bm25NextRetryAt}`);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

function vectorBackfillFix(state: VectorBackfillState | undefined, reason?: string | null): string {
  if (state === "waiting-for-opt-in") {
    return "Backfill is paused. Set AGENTMEMORY_VECTOR_BACKFILL=all and restart to opt in. This calls the embedding provider and is capped per boot by AGENTMEMORY_VECTOR_BACKFILL_MAX.";
  }
  if (state === "running") {
    return "Backfill is running in the background in batches of AGENTMEMORY_VECTOR_BACKFILL_MAX with a short pause between batches. If agentmemory stops first, it continues on the next start. Check the server log for embedding provider errors if progress stops.";
  }
  if (state === "paused" && reason) {
    return `Backfill is paused. ${reason} Search still works by keyword. The remaining documents are retried on the next start; check the server log if the reason repeats.`;
  }
  if (state === "paused") {
    return "Backfill stopped because the embedding provider did not return vectors. Search still works by keyword. Check the embedding provider key and the server log; the remaining documents are retried on the next start.";
  }
  return "Backfill is not running. Check the server log and embedding provider configuration. A full backfill requires AGENTMEMORY_VECTOR_BACKFILL=all and a restart, and can consume embedding provider tokens.";
}

export function evaluateStatus(input: StatusInputs): StatusReport {
  const problems: StatusProblem[] = [];

  if (!input.health) {
    problems.push({
      level: "info",
      code: "health-check-unavailable",
      message: "The health monitor has no snapshot yet or did not answer in time, so its state was not checked.",
      fix: "The monitor writes a snapshot every 30 seconds after start. Wait a minute; if this stays, check the server log.",
    });
  }
  const healthStatus = input.health?.status;
  const alerts = input.health?.alerts ?? [];
  if (alerts.length === 0 && healthStatus === "critical") {
    problems.push({
      level: "error",
      code: "health-critical",
      message: "The health monitor reports a critical state.",
      fix: "Check the server log, then restart agentmemory.",
    });
  } else if (alerts.length === 0 && healthStatus === "degraded") {
    problems.push({
      level: "warn",
      code: "health-degraded",
      message: "The health monitor reports a degraded state.",
      fix: "Check the server log for the cause.",
    });
  }
  const described = alerts.map(describeHealthAlert);
  if (healthStatus !== "critical") for (const d of described) d.level = "warn";
  else if (described.length && !described.some((d) => d.level === "error")) described[0].level = "error";
  for (const d of described) {
    problems.push({ level: d.level, code: "health-alert", message: d.message, fix: d.fix });
  }

  if (input.circuitBreaker?.state === "open") {
    problems.push({
      level: "error",
      code: "provider-circuit-open",
      message: `LLM provider calls are paused after ${input.circuitBreaker.failures ?? 0} consecutive failures.`,
      fix: "Check the provider key and model in ~/.agentmemory/.env. Calls resume automatically once the provider answers again.",
    });
  }

  if (input.provider === "noop") {
    problems.push({
      level: "info",
      code: "no-llm-provider",
      message: "No LLM provider is configured, so summaries, consolidation and graph extraction stay off. Search still works.",
      fix: input.providerHint || LLM_KEY_FIX,
    });
  }

  if (input.embeddingHint) {
    const keyMissing = input.embeddingHint.startsWith("EMBEDDING_PROVIDER=");
    problems.push({
      level: "info",
      code: keyMissing ? "embedding-provider-key-missing" : "embedding-provider-not-chosen",
      message: keyMissing
        ? "EMBEDDING_PROVIDER names a cloud provider whose key is missing, so search is keyword and graph only."
        : "A cloud embedding key is present, but no embedding provider is chosen, so search is keyword and graph only.",
      fix: input.embeddingHint,
    });
  }

  const noLlm = input.provider === "noop";
  const functions = markLlmFunctions(input.functionMetrics, input.provider).map((m) => {
    const { calls, failures } = failureWindow(m);
    return { ...m, failureRate: calls > 0 ? failures / calls : 0 };
  });
  for (const fn of functions) {
    if (!isFailing(fn)) continue;
    const { calls, failures } = failureWindow(fn);
    problems.push({
      level: "warn",
      code: "function-failing",
      message: `${fn.functionId} failed ${failures} of ${fn.recent ? "the last " : ""}${calls} calls (${Math.round(fn.failureRate * 100)}%).`,
      fix: `${FUNCTION_FIXES[fn.functionId] ?? "Look for this function id in the server log to see the error."} The check uses the last ${RECENT_WINDOW} calls; POST /agentmemory/metrics/reset clears the counters after a fix.`,
    });
  }

  const missingObservations = input.index.missingObservations;
  if (!input.index.keywordRebuildRunning && missingObservations !== null && missingObservations > 0) {
    problems.push({
      level: "warn",
      code: "index-missing-observations",
      message: `${missingObservations} stored observations are not in the search index, so search cannot find them.`,
      fix: "Restart agentmemory: the boot reconcile re-indexes observations missing from the snapshot.",
    });
  }
  if (input.index.keywordRebuildRunning) {
    problems.push({
      level: "info",
      code: "keyword-index-rebuilding",
      message: "The keyword index is still rebuilding from stored data, so the check for observations missing from search waits until it finishes.",
      fix: "No action needed. The check runs on the next health update after the rebuild.",
    });
  } else if (missingObservations === null) {
    problems.push({
      level: "info",
      code: "index-check-unavailable",
      message: "The session store did not answer in time, so the search index was not checked for missing observations.",
      fix: "The check runs again on the next health update. If it keeps timing out, the store is overloaded: check the server log.",
    });
  }

  if (input.index.bm25Incomplete) {
    problems.push({
      level: "error",
      code: "bm25-rebuild-incomplete",
      message: `The keyword index could not load all memories or session observations at boot, so some are missing from search until they load${bm25RetryDetail(input.index)}.`,
      fix: "No action needed: agentmemory retries the failed loads in the background and clears this when they succeed. If it keeps failing, check the server log for keyword index loading errors.",
    });
  }

  if (input.index.pendingVectorBackfill > 0) {
    problems.push({
      level: "info",
      code: "index-vector-backfill-pending",
      message: `${input.index.pendingVectorBackfill} documents are waiting for a vector embedding.`,
      fix: vectorBackfillFix(input.index.vectorBackfillState, input.index.vectorBackfillReason),
    });
  }

  const persistence = input.indexPersistence ?? null;
  const vectorLeg = persistence?.vector ?? null;
  if (persistence && vectorLeg) {
    if (vectorLeg.lastError) {
      problems.push({
        level: "error",
        code: "index-save-failing",
        message: `The vector index could not be saved: ${vectorLeg.lastError}. Search keeps working from memory, but vectors added since the last save are lost on restart.`,
        fix: "Check the server log for the failing state write. The next save retries automatically.",
      });
    }
    const dirtyAge = secondsBetween(input.now, vectorLeg.dirtySince ?? undefined);
    if (!vectorLeg.lastError && dirtyAge !== null && dirtyAge * 1000 > 2 * persistence.saveIntervalMs) {
      problems.push({
        level: "warn",
        code: "index-save-stale",
        message: `The vector index has unsaved changes from ${formatDuration(dirtyAge)} ago.`,
        fix: "After the first checkpoint, saves are batched by AGENTMEMORY_INDEX_SAVE_INTERVAL_MS. Check the server log for save errors or a save that never finishes.",
      });
    }
  }
  if (persistence?.pendingLogError) {
    problems.push({
      level: "warn",
      code: "index-pending-log-failing",
      message: `The vector journal reported an error (${persistence.pendingLogError}). The index may be missing recent additions or deletions.`,
      fix: "Check the server log and verify that agentmemory can read and write the state store. If recovery is paused, fix the storage issue before you restart agentmemory and check status again.",
    });
  }
  if (persistence?.vectorCountShortfall) {
    const { expected, loaded } = persistence.vectorCountShortfall;
    problems.push({
      level: "warn",
      code: "index-vector-count-shortfall",
      message: `Only ${loaded} of ${expected} vectors loaded from the last save.`,
      fix: vectorBackfillFix(input.index.vectorBackfillState, input.index.vectorBackfillReason),
    });
  }

  let graph: StatusReport["graph"] = null;
  if (input.graph) {
    const ageSeconds = secondsBetween(input.now, input.graph.updatedAt);
    const autoExtractEnabled = input.graphAutoExtractEnabled ?? true;
    graph = { ...input.graph, ageSeconds, extractionEnabled: input.graphExtractionEnabled, autoExtractEnabled };
    if (autoExtractEnabled && input.graphExtractionEnabled && !input.graph.fromSnapshot && !input.graph.fromIndex && !input.graphIndex) {
      problems.push({
        level: "warn",
        code: "graph-no-snapshot",
        message: "Graph extraction is on but no graph snapshot exists, so graph counts are unavailable.",
        fix: "Use Rebuild Graph in the viewer, or POST /agentmemory/graph/snapshot-rebuild.",
      });
    } else if (!input.graph.fromIndex && input.graph.fromSnapshot && ageSeconds !== null && ageSeconds > GRAPH_SNAPSHOT_STALE_SECONDS) {
      const age = ageSeconds >= 2 * 86400 ? `${Math.floor(ageSeconds / 86400)} days` : `${Math.round(ageSeconds / 3600)} hours`;
      problems.push({
        level: "info",
        code: "graph-snapshot-stale",
        message: `The graph snapshot is ${age} old, so dashboard graph counts can lag the live graph.`,
        fix: "POST /agentmemory/graph/snapshot-rebuild refreshes it.",
      });
    }
    if (input.graph.dirty) {
      problems.push({
        level: "info",
        code: "graph-snapshot-dirty",
        message: "The graph snapshot was read while a write was in flight; counts are eventually consistent.",
        fix: "No action needed: the next graph write settles the counts.",
      });
    }
  }

  const graphIndex = input.graphIndex ?? null;
  if (input.graphIndex === null || graphIndex?.state === "unavailable") {
    problems.push({ level: "info", code: "graph-index-unavailable", message: "The bounded graph index could not be checked. Keyword and vector search remain available.", fix: "Run agentmemory graph-index status and check the state store." });
  } else if (graphIndex && !graphIndex.ready) {
    problems.push({
      level: graphIndex.state === "paused" ? "warn" : "info",
      code: "graph-index-not-ready",
      message: `Graph retrieval is unavailable while its index is ${graphIndex.state}. Keyword search, vector search and capture remain available.`,
      fix: graphIndex.action,
    });
  } else if (graphIndex?.coverage === "partial") {
    problems.push({ level: "warn", code: "graph-index-partial", message: `${graphIndex.incompleteRecords ?? "Some"} graph records exceed index limits; graph retrieval has partial coverage.`, fix: graphIndex.action });
  }

  const singleScopeBytes = graphIndex?.singleScopeBytes;
  if (typeof singleScopeBytes === "number" && singleScopeBytes >= STATE_SCOPE_SAVE_LIMIT_BYTES / 2) {
    const atLimit = singleScopeBytes >= STATE_SCOPE_SAVE_LIMIT_BYTES * 0.95;
    const size = `${Math.round(singleScopeBytes / (1024 * 1024))} MiB`;
    problems.push({
      level: atLimit ? "error" : "warn",
      code: "graph-index-scope-limit",
      message: atLimit
        ? `The graph index data file is ${size}, at or near the 1 GiB limit for one scope. The state worker cannot save a scope past that limit, and graph index changes that are not saved do not survive a restart.`
        : `The graph index data file is ${size} and grows with the graph. The state worker cannot save one scope past 1 GiB.`,
      fix: "Run agentmemory graph-index migrate --allow-legacy-scan during maintenance. It rebuilds the index across smaller scopes.",
    });
  }

  for (const { scope, bytes } of input.largeScopes ?? []) {
    const atLimit = bytes >= STATE_SCOPE_SAVE_LIMIT_BYTES * 0.95;
    const size = `${Math.round(bytes / (1024 * 1024))} MiB`;
    problems.push({
      level: atLimit ? "error" : "warn",
      code: "state-scope-limit",
      message: atLimit
        ? `The ${scope} data file is ${size}, at or near the 1 GiB limit for one scope. The state worker cannot save a scope past that limit, and changes that are not saved do not survive a restart.`
        : `The ${scope} data file is ${size}. The state worker cannot save one scope past 1 GiB.`,
      fix: scope === KV.insights
        ? "agentmemory trims oversized insight records shortly after it starts and then once a day. Keep it running for an hour, then check this size again. If INSIGHT_DECAY_ENABLED=false is set, remove it and restart first."
        : "Back up the data directory, then remove records you no longer need. See https://github.com/rohitg00/agentmemory/blob/main/docs/reliability/state-storage.md",
    });
  }

  if (input.vectorsOffReason) {
    problems.push({
      level: "warn",
      code: "vector-width-mismatch",
      message: `Vector search is off, and keyword and graph search keep working. ${input.vectorsOffReason}`,
      fix: "Switch back to the embedding model that wrote the vectors, or set AGENTMEMORY_DROP_STALE_INDEX=true and AGENTMEMORY_VECTOR_BACKFILL=all to embed every record again with the current one. Then restart agentmemory.",
    });
  }

  const compaction = input.graphCompaction ?? null;
  if (compaction?.state === "running") {
    problems.push({
      level: "info",
      code: "graph-compaction-running",
      message: `Oversized graph provenance is being trimmed in the background (${describeGraphCompactBoot(compaction)}). Search and capture keep working.`,
      fix: "No action needed. It runs once, resumes after a restart and stops by itself. AGENTMEMORY_GRAPH_COMPACT_ON_BOOT=false turns it off.",
    });
  } else if (compaction?.state === "failed") {
    problems.push({
      level: "warn",
      code: "graph-compaction-failed",
      message: `The one-time graph provenance compaction stopped: ${compaction.error ?? "unknown error"}. Graph search can stay slow until it finishes.`,
      fix: `It resumes on the next start. To run it now: ${graphCompactCommand(input.ports.rest)}`,
    });
  }

  if (input.auditLegacy?.status === "too-large" || input.auditLegacy?.status === "unreadable") {
    const size = input.auditLegacy.sizeBytes;
    const sizeText = typeof size === "number" ? ` (${Math.round(size / (1024 * 1024))} MiB)` : "";
    problems.push({
      level: "info",
      code: "audit-legacy-frozen",
      message: `An older audit log${sizeText} was left in place instead of being migrated into monthly scopes, so it is no longer rewritten but its rows do not show up in audit queries.`,
      fix:
        input.stateBackend === "redis"
          ? "Safe to ignore. To remove it, run redis-cli -u \"$AGENTMEMORY_REDIS_URL\" DEL state:mem:audit, then restart agentmemory."
          : "Safe to ignore. To remove it, stop agentmemory, delete mem%3Aaudit.bin from the state store directory, then start it again.",
    });
  }

  const unreadableSpools = (input.capture?.spool ?? []).filter((s) => s.unreadable).map((s) => s.path);
  if (input.capture === null || input.capture?.inbox === null || unreadableSpools.length > 0) {
    const spoolFix = unreadableSpools.length > 0
      ? ` Check that the agentmemory process can read ${unreadableSpools.join(", ")} and its folder.`
      : "";
    problems.push({
      level: "info",
      code: "capture-check-unavailable",
      message: "The capture inbox or spool could not be read, so capture was not checked.",
      fix: `The check runs again on the next status request. If it keeps timing out, the state store is overloaded: check the server log.${spoolFix}`,
    });
  }
  problems.push(...captureProblems(input.capture ?? null, input.now, input.ports.rest));
  if (hookCaptureMissing(input.index.sessions, input.capture)) {
    problems.push({ level: "warn", code: "no-hook-capture", ...NO_HOOK_CAPTURE });
  }

  if (input.stateStore && !input.stateStore.ok) {
    problems.push({
      level: "error",
      code: "state-store-unreachable",
      message:
        input.stateBackend === "redis"
          ? "The state store is not answering: the engine cannot reach Redis, so nothing is being saved or read."
          : "The state store is not answering: the engine did not complete a state read in time, so nothing is being saved or read.",
      fix:
        input.stateBackend === "redis"
          ? "Check that Redis is running and reachable at AGENTMEMORY_REDIS_URL (redis-cli -u \"$AGENTMEMORY_REDIS_URL\" ping should answer PONG). Once Redis is back, restart agentmemory: the engine does not resume the live viewer stream after a Redis restart."
          : "Check the server log for engine errors, then restart agentmemory.",
    });
  }

  const status = problems.reduce<StatusLevel>(
    (worst, p) => (LEVEL_RANK[p.level] > LEVEL_RANK[worst] ? p.level : worst),
    "ok",
  );

  return {
    status,
    headline: statusHeadline(status, problems),
    checkedAt: input.now.toISOString(),
    service: {
      version: input.version,
      enginePinnedVersion: input.enginePinnedVersion,
      uptimeSeconds: input.uptimeSeconds,
      stateBackend: input.stateBackend,
      stateStore: input.stateStore ?? null,
      ports: input.ports,
    },
    health: input.health,
    provider: {
      llm: input.provider,
      route: input.provider === "noop" ? null : (input.llmRoute ?? null),
      hint: input.providerHint ?? null,
      embeddings: input.embeddingProvider,
      embeddingHint: input.embeddingHint ?? null,
      circuitBreaker: input.circuitBreaker,
      offWithoutLlm: noLlm ? OFF_WITHOUT_LLM : [],
    },
    index: { ...input.index, breakdown: indexBreakdown(input.index) },
    indexPersistence: persistence,
    graph,
    graphCompaction: compaction,
    graphIndex,
    capture: input.capture ?? null,
    observeDedup: input.observeDedup ?? null,
    functions,
    flags: input.flags.map((flag) =>
      flag.enabled && flag.needsLlm && noLlm
        ? { ...flag, inactiveReason: "needs an LLM provider, none is configured" }
        : flag,
    ),
    problems,
  };
}

const RECENT_DROP_MS = 24 * 60 * 60 * 1000;

export const CURL_AUTH_HEADER = '-H "Authorization: Bearer ${AGENTMEMORY_SECRET:-$(cat ~/.agentmemory/secret)}"';

export function captureRestBase(restPort: number | null): string {
  return `http://localhost:${restPort ?? 3111}/agentmemory`;
}

export const NO_HOOK_CAPTURE = {
  message:
    "No capture has been observed yet: there are no sessions and no hook events. An agent connected with MCP only records no session observations; it saves long-term memories only when it calls memory_save.",
  fix: "Run one agent session, then check again. If there are still no sessions and the agent supports hooks or an agentmemory plugin, rerun npx -y @agentmemory/agentmemory@latest connect <agent> --with-hooks or install the plugin. Agents without either stay MCP only and keep memories only through memory_save.",
};

export function hookCaptureMissing(sessions: number | null, capture: CaptureStatus | null | undefined): boolean {
  return sessions === 0 && !!capture?.inbox && !capture.spool.some((s) => s.unreadable) && !captureActivity(capture);
}

function captureActivity(capture: CaptureStatus): boolean {
  const inbox = capture.inbox;
  const queued = inbox ? inbox.pending + inbox.retrying + inbox.dead : 0;
  const spooled = capture.spool.reduce((n, s) => n + s.records, 0);
  return capture.sinceStart.accepted > 0 || queued > 0 || spooled > 0;
}

function captureProblems(capture: CaptureStatus | null, now: Date, restPort: number | null): StatusProblem[] {
  if (!capture) return [];
  const problems: StatusProblem[] = [];
  const base = captureRestBase(restPort);
  const inbox = capture.inbox;
  if (inbox && inbox.dead > 0) {
    // Errors returned by mem::observe dead-letter on the first attempt, so the
    // message cannot claim the retry budget was used.
    const sessionCap = inbox.lastError?.startsWith("Session observation limit reached") ?? false;
    const listAndRetry = `List them with curl -s ${CURL_AUTH_HEADER} '${base}/capture?status=dead'. After fixing the cause, retry them with curl -X POST ${base}/capture/retry ${CURL_AUTH_HEADER} -H "Content-Type: application/json" -d '{"all":true}'.`;
    problems.push({
      level: "warn",
      code: "capture-dead-letters",
      message: `${plural(inbox.dead, "captured observation")} could not be stored and ${inbox.dead === 1 ? "is parked as a dead letter" : "are parked as dead letters"}${inbox.lastError ? `: ${inbox.lastError}` : "."}`,
      fix: sessionCap
        ? `The session reached its MAX_OBS_PER_SESSION cap and older observations could not be evicted to make room. Check the server log for "Session cap eviction delete failed", or raise MAX_OBS_PER_SESSION in ~/.agentmemory/.env (0 = no cap) and restart agentmemory. ${listAndRetry}`
        : listAndRetry,
    });
  }
  if (inbox && inbox.retrying + inbox.pending > 0) {
    problems.push({
      level: "info",
      code: "capture-retrying",
      message: `${plural(inbox.retrying + inbox.pending, "accepted observation")} ${inbox.retrying + inbox.pending === 1 ? "is" : "are"} waiting to be stored${inbox.lastError ? ` after a failure: ${inbox.lastError}` : ""}.`,
      fix: `No action needed: the server retries every ${Math.round(capture.policy.retryIntervalMs / 1000)} s with backoff, up to ${capture.policy.maxAttempts} attempts, and again after a restart.`,
    });
  }
  const waiting = capture.spool.reduce((n, s) => n + s.records, 0);
  if (waiting > 0) {
    problems.push({
      level: "info",
      code: "capture-spool-waiting",
      message: `${plural(waiting, "observation")} captured while the server was unreachable ${waiting === 1 ? "is" : "are"} waiting in the local capture spool.`,
      fix: `They are sent on the next hook call and at every start. To send them now: npx -y @agentmemory/agentmemory@latest capture --drain, or curl -X POST ${base}/capture/drain ${CURL_AUTH_HEADER}.`,
    });
  }
  let dropped = 0;
  let latest: { at: number; reason: string; maxBytes: number; maxAgeHours: number } | null = null;
  for (const spool of capture.spool) {
    dropped += spool.stats.dropped;
    const lastDrop = spool.stats.lastDropAt ? Date.parse(spool.stats.lastDropAt) : NaN;
    if (Number.isFinite(lastDrop) && (!latest || lastDrop > latest.at)) {
      latest = { at: lastDrop, reason: spool.stats.lastDropReason ?? "unknown", maxBytes: spool.maxBytes, maxAgeHours: spool.maxAgeHours };
    }
  }
  if (latest && now.getTime() - latest.at < RECENT_DROP_MS) {
    problems.push({
      level: "warn",
      code: "capture-spool-dropped",
      message: `The local capture spool dropped ${plural(dropped, "observation")} in total (latest reason: ${latest.reason}), so those tool calls are not in memory.`,
      fix: `The spool holds at most ${Math.round(latest.maxBytes / 1024)} KiB for ${latest.maxAgeHours} hours. Raise AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES, keep agentmemory running while agents work, or check that AGENTMEMORY_CAPTURE_SPOOL is not false.`,
    });
  }
  return problems;
}

function statusHeadline(status: StatusLevel, problems: StatusProblem[]): string {
  if (status === "ok") return "Every check passed. Capture, search and the stream are working.";
  if (status === "info") {
    return `Working normally. ${plural(problems.length, "note")} below about features that are off or checks that did not run.`;
  }
  const worst = problems.find((p) => p.level === status) ?? problems[0];
  const rest = problems.length - 1;
  const lead = status === "error" ? "Not working correctly" : "Working, but needs attention";
  return `${lead}: ${worst.message}${rest > 0 ? ` (${plural(rest, "more item")} below.)` : ""}`;
}

function indexBreakdown(idx: StatusInputs["index"]): IndexBreakdown | null {
  if (idx.memoriesIndexed === undefined && idx.lessonsIndexed === undefined) return null;
  const lessons = idx.lessonsIndexed ?? 0;
  return {
    observations: Math.max(0, idx.observationsIndexed - lessons),
    memories: idx.memoriesIndexed ?? 0,
    lessons,
  };
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function documentBreakdown(idx: StatusReport["index"]): string {
  const b = idx.breakdown;
  if (!b) return String(idx.bm25Documents);
  const parts = [
    plural(b.observations, "observation"),
    `${b.memories} ${b.memories === 1 ? "memory" : "memories"}`,
    plural(b.lessons, "lesson"),
  ];
  return `${idx.bm25Documents} (${parts.join(", ")})`;
}

function flagState(flag: StatusReport["flags"][number]): string {
  if (!flag.enabled) return "off";
  if (flag.inactiveReason) return `on, inactive: ${flag.inactiveReason}`;
  return "on";
}

function flagHowTo(flag: StatusReport["flags"][number]): string {
  if (!flag.enabled) return flag.enableHow;
  if (flag.inactiveReason) return LLM_KEY_FIX;
  return `Set ${flag.key}=false and restart to turn it off.`;
}

function processHealth(report: StatusReport): string {
  const status = report.health?.status;
  if (!status) return "no data yet";
  if (status === "healthy" && report.status !== "ok") {
    return "healthy (memory, CPU and engine checks only; the badge at the top covers every problem on this page)";
  }
  return status;
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return "unknown";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d`;
}

function row(label: string, value: string): string {
  return `<tr><th>${escapeHtml(label)}</th><td>${value}</td></tr>`;
}

function legSummary(report: StatusReport, leg: IndexLegStatus): string {
  if (leg.lastError) return `failing: ${leg.lastError}`;
  const saved = leg.lastSavedAt ? `saved ${formatDuration(secondsBetween(new Date(report.checkedAt), leg.lastSavedAt))} ago` : "not saved since start";
  return leg.dirtySince ? `${saved}, unsaved changes pending` : saved;
}

const PENDING_LOG_EXPLAINER =
  "The vector journal records additions and deletions between index saves. At startup, agentmemory uses it to recover pending changes.";

function indexPersistenceRows(report: StatusReport): string {
  const persistence = report.indexPersistence;
  if (!persistence) return "";
  let rows = row("BM25 index", "rebuilt from stored content at boot");
  if (persistence.vector) {
    rows += row("Vector save", escapeHtml(legSummary(report, persistence.vector)));
    rows += row(
      "Vector storage",
      escapeHtml(`${plural(persistence.buckets, "bucket")}, ${plural(persistence.pendingChanges, "unsaved change")}`),
    );
    if (persistence.pendingLog !== undefined) {
      rows += row(
        "Pending vector log",
        escapeHtml(plural(persistence.pendingLog, "vector change")) +
          `<p class="note">${escapeHtml(PENDING_LOG_EXPLAINER)}</p>`,
      );
    }
  }
  return rows;
}

export function describeCaptureSpool(capture: CaptureStatus): string {
  const records = capture.spool.reduce((n, s) => n + s.records, 0);
  const bytes = capture.spool.reduce((n, s) => n + s.bytes, 0);
  if (!capture.spool.some((s) => s.enabled)) return "off (AGENTMEMORY_CAPTURE_SPOOL=false)";
  const retained = capture.spool.reduce((n, s) => n + (s.retained ?? 0), 0);
  const held = retained > 0 ? `, ${retained} sent and kept until saved` : "";
  return records === 0 ? `empty${held}` : `${plural(records, "observation")} waiting, ${Math.ceil(bytes / 1024)} KiB${held}`;
}

function captureRows(report: StatusReport): string {
  const capture = report.capture;
  if (!capture) return row("Capture", "not reported");
  const inbox = capture.inbox;
  const since = capture.sinceStart;
  let rows = row(
    "Inbox",
    escapeHtml(inbox ? `${inbox.pending} pending · ${inbox.retrying} retrying · ${inbox.dead} dead letters` : "not checked") +
      '<p class="note">Every accepted observation is written here first and removed once it is stored, so a failure or restart retries it instead of losing it.</p>',
  );
  rows += row(
    "Since start",
    escapeHtml(`${since.accepted} accepted · ${since.completed} stored · ${since.duplicates} duplicates skipped · ${since.recovered} recovered by retry · ${since.deadLettered} dead`),
  );
  rows += row(
    "Local spool",
    escapeHtml(describeCaptureSpool(capture)) +
      `<p class="note">Hooks write here when the server is unreachable, and keep each accepted observation here until the server has saved it to disk. ${escapeHtml(capture.spool.map((s) => s.path).join(", "))}</p>`,
  );
  const drained = capture.spool.map((s) => s.stats.lastDrainAt).filter(Boolean).sort().pop();
  if (drained) rows += row("Last spool drain", escapeHtml(`${formatDuration(secondsBetween(new Date(report.checkedAt), drained))} ago`));
  rows += row(
    "Duplicate protection",
    escapeHtml(`event ids kept ${capture.policy.dedupRetentionHours} h, retries up to ${plural(capture.policy.maxAttempts, "attempt")}`),
  );
  return rows;
}

function mb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function processRows(report: StatusReport): string {
  const h = report.health;
  let rows = row("Process health", escapeHtml(processHealth(report)));
  if (h?.memory) {
    const limit = h.memory.heapLimit || h.memory.heapTotal;
    const pct = limit > 0 ? Math.round((h.memory.heapUsed / limit) * 100) : 0;
    rows += row(
      "Heap",
      escapeHtml(`${mb(h.memory.heapUsed)} of ${mb(limit)} (${pct}%)`) +
        '<p class="note">JavaScript memory in use against the most it may grow to. Only a concern above 80% while RSS is also over 512 MB.</p>',
    );
    rows += row(
      "RSS",
      escapeHtml(mb(h.memory.rss)) + '<p class="note">Everything the process holds from the operating system, including code and buffers.</p>',
    );
  }
  if (typeof h?.eventLoopLagMs === "number") {
    rows += row(
      "Event loop delay",
      escapeHtml(`${h.eventLoopLagMs.toFixed(1)} ms`) +
        '<p class="note">How far behind the worker is. Under 100 ms is fine; above that requests answer slowly.</p>',
    );
  }
  return rows;
}

export function renderStatusHtml(
  report: StatusReport,
  styleNonce: string,
  options: { viewerUrl?: string } = {},
): string {
  const viewerUrl = options.viewerUrl ?? "/agentmemory/viewer#health";
  const problems = report.problems.length
    ? report.problems
        .map(
          (p) =>
            `<li class="p ${p.level}"><span class="lvl">${p.level}</span><div><p>${escapeHtml(p.message)}</p>` +
            (p.fix ? `<p class="fix">${escapeHtml(p.fix)}</p>` : "") +
            `</div></li>`,
        )
        .join("")
    : `<li class="p ok"><span class="lvl">ok</span><div><p>No problems found.</p></div></li>`;

  const functions = report.functions.length
    ? report.functions
        .slice()
        .sort((a, b) => b.totalCalls - a.totalCalls)
        .map(
          (f) =>
            `<tr${isFailing(f) ? ' class="bad"' : ""}>` +
            `<td>${escapeHtml(f.functionId)}</td><td>${f.totalCalls}</td><td>${f.offWithoutLlm ? "-" : f.failureCount}</td>` +
            `<td>${f.offWithoutLlm ? "off, no LLM provider" : `${Math.round(f.failureRate * 100)}%${f.recent ? ` of the last ${f.recent.length}` : ""}`}</td><td>${Math.round(f.avgLatencyMs)} ms</td></tr>`,
        )
        .join("")
    : `<tr><td colspan="5">No function calls recorded yet.</td></tr>`;

  const flags = report.flags
    .map(
      (f) =>
        `<tr><td>${escapeHtml(f.label)}</td><td><code>${escapeHtml(f.key)}</code></td><td${f.inactiveReason ? ' class="warn"' : ""}>${escapeHtml(flagState(f))}</td>` +
        `<td>${escapeHtml(flagHowTo(f))}</td></tr>`,
    )
    .join("");

  const idx = report.index;
  const graph = report.graph;
  const ports = report.service.ports;

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>agentmemory status</title>
<style nonce="${escapeHtml(styleNonce)}">
:root{--bg:#F9F9F7;--bg-alt:#F0F0EC;--ink:#111111;--ink-muted:#666666;--line:#D4D4CF;--rule:#111111;--ok:#2D6A4F;--info:#1D4E89;--warn:#B8860B;--error:#CC0000;--font-display:'Playfair Display',Georgia,'Times New Roman',serif;--font-body:'Lora',Georgia,serif;--font-ui:'Inter',-apple-system,system-ui,sans-serif;--font-mono:'JetBrains Mono','SF Mono','Fira Code',ui-monospace,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#121316;--bg-alt:#1a1c20;--ink:#eef0f3;--ink-muted:#94979d;--line:#26282c;--rule:#c9cbd1;--ok:#4ade80;--info:#93c5fd;--warn:#fbbf24;--error:#f2555a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 var(--font-body)}
main{max-width:960px;margin:0 auto;padding:32px 16px 64px}
header{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;border-bottom:3px double var(--rule);padding-bottom:12px;margin-bottom:24px}
h1{font:700 26px/1.2 var(--font-display);margin:0}h2{font:600 11px/1.4 var(--font-ui);letter-spacing:.12em;text-transform:uppercase;color:var(--ink-muted);margin:32px 0 8px;padding-bottom:4px;border-bottom:1px solid var(--rule)}
.badge{font:700 11px/1.4 var(--font-ui);text-transform:uppercase;letter-spacing:.08em;padding:2px 8px;border:1.5px solid currentColor}
.ok{color:var(--ok)}.info{color:var(--info)}.warn{color:var(--warn)}.error{color:var(--error)}
.meta{color:var(--ink-muted);font:12px/1.4 var(--font-ui);margin-left:auto}
ul.problems{list-style:none;padding:0;margin:0}
li.p{display:grid;grid-template-columns:64px 1fr;gap:12px;padding:12px 0;border-bottom:1px solid var(--line)}
li.p p{margin:0;color:var(--ink)}li.p .fix{color:var(--ink-muted);margin-top:4px;font-size:13px}
.lvl{font:700 11px/1.4 var(--font-ui);text-transform:uppercase;letter-spacing:.08em;padding-top:2px}
table{width:100%;border-collapse:collapse;font:13px/1.5 var(--font-ui)}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}
th{color:var(--ink-muted);font-weight:500;width:220px}
table.list th{width:auto;font-size:11px;text-transform:uppercase;letter-spacing:.06em;overflow-wrap:normal}table.list td{overflow-wrap:break-word}table.list td code{overflow-wrap:break-word;word-break:normal}tr.bad td{color:var(--error)}
tr:nth-child(even) td{background:var(--bg-alt)}
code{font:12px var(--font-mono);overflow-wrap:anywhere}
.lead{font:600 16px/1.45 var(--font-body);margin:0 0 8px}.live{font:13px/1.5 var(--font-ui);color:var(--ink-muted);margin:0 0 8px}
.note{margin:2px 0 0;color:var(--ink-muted);font-size:12px}
a{color:inherit}
@media (max-width:640px){th{width:110px}table.list{table-layout:fixed}table.list th,table.list td{padding:6px 4px;font-size:12px}}
</style></head><body><main>
<header><h1>agentmemory</h1><span class="badge ${report.status}">${report.status}</span>
<span class="meta">v${escapeHtml(report.service.version)} · engine pinned ${escapeHtml(report.service.enginePinnedVersion)} · checked ${escapeHtml(report.checkedAt)} · <a href="?format=json">json</a></span></header>
<p class="lead ${report.status}">${escapeHtml(report.headline)}</p>
<p class="live">A snapshot from when this page loaded. <a href="${escapeHtml(viewerUrl)}">Open the live version in the viewer &rarr;</a> From a terminal: <code>curl -s ${escapeHtml(CURL_AUTH_HEADER)} ${ports.rest ? `http://localhost:${escapeHtml(ports.rest)}` : ""}/agentmemory/status</code> returns this report as JSON.</p>
<h2>Problems</h2><ul class="problems">${problems}</ul>
<h2>Engine and connection</h2><table>
${row("Engine connection", escapeHtml(report.health?.connectionState ?? "unknown"))}
${row("Uptime", escapeHtml(formatDuration(report.service.uptimeSeconds)))}
${row("State backend", escapeHtml(report.service.stateBackend))}
${row("REST port", escapeHtml(ports.rest ?? "unknown"))}
${row("Viewer port", escapeHtml(ports.viewer ?? "not running"))}
</table>
<h2>LLM and embeddings</h2><table>
${row("LLM", escapeHtml(report.provider.llm === "noop" ? "none configured" : (report.provider.route ?? report.provider.llm)))}
${report.provider.offWithoutLlm.length ? row("Off without an LLM", escapeHtml(report.provider.offWithoutLlm.join(", ")) + `<p class="note">${escapeHtml(LLM_KEY_FIX)}</p>`) : ""}
${row("Embeddings", escapeHtml(report.provider.embeddings === "none" ? "none (keyword search only)" : report.provider.embeddings))}
${row("Circuit breaker", escapeHtml(report.provider.circuitBreaker ? `${report.provider.circuitBreaker.state ?? "unknown"} (${report.provider.circuitBreaker.failures ?? 0} failures)` : "not in use"))}
</table>
<h2>Search index</h2><table>
${row("Keyword index (BM25)", escapeHtml(documentBreakdown(idx)) + `<p class="note">${escapeHtml(BM25_EXPLAINER)}</p>`)}
${row("Vector documents", escapeHtml(idx.vectorDocuments ?? "vector search off"))}
${row("Observations searchable", escapeHtml(idx.breakdown ? idx.breakdown.observations : idx.observationsIndexed))}
${row("Missing from index", escapeHtml(idx.missingObservations ?? "not checked"))}
${row("Sessions", escapeHtml(idx.sessions ?? "unknown"))}
${row("Keyword index rebuild", idx.bm25Incomplete ? `<span class="warn">incomplete</span>${escapeHtml(bm25RetryDetail(idx))}` : "complete")}
${row("Pending vector backfill", escapeHtml(idx.pendingVectorBackfill))}
${idx.vectorBackfillState ? row("Vector backfill", escapeHtml(describeBackfillState(idx.vectorBackfillState, idx.vectorBackfillReason))) : ""}
${indexPersistenceRows(report)}
</table>
<h2>Capture</h2><table>
${captureRows(report)}
${report.observeDedup ? row("Repeats skipped", escapeHtml(`${report.observeDedup.skippedSinceStart} since start`) + `<p class="note">${escapeHtml(`A tool call with the same input and the same output as one stored in the last ${formatDuration(report.observeDedup.windowSeconds)} is skipped when the hook sends no event id.`)}</p>`) : ""}
</table>
<h2>Knowledge graph</h2><table>
${graph
  ? row("Extraction", graph.extractionEnabled ? "on" : "off") +
    row("Nodes / edges", escapeHtml(`${graph.totalNodes ?? "unknown"} / ${graph.totalEdges ?? "unknown"}`)) +
    row(graph.fromIndex ? "Count source" : "Snapshot age", escapeHtml(graph.fromIndex ? "maintained index" : graph.fromSnapshot ? formatDuration(graph.ageSeconds) : "no snapshot"))
  : row("Graph", "unavailable")}
${report.graphCompaction ? row("Provenance compaction", escapeHtml(describeGraphCompactBoot(report.graphCompaction))) : ""}
${report.graphIndex ? row("Retrieval index", escapeHtml(`${report.graphIndex.state}, ${report.graphIndex.coverage} coverage`)) : ""}
</table>
<h2>Features</h2><table class="list"><tr><th>Feature</th><th>Setting</th><th>State</th><th>How to change</th></tr>${flags}</table>
<h2>Process</h2><table>
${processRows(report)}
</table>
<h2>Functions</h2><table class="list"><tr><th>Function</th><th>Calls</th><th>Failed</th><th>Failure rate</th><th>Avg latency</th></tr>${functions}</table>
<h2>More</h2><p>Environment checks (keys, engine binary, stale pid files) run on your machine with <code>npx -y @agentmemory/agentmemory@latest doctor</code>. JSON: <code>GET /agentmemory/status</code> with <code>Accept: application/json</code>, or add <code>?format=json</code>.</p>
</main></body></html>`;
}

export function graphCompactCommand(restPort: number | null): string {
  return `curl -X POST http://localhost:${restPort ?? 3111}/agentmemory/graph/compact ${CURL_AUTH_HEADER} -H "Content-Type: application/json" -d '{}'`;
}

export const UNINDEXED_SCAN_REUSE_MS = 30_000;

export function singleFlight<T>(
  run: () => Promise<T>,
  reuseMs: number,
  now: () => number = Date.now,
): () => Promise<T> {
  let current: { promise: Promise<T>; settledAt: number | null } | null = null;
  return () => {
    if (current && (current.settledAt === null || now() - current.settledAt < reuseMs)) {
      return current.promise;
    }
    const entry: { promise: Promise<T>; settledAt: number | null } = { promise: run(), settledAt: null };
    entry.promise.then(
      () => {
        entry.settledAt = now();
      },
      () => {
        if (current === entry) current = null;
      },
    );
    current = entry;
    return entry.promise;
  };
}

export function prefersHtml(accept: string | undefined, format: string | undefined): boolean {
  if (format === "json") return false;
  if (format === "html") return true;
  if (!accept) return false;

  let htmlQuality = 0;
  let jsonQuality = 0;
  for (const entry of accept.replace(/"(?:[^"\\]|\\.)*"/g, '""').split(",")) {
    const [mediaType, ...params] = entry.toLowerCase().split(";").map((part) => part.trim());
    if (mediaType !== "text/html" && mediaType !== "application/json") continue;
    const weightIndex = params.findIndex((param) => /^q\s*=/.test(param));
    const mediaParams = weightIndex === -1 ? params : params.slice(0, weightIndex);
    if (mediaType === "application/json" && mediaParams.some(Boolean)) continue;
    const weight = params[weightIndex];
    const value = weight?.slice(weight.indexOf("=") + 1).trim();
    const quality = value === undefined ? 1 : /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value) ? Number(value) : 0;
    if (mediaType === "text/html") htmlQuality = Math.max(htmlQuality, quality);
    else jsonQuality = Math.max(jsonQuality, quality);
  }
  return htmlQuality > 0 && htmlQuality >= jsonQuality;
}
