import { getAgentId, getEnvVar } from "../config.js";
import { fingerprintId } from "../state/schema.js";
import type { Session } from "../types.js";
import { normalizeAgentId } from "../utils/utf16.js";

export const SESSION_OWNER_ERROR = "Session ID belongs to another project or agent. Use a new session ID.";

export function captureSessionFingerprint(session: Session): string {
  // Match existing inbox entries even when a shared session is later registered under a new project.
  const saved = session.captureSessionFingerprint;
  if (typeof saved === "string" && /^session_[0-9a-f]{16}$/.test(saved)) return saved;
  return fingerprintId("session", JSON.stringify([
    session.project, session.agentId, session.firstStartedAt ?? session.startedAt,
  ]));
}

export function sessionOwnerConflict(
  session: Pick<Session, "project" | "agentId"> | null | undefined,
  project: string | undefined,
  agentId: string | undefined,
): boolean {
  if (!session || getEnvVar("AGENTMEMORY_AGENT_SCOPE") !== "isolated") return false;
  // Older session/end clients send only a session ID.
  if (project !== undefined && session.project && session.project !== project) return true;
  if (!session.agentId) return false;
  if (agentId && session.agentId === agentId) return false;
  return session.agentId !== (normalizeAgentId(agentId) || getAgentId());
}
