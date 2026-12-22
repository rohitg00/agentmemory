import type { IIIClient } from "iii-sdk";
import type { CompressedObservation, Session } from "../types.js";
import { KV } from "../state/schema.js";
import { memoryAccessOwners, stagingObservation } from "../state/obs-index.js";
import { StateKV } from "../state/kv.js";
import { ensureProjectSessionIndex, getProjectSessionIndex } from "../state/session-index.js";
import { recordAudit } from "./audit.js";
import { recordAccessBatch } from "./access-tracker.js";
import { logger } from "../logger.js";

const SESSION_LOAD_CONCURRENCY = 4;
const MAX_HISTORY_SESSIONS = 15;

async function projectSessions(
  kv: StateKV,
  project: string,
  currentSessionId: string,
): Promise<Session[]> {
  const entries = await getProjectSessionIndex(kv, project);
  if (entries === null) {
    const scanned = (await kv.list<Session>(KV.sessions)).filter((s) => s.project === project);
    await ensureProjectSessionIndex(
      kv,
      project,
      scanned.map((s) => ({
        id: s.id,
        startedAt: s.startedAt,
        ...(s.agentId ? { agentId: s.agentId } : {}),
      })),
    ).catch(() => {});
    return scanned;
  }
  const candidates = entries
    .filter((entry) => entry.id !== currentSessionId)
    .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  const sessions: Session[] = [];
  for (let offset = 0; offset < candidates.length && sessions.length < MAX_HISTORY_SESSIONS; offset += MAX_HISTORY_SESSIONS) {
    const fetched = await Promise.all(
      candidates
        .slice(offset, offset + MAX_HISTORY_SESSIONS)
        .map((entry) => kv.get<Session>(KV.sessions, entry.id).catch(() => null)),
    );
    for (const session of fetched) {
      if (session !== null && session.project === project && sessions.length < MAX_HISTORY_SESSIONS) sessions.push(session);
    }
  }
  return sessions;
}

interface FileHistory {
  file: string;
  observations: Array<{
    sessionId: string;
    obsId: string;
    type: string;
    title: string;
    narrative: string;
    importance: number;
    timestamp: string;
  }>;
}

export function registerFileIndexFunction(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::file-context", 
    async (
      data: { sessionId?: string; files?: string[]; project?: string } | undefined,
    ) => {
      const sessionId =
        data && typeof data.sessionId === "string" ? data.sessionId.trim() : "";
      const normalizedProject =
        typeof data?.project === "string" ? data.project.trim() : undefined;
      const files = Array.isArray(data?.files)
        ? data!.files
            .map((file) => (typeof file === "string" ? file.trim() : ""))
            .filter(Boolean)
        : [];
      if (files.length === 0) {
        await recordAudit(kv, "observe", "mem::file-context", [sessionId || "unknown"], {
          error: "invalid_payload",
          hasSessionId: !!sessionId,
          hasProject: !!normalizedProject,
          fileCount: files.length,
        });
        return { context: "", files: [] };
      }
      const results: FileHistory[] = [];

      const sessions = normalizedProject
        ? await projectSessions(kv, normalizedProject, sessionId)
        : await kv.list<Session>(KV.sessions);
      const otherSessions = sessions
        .filter((s) => s.id !== sessionId)
        .sort(
          (a, b) =>
            new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
        )
        .slice(0, MAX_HISTORY_SESSIONS);

      const obsCache = new Map<string, CompressedObservation[]>();
      let next = 0;
      const loadNext = async (): Promise<void> => {
        while (next < otherSessions.length) {
          const session = otherSessions[next++];
          obsCache.set(
            session.id,
            await kv.list<CompressedObservation>(KV.observations(session.id)),
          );
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(SESSION_LOAD_CONCURRENCY, otherSessions.length) }, loadNext),
      );

      const owners = obsCache.size ? await memoryAccessOwners(kv) : new Set<string>();
      for (const file of files) {
        const history: FileHistory = { file, observations: [] };
        const normalizedFile = file.replace(/^\.\//, "");

        for (const session of otherSessions) {
          const observations = obsCache.get(session.id) || [];

          for (const obs of observations) {
            if (!obs.files || !obs.title || stagingObservation(kv, obs.id)) continue;
            const matches = obs.files.some(
              (f) =>
                f === file ||
                f === normalizedFile ||
                f.endsWith(`/${normalizedFile}`) ||
                normalizedFile.endsWith(`/${f}`),
            );
            if (matches && obs.importance >= 4) {
              history.observations.push({
                sessionId: session.id,
                obsId: obs.id,
                type: obs.type,
                title: obs.title,
                narrative: obs.narrative,
                importance: obs.importance,
                timestamp: obs.timestamp,
              });
            }
          }
        }

        history.observations.sort((a, b) => b.importance - a.importance);
        history.observations = history.observations.slice(0, 5);

        if (history.observations.length > 0) {
          results.push(history);
        }
      }

      if (results.length === 0) {
        return { context: "", files: [] };
      }

      const lines: string[] = ["<agentmemory-file-context>"];
      for (const fh of results) {
        lines.push(`## ${fh.file}`);
        for (const obs of fh.observations) {
          lines.push(`- [${obs.type}] ${obs.title}: ${obs.narrative}`);
        }
      }
      lines.push("</agentmemory-file-context>");

      const accessedIds: string[] = [];
      for (const fh of results) {
        for (const obs of fh.observations) if (!owners.has(obs.obsId)) accessedIds.push(obs.obsId);
      }
      void recordAccessBatch(kv, accessedIds);

      const context = lines.join("\n");
      logger.info("File context generated", {
        files: files.length,
        results: results.length,
      });
      return { context, files: results };
    },
  );
}
