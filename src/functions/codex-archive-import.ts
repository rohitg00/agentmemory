import { createHash } from "node:crypto";
import { stableStringify } from "../capture/event-id.js";
import type { CodexArchivedMemory, CodexArchivedMemoryState, CodexRestoredMemoryState, ExportData } from "../types.js";
import { CODEX_LIFECYCLE_V2 } from "../version.js";

function exact(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    && value === value.trim() && value !== "*" && !value.includes("\0");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function isMemoryArchiveState(value: unknown): value is CodexArchivedMemoryState | CodexRestoredMemoryState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as CodexArchivedMemoryState | CodexRestoredMemoryState;
  const target = state.target;
  return Boolean(target && target.kind === "memory" && exact(target.id) &&
    Object.keys(target).length === 2 && state.version === 1 &&
    state.id === sha256(JSON.stringify(["memory", target.id, null])) &&
    exact(state.project) && exact(state.auditId) && Number.isSafeInteger(state.revision) && state.revision > 0 &&
    (state.state === "archived" || (state.state === "restored" && state.revision % 2 === 0)) &&
    typeof state.changedAt === "string" && Number.isFinite(Date.parse(state.changedAt)) &&
    typeof state.reason === "string" && state.reason.trim() && state.reason.length <= 1000 &&
    typeof state.targetDigest === "string" && /^[a-f0-9]{64}$/.test(state.targetDigest) &&
    Object.keys(state).every(key => [
      "version", "id", "target", "project", "state", "revision", "changedAt", "reason", "auditId", "targetDigest",
    ].includes(key)));
}

export function checkCodexArchiveImport(data: Pick<ExportData, "version" | "archiveStates" | "memories">):
  | { success: true; archived: Map<string, CodexArchivedMemory>; restored: Map<string, CodexRestoredMemoryState> }
  | { success: false; error: string } {
  const archived = new Map<string, CodexArchivedMemory>();
  const restored = new Map<string, CodexRestoredMemoryState>();
  const { archiveStates } = data;
  if (data.version !== CODEX_LIFECYCLE_V2) {
    return Object.hasOwn(data, "archiveStates")
      ? { success: false, error: "Archive state requires a Codex lifecycle v2 backup" }
      : { success: true, archived, restored };
  }
  if (!Array.isArray(archiveStates) || archiveStates.length === 0 || archiveStates.length > data.memories.length) {
    return { success: false, error: "Codex lifecycle v2 requires archive state and the original memory records" };
  }
  const memories = new Map(data.memories.map(memory => [memory.id, memory]));
  for (const archive of archiveStates) {
    if (!isMemoryArchiveState(archive) || archived.has(archive.target.id) || restored.has(archive.target.id)) {
      return { success: false, error: "Invalid, duplicate, or unsupported Codex archive state" };
    }
    const memory = memories.get(archive.target.id);
    if (!memory || memory.project !== archive.project || typeof memory.title !== "string" ||
        typeof memory.content !== "string" || memory.imageRef !== undefined || memory.imageData !== undefined ||
        Object.hasOwn(memory, "deleted") || sha256(stableStringify(memory)) !== archive.targetDigest) {
      return { success: false, error: "Codex archive original is missing, unsupported, or does not match its digest and project" };
    }
    if (archive.state === "restored") {
      if (!Array.isArray(memory.sessionIds) || typeof memory.isLatest !== "boolean") {
        return { success: false, error: "Restored memory requires its original active record" };
      }
      restored.set(memory.id, archive);
    } else {
      archived.set(memory.id, { memory, archive });
    }
  }
  return { success: true, archived, restored };
}
