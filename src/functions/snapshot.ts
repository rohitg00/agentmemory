import { pinGraphState } from "../state/graph-generation.js";
import type { IIIClient } from "iii-sdk";
import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  SnapshotMeta,
  Session,
  Memory,
  GraphNode,
  GraphEdge,
  CompressedObservation,
  AccessLogExport,
  ExportData,
  ProjectProfile,
  SessionSummary,
} from "../types.js";
import { KV, generateId } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { collectAll, observeSlotChanges } from "../state/kv.js";
import type { SearchIndexRevision } from "../state/search-index.js";
import { addSessionToProjectIndex } from "../state/session-index.js";
import { isKeyedLockHeld, withKeyedLock, withKeyedLocks, withReentrantKeyedLock } from "../state/keyed-mutex.js";
import { beginSemanticReplace } from "../state/semantic-progress.js";
import { isManagedImagePath } from "../utils/image-store.js";
import { recordAudit, safeAudit } from "./audit.js";
import { conflictsWithRetained, readTurnText, restoreObservation, RETAINED_CONFLICT, validateTurnTextData, validTurnText, TURN_TEXT_LIMIT, type TurnTextLoader } from "./observation-source.js";
import { createImporter, EXPORT_COLLECTIONS } from "./export-import.js";
import { archiveGraphKey, collectGraphRows, projectScoped, writeGraph } from "../state/graph-project.js";
import { allSources, expandCollectedSources, expandSources, exportGraphSources, planSources } from "../state/graph-provenance.js";
import { persistGraphRecords, validateGraphImport } from "../state/graph-ingestion.js";
import { getImageRefCount, imageRefsOf, restoreImageRef } from "./image-refs.js";
import { flushIndexSave, getSearchIndex, indexRecords, vectorIndexRemove } from "./search.js";
import { nameSession } from "./session-title.js";
import { stableStringify } from "../capture/event-id.js";
import { VERSION } from "../version.js";
import { logger } from "../logger.js";

// Version 1 archives, which have no schemaVersion, hold sessions, observations,
// memories, access logs and the graph. Version 2 adds the other exported
// collections and KEYED_SCOPES.
const SNAPSHOT_SCHEMA_VERSION = 2;
const PROTECTED_SNAPSHOT_VERSION = 3;
// Stores that exports do not carry, kept by key. PROGRESS_SCOPES say what the model
// has already read. A snapshot reads them before the graph and insights they stand
// for: a record that is too old only repeats work, one that is too new would claim
// work that the snapshot does not hold. Image vectors cannot be rebuilt from text,
// unlike the search indexes.
const PROGRESS_SCOPES = [KV.graphCoverage, KV.reflectClusters, KV.semanticProgress] as const;
// Snapshots taken before these were saved stay restorable. The import clears them,
// which only repeats work.
const OPTIONAL_SCOPES: ReadonlySet<string> = new Set([KV.semanticProgress]);
const RECORD_SCOPES = [
  KV.slots, KV.globalSlots, KV.commits, KV.relations, KV.routineRuns,
  KV.imageEmbeddings, KV.graphEdgeHistory,
] as const;
const KEYED_SCOPES = [...PROGRESS_SCOPES, ...RECORD_SCOPES, KV.imageRefs] as const;
const ACTIVE_SESSION_MS = 10 * 60 * 1000;
const SNAPSHOT_BUSY = "Snapshot already in progress";

const COMMIT_HASH_RE = /^[0-9a-f]{7,64}$/i;

const execFileAsync = promisify(execFile);

async function gitExec(dir: string, args: string[], maxBuffer?: number): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd: dir, maxBuffer });
  return stdout.trim();
}

async function ensureGitRepo(dir: string): Promise<void> {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  if (!existsSync(join(dir, ".git"))) {
    await gitExec(dir, ["init"]);
    await gitExec(dir, ["config", "user.email", "agentmemory@local"]);
    await gitExec(dir, ["config", "user.name", "agentmemory"]);
  }
}

const BLOB_ATTRIBUTES = "*.txt -text -filter -diff";

function ensureAttribute(path: string, rule: string) {
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (existing.trimEnd().split(/\r?\n/).at(-1) === rule) return;
  const separator = existing && !existing.endsWith("\n") ? "\n" : "";
  appendFileSync(path, separator + rule + "\n", "utf8");
}

function protectBlobBytes(dir: string, blobDir: string) {
  mkdirSync(blobDir, { recursive: true });
  ensureAttribute(join(blobDir, ".gitattributes"), BLOB_ATTRIBUTES);
  // Repository-local attributes outrank even a nested .gitattributes file.
  const git = join(dir, ".git");
  if (statSync(git, { throwIfNoEntry: false })?.isDirectory()) {
    mkdirSync(join(git, "info"), { recursive: true });
    ensureAttribute(join(git, "info", "attributes"), "turn-text/" + BLOB_ATTRIBUTES);
  }
}

async function readBlob(dir: string, commit: string, sha: string) {
  if (typeof sha !== "string" || !/^[a-f0-9]{64}$/i.test(sha)) throw new Error("Invalid turn text hash");
  // Decoding malformed bytes as U+FFFD can mask a mismatch against the original text.
  const { stdout } = await execFileAsync("git", ["show", `${commit}:turn-text/${sha}.txt`, "--"], {
    cwd: dir, encoding: "buffer", maxBuffer: TURN_TEXT_LIMIT + 1024 * 1024,
  });
  if (!isUtf8(stdout)) throw new Error("Invalid UTF-8 in turn text blob");
  return stdout.toString("utf8");
}

type KeyedRows = Record<string, Record<string, unknown>>;

type SnapshotArchive = Partial<ExportData> & {
  turnTextStorage?: "blobs";
  loadTurnText?: TurnTextLoader;
  schemaVersion?: number;
  counts?: Record<string, number>;
  keyed?: KeyedRows;
  projectEdgeHistory?: GraphEdge[];
};

// Global history remains in the keyed archive. Historical project edges are
// not live edges and must never be published through persistGraphRecords.
async function restoreProjectHistory(root: StateKV, archive: SnapshotArchive) {
  for (const edge of archive.projectEdgeHistory ?? []) {
    // The live edge may share pages with this history row. Its writer must
    // not retire them between publication and the verified history write.
    const step = async () => {
      const partition = await writeGraph(root, [], [edge]);
      const previous = await partition.get<GraphEdge>(KV.graphEdgeHistory, edge.id);
      const plan = await planSources(partition, edge, previous, undefined, true);
      await plan.publish?.();
      try {
        // The index update inside set can also fail after the row commits.
        await partition.set(KV.graphEdgeHistory, edge.id, plan.row);
        const restored = await partition.get<GraphEdge>(KV.graphEdgeHistory, edge.id);
        if (!restored || stableStringify(await expandSources(partition, restored)) !== stableStringify(edge)) {
          throw Error("History readback mismatch");
        }
      } catch (cause) {
        if (previous) await partition.set(KV.graphEdgeHistory, edge.id, previous);
        else await partition.delete(KV.graphEdgeHistory, edge.id);
        throw Error("Failed to restore project edge history", { cause });
      }
      await plan.reclaim?.();
    };
    await (isKeyedLockHeld("graph:persist") ? step() : withKeyedLock("graph:persist", step));
  }
}

async function readKeyedScopes(kv: StateKV, scopes: readonly string[]): Promise<KeyedRows> {
  const keyed: KeyedRows = {};
  if (typeof kv.listKeys !== "function") return keyed;
  for (const scope of scopes) {
    const keys = await kv.listKeys(scope);
    const values = await kv.getMany(scope, keys);
    keyed[scope] = Object.fromEntries(
      keys.map((key, index) => [key, values[index]]).filter(([, value]) => value !== null),
    );
  }
  return keyed;
}

function isSlotScope(scope: string): boolean {
  return scope === KV.slots || scope === KV.globalSlots;
}

type SlotChanges = Map<string, {
  changed: Set<string>;
  expected: Set<string>;
  applyAfter?: number;
  verifying: boolean;
}>;

// Preserve records created, edited or deleted since the undo commit. Progress is
// always set back so it cannot claim work that the restored store does not hold.
async function replaceKeyedScopes(
  kv: StateKV, keyed: KeyedRows, undo: KeyedRows, expectedKeys: Map<string, Set<string>>, slots: SlotChanges,
) {
  for (const scope of KEYED_SCOPES) {
    const rows = keyed[scope];
    if (!rows) continue;
    if (scope === KV.imageRefs) {
      await replaceImageCounts(kv, rows, undo[scope] ?? {});
      continue;
    }
    const before = undo[scope] ?? {};
    const isRecord = (RECORD_SCOPES as readonly string[]).includes(scope);
    const archivedKeys = Object.keys(rows);
    const tracked = slots.get(scope);
    if (tracked) {
      tracked.applyAfter = kv.slotWriteSequence;
      expectedKeys.set(scope, tracked.expected);
    }
    for (const key of new Set([...await kv.listKeys(scope), ...archivedKeys])) {
      // Slots are edited under this lock. For the other scopes it changes nothing.
      await withKeyedLock(`slot:${key}`, async () => {
        if (tracked?.changed.has(key)) return;
        const archived = Object.hasOwn(rows, key);
        if (archived) tracked?.expected.add(key);
        if (isRecord) {
          const live = await kv.get(scope, key);
          if (live !== null && stableStringify(live) !== stableStringify(before[key])) return;
          // Edge history starts empty in the graph generation just published by the import.
          if (live === null && scope !== KV.graphEdgeHistory && Object.hasOwn(before, key)) {
            const expected = expectedKeys.get(scope) ?? new Set(archivedKeys);
            expected.delete(key);
            expectedKeys.set(scope, expected);
            return;
          }
        }
        if (archived) await kv.set(scope, key, rows[key]);
        // An archive without read progress holds none, whatever the import just reset.
        else if (scope === KV.semanticProgress || Object.hasOwn(before, key)) {
          await kv.delete(scope, key);
          tracked?.expected.delete(key);
        }
      });
    }
  }
}

async function hasExpectedKeys(kv: StateKV, scope: string, expected: Set<string>): Promise<boolean> {
  if (!expected.size) return true;
  // A delete can commit during the listing. Keep the original labels so we
  // still wait for the deleting handler to release its lock before returning.
  const missing = isSlotScope(scope) ? new Set(expected) : expected;
  try {
    for (const key of await kv.listKeys(scope)) missing.delete(key);
  } catch {
    const keys = [...missing];
    const values = await kv.getMany(scope, keys);
    for (const [index, value] of values.entries()) {
      if (value !== null) missing.delete(keys[index]);
    }
  }
  if (!isSlotScope(scope)) return missing.size === 0;
  for (const label of missing) {
    if (await withReentrantKeyedLock(`slot:${label}`, async () => expected.has(label))) return false;
  }
  return true;
}

// Counts the images of the archived records before those are written, so a replace that
// is interrupted leaves counts that are too high, not images that look unused.
async function claimImageCounts(kv: StateKV, counts: Record<string, unknown>, sign: 1 | -1): Promise<void> {
  for (const [ref, count] of Object.entries(counts)) {
    await withKeyedLock(`imgRef:${ref}`, async () => {
      const next = await getImageRefCount(kv, ref) + sign * Number(count);
      if (next > 0) await kv.set(KV.imageRefs, ref, next);
      else await kv.delete(KV.imageRefs, ref);
    });
  }
}

// A session that starts during the replace stays, and so do its images. What a live
// count holds beyond the claimed and the `removed` records belongs to such a session.
async function replaceImageCounts(kv: StateKV, counts: Record<string, unknown>, removed: Record<string, unknown>): Promise<void> {
  for (const ref of new Set([...Object.keys(counts), ...await kv.listKeys(KV.imageRefs)])) {
    await withKeyedLock(`imgRef:${ref}`, async () => {
      const added = Math.max(0, await getImageRefCount(kv, ref) - Number(removed[ref] ?? 0) - Number(counts[ref] ?? 0));
      const count = Number(counts[ref] ?? 0) + added;
      if (count > 0) await kv.set(KV.imageRefs, ref, count);
      else await kv.delete(KV.imageRefs, ref);
    });
  }
}

// A record that a merge adds counts for its images again, or the image cleanup
// could delete them, and their saved vectors make them searchable. Counting comes
// before the record is written, so an interrupted merge can only count too much.
async function claimImages(kv: StateKV, scope: string, record: Memory | CompressedObservation, vectors: Record<string, unknown>): Promise<void> {
  const images = imageRefsOf(record);
  if (images.size === 0) return;
  const counted = imageRefsOf(await kv.get<Memory | CompressedObservation>(scope, record.id));
  const owner = "sessionId" in record ? { sessionId: record.sessionId, observationId: record.id } : {};
  for (const ref of images) await restoreImageRef(kv, ref, { count: !counted.has(ref), vector: vectors[ref], owner });
}

// Counts the images of the saved records themselves. The stored counts can already
// miss a record that was deleted while the snapshot was being read.
function countImages(records: Iterable<Memory | CompressedObservation>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of records) {
    for (const ref of imageRefsOf(record)) {
      if (isManagedImagePath(ref)) counts[ref] = (counts[ref] ?? 0) + 1;
    }
  }
  return counts;
}

function archiveCounts(archive: SnapshotArchive): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [name, value] of Object.entries(archive)) {
    if (Array.isArray(value)) counts[name] = value.length;
  }
  counts.observations = Object.values(archive.observations ?? {}).reduce((sum, rows) => sum + rows.length, 0);
  for (const [scope, rows] of Object.entries(archive.keyed ?? {})) counts[scope] = Object.keys(rows).length;
  return counts;
}

function replaceRefusal(archive: SnapshotArchive): string | null {
  if (archive.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
    return "This snapshot does not hold every store, so replacing with it would delete data it never saved. Restore it with mode \"merge\".";
  }
  const counts = archiveCounts(archive);
  // A collection without a count was never saved, and replacing would empty it.
  const damaged = COUNTED_SCOPES.map(([name]) => name).concat("observations", "accessLogs")
    .filter((name) => !(OPTIONAL_SCOPES.has(name) && !archive.keyed?.[name] && archive.counts?.[name] === undefined))
    .filter((name) => archive.counts?.[name] === undefined || counts[name] !== archive.counts[name]);
  return damaged.length > 0 ? `The snapshot does not match its own record counts (${damaged.join(", ")}).` : null;
}

function exportPart(archive: SnapshotArchive): ExportData {
  const { schemaVersion: _schema, counts: _counts, keyed: _keyed, projectEdgeHistory: _history,
    turnTextStorage: _storage, loadTurnText: _loader, ...exportData } = archive;
  return exportData as ExportData;
}

// Counted again after a replace. Access logs are not: one whose record was forgotten
// has nothing to attach to, so the import leaves it out.
const COUNTED_SCOPES: ReadonlyArray<readonly [string, string]> = [
  ["sessions", KV.sessions],
  ["memories", KV.memories],
  ["summaries", KV.summaries],
  ["profiles", KV.profiles],
  ...EXPORT_COLLECTIONS,
  ...KEYED_SCOPES.map((scope) => [scope, scope] as const),
];

export function registerSnapshotFunction(
  sdk: IIIClient,
  state: StateKV,
  snapshotDir: string,
): void {
  // Serialize snapshots: the periodic timer, REST (api::snapshot-create), and
  // MCP can all trigger this concurrently. Two runs writing state.json and
  // committing in the same git repo at once race on the index lock. An
  // overlapping call is a no-op success; the winner captures current state.
  let snapshotInFlight = false;
  // A snapshot of a half-replaced store would look complete, and two restores would
  // mix their records.
  let restoring = false;

  const createSnapshot =
    async (data?: { message?: string }) => {
      if (snapshotInFlight) {
        return { success: true, message: SNAPSHOT_BUSY };
      }
      snapshotInFlight = true;

      try {
        const kv = await pinGraphState(state);
        const ts = new Date().toISOString();

        const progress = await readKeyedScopes(kv, PROGRESS_SCOPES);
        const sessions = await kv.list<Session>(KV.sessions);
        const memories = await collectAll<Memory>(kv, KV.memories);
        const graphNodes = await exportGraphSources(kv, await collectGraphRows<GraphNode>(kv, KV.graphNodes));
        const graphEdges = await exportGraphSources(kv, await collectGraphRows<GraphEdge>(kv, KV.graphEdges));
        const accessLogs = await kv.list<AccessLogExport>(KV.accessLog);

        const blobs = new Map<string, CompressedObservation>();
        const observations: Record<string, CompressedObservation[]> = Object.create(null);
        for (const session of sessions) {
          const obs = await kv.list<CompressedObservation>(KV.observations(session.id));
          for (const row of obs) {
            if (!row.turnText) continue;
            // Verify every live copy before modifying the snapshot working tree.
            await readTurnText(kv, row);
            blobs.set(row.turnText.sha256, row);
          }
          if (obs.length > 0) {
            observations[session.id] = obs;
          }
        }

        const imageRefs = countImages([...memories, ...Object.values(observations).flat()]);
        const records = await readKeyedScopes(kv, RECORD_SCOPES);
        // A reference into the live generation cannot survive replacement.
        for (const [key, value] of Object.entries(records[KV.graphEdgeHistory] ?? {})) {
          if ((value as GraphEdge)?.sourceRef) records[KV.graphEdgeHistory]![key] = await expandCollectedSources(kv, value as GraphEdge, KV.graphEdgeHistory);
        }
        const projectEdgeHistory = projectScoped()
          ? (await collectGraphRows<GraphEdge & { globalGraph?: true }>(kv, KV.graphEdgeHistory)).filter(row => !row.globalGraph)
          : undefined;
        records[KV.imageEmbeddings] = Object.fromEntries(
          Object.entries(records[KV.imageEmbeddings] ?? {}).filter(([ref]) => Object.hasOwn(imageRefs, ref)),
        );

        const fullProvenance = allSources() || graphNodes.some(row => row.sourceObservationIds?.length > 32)
          || graphEdges.some(row => row.sourceObservationIds?.length > 32)
          || Object.values(records[KV.graphEdgeHistory] ?? {}).some(row => (row as GraphEdge)?.sourceObservationIds?.length > 32);
        const archive = {
          ...(fullProvenance ? { graphProvenance: "all" as const } : {}),
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          version: VERSION,
          exportedAt: ts,
          timestamp: ts,
          sessions,
          memories,
          summaries: await collectAll<SessionSummary>(kv, KV.summaries),
          profiles: await kv.list<ProjectProfile>(KV.profiles),
          ...Object.fromEntries(await Promise.all(
            EXPORT_COLLECTIONS
              .filter(([name]) => name !== "graphNodes" && name !== "graphEdges")
              .map(async ([name, scope]) => [name, await collectAll(kv, scope)] as const),
          )),
          ...(projectScoped() ? { graphScope: "project", projectEdgeHistory } : {}),
          graphNodes,
          graphEdges,
          observations,
          ...(blobs.size ? { turnTextStorage: "blobs" } : {}),
          accessLogs,
          keyed: { ...progress, ...records, [KV.imageRefs]: imageRefs },
        } as SnapshotArchive;
        archive.counts = archiveCounts(archive);

        await ensureGitRepo(snapshotDir);
        const blobDir = join(snapshotDir, "turn-text");
        const stale = existsSync(blobDir) ? readdirSync(blobDir).filter(name =>
          /^[0-9a-f]{64}\.txt$/i.test(name) && !blobs.has(name.slice(0, -4))) : [];
        if (blobs.size) protectBlobBytes(snapshotDir, blobDir);
        for (const [sha, row] of blobs) {
          writeFileSync(join(blobDir, sha + ".txt"), await readTurnText(kv, row), "utf-8");
        }
        for (const name of stale) unlinkSync(join(blobDir, name));
        writeFileSync(
          join(snapshotDir, "state.json"),
          // Older merge readers ignore the version but require flat arrays.
          // A tagged envelope prevents them from flattening projects or truncating full evidence.
          JSON.stringify(archive.graphScope === "project" || fullProvenance ? {
            ...archive, schemaVersion: PROTECTED_SNAPSHOT_VERSION,
            graphNodes: { partitions: graphNodes }, graphEdges: { partitions: graphEdges },
          } : archive, null, 2),
          "utf-8",
        );

        // The snapshot repo can overlap the data directory and have unrelated staged files.
        const paths = ["state.json"];
        // Preserve the exact bytes covered by the manifest, including CRLF on Windows.
        const config: string[] = [];
        if (blobs.size || stale.length) {
          paths.push("turn-text");
          config.push("-c", "core.autocrlf=false");
        }
        await gitExec(snapshotDir, [...config, "add", "-A", "--", ...paths]);

        const message = data?.message || `Snapshot ${ts}`;
        try {
          await gitExec(snapshotDir, [...config, "commit", "--only", "-m", message, "--", ...paths]);
        } catch (commitErr) {
          const errMsg =
            commitErr instanceof Error ? commitErr.message : String(commitErr);
          if (errMsg.includes("nothing to commit")) {
            return { success: true, message: "No changes to snapshot" };
          }
          throw commitErr;
        }

        const commitHash = await gitExec(snapshotDir, ["rev-parse", "HEAD"]);
        for (const [sha, row] of blobs) {
          const text = await readBlob(snapshotDir, commitHash, sha);
          if (!validTurnText(row, text)) throw new Error("Committed turn text blob does not match its manifest");
        }

        const meta: SnapshotMeta = {
          id: generateId("snap"),
          commitHash,
          createdAt: ts,
          message,
          stats: {
            sessions: sessions.length,
            observations: Object.values(observations).reduce(
              (sum, arr) => sum + arr.length,
              0,
            ),
            memories: memories.length,
            graphNodes: graphNodes.length,
          },
        };

        await recordAudit(kv, "export", "mem::snapshot-create", [meta.id], {
          commitHash,
          stats: meta.stats,
        });

        logger.info("Snapshot created", { commitHash });
        return { success: true, snapshot: meta };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("Snapshot failed", { error: msg });
        return { success: false, error: msg };
      } finally {
        snapshotInFlight = false;
      }
    };
  sdk.registerFunction("mem::snapshot-create", async (data?: { message?: string }) =>
    restoring ? { success: true, message: SNAPSHOT_BUSY } : createSnapshot({ message: data?.message }));

  sdk.registerFunction("mem::snapshot-list",  async () => {
    try {
      if (!existsSync(join(snapshotDir, ".git"))) {
        return { snapshots: [] };
      }
      const log = await gitExec(snapshotDir, [
        "log",
        "--format=%H|%aI|%s",
        "-20",
      ]);
      const snapshots = log
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const parts = line.split("|");
          const [hash, date] = parts;
          const msg = parts.slice(2).join("|");
          return { commitHash: hash, createdAt: date, message: msg };
        });
      return { snapshots };
    } catch {
      return { snapshots: [] };
    }
  });

  async function readArchive(commitHash: string, replace = false): Promise<SnapshotArchive> {
    let archive = JSON.parse(await gitExec(snapshotDir, ["show", `${commitHash}:state.json`], Infinity)) as SnapshotArchive;
    archive.loadTurnText = archive.turnTextStorage === "blobs"
      ? (_session, _id, ref) => readBlob(snapshotDir, commitHash, ref.sha256)
      : undefined;
    if (archive.schemaVersion === PROTECTED_SNAPSHOT_VERSION) {
      const nodes = (archive.graphNodes as unknown as { partitions?: GraphNode[] })?.partitions;
      const edges = (archive.graphEdges as unknown as { partitions?: GraphEdge[] })?.partitions;
      const globalFull = archive.graphScope === undefined && archive.graphProvenance === "all";
      if ((!globalFull && archive.graphScope !== "project") || !Array.isArray(nodes) || !Array.isArray(edges)) {
        throw Error("Invalid partitioned snapshot");
      }
      const history = archive.projectEdgeHistory;
      if (history !== undefined || archive.counts?.projectEdgeHistory !== undefined) {
        if (globalFull || !Array.isArray(history) || archive.counts?.projectEdgeHistory !== history.length ||
            history.some(row => !row?.project || "globalGraph" in row || row.sourceRef !== undefined) ||
            new Set(history.map(archiveGraphKey)).size !== history.length) throw Error("Invalid project edge history");
        await validateGraphImport(await pinGraphState(state), nodes, history, { graphScope: "project", replace, edgeScope: KV.graphEdgeHistory });
      }
      archive = { ...archive, schemaVersion: SNAPSHOT_SCHEMA_VERSION, graphNodes: nodes, graphEdges: edges };
      if (!globalFull) return archive;
    }
    if (archive.projectEdgeHistory !== undefined || archive.counts?.projectEdgeHistory !== undefined) {
      throw Error("Project history requires a partitioned snapshot");
    }
    // Both restore modes must keep pre-cutover rows in the global namespace.
    if (!projectScoped() || archive.graphScope !== undefined) return archive;
    return { ...archive, graphScope: "project",
      graphNodes: archive.graphNodes?.map(row => ({ ...row, globalGraph: true })),
      graphEdges: archive.graphEdges?.map(row => ({ ...row, globalGraph: true })),
    };
  }

  // Consolidation stays out until the saved read progress is back, which is after the import.
  async function applyArchive(archive: SnapshotArchive, undo: SnapshotArchive, slots: SlotChanges): Promise<string | null> {
    const endSemanticReplace = await beginSemanticReplace();
    try {
      return await writeArchive(archive, undo, slots);
    } finally {
      endSemanticReplace();
    }
  }

  // Returns what went wrong, or null.
  async function writeArchive(archive: SnapshotArchive, undo: SnapshotArchive, slots: SlotChanges): Promise<string | null> {
    const removed: Array<Memory | CompressedObservation> = [];
    const images = archive.keyed?.[KV.imageRefs] ?? {};
    await claimImageCounts(state, images, 1);
    const imported = await createImporter(state, {
      undo: exportPart(undo), removed, loadTurnText: archive.loadTurnText,
      stageProjectHistory: fresh => restoreProjectHistory(fresh, archive),
    })({ exportData: exportPart(archive), strategy: "replace" });
    if (!imported.success) {
      // Refused before anything was changed.
      await claimImageCounts(state, images, -1);
      return ("error" in imported && imported.error) || "unknown error";
    }
    // The import published a new graph generation.
    const live = await pinGraphState(state);
    const expectedKeys = new Map<string, Set<string>>();
    await replaceKeyedScopes(live, archive.keyed ?? {}, {
      ...undo.keyed, [KV.imageRefs]: countImages(removed),
    }, expectedKeys, slots);
    const counts = archiveCounts(archive);
    const missing: string[] = [];
    for (const [name, scope] of COUNTED_SCOPES) {
      const tracked = slots.get(scope);
      if (tracked) tracked.verifying = true;
      const expected = expectedKeys.get(scope);
      if (expected) {
        if (!await hasExpectedKeys(live, scope, expected)) missing.push(name);
      } else if (projectScoped() && (name === "graphNodes" || name === "graphEdges")) {
        const keys = new Set((await collectGraphRows<GraphNode | GraphEdge>(live, scope)).map(archiveGraphKey));
        if (archive[name]?.some(row => !keys.has(archiveGraphKey(row)))) missing.push(name);
      } else if (await live.count(scope) < (counts[name] ?? 0)) missing.push(name);
    }
    return missing.length > 0 ? `the store is missing snapshot records: ${missing.join(", ")}` : null;
  }

  // Makes the store equal to the snapshot. The state it replaces is committed and
  // read back first, so nothing is deleted unless the restore can itself be undone.
  async function replaceWithSnapshot(commitHash: string, force: boolean) {
    const slots: SlotChanges = new Map();
    for (const scope of [KV.slots, KV.globalSlots]) {
      slots.set(scope, { changed: new Set(), expected: new Set(), verifying: false });
    }
    const stopObserving = observeSlotChanges(state, (scope, label, change, started) => {
      const tracked = slots.get(scope)!;
      // Protect every successful mutation overlapping preparation, including
      // those whose storage reply arrives after replacement begins.
      if (tracked.applyAfter === undefined || started <= tracked.applyAfter) tracked.changed.add(label);
      if (change === "delete") tracked.expected.delete(label);
      else if (!tracked.verifying) tracked.expected.add(label);
    });
    try {
      // The restore is already exclusive while Git reads the target archive.
      const kv = await pinGraphState(state);
      const archive = await readArchive(commitHash, true);
      const invalid = await validateTurnTextData(archive.observations, archive.turnTextData, archive.loadTurnText);
      if (invalid) return { success: false, error: invalid };
      const refusal = replaceRefusal(archive);
      if (refusal) return { success: false, error: `${refusal} Nothing was changed.` };
      const counts = archiveCounts(archive);
      if (!force) {
        const cutoff = Date.now() - ACTIVE_SESSION_MS;
        const active = (await kv.list<Session>(KV.sessions)).filter((session) =>
          session?.status === "active" && Date.parse(session.updatedAt ?? session.startedAt) >= cutoff);
        if (active.length > 0) {
          return {
            success: false,
            activeSessions: active.length,
            error: `${active.length} session(s) captured something in the last 10 minutes. End them first, or pass "force": true to replace the store anyway.`,
          };
        }
      }
      const saved = await createSnapshot({ message: `Before restoring ${commitHash}` });
      if (!saved.success || saved.message === SNAPSHOT_BUSY) {
        return { success: false, error: `The current state could not be saved first, so nothing was changed: ${("error" in saved && saved.error) || saved.message}` };
      }
      const previousCommit = await gitExec(snapshotDir, ["rev-parse", "HEAD"]);
      const undo = await readArchive(previousCommit, true);
      const check = await createImporter(state, { checkOnly: true, loadTurnText: undo.loadTurnText })({
        exportData: exportPart(undo), strategy: "replace",
      });
      const undoRefusal = replaceRefusal(undo) ?? ("error" in check ? check.error : null);
      if (undoRefusal) {
        return { success: false, previousCommit, error: `The current state was saved, but it could not be restored from that commit, so nothing was changed: ${undoRefusal}` };
      }

      // The image cleanup waits for this lock. Until the counts are back, it would take
      // the images of restored records for unused ones.
      const failure = await withKeyedLock("system:cleanupLock", () => applyArchive(archive, undo, slots))
        .catch((err) => err instanceof Error ? err.message : String(err));
      if (failure) {
        logger.error("Snapshot restore failed", { error: failure, previousCommit });
        return { success: false, previousCommit, error: `The restore stopped: ${failure}` };
      }
      // The store is already replaced, so a failed audit write must not hide the undo commit.
      await safeAudit(kv, "import", "mem::snapshot-restore", [], { commitHash, mode: "replace", previousCommit, counts });
      logger.info("Snapshot restored", { commitHash, mode: "replace", previousCommit });
      return { success: true, commitHash, mode: "replace" as const, previousCommit, counts };
    } finally {
      stopObserving();
    }
  }

  sdk.registerFunction("mem::snapshot-restore", 
    async (data: { commitHash: string; mode?: string; force?: boolean } | undefined) => {
      if (!data || typeof data.commitHash !== "string" || !data.commitHash.trim()) {
        return { success: false, error: "commitHash is required" };
      }
      if (!COMMIT_HASH_RE.test(data.commitHash)) {
        return { success: false, error: "Invalid commitHash format" };
      }
      const mode = data.mode ?? "merge";
      if (mode !== "merge" && mode !== "replace") {
        return { success: false, error: "mode must be merge or replace" };
      }
      if (restoring) return { success: false, error: "Another restore is running. Nothing was changed." };

      restoring = true;
      try {
        if (mode === "replace") return await replaceWithSnapshot(data.commitHash, data.force === true);
        const kv = await pinGraphState(state);
        const archive = await readArchive(data.commitHash);
        const invalid = await validateTurnTextData(archive.observations, archive.turnTextData, archive.loadTurnText);
        if (invalid) return { success: false, error: invalid };
        // Schema-less snapshots predate full provenance and used bounded ingestion.
        await validateGraphImport(kv, archive.graphNodes ?? [], archive.graphEdges ?? [], {
          graphScope: archive.graphScope, preserveHistory: archive.schemaVersion !== undefined,
        });
        const memoryIds = new Set<string>();
        const observationSessions = new Map<string, string>();
        const imageVectors = archive.keyed?.[KV.imageEmbeddings] ?? {};
        let restoreError: unknown;
        try {
          const sessions = [...Object.keys(archive.observations ?? {}), ...(archive.sessions ?? []).map(s => s.id)];
          await withKeyedLocks(sessions.map(id => `obs:${id}`), async () => {
            if (await conflictsWithRetained(kv, archive.observations)) throw new Error(RETAINED_CONFLICT);
            for (const session of archive.sessions ?? []) {
              await kv.set(KV.sessions, session.id, session);
              const project = session.project;
              const startedAt = session.startedAt;
              if (typeof project === "string" && typeof startedAt === "string") {
                const agentId = session.agentId;
                await addSessionToProjectIndex(kv, project, {
                  id: session.id,
                  startedAt,
                  ...(typeof agentId === "string" ? { agentId } : {}),
                }).catch(() => {});
              }
            }
            for (const memory of archive.memories ?? []) {
              await claimImages(kv, KV.memories, memory, imageVectors);
              await kv.set(KV.memories, memory.id, memory);
              getSearchIndex().remove(memory.id);
              vectorIndexRemove(memory.id);
              memoryIds.add(memory.id);
            }
            for (const [sessionId, observations] of Object.entries(archive.observations ?? {})) {
              for (const observation of observations) {
                await claimImages(kv, KV.observations(sessionId), observation, imageVectors);
                const reconcile = () => {
                  getSearchIndex().remove(observation.id);
                  vectorIndexRemove(observation.id);
                  observationSessions.set(observation.id, sessionId);
                };
                if (observation.turnText) {
                  try {
                    await restoreObservation(kv, observation, archive.turnTextData, archive.loadTurnText);
                  } catch (error) {
                    // Queue the authoritative row for the post-restore indexing pass even after a lost reply.
                    const committed = await kv.get<CompressedObservation>(KV.observations(sessionId), observation.id).catch(() => null);
                    if (committed) reconcile();
                    throw error;
                  }
                } else await kv.set(KV.observations(sessionId), observation.id, observation);
                reconcile();
              }
            }
          });
          if (archive.graphNodes?.length || archive.graphEdges?.length) {
            await persistGraphRecords(kv, archive.graphNodes ?? [], archive.graphEdges ?? [], { mode: "merge", graphScope: archive.graphScope });
          }
          await restoreProjectHistory(kv, archive);
          for (const log of archive.accessLogs ?? []) {
            await kv.set(KV.accessLog, log.memoryId, log);
          }
          // Sessions from an older version have no title, and the naming at start runs only once per store.
          for (const { id } of archive.sessions ?? []) await nameSession(kv, id);
        } catch (err) {
          restoreError = err;
        }

        let indexError: unknown;
        if (memoryIds.size || observationSessions.size) {
          const revisions: SearchIndexRevision[] = [];
          try {
            const memories: Array<{ record: Memory; revision: SearchIndexRevision }> = [];
            const observations: Array<{ record: CompressedObservation; revision: SearchIndexRevision }> = [];
            for (const id of memoryIds) {
              const revision = getSearchIndex().watchRevision(id);
              revisions.push(revision);
              const current = await kv.get<Memory>(KV.memories, id);
              if (current) memories.push({ record: current, revision });
            }
            for (const [id, sessionId] of observationSessions) {
              const revision = getSearchIndex().watchRevision(id);
              revisions.push(revision);
              const current = await kv.get<CompressedObservation>(KV.observations(sessionId), id);
              if (current) observations.push({ record: current, revision });
            }
            await indexRecords(
              observations.filter(({ revision }) => revision.isCurrent()).map(({ record }) => record),
              memories.filter(({ revision }) => revision.isCurrent()).map(({ record }) => record),
              kv,
            );
          } catch (err) {
            indexError = err;
          } finally {
            for (const revision of revisions) revision.release();
            await flushIndexSave();
          }
        }
        if (restoreError) throw restoreError;
        if (indexError) throw indexError;

        await recordAudit(kv, "import", "mem::snapshot-restore", [], {
          commitHash: data.commitHash,
          sessions: archive.sessions?.length || 0,
          memories: archive.memories?.length || 0,
          graphNodes: archive.graphNodes?.length || 0,
        });

        logger.info("Snapshot restored", {
          commitHash: data.commitHash,
        });
        return {
          success: true,
          commitHash: data.commitHash,
          mode: "merge" as const,
          note: "Records made after the snapshot were kept, and only sessions, observations, memories, access logs and the graph were restored. Use mode \"replace\" to return the whole store to the snapshot.",
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("Snapshot restore failed", { error: msg });
        return { success: false, error: msg };
      } finally {
        restoring = false;
      }
    },
  );
}
