import { stableStringify } from "../capture/event-id.js";
import { homedir } from "node:os";
import { lstat, readFile, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { allowedFileRoots, confinePath } from "./path-guard.js";
import { scrubRecord } from "./privacy.js";
import type { IIIClient } from "iii-sdk";
import type {
  CompressedObservation,
  Crystal,
  Lesson,
  RawObservation,
  Session,
} from "../types.js";
import { importOrigin } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { KV, fingerprintId } from "../state/schema.js";
import { addSessionToProjectIndex } from "../state/session-index.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { assertObservationIdsAvailable, indexObservationSession, withObservationIds } from "../state/obs-index.js";
import { parseJsonlText } from "../replay/jsonl-parser.js";
import { checkPayloadFrameSize, payloadByteLength } from "../state/frame-guard.js";
import { reinforceLesson, resetLessonIndex, withProjectLesson } from "./lessons.js";
import { extractLessonSentences } from "../replay/lesson-extract.js";
import { projectTimeline, type Timeline } from "../replay/timeline.js";
import { safeAudit } from "./audit.js";
import { buildSyntheticCompression } from "./compress-synthetic.js";
import { indexRecords } from "./search.js";
import { logger } from "../logger.js";
import { normalizeObservationSource, rawFromObservationSource } from "./observation-source.js";
import { budgetImportedObservationSources } from "./observation-source-budget.js";
import { UNTYPED_PROMPT, isTypedPromptOf, nameSession, promptPreview, takeFromPrompt } from "./session-title.js";

function matchesLegacyMessage(row: CompressedObservation, incoming: CompressedObservation): boolean {
  if (row.narrative !== incoming.narrative || row.title !== incoming.title) return false;
  const source = incoming.source;
  if (!source || source.truncated) return false;
  if (row.source && !row.source.truncated) return stableStringify(row.source) === stableStringify(source);

  // A prefix and byte count cannot prove identity. Only a complete prompt
  // can stand in for a missing or shortened source on a positional row.
  if (source.hookType !== "prompt_submit" || source.userPrompt !== row.narrative || row.narrative.endsWith("…")) return false;
  if (!row.source) return true;
  const comparable = normalizeObservationSource(source, payloadByteLength(row.source));
  return stableStringify(row.source) === stableStringify(comparable);
}

export const MAX_FILES_DEFAULT = 200;
export const MAX_FILES_UPPER_BOUND = 1000;

const SENSITIVE_PATH_PATTERNS: RegExp[] = [
  /(^|[\\/_.-])secret([\\/_.-]|s?$)/i,
  /(^|[\\/_.-])credentials?([\\/_.-]|$)/i,
  /(^|[\\/_.-])private[_-]?key([\\/_.-]|$)/i,
  /(^|[\\/])\.env(\.[\w-]+)?$/i,
  /(^|[\\/_.-])id_rsa([\\/_.-]|$)/i,
  /(^|[\\/])auth[_-]?token([\\/_.-]|$)/i,
  /(^|[\\/])bearer[_-]?token([\\/_.-]|$)/i,
  /(^|[\\/])access[_-]?token([\\/_.-]|$)/i,
  /(^|[\\/])api[_-]?token([\\/_.-]|$)/i,
];

export function isSensitive(path: string): boolean {
  return SENSITIVE_PATH_PATTERNS.some((re) => re.test(path));
}

async function isSymlink(path: string): Promise<boolean> {
  try {
    const st = await lstat(path);
    return st.isSymbolicLink();
  } catch {
    return false;
  }
}

function splitSyntheticNarrative(narrative: string): { input: unknown; output: string } | null {
  if (!narrative.startsWith("{")) return null;
  let at = narrative.indexOf("} | ");
  while (at >= 0) {
    try {
      return { input: JSON.parse(narrative.slice(0, at + 1)), output: narrative.slice(at + 4) };
    } catch {}
    at = narrative.indexOf("} | ", at + 1);
  }
  try {
    return { input: JSON.parse(narrative), output: "" };
  } catch {
    return null;
  }
}

export function rawFromCompressed(obs: CompressedObservation): RawObservation {
  const retained = rawFromObservationSource(obs);
  if (retained) return retained;
  const isPrompt = obs.type === "conversation";
  const narrative = obs.narrative || "";
  const split = isPrompt ? null : splitSyntheticNarrative(narrative);
  return {
    id: obs.id,
    sessionId: obs.sessionId,
    timestamp: obs.timestamp,
    hookType: isPrompt ? "prompt_submit" : obs.type === "error" ? "post_tool_failure" : "post_tool_use",
    toolName: isPrompt ? undefined : obs.title || undefined,
    toolInput: isPrompt ? undefined : split ? split.input : obs.subtitle || undefined,
    toolOutput: isPrompt ? undefined : (split ? split.output : narrative) || undefined,
    userPrompt: isPrompt ? narrative : undefined,
    assistantResponse: undefined,
    raw: { title: obs.title, narrative: obs.narrative, facts: obs.facts },
  };
}

async function deriveCrystalAndLessons(
  kv: StateKV,
  sessionId: string,
  project: string,
  rawObs: RawObservation[],
  compressed: CompressedObservation[],
): Promise<void> {
  if (rawObs.length === 0) return;
  const createdAt = new Date().toISOString();
  // The session can hold a prompt that is not in this transcript, and somebody can have forgotten that one by now.
  const firstPrompt = promptPreview(takeFromTranscript({}, rawObs).firstPrompt);

  const files = new Set<string>();
  const tools = new Set<string>();
  for (const c of compressed) {
    for (const f of c.files || []) files.add(f);
    if (c.type && c.type !== "conversation" && c.title) tools.add(c.title);
  }

  const assistantTexts: string[] = [];
  const userPrompts: string[] = [];
  for (const r of rawObs) {
    if (typeof r.assistantResponse === "string" && r.assistantResponse.trim()) {
      assistantTexts.push(r.assistantResponse);
    }
    if (typeof r.userPrompt === "string" && r.userPrompt.trim()) {
      userPrompts.push(r.userPrompt);
    }
  }

  const lessonMatches = new Map<string, string>();
  for (const text of assistantTexts.concat(userPrompts).slice(0, 200)) {
    if (lessonMatches.size >= 40) break;
    for (const sentence of extractLessonSentences(text)) {
      if (lessonMatches.size >= 40) break;
      const key = sentence.toLowerCase();
      if (!lessonMatches.has(key)) lessonMatches.set(key, sentence);
    }
  }

  const lessonEntries = Array.from(lessonMatches.values()).slice(0, 20);
  const lessonIds: string[] = [];
  for (const content of lessonEntries) {
    try {
      const liveId = await withProjectLesson(kv, { replaySessionId: sessionId }, project, content, async (lessonId, existing) => {
        if (existing?.deleted) return null;
        if (existing) {
          const existingSources = existing.sourceIds || [];
          const existingTags = existing.tags || [];
          const newEvidence = !existingSources.includes(sessionId);
          if (newEvidence || !existingTags.includes("auto-import")) {
            const merged: Lesson = {
              ...existing,
              sourceIds: newEvidence ? [...existingSources, sessionId] : existingSources,
              tags: existingTags.includes("auto-import") ? existingTags : [...existingTags, "auto-import"],
              reinforcements: existing.reinforcements || 0,
              updatedAt: createdAt,
            };
            if (newEvidence) reinforceLesson(merged);
            await kv.set(KV.lessons, lessonId, merged);
          }
        } else {
          const lesson: Lesson = {
            id: lessonId,
            content,
            context: firstPrompt || project,
            confidence: 0.4,
            reinforcements: 0,
            source: "consolidation",
            sourceIds: [sessionId],
            project,
            tags: ["auto-import"],
            createdAt,
            updatedAt: createdAt,
            decayRate: 0.05,
          };
          await kv.set(KV.lessons, lessonId, lesson);
        }
        return lessonId;
      });
      if (liveId) lessonIds.push(liveId);
    } catch {}
  }
  if (lessonIds.length > 0) resetLessonIndex();

  // Content-addressed on sessionId so re-importing the same session
  // upserts the crystal in place instead of creating a new one.
  const crystalId = fingerprintId("crystal", sessionId);
  const firstEvents = compressed
    .slice(0, 5)
    .map((c) => c.narrative || c.title)
    .filter(Boolean)
    .join(" · ")
    .slice(0, 300);

  try {
    const existingCrystal = await kv.get<Crystal>(KV.crystals, crystalId);
    // A subagent's transcript has the id of its session, but nobody typed a prompt in it. A crystal that tells a prompt of the session keeps it.
    const told = firstPrompt ? undefined : existingCrystal?.narrative;
    const kept = told && isTypedPromptOf(await kv.list<CompressedObservation>(KV.observations(sessionId)), told) ? told : "";
    const crystal: Crystal = {
      id: crystalId,
      narrative: firstPrompt || kept || firstEvents || `Session ${sessionId.slice(0, 12)} (${rawObs.length} observations)`,
      keyOutcomes: Array.from(tools).slice(0, 8),
      filesAffected: Array.from(files).slice(0, 20),
      lessons: lessonIds,
      sourceActionIds: existingCrystal?.sourceActionIds ?? [],
      sessionId,
      project,
      createdAt: existingCrystal?.createdAt ?? createdAt,
    };
    await kv.set(KV.crystals, crystalId, crystal);
  } catch {}
}

function isRawShape(o: unknown): o is RawObservation {
  if (!o || typeof o !== "object") return false;
  const r = o as Record<string, unknown>;
  return typeof r.hookType === "string";
}

async function loadObservations(
  kv: StateKV,
  sessionId: string,
): Promise<{ observations: RawObservation[]; sourceRetention: SourceRetention[] }> {
  const rows = await kv.list<RawObservation | CompressedObservation>(
    KV.observations(sessionId),
  );
  return {
    observations: rows.map((r) => (isRawShape(r) ? r : rawFromCompressed(r as CompressedObservation))),
    sourceRetention: rows.map((row) => {
      const source = !isRawShape(row) ? row.source : undefined;
      return {
        observationId: row.id,
        retained: isRawShape(row) || source !== undefined,
        ...(source ? { truncated: source.truncated, originalBytes: source.originalBytes } : {}),
      };
    }),
  };
}

interface SourceRetention {
  observationId: string;
  retained: boolean;
  truncated?: boolean;
  originalBytes?: number;
}

async function findJsonlFiles(
  root: string,
  limit = 200,
): Promise<{
  files: string[];
  truncated: boolean;
  discovered: number;
  traversalCapped: boolean;
}> {
  const out: string[] = [];
  let discovered = 0;
  let walked = 0;
  // Hard bound on entries visited (regardless of extension) so trees
  // dominated by non-jsonl files (node_modules, lockfiles, etc.) cannot
  // lock the 30s function timeout. `discovered` may underrepresent the
  // true count when traversalCapped fires — callers should surface that
  // distinction to the user.
  const traversalCap = Math.max(limit * 50, 50_000);
  async function walk(dir: string) {
    if (walked >= traversalCap) return;
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (walked >= traversalCap) return;
      walked++;
      const full = join(dir, name);
      let st;
      try {
        st = await lstat(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await walk(full);
      } else if (st.isFile() && name.endsWith(".jsonl")) {
        discovered++;
        if (out.length < limit) out.push(full);
      }
    }
  }
  await walk(root);
  const traversalCapped = walked >= traversalCap;
  return {
    files: out,
    truncated: discovered > out.length || traversalCapped,
    discovered,
    traversalCapped,
  };
}

// A transcript marks the prompts that nobody typed: an expanded command, the task of a subagent, the summary of a resumed session.
function isUntyped({ userPrompt, raw }: RawObservation): boolean {
  const { isMeta, isSidechain, isCompactSummary } = raw as { isMeta?: boolean; isSidechain?: boolean; isCompactSummary?: boolean };
  return Boolean(userPrompt && (isMeta || isSidechain || isCompactSummary));
}

// What a session takes from the prompts that a person typed in a transcript.
function takeFromTranscript(session: Partial<Session>, observations: RawObservation[]): Partial<Session> {
  const taken: Partial<Session> = {};
  for (const obs of observations) {
    if (obs.userPrompt && !isUntyped(obs)) Object.assign(taken, takeFromPrompt({ ...session, ...taken }, obs.userPrompt, obs.timestamp));
  }
  return taken;
}

export function registerReplayFunctions(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction(
    "mem::replay::load",
    async (data: { sessionId: string }): Promise<
      | { success: true; timeline: Timeline; session: Session | null; sourceRetention: SourceRetention[] }
      | { success: false; error: string }
    > => {
      if (!data?.sessionId || typeof data.sessionId !== "string") {
        return { success: false, error: "sessionId is required" };
      }
      const session = await kv.get<Session>(KV.sessions, data.sessionId);
      const { observations, sourceRetention } = await loadObservations(kv, data.sessionId);
      const timeline = projectTimeline(observations);
      const result = { success: true as const, timeline, session, sourceRetention };
      return checkPayloadFrameSize(result, "this session is too large to replay in one response") ?? result;
    },
  );

  sdk.registerFunction(
    "mem::replay::sessions",
    async (): Promise<{ success: true; sessions: Session[] }> => {
      const sessions = await kv.list<Session>(KV.sessions);
      sessions.sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""));
      return { success: true, sessions };
    },
  );

  sdk.registerFunction(
    "mem::replay::import-jsonl",
    async (
      data: { path?: string; maxFiles?: number } = {},
    ): Promise<
      | {
          success: true;
          imported: number;
          sessionIds: string[];
          observations: number;
          discovered: number;
          truncated: boolean;
          traversalCapped: boolean;
          maxFiles: number;
          maxFilesUpperBound: number;
          sourceTruncated: number;
          sourceOmitted: number;
        }
      | { success: false; error: string; imported?: number; sessionIds?: string[]; observations?: number }
    > => {
      const defaultRoot = join(homedir(), ".claude", "projects");
      const rawPath = data.path || defaultRoot;
      if (typeof rawPath !== "string" || rawPath.length === 0) {
        return { success: false, error: "path must be a non-empty string" };
      }
      const expanded = rawPath.startsWith("~")
        ? join(homedir(), rawPath.slice(1))
        : rawPath;
      const requested = resolve(expanded);
      if (isSensitive(requested)) {
        return { success: false, error: "refusing to process sensitive-looking path" };
      }
      if (await isSymlink(requested)) {
        return { success: false, error: "symlinks are not supported" };
      }
      const confined = await confinePath(requested, allowedFileRoots([defaultRoot]));
      if (!confined.ok) {
        return { success: false, error: confined.error };
      }
      const abs = confined.path;

      let stat;
      try {
        stat = await lstat(abs);
      } catch {
        return { success: false, error: "path not found" };
      }

      // Valid integer requests are clamped to MAX_FILES_UPPER_BOUND so
      // callers see a stable maxFiles in the response. Non-integer or
      // <= 0 falls back to the safe default. The HTTP layer rejects
      // out-of-range up front; this is the SDK-callable safety net.
      const maxFiles =
        Number.isInteger(data.maxFiles) && (data.maxFiles as number) > 0
          ? Math.min(data.maxFiles as number, MAX_FILES_UPPER_BOUND)
          : MAX_FILES_DEFAULT;
      let files: string[] = [];
      let truncated = false;
      let discovered = 0;
      let traversalCapped = false;
      if (stat.isDirectory()) {
        const found = await findJsonlFiles(abs, maxFiles);
        files = found.files;
        truncated = found.truncated;
        discovered = found.discovered;
        traversalCapped = found.traversalCapped;
      } else if (stat.isFile() && abs.endsWith(".jsonl")) {
        files = [abs];
        discovered = 1;
      } else {
        return { success: false, error: "path must be a .jsonl file or directory" };
      }

      if (files.length === 0) {
        return {
          success: true,
          imported: 0,
          sessionIds: [],
          observations: 0,
          discovered,
          truncated,
          traversalCapped,
          maxFiles,
          maxFilesUpperBound: MAX_FILES_UPPER_BOUND,
          sourceTruncated: 0,
          sourceOmitted: 0,
        };
      }

      const sessionIds: string[] = [];
      let observationCount = 0;
      let sourceTruncated = 0;
      let sourceOmitted = 0;

      for (const file of files) {
        if (isSensitive(file)) continue;
        if (await isSymlink(file)) continue;
        let text: string;
        try {
          text = await readFile(file, "utf-8");
        } catch (err) {
          logger.warn("replay: failed to read jsonl", {
            file,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }

        const legacyIds = new Map<string, string[]>();
        const parsed = parseJsonlText(text, fingerprintId("sess", file), legacyIds);
        if (parsed.observations.length === 0) continue;
        parsed.observations = parsed.observations.map((obs) => scrubRecord(obs));

        const incoming = parsed.observations.map((obs) => {
          const synthetic = buildSyntheticCompression(obs);
          synthetic.origin = importOrigin(synthetic.origin, synthetic.timestamp, isUntyped(obs) ? UNTYPED_PROMPT : "jsonl");
          return synthetic;
        });
        const ids = [...incoming.map(obs => obs.id), ...Array.from(legacyIds.values()).flat()];
        const commit = async () => {
          const existingRows = await kv.list<CompressedObservation>(KV.observations(parsed.sessionId));
          const knownIds = new Map(existingRows.map(row => [row.id, row]));
          // Positional IDs are ambiguous across fragments. Only migrate an
          // existing row with the same stored content, once per import.
          if (legacyIds.size) {
            const pending = await kv.get<{ ids: string[] }>(KV.pendingForget, parsed.sessionId);
            const reserved = new Set(pending?.ids);
            const claimed = new Set(incoming.map(obs => obs.id));
            for (const [i, obs] of incoming.entries()) {
              const candidates = legacyIds.get(obs.id);
              if (!candidates || knownIds.has(obs.id)) continue;
              if (candidates.some(id => reserved.has(id))) throw Error("Observation deletion still pending. Retry after cleanup.");
              for (const legacy of candidates) {
                const row = knownIds.get(legacy);
                if (!row || claimed.has(legacy)) continue;
                if (!matchesLegacyMessage(row, obs)) continue;
                const raw = parsed.observations[i].raw as { timestamp?: string; entry?: { timestamp?: string } };
                if ((raw.timestamp || raw.entry?.timestamp) && row.timestamp !== obs.timestamp) continue;
                claimed.add(legacy);
                obs.id = legacy;
                parsed.observations[i].id = legacy;
                break;
              }
            }
          }
          await assertObservationIdsAvailable(kv, parsed.sessionId, incoming.map(obs => obs.id));
          const planned = budgetImportedObservationSources(incoming, existingRows);
          if (!planned.success) return planned;
          const existing = await kv.get<Session>(KV.sessions, parsed.sessionId);
          const sessionRow: Session = existing ?? {
            id: parsed.sessionId,
            project: parsed.project,
            cwd: parsed.cwd,
            startedAt: parsed.startedAt,
            endedAt: parsed.endedAt,
            status: "completed",
            observationCount: 0,
            tags: ["jsonl-import"],
          };
          sessionRow.id ||= parsed.sessionId;
          const added = planned.observations.filter((obs) => !knownIds.has(obs.id)).length;
          sessionRow.observationCount = (sessionRow.observationCount || 0) + added;
          if (parsed.endedAt > (sessionRow.endedAt || "")) sessionRow.endedAt = parsed.endedAt;
          if (sessionRow.status === "active") sessionRow.status = "completed";
          if (!sessionRow.tags?.includes("jsonl-import")) sessionRow.tags = [...(sessionRow.tags || []), "jsonl-import"];
          Object.assign(sessionRow, takeFromTranscript(sessionRow, parsed.observations));
          await kv.set(KV.sessions, parsed.sessionId, sessionRow);
          for (let i = 0; i < planned.observations.length; i += 20) {
            const batch = planned.observations.slice(i, i + 20);
            const results = await Promise.allSettled(batch.map(async obs => {
              // Publish ownership first. A failed row write leaves a stale
              // pointer (ignored by the guard), never an unowned live row.
              await indexObservationSession(kv, obs.id, parsed.sessionId);
              await kv.set(KV.observations(parsed.sessionId), obs.id, obs);
            }));
            const failure = results.find((result) => result.status === "rejected");
            if (failure) throw failure.reason;
          }
          return { ...planned, sessionRow, added };
        };
        const committed = await withKeyedLock(`obs:${parsed.sessionId}`, () => withObservationIds(ids, commit));
        if (!committed.success) return { ...committed, imported: sessionIds.length, sessionIds, observations: observationCount };
        const { sessionRow, observations: compressed } = committed;
        // Prompts that say too little leave a session without a title. It is then named after the files it edited.
        await nameSession(kv, parsed.sessionId);
        sourceTruncated += committed.sourceTruncated;
        sourceOmitted += committed.sourceOmitted;
        await addSessionToProjectIndex(kv, sessionRow.project, {
          id: sessionRow.id,
          startedAt: sessionRow.startedAt,
          ...(sessionRow.agentId ? { agentId: sessionRow.agentId } : {}),
        }).catch(() => {});

        // BM25 + vector in one path so jsonl-imported observations are
        // reachable by semantic search, not just keyword.
        try {
          await indexRecords(compressed, []);
        } catch (err) {
          logger.warn("Import indexing failed; restart rebuild will recover", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        observationCount += committed.added;
        sessionIds.push(parsed.sessionId);

        await deriveCrystalAndLessons(
          kv,
          parsed.sessionId,
          sessionRow.project || parsed.project,
          parsed.observations,
          compressed,
        );
      }

      await safeAudit(kv, "import", "mem::replay::import-jsonl", sessionIds, {
        source: "jsonl",
        path: abs,
        files: files.length,
        observations: observationCount,
      });

      return {
        success: true,
        imported: files.length,
        sessionIds,
        observations: observationCount,
        discovered,
        truncated,
        traversalCapped,
        maxFiles,
        maxFilesUpperBound: MAX_FILES_UPPER_BOUND,
        sourceTruncated,
        sourceOmitted,
      };
    },
  );
}
