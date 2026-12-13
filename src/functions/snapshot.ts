import { pinGraphState } from "../state/graph-generation.js";
import type { IIIClient } from "iii-sdk";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { isDeepStrictEqual, promisify } from "node:util";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  SnapshotMeta,
  Memory,
  GraphNode,
  GraphEdge,
  CompressedObservation,
  AccessLogExport,
  CaptureSessionForget,
  CodexSourceExclusion,
  CodexRestoredMemoryState,
} from "../types.js";
import { KV, generateId } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import type { SearchIndexRevision } from "../state/search-index.js";
import { addSessionToProjectIndex } from "../state/session-index.js";
import { overlapsPendingCodexForget } from "../state/obs-index.js";
import { withKeyedLock, withKeyedLocks, withReentrantKeyedLock } from "../state/keyed-mutex.js";
import { recordAudit } from "./audit.js";
import {
  type SessionWithCodexBinding, canonicalCodexObservationId, CODEX_SOURCE_EXCLUSION_LOCK, CODEX_TOOL_IMPORT_PENDING,
  checkCodexLifecycleImport, codexToolImportDigest, overlapsCodexSourceExclusions,
} from "./codex-lifecycle-import.js";
import { hasExplicitlyDeletedCapture } from "../capture/event-record.js";
import { persistGraphRecords, validateGraphRecords } from "../state/graph-ingestion.js";
import { flushIndexSave, getSearchIndex, indexRecords, noteSnapshotReservation, vectorIndexRemove } from "./search.js";
import { CODEX_LIFECYCLE_V2, VERSION } from "../version.js";
import { checkCodexArchiveImport } from "./codex-archive-import.js";
import { type StoredRestoration, updateMemoryLinks } from "../state/memory-utils.js";
import { logger } from "../logger.js";
// Only active originals are snapshotted. Use the same body/receipt validation as a lifecycle import.
function snapshotRestorations(memories: Memory[], archiveStates?: CodexRestoredMemoryState[]) {
  if (archiveStates === undefined) return new Map<string, CodexRestoredMemoryState>();
  const checked = checkCodexArchiveImport({ version: CODEX_LIFECYCLE_V2, memories, archiveStates });
  if (!checked.success || checked.archived.size || new Set(memories.map(m => m.id)).size !== memories.length) {
    throw new Error("Snapshot contains an incomplete or invalid Codex memory restoration");
  }
  return checked.restored;
}

const COMMIT_HASH_RE = /^[0-9a-f]{7,40}$/i;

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

function assertSnapshotSupportsSessions(
  sessions: readonly { id: string; semanticGraphCompletionVersion?: unknown }[],
  observations: Record<string, CompressedObservation[]>,
) {
  if (sessions.some(row => Object.hasOwn(row, "codexToolImportPending") || Object.hasOwn(row, "codexToolImportResume"))) {
    throw new Error(CODEX_TOOL_IMPORT_PENDING);
  }
  if (sessions.some(row => row.semanticGraphCompletionVersion === 1) ||
      Object.values(observations).some(rows => rows.some(row => row.codexSource))) {
    throw new Error("Snapshot contains imported Codex text history; use export/import");
  }
  for (const session of sessions) {
    if (!Object.hasOwn(session, "codexNativeCapture")) continue;
    const bound = session as SessionWithCodexBinding;
    const rows = observations[session.id] ?? [];
    const check = checkCodexLifecycleImport({
      version: VERSION, exportedAt: bound.startedAt, sessions: [bound],
      observations: { [session.id]: rows }, memories: [], summaries: [],
    }, "skip");
    if (!check.success || new Set(rows.map(row => row.id)).size !== rows.length) {
      throw new Error("Snapshot contains inconsistent Codex session observations");
    }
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

        // A passive import can publish a resume marker and then fail midway
        // through its memories. Read both sides of that boundary together.
        const observations: Record<string, CompressedObservation[]> = {};
        const { sessions, memories, archiveStates, accessLogs } = await withReentrantKeyedLock("mem:remember", async () => {
          const sessions = await kv.list<SessionWithCodexBinding>(KV.sessions);
          for (const session of sessions) {
            if (!session.codexNativeCapture) continue;
            await withKeyedLock(`obs:${session.id}`, async () => {
              const current = await kv.get(KV.sessions, session.id);
              const rows = await kv.list<CompressedObservation>(KV.observations(session.id));
              if (!isDeepStrictEqual(session, current) || await hasExplicitlyDeletedCapture(kv, rows)) {
                throw new Error("Codex session changed or contains a deleted capture; retry the snapshot");
              }
              if (rows.length) observations[session.id] = rows;
            });
          }
          const memories = await collectAll<Memory>(kv, KV.memories);
          const stored = await collectAll<StoredRestoration>(kv, KV.restoredMemoryStates);
          const receipts = stored.filter(r => r.state === "restored");
          if (stored.length !== receipts.length) throw new Error("Codex memory deletion is incomplete; retry the forget");
          const archiveStates = receipts.length ? receipts : undefined;
          snapshotRestorations(memories, archiveStates);
          return { sessions, memories, archiveStates, accessLogs: await kv.list<AccessLogExport>(KV.accessLog) };
        });
        const graphNodes = await collectAll<GraphNode>(kv, KV.graphNodes);
        const graphEdges = await collectAll<GraphEdge>(kv, KV.graphEdges);

        for (const session of sessions) {
          if (session.codexNativeCapture) continue;
          const obs = await kv.list<CompressedObservation>(KV.observations(session.id));
          if (obs.length > 0) {
            observations[session.id] = obs;
          }
        }

        assertSnapshotSupportsSessions(sessions, observations);
        const state = {
          version: VERSION,
          timestamp: ts,
          sessions,
          memories,
          archiveStates,
          graphNodes,
          graphEdges,
          observations,
          accessLogs,
        };

        writeFileSync(
          join(snapshotDir, "state.json"),
          JSON.stringify(state, null, 2),
          "utf-8",
        );

        await gitExec(snapshotDir, ["add", "."]);

        const message = data?.message || `Snapshot ${ts}`;
        try {
          await gitExec(snapshotDir, ["commit", "-m", message]);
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
    async (data: { commitHash: string } | undefined) => {
      const kv = await pinGraphState(state);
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
          archiveStates?: CodexRestoredMemoryState[];
          graphNodes?: GraphNode[];
          graphEdges?: GraphEdge[];
          observations?: Record<string, CompressedObservation[]>;
          accessLogs?: AccessLogExport[];
        };
        const restored = snapshotRestorations(archive.memories ?? [], archive.archiveStates);
        validateGraphRecords(archive.graphNodes ?? [], archive.graphEdges ?? []);
        const observationGroups = Object.entries(archive.observations ?? {});
        assertSnapshotSupportsSessions(archive.sessions ?? [], archive.observations ?? {});
        const incoming = new Map((archive.sessions ?? []).map(session => [session.id, session]));
        if (incoming.size !== (archive.sessions?.length ?? 0)) throw new Error("Duplicate snapshot session");
        // A newly installed binding is incomplete until its rows are in place.
        // Bind retries to the whole Git payload, including accompanying memories.
        const reservations = new Map<string, Record<string, unknown>>();
        let snapshotDigest: string | undefined;
        const assertSessionCanRestore = async (sessionId: string) => {
          const forgotten = await kv.get<CaptureSessionForget>(KV.captureSessionForgets, sessionId);
          if (forgotten?.codexExclusion || forgotten?.pending) throw new Error("Snapshot targets an excluded Codex session");
          const stored = await kv.get<SessionWithCodexBinding>(KV.sessions, sessionId);
          if (stored?.semanticGraphCompletionVersion === 1) throw new Error("Snapshot targets imported Codex text history");
          const session = incoming.get(sessionId);
          if (stored && (stored.codexNativeCapture || session?.codexNativeCapture) &&
              (!stored.codexNativeCapture || !session?.codexNativeCapture || stored.codexToolImportResume ||
               stored.project !== session.project || stored.cwd !== session.cwd || stored.agentId !== session.agentId ||
               !isDeepStrictEqual(stored.codexNativeCapture, session.codexNativeCapture))) {
            throw new Error("Snapshot conflicts with stored Codex session binding");
          }
          if (session?.codexNativeCapture) {
            const rows = archive.observations?.[sessionId] ?? [];
            const live = await kv.list<CompressedObservation>(KV.observations(sessionId));
            if (await hasExplicitlyDeletedCapture(kv, rows)) {
              throw new Error("Snapshot contains a deleted Codex capture");
            }
            if ((!stored || stored.codexToolImportPending) && rows.length) {
              snapshotDigest ??= "snapshot-" + createHash("sha256").update(content).digest("hex");
              const { firstPrompt: _preview, ...header } = session;
              const pending = { ...header, codexToolImportPending: snapshotDigest };
              const expected = new Map(rows.map(row => [row.id, row]));
              if ((stored ? !isDeepStrictEqual(stored, pending) : live.length > 0) ||
                  live.some(row => !isDeepStrictEqual(row, expected.get(row.id)))) {
                throw new Error("Snapshot conflicts with an interrupted Codex restore");
              }
              reservations.set(sessionId, pending);
            } else if (stored
              ? stored.codexToolImportPending || stored.observationCount !== live.length ||
                codexToolImportDigest(live, stored.firstPrompt) !== codexToolImportDigest(rows, session.firstPrompt as string | undefined)
              : live.length > 0) {
              throw new Error("Snapshot conflicts with stored Codex observations");
            }
          }
        };
        const sessionIds = new Set([...Object.keys(archive.observations ?? {}), ...(archive.sessions ?? []).map(row => row.id)]);

        const memoryIds = new Set<string>();
        const observationSessions = new Map<string, string>();
        let restoreError: unknown;
        try {
          const restoreSessionsAndMemories = async () => {
            for (const memory of archive.memories ?? []) {
              const prior = await kv.get(KV.restoredMemoryStates, memory.id);
              const receipt = restored.get(memory.id);
              if (prior && !isDeepStrictEqual(prior, receipt)) {
                throw new Error("Snapshot targets a restored Codex memory");
              }
              if (receipt) {
                const live = await kv.get<Memory>(KV.memories, memory.id);
                if (live && (!prior || !isDeepStrictEqual(live, memory))) {
                  throw new Error("Snapshot restoration conflicts with an active memory");
                }
              }
              if (await kv.get(KV.archivedMemories, memory.id)) {
                throw new Error("Snapshot targets an archived memory");
              }
            }
            if (archive.sessions) {
              for (const session of archive.sessions) {
                const reservation = reservations.get(session.id);
                await kv.set(KV.sessions, session.id, reservation ?? session);
                if (reservation) noteSnapshotReservation(session.id, archive.observations?.[session.id] ?? []);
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
              const receipt = restored.get(memory.id);
              if (receipt) await kv.set(KV.restoredMemoryStates, memory.id, receipt);
              await kv.set(KV.memories, memory.id, memory);
              updateMemoryLinks(state, memory);
              getSearchIndex().remove(memory.id);
              vectorIndexRemove(memory.id);
              memoryIds.add(memory.id);
            }
            // A delayed access write must not outlive a forget of the restored original.
            for (const log of archive.accessLogs ?? []) {
              if (!restored.has(log.memoryId)) continue;
              await withKeyedLock(`mem:access:${log.memoryId}`, async () => {
                if (!await kv.get(KV.accessLog, log.memoryId)) await kv.set(KV.accessLog, log.memoryId, log);
              });
            }
          };
          const queueObservation = (id: string, sessionId: string) => {
            getSearchIndex().remove(id);
            vectorIndexRemove(id);
            observationSessions.set(id, sessionId);
          };
          const restoreObservations = async () => {
            for (const [sessionId, observations] of observationGroups) {
              for (const observation of observations) {
                await kv.set(KV.observations(sessionId), observation.id, observation);
                if (!reservations.has(sessionId)) queueObservation(observation.id, sessionId);
              }
            }
          };
          const withMemoryLock = (restore: () => Promise<void>) => archive.memories?.length
            ? withReentrantKeyedLock("mem:remember", restore) : restore();
          const canonicalRows = observationGroups.flatMap(([, observations]) =>
            observations.filter(row => canonicalCodexObservationId.test(row.id)));
          // Match import's memory → exclusion → session order. Check the entire
          // destination before writing even an unrelated session or memory.
          const locks = [...sessionIds].map(id => `obs:${id}`);
          if (canonicalRows.length) locks.push(CODEX_SOURCE_EXCLUSION_LOCK);
          await withMemoryLock(() => withKeyedLocks(locks, async () => {
            for (const id of sessionIds) await assertSessionCanRestore(id);
            if (canonicalRows.length) {
              const exclusions = (await collectAll<CodexSourceExclusion[]>(kv, KV.codexSourceExclusions)).flat();
              if (overlapsCodexSourceExclusions(canonicalRows, exclusions) ||
                  await overlapsPendingCodexForget(kv, canonicalRows)) {
                throw new Error("Snapshot targets an excluded Codex observation");
              }
            }
            await restoreSessionsAndMemories();
            await restoreObservations();
            for (const id of reservations.keys()) {
              await kv.set(KV.sessions, id, incoming.get(id)!);
              // Failed restores still index completed sessions. Only publish
              // this reserved group after all rows and its header committed.
              for (const row of archive.observations?.[id] ?? []) queueObservation(row.id, id);
            }
          }));
          if (archive.graphNodes?.length || archive.graphEdges?.length) {
            await persistGraphRecords(kv, archive.graphNodes ?? [], archive.graphEdges ?? [], { mode: "merge" });
          }
          for (const log of archive.accessLogs ?? []) {
            if (!restored.has(log.memoryId)) await kv.set(KV.accessLog, log.memoryId, log);
          }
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
    },
  );
}
