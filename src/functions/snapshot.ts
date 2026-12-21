import { filterGraphSources, retryPendingForget, trackGraphRestore, validateRestoreOwners, withRestoreOwnership } from "./graph.js";
import { finishSelectiveForget, observationVersion, withForgetBarrier } from "./remember.js";
import { pinGraphState } from "../state/graph-generation.js";
import type { IIIClient } from "iii-sdk";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  SnapshotMeta,
  PendingForget,
  Session,
  Memory,
  GraphNode,
  GraphEdge,
  CompressedObservation,
  AccessLogExport,
} from "../types.js";
import { KV, generateId } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import type { SearchIndexRevision } from "../state/search-index.js";
import { addSessionToProjectIndex } from "../state/session-index.js";
import { withKeyedLock, withKeyedLocks } from "../state/keyed-mutex.js";
import { recordAudit } from "./audit.js";
import { persistGraphRecords, recoverStoredClock, validateGraphRecords } from "../state/graph-ingestion.js";
import { flushIndexSave, getSearchIndex, indexRecords, vectorIndexRemove } from "./search.js";
import { nameSession } from "./session-title.js";
import { VERSION } from "../version.js";
import { logger } from "../logger.js";
const COMMIT_HASH_RE = /^[0-9a-f]{7,40}$/i;

const execFileAsync = promisify(execFile);

// Only complete, identical restores can defer cleanup. Match the legacy
// owner normalization used by finishSelectiveForget before it consumes IDs.
function checkPendingRows(intent: PendingForget, rows: CompressedObservation[]) {
  const pending = new Set(intent.ids);
  const matched = new Set<string>();
  const identical = rows.every(row => {
    if (!pending.has(row.id)) return true;
    const expected = intent.versions?.[row.id];
    const { sessionId: _owner, ...legacy } = row;
    if (!expected || (expected !== observationVersion({ ...row, sessionId: intent.sessionId }) &&
        expected !== observationVersion(legacy))) return false;
    matched.add(row.id);
    return true;
  });
  if (!identical || matched.size !== pending.size) throw Error("Graph cleanup pending. Retry the import after cleanup.");
}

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

  sdk.registerFunction("mem::snapshot-create",
    async (data?: { message?: string }) => {
      const kv = await pinGraphState(state);
      if (snapshotInFlight) {
        return { success: true, message: "Snapshot already in progress" };
      }
      snapshotInFlight = true;

      try {
        await ensureGitRepo(snapshotDir);
        const ts = new Date().toISOString();

        const sessions = await kv.list<Session>(KV.sessions);
        const memories = await collectAll<Memory>(kv, KV.memories);
        const graphNodes = await collectAll<GraphNode>(kv, KV.graphNodes);
        const graphEdges = await collectAll<GraphEdge>(kv, KV.graphEdges);
        const accessLogs = await kv.list<AccessLogExport>(KV.accessLog);

        const observations: Record<string, unknown[]> = {};
        for (const session of sessions) {
          const obs = await kv.list(KV.observations(session.id));
          if (obs.length > 0) {
            observations[session.id] = obs;
          }
        }

        const state = {
          version: VERSION,
          timestamp: ts,
          sessions,
          memories,
          graphNodes,
          graphEdges: graphEdges.map(recoverStoredClock),
          observations,
          accessLogs,
        };

        writeFileSync(
          join(snapshotDir, "state.json"),
          JSON.stringify(state, null, 2),
          "utf-8",
        );

        // The snapshot repo can overlap the data directory and have unrelated staged files.
        await gitExec(snapshotDir, ["add", "--", "state.json"]);

        const message = data?.message || `Snapshot ${ts}`;
        try {
          await gitExec(snapshotDir, ["commit", "--only", "-m", message, "--", "state.json"]);
        } catch (commitErr) {
          const errMsg =
            commitErr instanceof Error ? commitErr.message : String(commitErr);
          if (errMsg.includes("nothing to commit")) {
            return { success: true, message: "No changes to snapshot" };
          }
          throw commitErr;
        }

        const commitHash = await gitExec(snapshotDir, ["rev-parse", "HEAD"]);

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
    },
  );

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

  sdk.registerFunction("mem::snapshot-restore",
    (data: { commitHash: string } | undefined) => withRestoreOwnership(state, async (kv) => {
      if (!data || typeof data.commitHash !== "string" || !data.commitHash.trim()) {
        return { success: false, error: "commitHash is required" };
      }
      if (!COMMIT_HASH_RE.test(data.commitHash)) {
        return { success: false, error: "Invalid commitHash format" };
      }

      try {
        const content = await gitExec(snapshotDir, ["show", `${data.commitHash}:state.json`], Infinity);
        const archive = JSON.parse(content) as {
          sessions?: Array<{ id: string } & Record<string, unknown>>;
          memories?: Memory[];
          graphNodes?: GraphNode[];
          graphEdges?: GraphEdge[];
          observations?: Record<string, CompressedObservation[]>;
          accessLogs?: AccessLogExport[];
        };
        if (Array.isArray(archive.graphEdges)) archive.graphEdges = archive.graphEdges.map(recoverStoredClock);
        validateGraphRecords(archive.graphNodes ?? [], archive.graphEdges ?? []);
        await validateRestoreOwners(kv, archive.observations ?? {}, false,
          [...(archive.graphNodes ?? []), ...(archive.graphEdges ?? [])]);
        const hasGraph = !!(archive.graphNodes?.length || archive.graphEdges?.length);
        const plannedWrites = new Map(Object.entries(archive.observations ?? {}));
        // Snapshot creation omits empty buckets. A session write still needs
        // the same journal checks and live count as an explicit empty bucket.
        for (const { id } of archive.sessions ?? []) {
          if (!plannedWrites.has(id)) plannedWrites.set(id, []);
        }
        const preview = () => withKeyedLock("graph:persist", async () => {
          const journal = new Map<string, PendingForget>();
          for (const intent of await collectAll<PendingForget>(kv, KV.pendingForget)) {
            const { sessionId } = intent;
            journal.set(sessionId, intent);
            const rows = plannedWrites.get(sessionId);
            if (rows) checkPendingRows(intent, rows);
          }
          if (hasGraph) await filterGraphSources(
            kv, [...(archive.graphNodes ?? [])], [...(archive.graphEdges ?? [])], undefined, undefined, [],
            { allowEmpty: true, retryOnPending: true, plannedWrites, journal },
          );
        });
        if (hasGraph || plannedWrites.size) await preview();
        const memoryIds = new Set<string>();
        const observationSessions = new Map<string, string>();
        let restoreError: unknown;
        try {
          const sessionKeys = [...plannedWrites.keys()].map(id => `obs:${id}`);
          const writeSnapshot = async () => {
            // A queued forget outside the archive can block a source or merge
            // target. Recheck under the barrier before the first overwrite.
            if (hasGraph) {
              await preview();
            } else {
              for (const [sessionId, observations] of plannedWrites) {
                const intent = await kv.get<PendingForget>(KV.pendingForget, sessionId);
                if (intent) checkPendingRows(intent, observations);
              }
            }
            if (archive.sessions) {
              for (const session of archive.sessions) {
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
            }
            for (const memory of archive.memories ?? []) {
              await kv.set(KV.memories, memory.id, memory);
              getSearchIndex().remove(memory.id);
              vectorIndexRemove(memory.id);
              memoryIds.add(memory.id);
            }
            for (const [sessionId, observations] of plannedWrites) {
              const rows = observations.map(row => ({ ...row, sessionId }));
              if (rows.length) await finishSelectiveForget(state, sessionId, rows);
              for (const observation of rows) {
                await withKeyedLock("graph:persist", async () => {
                  await trackGraphRestore(kv, observation.id, sessionId, observationVersion(observation),
                    undefined, observation, () => kv.set(KV.observations(sessionId), observation.id, observation));
                });
                getSearchIndex().remove(observation.id);
                vectorIndexRemove(observation.id);
                observationSessions.set(observation.id, sessionId);
              }
              if (rows.length) await finishSelectiveForget(state, sessionId);
              const session = await kv.get<Session>(KV.sessions, sessionId);
              if (session) {
                const observationCount = (await collectAll(kv, KV.observations(sessionId))).length;
                if (session.observationCount !== observationCount) {
                  await kv.set(KV.sessions, sessionId, { ...session, observationCount });
                }
              }
            }
            if (!hasGraph) return;
            await retryPendingForget(kv);
            await withKeyedLock("graph:persist", async () => {
              const nodes = archive.graphNodes ?? [];
              const edges = archive.graphEdges ?? [];
              // Recovery finishes the forget, but cannot replay this snapshot.
              await filterGraphSources(kv, nodes, edges, undefined, undefined, [], {
                allowEmpty: true, retryOnPending: true,
              });
              await persistGraphRecords(kv, nodes, edges, { mode: "merge" });
            });
          };
          await withKeyedLocks(sessionKeys, () => hasGraph ? withForgetBarrier(writeSnapshot) : writeSnapshot());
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
        return { success: true, commitHash: data.commitHash };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("Snapshot restore failed", { error: msg });
        return { success: false, error: msg };
      }
    }),
  );
}
