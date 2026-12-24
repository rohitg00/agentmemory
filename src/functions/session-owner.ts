import { getAgentId, getEnvVar } from "../config.js";
import type { Session } from "../types.js";

export const SESSION_OWNER_ERROR = "Session ID belongs to another project or agent. Use a new session ID.";

export function sessionOwnerConflict(
  session: Pick<Session, "project" | "agentId"> | null | undefined,
  project: string | undefined,
  agentId: string | undefined,
): boolean {
  if (!session || getEnvVar("AGENTMEMORY_AGENT_SCOPE") !== "isolated") return false;
  // Older session/end clients send only a session ID.
  if (project !== undefined && session.project && session.project !== project) return true;
  if (!session.agentId) return false;
  return session.agentId !== (agentId?.trim().slice(0, 128) || getAgentId());
}
