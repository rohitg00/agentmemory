import { loadAgentScope } from "../config.js";
import { extractLessonSentences } from "../replay/lesson-extract.js";
import type { StateKV } from "../state/kv.js";
import { KV, fingerprintId } from "../state/schema.js";
import type { CompressedObservation, ProjectSessionIndexEntry, Session } from "../types.js";
import { withProjectLesson } from "./lessons.js";
import { scrubImportText } from "./privacy.js";
import { promptPreview, UNTYPED_PROMPT } from "./session-title.js";

type Candidate = {
  type: "error_repeat" | "workflow";
  description: string;
  evidence: Map<string, string>;
};

const PER_SESSION = 50;
const MAX_SESSIONS = 20;
const MAX_PROPOSALS = 10;
const checks = {
  test: "Reproduce the failure in a focused test. Verify the fix and a nearby case that must still fail.",
  ci: "Identify the affected job and add a failing fixture alongside a passing one on that runner.",
  lint: "Try an existing lint rule against a violation and a valid example before adding a custom rule.",
  skill: "Compare the installed skill with the cited steps. Propose a minimal diff and a case where it should not trigger.",
  lesson: "Draft a dated rule with its trigger, reason and an exception. Confirm before saving.",
};

function safeText(text: string) {
  return typeof text === "string" && !!text.trim() && text.length <= 220 &&
    !/[\r\n<>]|\[REDACTED/i.test(text) && scrubImportText(text) === text;
}

function corrections(row: CompressedObservation): string[] {
  const { source, origin } = row;
  if (source?.hookType !== "prompt_submit" || source.truncated || origin?.detail === UNTYPED_PROMPT ||
      (origin && origin.channel !== "user" && origin.channel !== "import")) return [];
  const prompt = source.userPrompt;
  if (typeof prompt !== "string" || prompt.length > 2000 || !prompt.trim() ||
      scrubImportText(prompt) !== prompt || promptPreview(prompt) !== prompt.trim().replace(/\s+/g, " ")) return [];
  const found = extractLessonSentences(prompt);
  // Replay skips terse or unpunctuated corrections. Require a complete standalone directive.
  if (!found.length && /^(?:use|avoid|prefer|never|always|do not|don['’]?t) \S[^?!\r\n]*$/i.test(prompt)
      && !/(?:…|\.\.\.)$/.test(prompt)) found.push(prompt);
  return found.filter(safeText);
}

function proposal({ type, description }: Candidate) {
  if (type === "error_repeat") return "test";
  if (/\b(?:CI|workflow|pipeline|runner|build matrix)\b/i.test(description)) return "ci";
  if (/\b(?:lint|imports?|formatting|naming)\b/i.test(description)) return "lint";
  if (/\b(?:tests?|regression|round[ -]?trip|assert|parsing)\b/i.test(description)) return "test";
  if (/\b(?:before|after|first|then|steps?)\b/i.test(description)) return "skill";
  return "lesson";
}

export async function reviewLessons(kv: StateKV, data: { project?: string; agentId?: string; limit?: number }) {
  const { project, limit = MAX_SESSIONS } = data;
  if (typeof project !== "string" || !project.trim() || project.trim() === "*" || project !== project.trim())
    return { error: "Review requires an exact project" };
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SESSIONS)
    return { error: "Review limit must be an integer from 1 to 20" };
  const scope = loadAgentScope();
  const agentId = data.agentId === undefined ? scope?.agentId : data.agentId;
  if ((agentId !== undefined && (typeof agentId !== "string" || !agentId.trim() || agentId === "*" || agentId !== agentId.trim())) ||
      (scope?.mode === "isolated" && agentId !== scope.agentId))
    return { error: "Review requires a matching agent scope" };

  const index = await kv.get<ProjectSessionIndexEntry[]>(KV.projectSessionsIndex, project);
  if (!index) return { error: "No session index for this project. Review needs indexed sessions." };
  const sessions = index.filter(s => s.agentId === agentId);
  const candidates = new Map<string, Candidate>();
  let observationsScanned = 0;
  let sessionsProcessed = 0;
  let truncated = sessions.length > limit;
  for (const { id } of sessions.slice(0, limit)) {
    const session = await kv.get<Session>(KV.sessions, id);
    if (!session || session.id !== id || session.project !== project || session.agentId !== agentId) {
      truncated = true;
      continue;
    }
    const { items, total } = await kv.listPage<CompressedObservation>(KV.observations(id), { limit: PER_SESSION });
    observationsScanned += items.length;
    sessionsProcessed++;
    if (total > items.length) truncated = true;
    for (const obs of items) {
      if (typeof obs.id !== "string" || !obs.id.trim() || obs.id.length > 200 || obs.sessionId !== id ||
          (obs.captureProject && obs.captureProject !== project) ||
          (obs.agentId && obs.agentId !== agentId)) continue;
      const error = obs.type === "error" && safeText(obs.title);
      for (const description of error ? [obs.title] : corrections(obs)) {
        const type = error ? "error_repeat" : "workflow";
        const key = type + ":" + description;
        const candidate: Candidate = candidates.get(key) ?? { type, description, evidence: new Map() };
        if (!candidate.evidence.has(id)) candidate.evidence.set(id, obs.id);
        candidates.set(key, candidate);
      }
    }
  }

  const repeated = [...candidates.values()].filter(c => c.evidence.size > 1)
    .sort((a, b) => b.evidence.size - a.evidence.size || a.description.localeCompare(b.description));
  const patterns = [];
  for (const candidate of repeated) {
    if (patterns.length === MAX_PROPOSALS) {
      truncated = true;
      break;
    }
    const { type, description, evidence } = candidate;
    const sessions = [...evidence.keys()];
    const sourceIds = [...evidence.values()];
    if (new Set(sourceIds).size !== sourceIds.length) continue;
    // Look up both lesson namespaces, including tombstones, without loading the lesson corpus.
    const direct = await withProjectLesson(kv, "direct", project, description, async (_, lesson) => lesson ?? undefined);
    const replay = await withProjectLesson(kv, { replaySessionId: sessions[0] }, project, description, async (_, lesson) => lesson ?? undefined);
    if (direct === null || replay === null || direct?.deleted || replay?.deleted) continue;
    const kind = proposal(candidate);
    patterns.push({
      id: fingerprintId("review", JSON.stringify([project, agentId, type, description])),
      type, description, proposal: kind, check: checks[kind], lessonId: direct?.id ?? replay?.id,
      sessions, sourceIds, frequency: sessions.length,
    });
  }
  return {
    project, agentId, preview: true, patterns, sessionsInScope: sessions.length, sessionsProcessed,
    observationsScanned, truncated,
  };
}
