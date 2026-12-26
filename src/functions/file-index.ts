import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type { IIIClient } from "iii-sdk";
import type { CompressedObservation, Session } from "../types.js";
import { KV } from "../state/schema.js";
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

const WINDOWS_ROOT = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i;

function absoluteFile(file: string, cwd?: string): string | undefined {
  if (/^file:\/\//i.test(file)) {
    try {
      const url = new URL(file);
      file = fileURLToPath(url, { windows: !!url.hostname || /^\/[a-z]:\//i.test(url.pathname) });
    } catch {
      return file; // An invalid URL must not fall through to suffix matching.
    }
  }
  if (WINDOWS_ROOT.test(file)) return win32.normalize(file).toLowerCase();
  if (posix.isAbsolute(file)) return posix.normalize(file);
  if (/^(?:[a-z]:|\\|~\/)/i.test(file) || !cwd) return undefined;
  if (WINDOWS_ROOT.test(cwd)) return win32.join(cwd, file).toLowerCase();
  if (posix.isAbsolute(cwd)) return posix.join(cwd, file);
  return undefined;
}

function relativeFile(file: string): string {
  return posix.normalize(file.replaceAll("\\", "/"));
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

      for (const file of files) {
        const history: FileHistory = { file, observations: [] };
        const absolute = absoluteFile(file);
        const relative = relativeFile(file);

        for (const session of otherSessions) {
          const observations = obsCache.get(session.id) || [];
          const stableCwd = !session.firstCwd || session.firstCwd === session.cwd ? session.cwd : undefined;

          for (const obs of observations) {
            if (!Array.isArray(obs.files) || !obs.title) continue;
            // Older observations predate fileCwd. A resumed session with two
            // different directories cannot identify an absolute file on its own.
            const cwd = obs.source?.fileCwd ?? (obs.source?.truncated ? undefined : stableCwd);
            const matches = obs.files.some((f) => {
              if (typeof f !== "string" || !f) return false;
              if (absolute) return absoluteFile(f, typeof cwd === "string" ? cwd : undefined) === absolute;
              const path = relativeFile(f);
              return path === relative || path.endsWith(`/${relative}`) || relative.endsWith(`/${path}`);
            });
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
        for (const obs of fh.observations) accessedIds.push(obs.obsId);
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
