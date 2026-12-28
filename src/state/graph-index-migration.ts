import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { IIIClient } from "iii-sdk";
import type { GraphEdge, GraphNode, GraphRetrievalIndexControl, GraphSnapshot } from "../types.js";
import { getEnvVar } from "../config.js";
import { safeAudit, stateScopeFilePath } from "../functions/audit.js";
import { replayDeferredCascades } from "../functions/cascade.js";
import type { StateKV } from "./kv.js";
import { KV } from "./schema.js";
import { getGraphGeneration, pinGraphState } from "./graph-generation.js";
import { withKeyedLock } from "./keyed-mutex.js";
import { withoutGraphRecovery } from "./graph-consistency.js";
import {
  GRAPH_INDEX_MAX_ID_BYTES,
  GraphIndexError,
  type GraphIndexBuild,
  type GraphIndexReader,
  createGraphIndexReader,
  finishGraphIndexBuild,
  getGraphIndexStatus,
  initializeGraphIndex,
  reconcileGraphIndexRecord,
  recoverGraphIndex,
  removeGraphIndexJournal,
  removeGraphIndexLeftovers,
  removeGraphIndexRecord,
  removeNextGraphIndexInventoryRecord,
} from "./graph-retrieval-index.js";

export const GRAPH_INDEX_MIGRATION_KEY = "current";
export const GRAPH_INDEX_MANIFEST_MAX_IDS = 128;
export const GRAPH_INDEX_MANIFEST_MAX_BYTES = 32 * 1024;
const PHASES = ["nodes", "edges", "history"] as const;
type Phase = (typeof PHASES)[number];
const SCOPES = { nodes: KV.graphNodes, edges: KV.graphEdges, history: KV.graphEdgeHistory };
const KINDS = { nodes: "node", edges: "edge", history: "history" } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_PREVIOUS_BUILDS = 32;
const CURRENT_SCHEMA = 5;
const MANIFEST_DELETE_BATCH = 32;
const JOB_LOCK = "graph:migration-job";

function hasManifestPages(pages: Record<Phase, number>): boolean {
  return PHASES.some((phase) => pages[phase] > 0);
}

async function removeManifestPages(state: StateKV, jobId: string, pages: Record<Phase, number>): Promise<void> {
  const keys: string[] = [];
  for (const phase of PHASES) {
    for (let page = 0; page < pages[phase]; page++) {
      keys.push(graphIndexManifestKey(jobId, phase, page));
    }
  }
  for (let start = 0; start < keys.length; start += MANIFEST_DELETE_BATCH) {
    await Promise.all(keys.slice(start, start + MANIFEST_DELETE_BATCH).map((key) => state.delete(KV.graphIndexManifest, key)));
  }
}

export interface GraphIndexManifestCleanup {
  jobId: string;
  pages: Record<Phase, number>;
}

export interface GraphIndexMigration {
  schema: 1;
  jobId: string;
  buildId: string;
  generation: string | null;
  state: "discovering" | "building" | "paused" | "ready" | "superseded";
  sealed: boolean;
  phase: Phase;
  page: number;
  offset: number;
  processed: number;
  totals: Record<Phase, number>;
  pages: Record<Phase, number>;
  startedAt: string;
  updatedAt: string;
  error?: string;
  upgrade?: true;
  manifestsCleaned?: true;
  previous?: GraphIndexPreviousBuild[];
  cleanupManifests?: GraphIndexManifestCleanup[];
  unlistedScopes?: number;
}

export interface GraphIndexPreviousBuild extends GraphIndexBuild {
  swept: boolean;
  leftoversSwept?: boolean;
  unreachableWrites?: true;
}

export interface GraphIndexManifestPage {
  schema: 1;
  jobId: string;
  phase: Phase;
  page: number;
  ids: string[];
  checksum: string;
}

export interface GraphIndexMigrationStatus {
  state: GraphIndexMigration["state"] | "needs-migration" | "unavailable";
  ready: boolean;
  coverage: "complete" | "partial" | "unknown";
  generation?: string | null;
  jobId?: string;
  buildId?: string;
  schema?: number;
  processed?: number;
  total?: number;
  sealed?: boolean;
  phase?: Phase;
  nodes?: number;
  edges?: number;
  historyEdges?: number;
  incompleteRecords?: number;
  singleScopeBytes?: number;
  error?: string;
  action?: string;
}

export class GraphIndexMigrationError extends Error {
  constructor(public readonly code: "consent-required" | "no-job" | "invalid-state" | "invalid-request", message: string) {
    super(message);
  }
}

function integer(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= GRAPH_INDEX_MAX_ID_BYTES;
}

function validPrevious(value: unknown): value is GraphIndexPreviousBuild {
  const build = value as GraphIndexPreviousBuild;
  return Boolean(build) && typeof build === "object" && typeof build.buildId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(build.buildId) &&
    [2, 3, 4, 5].includes(build.schema) && typeof build.swept === "boolean" &&
    (build.leftoversSwept === undefined || typeof build.leftoversSwept === "boolean") &&
    (build.unreachableWrites === undefined || build.unreachableWrites === true);
}

function validPages(value: unknown): value is Record<Phase, number> {
  const pages = value as Record<Phase, number>;
  return Boolean(pages) && typeof pages === "object" && PHASES.every((phase) => integer(pages[phase]));
}

function validManifestCleanup(value: unknown): value is GraphIndexManifestCleanup {
  const entry = value as GraphIndexManifestCleanup;
  return Boolean(entry) && typeof entry === "object" && typeof entry.jobId === "string" && UUID.test(entry.jobId) && validPages(entry.pages);
}

function upsertManifestCleanup(
  entries: GraphIndexManifestCleanup[] | undefined,
  jobId: string,
  pages: Record<Phase, number>,
  limit = MAX_PREVIOUS_BUILDS,
): GraphIndexManifestCleanup[] {
  const merged = new Map<string, Record<Phase, number>>();
  for (const entry of entries ?? []) {
    if (hasManifestPages(entry.pages)) {
      merged.set(entry.jobId, { ...entry.pages });
    }
  }
  if (hasManifestPages(pages)) {
    const existing = merged.get(jobId);
    merged.set(jobId, {
      nodes: Math.max(existing?.nodes ?? 0, pages.nodes),
      edges: Math.max(existing?.edges ?? 0, pages.edges),
      history: Math.max(existing?.history ?? 0, pages.history),
    });
  }
  if (merged.size > limit) {
    throw new GraphIndexMigrationError("invalid-state", "Too many replaced migration manifests still await cleanup. Retry when storage is available so the saved job can remove them first.");
  }
  return Array.from(merged, ([id, p]) => ({ jobId: id, pages: p }));
}

function retainedBuilds(builds: GraphIndexPreviousBuild[]): GraphIndexPreviousBuild[] {
  const unique = builds.filter((build, index) => builds.findIndex((other) => other.buildId === build.buildId) === index);
  const unswept = unique.filter((build) => !build.swept).length;
  if (unswept > MAX_PREVIOUS_BUILDS) {
    throw new GraphIndexMigrationError("invalid-state", "Too many replaced index builds still hold data. Run graph-index resume so the saved job can remove them first.");
  }
  let droppable = Math.max(0, unique.length - MAX_PREVIOUS_BUILDS);
  return unique.filter((build) => build.swept && droppable > 0 ? (droppable--, false) : true);
}

function outdatedLayout(control: GraphRetrievalIndexControl | null): boolean {
  return control !== null && control.schema !== CURRENT_SCHEMA && control.status !== "paused" && !control.batchPending;
}

function controlReadyForJob(job: GraphIndexMigration, control: GraphRetrievalIndexControl | null): boolean {
  return Boolean(
    control && control.status === "ready" && !control.pending && !control.batchPending && !outdatedLayout(control) &&
    job.sealed && job.buildId === control.buildId && job.state !== "paused" && !job.error,
  );
}

function isCompletedJob(job: GraphIndexMigration, control: GraphRetrievalIndexControl | null): boolean {
  return job.state === "ready" || job.state === "superseded" || controlReadyForJob(job, control);
}

function readJob(value: unknown): GraphIndexMigration | null {
  if (value === null || value === undefined) return null;
  const job = value as GraphIndexMigration;
  if (!job || typeof job !== "object" || Buffer.byteLength(JSON.stringify(job)) > 8192 || job.schema !== 1 ||
    typeof job.jobId !== "string" || !UUID.test(job.jobId) || typeof job.buildId !== "string" || !UUID.test(job.buildId) ||
    (job.generation !== null && (typeof job.generation !== "string" || !UUID.test(job.generation))) ||
    !["discovering", "building", "paused", "ready", "superseded"].includes(job.state) || typeof job.sealed !== "boolean" ||
    !PHASES.includes(job.phase) || !integer(job.page) || !integer(job.offset) || job.offset > GRAPH_INDEX_MANIFEST_MAX_IDS ||
    !integer(job.processed) || !job.totals || !job.pages ||
    !PHASES.every((phase) => integer(job.totals[phase]) && integer(job.pages[phase])) ||
    !Number.isFinite(Date.parse(job.startedAt)) || !Number.isFinite(Date.parse(job.updatedAt)) ||
    (job.error !== undefined && (typeof job.error !== "string" || job.error.length > 512)) ||
    (job.upgrade !== undefined && job.upgrade !== true) ||
    (job.manifestsCleaned !== undefined && job.manifestsCleaned !== true) ||
    (job.unlistedScopes !== undefined && !integer(job.unlistedScopes)) ||
    (job.previous !== undefined && (!Array.isArray(job.previous) || job.previous.length > MAX_PREVIOUS_BUILDS || !job.previous.every(validPrevious))) ||
    (job.cleanupManifests !== undefined && (!Array.isArray(job.cleanupManifests) || job.cleanupManifests.length > MAX_PREVIOUS_BUILDS || !job.cleanupManifests.every(validManifestCleanup)))) {
    throw new GraphIndexMigrationError("invalid-state", "Graph index migration state is invalid; restore its saved metadata before resuming.");
  }
  const total = PHASES.reduce((sum, phase) => sum + job.totals[phase], 0);
  if (!integer(total) || job.processed > total || (job.sealed && (job.page > job.pages[job.phase] ||
    !PHASES.every((phase) => (job.totals[phase] === 0) === (job.pages[phase] === 0))))) {
    throw new GraphIndexMigrationError("invalid-state", "Graph index migration progress is inconsistent; restore its saved metadata before resuming.");
  }
  return job;
}

function checksum(ids: string[]): string {
  return createHash("sha256").update(JSON.stringify(ids)).digest("hex");
}

export function graphIndexManifestKey(jobId: string, phase: Phase, page: number): string {
  return `${jobId}:${phase}:${page}`;
}

function readPage(value: unknown, job: GraphIndexMigration): GraphIndexManifestPage {
  const page = value as GraphIndexManifestPage;
  if (!page || page.schema !== 1 || page.jobId !== job.jobId || page.phase !== job.phase || page.page !== job.page ||
    !Array.isArray(page.ids) || page.ids.length === 0 || page.ids.length > GRAPH_INDEX_MANIFEST_MAX_IDS ||
    !page.ids.every(validId) || page.checksum !== checksum(page.ids) ||
    Buffer.byteLength(JSON.stringify(page)) > GRAPH_INDEX_MANIFEST_MAX_BYTES || job.offset > page.ids.length) {
    throw new GraphIndexMigrationError("invalid-state", "Graph index migration manifest is missing or corrupt; restore the manifest before resuming.");
  }
  return page;
}

function errorMessage(error: unknown): string {
  if (error instanceof GraphIndexMigrationError || error instanceof GraphIndexError) return error.message;
  const base = "Graph index migration stopped after a storage failure. Check the server and resume when storage is available.";
  const record = error as { code?: unknown; message?: unknown };
  const detail = typeof record?.code === "string"
    ? `${record.code}: ${typeof record.message === "string" ? record.message : String(error)}`
    : typeof record?.message === "string" ? record.message : String(error);
  return `${base} (${detail.slice(0, 300)})`;
}

async function singleScopeFileBytes(generation: string | null): Promise<number | null> {
  const dataDir = getEnvVar("AGENTMEMORY_DATA_DIR");
  if (!dataDir) return null;
  const scope = generation === null ? KV.graphRetrievalData : `${KV.graphRetrievalData}:generation:${generation}`;
  try { return (await stat(stateScopeFilePath(dataDir, scope))).size; } catch { return null; }
}

export async function getGraphIndexMigrationStatus(kv: StateKV): Promise<GraphIndexMigrationStatus> {
  try {
    const state = await pinGraphState(kv);
    const generation = await getGraphGeneration(state);
    const [control, stored] = await Promise.all([
      getGraphIndexStatus(state), state.get<unknown>(KV.graphIndexMigration, GRAPH_INDEX_MIGRATION_KEY),
    ]);
    const job = readJob(stored);
    if ((await kv.get(KV.graphControl, "generation") ?? null) !== generation) {
      return { state: "unavailable", ready: false, coverage: "unknown", action: "Graph generation changed. Read status again." };
    }
    const matching = job?.generation === generation && job?.buildId === control?.buildId ? job : null;
    const blocked = control?.status === "paused" || control?.batchPending || matching?.state === "paused" || Boolean(matching?.error);
    const active = !blocked && (matching?.state === "discovering" || matching?.state === "building");
    const ready = control?.status === "ready" && !control.pending && !blocked;
    const result: GraphIndexMigrationStatus = {
      state: ready ? "ready" : blocked || (control?.pending && !active) ? "paused" : matching?.state ?? "needs-migration",
      ready,
      coverage: ready ? control.incompleteRecords > 0 ? "partial" : "complete" : "unknown",
      generation,
      ...(control ? { buildId: control.buildId, schema: control.schema, nodes: control.nodes, edges: control.edges, historyEdges: control.historyEdges, incompleteRecords: control.incompleteRecords } : {}),
      ...(matching ? { jobId: matching.jobId, processed: matching.processed, total: PHASES.reduce((sum, phase) => sum + matching.totals[phase], 0), sealed: matching.sealed, phase: matching.phase, ...(matching.error ? { error: matching.error } : {}) } : {}),
    };
    if (!ready && active) result.action = matching?.previous?.some((build) => !build.swept)
      ? "Migration is in progress. The data of the index build it replaces is removed before the new index is written. Check graph-index status again for updated progress."
      : matching?.state === "discovering" && !matching.upgrade
      ? "Discovery may still be in progress. If it was interrupted, run agentmemory graph-index resume --allow-legacy-scan during maintenance."
      : "Migration is in progress. Check graph-index status again for updated progress.";
    else if (!ready) result.action = matching?.sealed && control?.status !== "paused" && !matching.error?.includes("new build")
      ? "Run agentmemory graph-index resume to continue the saved migration."
      : "Run agentmemory graph-index migrate --allow-legacy-scan during maintenance; initial discovery reads complete legacy graph scopes.";
    else if (control.incompleteRecords > 0) result.action = "Some records exceed graph index limits. Canonical data is retained. Check names, properties, aliases and source IDs. Compaction only trims source IDs and permanently drops older references. See the README section on compacting graph provenance before considering it.";
    if (ready && matching?.unlistedScopes) {
      result.action = [result.action, `${matching.unlistedScopes} index data scope(s) of the replaced build could not be listed, so its empty posting roots there were not removed. They hold no records and are not read.`].filter(Boolean).join(" ");
    }
    if (ready && control.schema !== CURRENT_SCHEMA) {
      result.action = [result.action, "This index uses an older layout that needs several times more disk and memory. agentmemory rebuilds it in the current layout when it starts; run agentmemory graph-index migrate --allow-legacy-scan to start now. See https://github.com/rohitg00/agentmemory/blob/main/docs/reliability/graph-index-migration.md#index-size-and-memory-use"].filter(Boolean).join(" ");
    }
    if (ready && control.schema === CURRENT_SCHEMA && control.incompleteRecords > 0) {
      result.action += " To inspect record IDs and reasons, use the graph-index incomplete subcommand with the same daemon, data directory, credentials and environment.";
    }
    if (control?.schema === 2 && kv.backend !== "redis") {
      const size = await singleScopeFileBytes(generation);
      if (size !== null) result.singleScopeBytes = size;
    }
    return result;
  } catch (error) {
    return { state: "unavailable", ready: false, coverage: "unknown", error: errorMessage(error) };
  }
}

export class GraphIndexMigrationController {
  private running: { jobId: string; generation: string | null; promise: Promise<void> } | null = null;
  private stopped = false;

  constructor(private readonly kv: StateKV, private readonly onReady?: () => Promise<unknown>) {}

  status(): Promise<GraphIndexMigrationStatus> { return getGraphIndexMigrationStatus(this.kv); }

  start(options: { resume?: boolean; allowLegacyScan?: boolean } = {}): Promise<GraphIndexMigrationStatus> {
    return this.accept(options, true);
  }

  private async accept(options: { resume?: boolean; allowLegacyScan?: boolean }, allowSnapshotRecovery: boolean): Promise<GraphIndexMigrationStatus> {
    if (typeof options !== "object" || options === null ||
      (options.resume !== undefined && typeof options.resume !== "boolean") ||
      (options.allowLegacyScan !== undefined && typeof options.allowLegacyScan !== "boolean")) {
      throw new GraphIndexMigrationError("invalid-request", "resume and allowLegacyScan must be booleans");
    }
    const state = await pinGraphState(this.kv);
    const generation = await getGraphGeneration(state);
    let accepted: GraphIndexMigration | null = null;
    let readyCleanup: { job: GraphIndexMigration; control: GraphRetrievalIndexControl | null } | null = null;
    await withKeyedLock("graph:persist", async () => {
      if ((await this.kv.get(KV.graphControl, "generation") ?? null) !== generation) {
        throw new GraphIndexMigrationError("invalid-state", "Graph generation changed. Retry the command.");
      }
      if (this.running?.generation === generation) return;
      let control: Awaited<ReturnType<typeof getGraphIndexStatus>>;
      let replaceCorruptControl = false;
      try { control = await getGraphIndexStatus(state); }
      catch (error) {
        if (!(error instanceof GraphIndexError) || options.resume || !options.allowLegacyScan) throw error;
        control = null; replaceCorruptControl = true;
      }
      let job = readJob(await state.get(KV.graphIndexMigration, GRAPH_INDEX_MIGRATION_KEY));
      if (job?.generation !== generation) job = null;
      const unfinishedCheckpoint = job?.buildId === control?.buildId && (job?.state === "paused" || Boolean(job?.error));
      const replaceSingleScope = control?.schema === 2 && !options.resume && options.allowLegacyScan === true;
      const upgrade = !options.resume && outdatedLayout(control);
      if (control?.status === "ready" && !control.pending && !control.batchPending && !unfinishedCheckpoint && !replaceSingleScope && !upgrade) {
        if (job && (job.cleanupManifests?.length || (isCompletedJob(job, control) && !job.manifestsCleaned && hasManifestPages(job.pages)))) {
          readyCleanup = { job, control };
        }
        return;
      }
      if (options.resume && !job) throw new GraphIndexMigrationError("no-job", "No graph index migration exists. Run graph-index migrate --allow-legacy-scan first.");
      if (options.resume && job?.sealed && !control) throw new GraphIndexMigrationError("invalid-state", "The sealed build control is missing. Start a new build with graph-index migrate --allow-legacy-scan.");
      if (options.resume && control?.status === "paused") throw new GraphIndexMigrationError("invalid-state", "The index requires a new build. Run graph-index migrate --allow-legacy-scan after fixing the reported data.");
      if (!job || replaceCorruptControl || (!control && job.sealed) || control?.status === "paused" || (control && control.buildId !== job.buildId) ||
        (!options.resume && options.allowLegacyScan && control?.batchPending) || replaceSingleScope || upgrade) {
        if (options.resume) throw new GraphIndexMigrationError("invalid-state", "The graph index build changed. Start an explicit migration again.");
        if (!options.allowLegacyScan && !upgrade) throw new GraphIndexMigrationError("consent-required", "Initial discovery requires allowLegacyScan: true; complete legacy graph scopes are read during maintenance.");
        let unreachableWrites = false;
        if (control?.pending) {
          await recoverGraphIndex(state).catch((error) => { if (!options.allowLegacyScan) throw error; unreachableWrites = true; });
        }
        const replaced: GraphIndexPreviousBuild[] = control ? [{ buildId: control.buildId, schema: control.schema, swept: false, ...unreachableWrites ? { unreachableWrites: true as const } : {} }] : [];
        const previous = retainedBuilds([...job?.previous ?? [], ...replaced]);
        const now = new Date().toISOString();
        const replacedJob = job;
        if ((replacedJob?.cleanupManifests?.length ?? 0) >= MAX_PREVIOUS_BUILDS - 1) {
          await this.drainManifestCleanups(
            state,
            replacedJob!,
            replacedJob!.state === "ready" || replacedJob!.state === "superseded" ? undefined : replacedJob!.jobId,
          );
        }
        const cleanups = replacedJob
          ? upsertManifestCleanup(
              replacedJob.cleanupManifests,
              replacedJob.jobId,
              replacedJob.manifestsCleaned ? { nodes: 0, edges: 0, history: 0 } : replacedJob.pages,
              MAX_PREVIOUS_BUILDS - 1,
            )
          : [];
        const candidate: GraphIndexMigration = { schema: 1, jobId: randomUUID(), buildId: randomUUID(), generation, state: "discovering", sealed: false,
          phase: "nodes", page: 0, offset: 0, processed: 0, totals: { nodes: 0, edges: 0, history: 0 }, pages: { nodes: 0, edges: 0, history: 0 }, startedAt: now, updatedAt: now,
          ...upgrade || job?.upgrade ? { upgrade: true as const } : {}, ...previous.length ? { previous } : {},
          ...cleanups.length ? { cleanupManifests: cleanups } : {} };
        if (Buffer.byteLength(JSON.stringify(candidate)) > 8192 - 128) {
          throw new GraphIndexMigrationError("invalid-state", "Too much pending migration metadata awaits cleanup. Retry when storage is available so the saved job can clear it first.");
        }
        job = candidate;
        await this.save(state, job);
        await initializeGraphIndex(state, { buildId: job.buildId, status: "building" });
      } else {
        if (!job.sealed && !options.allowLegacyScan && !job.upgrade) throw new GraphIndexMigrationError("consent-required", "Discovery did not finish. Resume with --allow-legacy-scan to authorize another complete legacy scan.");
        const currentJobId = job.jobId;
        if (job.cleanupManifests?.length) {
          await this.drainManifestCleanups(state, job, currentJobId);
        }
        if (!job.sealed && (job.cleanupManifests?.length ?? 0) >= MAX_PREVIOUS_BUILDS && !job.cleanupManifests?.some((entry) => entry.jobId === currentJobId)) {
          throw new GraphIndexMigrationError("invalid-state", "Too many replaced migration manifests still await cleanup. Retry when storage is available so the saved job can remove them first.");
        }
        if (!control) {
          // A previous control write may have been lost after other index writes succeeded.
          job = { ...job, buildId: randomUUID() };
          await this.save(state, job);
          await initializeGraphIndex(state, { buildId: job.buildId, status: "building" });
        }
        job = { ...job, state: job.sealed ? "building" : "discovering", error: undefined, updatedAt: new Date().toISOString() };
        await this.save(state, job);
      }
      accepted = job;
      this.stopped = false;
      const entry = { jobId: job.jobId, generation, promise: Promise.resolve() };
      this.running = entry;
      entry.promise = yieldToEventLoop().then(() => this.run(state, job!, allowSnapshotRecovery)).finally(() => {
        if (this.running === entry) this.running = null;
      });
    });
    const pendingCleanup = readyCleanup as { job: GraphIndexMigration; control: GraphRetrievalIndexControl | null } | null;
    if (pendingCleanup) {
      await this.ensureAndDrainManifestCleanups(state, pendingCleanup.job, pendingCleanup.control);
    }
    if (accepted) void safeAudit(this.kv, "graph_index_migrate", "mem::graph-index-migrate", [], {
      jobId: (accepted as GraphIndexMigration).jobId, resume: options.resume === true, allowLegacyScan: options.allowLegacyScan === true,
    });
    return this.status();
  }

  async resumeOnBoot(): Promise<void> {
    const state = await pinGraphState(this.kv);
    const [control, stored] = await Promise.all([
      getGraphIndexStatus(state).catch((error) => { if (error instanceof GraphIndexError) return null; throw error; }),
      state.get(KV.graphIndexMigration, GRAPH_INDEX_MIGRATION_KEY),
    ]);
    if (outdatedLayout(control)) {
      await this.accept({}, false);
      return;
    }
    if (control?.pending && !control.batchPending) await recoverGraphIndex(state);
    const job = readJob(stored);
    if (job && !this.running) {
      await this.ensureAndDrainManifestCleanups(state, job, control);
    }
    if (!job || !(job.sealed || job.upgrade) || isCompletedJob(job, control)) return;
    await this.accept({ resume: true }, false);
  }

  async stop(): Promise<void> { this.stopped = true; await this.waitForIdle(); }
  async waitForIdle(): Promise<void> { await this.running?.promise; }

  private async assertActive(state: StateKV, job: GraphIndexMigration): Promise<void> {
    if (this.stopped) throw new GraphIndexMigrationError("invalid-state", "Migration paused during shutdown; resume continues from its saved cursor.");
    if ((await this.kv.get(KV.graphControl, "generation") ?? null) !== job.generation) {
      job.state = "superseded";
      throw new GraphIndexMigrationError("invalid-state", "Migration superseded by a graph reset or replacement.");
    }
    const control = await getGraphIndexStatus(state);
    if (control?.buildId !== job.buildId || control.status === "paused") {
      throw new GraphIndexMigrationError("invalid-state", "Graph index build is unavailable or paused; start an explicit migration after resolving its data error.");
    }
  }

  private async backfillManifestCleanup(
    state: StateKV,
    job: GraphIndexMigration,
    control: GraphRetrievalIndexControl | null,
  ): Promise<GraphIndexMigration | null> {
    let target: GraphIndexMigration | null = null;
    await withKeyedLock(JOB_LOCK, async () => {
      const latest = readJob(await state.get(KV.graphIndexMigration, GRAPH_INDEX_MIGRATION_KEY));
      if (!latest || latest.generation !== job.generation || latest.jobId !== job.jobId) return;
      if (!isCompletedJob(latest, control) || latest.manifestsCleaned || !hasManifestPages(latest.pages) ||
        latest.cleanupManifests?.some((entry) => entry.jobId === latest.jobId)) {
        target = latest;
        return;
      }
      latest.cleanupManifests = upsertManifestCleanup(latest.cleanupManifests, latest.jobId, latest.pages);
      latest.updatedAt = new Date().toISOString();
      await state.set(KV.graphIndexMigration, GRAPH_INDEX_MIGRATION_KEY, latest);
      target = latest;
    }).catch(() => {});
    return target;
  }

  private async ensureAndDrainManifestCleanups(
    state: StateKV,
    job: GraphIndexMigration,
    control: GraphRetrievalIndexControl | null = null,
  ): Promise<void> {
    let activeJob = job;
    if (isCompletedJob(activeJob, control) && !activeJob.manifestsCleaned && hasManifestPages(activeJob.pages) &&
      !activeJob.cleanupManifests?.some((entry) => entry.jobId === activeJob.jobId)) {
      activeJob = (await this.backfillManifestCleanup(state, activeJob, control)) ?? activeJob;
    }
    if (activeJob.cleanupManifests?.length) {
      await this.drainManifestCleanups(
        state,
        activeJob,
        isCompletedJob(activeJob, control) ? undefined : activeJob.jobId,
        control,
      );
    }
  }

  private async drainManifestCleanups(
    state: StateKV,
    job: GraphIndexMigration,
    currentJobIdToKeep?: string,
    control: GraphRetrievalIndexControl | null = null,
  ): Promise<void> {
    const queue = job.cleanupManifests;
    if (!queue?.length) return;
    const acked = new Set<string>();
    for (const entry of queue) {
      if (currentJobIdToKeep && entry.jobId === currentJobIdToKeep) continue;
      try {
        await removeManifestPages(state, entry.jobId, entry.pages);
        acked.add(entry.jobId);
      } catch {
        // Leave failed entries queued so a later resume/boot retries deletion.
      }
    }
    if (!acked.size) return;
    await withKeyedLock(JOB_LOCK, async () => {
      const latest = readJob(await state.get(KV.graphIndexMigration, GRAPH_INDEX_MIGRATION_KEY));
      if (!latest || latest.generation !== job.generation) return;
      const completed = isCompletedJob(latest, control);
      const keepActiveId = completed ? currentJobIdToKeep : latest.jobId;
      const remaining = (latest.cleanupManifests ?? []).filter((entry) => !acked.has(entry.jobId) || entry.jobId === keepActiveId);
      if (remaining.length) latest.cleanupManifests = remaining;
      else {
        delete latest.cleanupManifests;
        if (completed && (acked.has(latest.jobId) || !hasManifestPages(latest.pages))) {
          latest.manifestsCleaned = true;
        }
      }
      latest.updatedAt = new Date().toISOString();
      await state.set(KV.graphIndexMigration, GRAPH_INDEX_MIGRATION_KEY, latest);
      if (latest.jobId === job.jobId) {
        if (latest.cleanupManifests) job.cleanupManifests = latest.cleanupManifests;
        else delete job.cleanupManifests;
        if (latest.manifestsCleaned) job.manifestsCleaned = true;
      }
    }).catch(() => {});
  }

  private async save(state: StateKV, job: GraphIndexMigration): Promise<void> {
    await withKeyedLock(JOB_LOCK, async () => {
      let latest: GraphIndexMigration | null = null;
      try { latest = readJob(await state.get(KV.graphIndexMigration, GRAPH_INDEX_MIGRATION_KEY)); }
      catch { latest = null; }
      if (latest?.generation === job.generation && latest.jobId === job.jobId) {
        const stillPending = new Set((latest.cleanupManifests ?? []).map((entry) => entry.jobId));
        stillPending.add(job.jobId);
        const filtered = (job.cleanupManifests ?? []).filter((entry) => stillPending.has(entry.jobId));
        if (filtered.length) job.cleanupManifests = filtered;
        else delete job.cleanupManifests;
      }
      job.updatedAt = new Date().toISOString();
      await state.set(KV.graphIndexMigration, GRAPH_INDEX_MIGRATION_KEY, job);
    });
  }

  private async discover(state: StateKV, job: GraphIndexMigration): Promise<void> {
    const priorCleanups = upsertManifestCleanup(job.cleanupManifests, job.jobId, job.pages);
    if (priorCleanups.length) job.cleanupManifests = priorCleanups;
    job.totals = { nodes: 0, edges: 0, history: 0 };
    job.pages = { nodes: 0, edges: 0, history: 0 };
    job.processed = 0; job.page = 0; job.offset = 0;
    for (const phase of PHASES) {
      job.phase = phase;
      await this.assertActive(state, job);
      await this.save(state, job);
      const keys = await state.listKeys(SCOPES[phase]);
      await this.assertActive(state, job);
      let ids: string[] = [];
      const flush = async () => {
        if (!ids.length) return;
        const pageIndex = job.pages[phase];
        const page: GraphIndexManifestPage = { schema: 1, jobId: job.jobId, phase, page: pageIndex, ids, checksum: checksum(ids) };
        job.pages[phase] = pageIndex + 1;
        job.totals[phase] += ids.length;
        const cleanups = upsertManifestCleanup(job.cleanupManifests, job.jobId, job.pages);
        if (cleanups.length) job.cleanupManifests = cleanups;
        await this.save(state, job);
        await state.set(KV.graphIndexManifest, graphIndexManifestKey(job.jobId, phase, page.page), page);
        ids = [];
      };
      for (const id of keys) {
        if (!validId(id)) throw new GraphIndexMigrationError("invalid-state", "A legacy graph record has an invalid or oversized ID; repair it before migrating.");
        if (ids.length >= GRAPH_INDEX_MANIFEST_MAX_IDS || Buffer.byteLength(JSON.stringify(ids)) + Buffer.byteLength(JSON.stringify(id)) + 256 > GRAPH_INDEX_MANIFEST_MAX_BYTES) {
          await flush(); await this.assertActive(state, job); await yieldToEventLoop();
        }
        ids.push(id);
      }
      await flush();
    }
    await withKeyedLock("graph:persist", async () => {
      await this.assertActive(state, job);
      job.sealed = true; job.state = "building"; job.phase = "nodes"; job.page = 0; job.offset = 0;
      await this.save(state, job);
    });
  }

  private async removePrevious(state: StateKV, job: GraphIndexMigration): Promise<void> {
    for (const build of job.previous ?? []) {
      if (build.swept) continue;
      for (const kind of Object.values(KINDS)) {
        for (;;) {
          await this.assertActive(state, job);
          if (!await removeNextGraphIndexInventoryRecord(state, build, kind)) break;
          await yieldToEventLoop();
        }
      }
      const unlisted = await removeGraphIndexLeftovers(state, build, { unreachableWrites: build.unreachableWrites });
      if (unlisted) job.unlistedScopes = (job.unlistedScopes ?? 0) + unlisted;
      await removeGraphIndexJournal(state, build.buildId);
      build.swept = true;
      if ((build.schema < 4 || build.unreachableWrites) && unlisted === 0) build.leftoversSwept = true;
      await this.save(state, job);
    }
  }

  private async run(state: StateKV, job: GraphIndexMigration, allowSnapshotRecovery: boolean): Promise<void> {
    try {
      if (job.cleanupManifests?.length) await this.drainManifestCleanups(state, job, job.jobId);
      await this.removePrevious(state, job);
      if (!job.sealed) await this.discover(state, job);
      await recoverGraphIndex(state, { allowSnapshotRecovery });
      if ((await getGraphIndexStatus(state))?.batchPending) {
        throw new GraphIndexMigrationError("invalid-state", allowSnapshotRecovery
          ? "The legacy graph transaction cannot be recovered. Start a new build with graph-index migrate --allow-legacy-scan."
          : "Legacy graph transaction recovery requires an explicit graph-index resume command.");
      }
      for (const phase of PHASES) {
        if (PHASES.indexOf(phase) < PHASES.indexOf(job.phase)) continue;
        job.phase = phase;
        while (job.page < job.pages[phase]) {
          await this.assertActive(state, job);
          const page = readPage(await state.get(KV.graphIndexManifest, graphIndexManifestKey(job.jobId, phase, job.page)), job);
          while (job.offset < page.ids.length) {
            await withKeyedLock("graph:persist", async () => {
              await this.assertActive(state, job);
              const id = page.ids[job.offset]!;
              if ((await getGraphIndexStatus(state))?.batchPending) {
                throw new GraphIndexMigrationError("invalid-state", "A graph transaction interrupted migration. Run graph-index resume explicitly.");
              }
              const row = await withoutGraphRecovery(() => state.get<GraphNode | GraphEdge>(SCOPES[phase], id));
              if (row !== null && row.id !== id) throw new GraphIndexMigrationError("invalid-state", "A canonical graph record does not match its manifest ID; repair it before resuming.");
              await reconcileGraphIndexRecord(state, KINDS[phase], id, row, { readCanonical: true });
              for (const build of job.previous ?? []) {
                // Schema 2/3 (and unreachableWrites) builds are fully wiped only when removeGraphIndexLeftovers
                // listed every scope (leftoversSwept); schema 4/5 or unlisted scopes still need per-record cleanup.
                if (!build.swept || !build.leftoversSwept) {
                  await removeGraphIndexRecord(state, build, KINDS[phase], id);
                }
              }
              job.offset++; job.processed++;
            });
            await yieldToEventLoop();
          }
          job.page++; job.offset = 0; await this.save(state, job);
        }
        const next = PHASES[PHASES.indexOf(phase) + 1];
        if (next) { job.phase = next; job.page = 0; job.offset = 0; await this.save(state, job); }
      }
      await withKeyedLock("graph:persist", async () => {
        await this.assertActive(state, job);
        if (job.processed !== PHASES.reduce((sum, phase) => sum + job.totals[phase], 0)) throw new GraphIndexMigrationError("invalid-state", "Graph index migration counts do not match its manifest.");
        await finishGraphIndexBuild(state, job.buildId);
        job.state = "ready"; job.error = undefined; delete job.previous;
        const cleanups = upsertManifestCleanup(job.cleanupManifests, job.jobId, job.pages);
        if (cleanups.length) job.cleanupManifests = cleanups;
        else {
          delete job.cleanupManifests;
          job.manifestsCleaned = true;
        }
        await this.save(state, job);
      });
      await this.drainManifestCleanups(state, job);
      await this.onReady?.().catch(() => {});
    } catch (error) {
      if (job.state !== "superseded") job.state = "paused";
      job.error = errorMessage(error);
      await this.save(state, job).catch(() => {});
    }
  }
}

async function inspectIncomplete(kv: StateKV, data: { limit?: number; cursor?: string }) {
  const invalid = { success: false, code: "invalid-request", error: "Expected a limit from 1 to 100 and an optional page cursor." };
  const changed = { success: false, code: "invalid-state", error: "A stable, ready graph index is required. Check status and restart from the first page." };
  if (!data || typeof data !== "object" || Array.isArray(data)) return invalid;
  const { limit = 100, cursor } = data;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return invalid;
  const position = typeof cursor === "string" && cursor.length <= 320
    ? /^(nodes|edges|history):([a-z0-9-]+):([\w-]{1,128}\.\d{1,16})(\.[\w-]{22}\.(?:@[0-9]{1,2}|[\w-]{22}))?$/.exec(cursor) : null;
  if (cursor !== undefined && !position) return invalid;

  const overBudget = { success: false, code: "read-budget-exceeded", error: limit === 1
    ? "Graph diagnostic read budget exceeded at the minimum page size. Check the original export."
    : "Graph diagnostic read budget exceeded. Retry with a smaller limit." };
  return withoutGraphRecovery(async () => {
    let reader: GraphIndexReader | null = null;
    try {
      const state = await pinGraphState(kv);
      const status = await getGraphIndexMigrationStatus(state);
      if (status.state === "unavailable") throw new GraphIndexError("Status unavailable");
      if (!status.ready || status.schema !== CURRENT_SCHEMA) return changed;
      reader = await createGraphIndexReader(state, { maxBytes: 8 * 1024 * 1024 });
      const pending = async () => (await state.get<GraphSnapshot>(KV.graphSnapshot, "current"))?.pendingMutation;
      if (!reader || reader.status.buildId !== status.buildId || await pending()) return changed;
      const { buildId, revision, incompleteRecords } = reader.status;
      const stamp = `${buildId}.${revision}`;
      const generation = status.generation ?? "legacy";
      if (position && (position[2] !== generation || position[3] !== stamp)) return changed;
      let from = position?.[4] ? stamp + position[4] : undefined;
      let scanned = 0;
      let nextCursor: string | null = null;
      const records: Array<{ kind: string; id: string; reasons: string[] }> = [];
      // Inventory cursors bind the linked-list position to a build and revision.
      // Keep that binding even when a page ends between two inventories.
      const start = position ? PHASES.indexOf(position[1] as Phase) : 0;
      for (const phase of PHASES.slice(start)) {
        if (!incompleteRecords) break;
        const prefix = `${phase}:${generation}:`;
        if (scanned === limit) { nextCursor = prefix + stamp; break; }
        const kind = KINDS[phase];
        const page = await reader.posting(phase === "history" ? "historyEdges" : phase, "", { cursor: from, limit: limit - scanned });
        const reasons = await Promise.all(page.ids.map(reader.incompleteReasons.bind(reader, kind)));
        page.ids.forEach((id, i) => {
          if (reasons[i].length) records.push({ kind, id, reasons: reasons[i] });
        });
        scanned += page.ids.length;
        if (page.cursor) { nextCursor = prefix + page.cursor; break; }
        from = undefined;
      }
      if (reader.exhausted) return overBudget;
      if (await pending()) return changed;
      if (!await reader.finish()) return reader.exhausted ? overBudget : changed;
      return { success: true, buildId, revision, incompleteRecords, scanned, records, nextCursor };
    } catch (error) {
      if (reader?.exhausted) return overBudget;
      if (error instanceof GraphIndexError && error.message === "Invalid or expired graph posting cursor") return changed;
      return { success: false, code: "storage-unavailable", error: "Graph diagnostic unavailable. Check the graph state store." };
    }
  });
}

export function registerGraphIndexMigrationFunctions(sdk: IIIClient, kv: StateKV): GraphIndexMigrationController {
  const controller = new GraphIndexMigrationController(kv, () => replayDeferredCascades(sdk, kv));
  sdk.registerFunction("mem::graph-index-status", () => controller.status());
  sdk.registerFunction("mem::graph-index-incomplete", (data: { limit?: number; cursor?: string }) => inspectIncomplete(kv, data));
  const mutate = (resume: boolean) => async (data: { allowLegacyScan?: unknown }) => {
      try {
        if (!data || typeof data !== "object" || (data.allowLegacyScan !== undefined && typeof data.allowLegacyScan !== "boolean")) {
          throw new GraphIndexMigrationError("invalid-request", "allowLegacyScan must be a boolean");
        }
        return { success: true, ...await controller.start({ resume, allowLegacyScan: data.allowLegacyScan as boolean | undefined }) };
      } catch (error) {
        return { success: false, code: error instanceof GraphIndexMigrationError ? error.code : "storage-unavailable", error: errorMessage(error) };
      }
  };
  sdk.registerFunction("mem::graph-index-migrate", mutate(false));
  sdk.registerFunction("mem::graph-index-resume", mutate(true));
  return controller;
}
