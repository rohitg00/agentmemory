import { homedir } from "node:os";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { claudeConfigDir, getAgentId } from "../config.js";
import { isRebindSessionId } from "../replay/profile.js";
import { coversNativePrompts, isUntyped } from "../replay/native-prompts.js";
import { stableStringify } from "../capture/event-id.js";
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
import { importOrigin, publicSession } from "../types.js";
import type { StateKV } from "../state/kv.js";
import { KV, fingerprintId } from "../state/schema.js";
import { addSessionToProjectIndex } from "../state/session-index.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { sessionOwnerConflict } from "./session-owner.js";
import { parseJsonlText, type ParsedTranscript } from "../replay/jsonl-parser.js";
import { checkPayloadFrameSize } from "../state/frame-guard.js";
import { reinforceLesson, resetLessonIndex, withProjectLesson } from "./lessons.js";
import { extractLessonSentences } from "../replay/lesson-extract.js";
import { projectTimeline, type ReplayObservation, type Timeline } from "../replay/timeline.js";
import { safeAudit } from "./audit.js";
import { buildSyntheticCompression, syntheticNarrative } from "./compress-synthetic.js";
import { capAgentId, safeSessionId, sanitizeUtf16Deep, sliceUtf16Safe } from "../utils/utf16.js";
import { indexRecords } from "./search.js";
import { logger } from "../logger.js";
import { requestSummaryRefresh } from "./summary-state.js";
import { rawFromObservationSource, retainedRequest } from "./observation-source.js";
import { budgetImportedObservationSources } from "./observation-source-budget.js";
import { UNTYPED_PROMPT, isTypedPromptOf, nameSession, promptPreview, takeFromPrompt } from "./session-title.js";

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

export function rawFromCompressed(obs: CompressedObservation): ReplayObservation {
  const retained = rawFromObservationSource(obs);
  if (retained) {
    const promptLabel = retainedRequest(obs.source);
    return promptLabel ? { ...retained, promptLabel } : retained;
  }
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

async function indexImported(observations: CompressedObservation[], kv: StateKV): Promise<void> {
  try {
    await indexRecords(observations, [], kv);
  } catch (err) {
    logger.warn("Import indexing failed; restart rebuild will recover", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function deriveCrystalAndLessons(
  kv: StateKV,
  sessionId: string,
  project: string,
  rawObs: RawObservation[],
  compressed: CompressedObservation[],
  surviving: CompressedObservation[],
): Promise<void> {
  const createdAt = new Date().toISOString();
  // The session can hold a prompt that is not in this transcript, and somebody can have forgotten that one by now.
  const firstPrompt = promptPreview(takeFromTranscript({}, rawObs).firstPrompt);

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
  const firstEvents = sliceUtf16Safe(
    compressed
      .slice(0, 5)
      .map((c) => c.narrative || c.title)
      .filter(Boolean)
      .join(" · "),
    300,
  );

  await withKeyedLock(`replay-crystal:${sessionId}`, async () => {
    const existing = await kv.get<Crystal>(KV.crystals, crystalId);
    // Parent and child files share a crystal. Only retain details backed by
    // surviving replay rows and live lessons from this project.
    const files = new Set<string>();
    const tools = new Set<string>();
    const current = new Set(compressed.map(row => row.id));
    let partial = false;
    for (const row of surviving) {
      if (!isReplayRow(row)) continue;
      if (!current.has(row.id)) partial = true;
      for (const file of row.files || []) files.add(file);
      if (row.type && row.type !== "conversation" && row.title) tools.add(row.title);
    }
    if (partial && existing?.project === project) {
      const prior = existing.lessons.filter(id => !lessonIds.includes(id)).slice(0, 20);
      const lessons = await Promise.all(prior.map(id => kv.get<Lesson>(KV.lessons, id)));
      for (const lesson of lessons) {
        if (lesson && !lesson.deleted && lesson.project === project && lesson.sourceIds?.includes(sessionId)) {
          lessonIds.push(lesson.id);
        }
      }
    }
    const told = existing?.narrative;
    const kept = !firstPrompt && told && isTypedPromptOf(surviving, told) ? told : "";
    const crystal: Crystal = {
      id: crystalId,
      narrative: firstPrompt || kept || firstEvents || `Session ${sliceUtf16Safe(sessionId, 12)} (${rawObs.length} observations)`,
      keyOutcomes: Array.from(tools).slice(0, 8),
      filesAffected: Array.from(files).slice(0, 20),
      lessons: lessonIds.slice(0, 20),
      sourceActionIds: existing?.sourceActionIds ?? [],
      sessionId,
      project,
      createdAt: existing?.createdAt ?? createdAt,
    };
    await kv.set(KV.crystals, crystalId, crystal);
  }).catch(() => {});
}

function isRawShape(o: unknown): o is RawObservation {
  if (!o || typeof o !== "object") return false;
  const r = o as Record<string, unknown>;
  return typeof r.hookType === "string";
}

async function loadObservations(
  kv: StateKV,
  sessionId: string,
): Promise<{ observations: ReplayObservation[]; sourceRetention: SourceRetention[] }> {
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

function profileForFile(file: string, roots: string[]): string | undefined {
  const root = roots.find((dir) => {
    const path = relative(dir, file);
    return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
  });
  return root && fingerprintId("profile", root);
}

function isReplayRow({ origin }: CompressedObservation): boolean {
  return origin?.channel === "import" && (origin.detail === "jsonl" || origin.detail === UNTYPED_PROMPT);
}

function parseReplayTranscript(text: string, fallbackSessionId?: string): ParsedTranscript {
  const rawParsed = parseJsonlText(text, fallbackSessionId);
  if (rawParsed.observations.length === 0) return rawParsed;
  const parsed = sanitizeUtf16Deep(rawParsed);
  parsed.observations = parsed.observations.map((obs) => scrubRecord(obs));
  return parsed;
}

async function relatedTranscript(file: string, sessionId: string, profileId: string, roots: string[]) {
  try {
    if (isSensitive(file) || !(await lstat(file)).isFile()) return;
    const real = await realpath(file);
    if (isSensitive(real) || profileForFile(real, roots) !== profileId) return;
    const parsed = parseReplayTranscript(await readFile(real, "utf-8"));
    if (parsed.sessionId !== sessionId) return;
    return parsed;
  } catch {
    return;
  }
}

function matchesReplayEvent(old: CompressedObservation, row: CompressedObservation): boolean {
  if (old.type !== row.type) return false;
  const prompt = row.source?.userPrompt;
  const sameText = old.narrative === row.narrative;
  // Older imports kept editor notes first. Recover that rendering only if
  // the retained evidence still identifies the original prompt.
  if (old.source && !old.source.truncated) {
    if (stableStringify(old.source) !== stableStringify(row.source)) return false;
    return sameText || (!!prompt && old.narrative === syntheticNarrative(prompt));
  }
  if (!prompt) return sameText && !old.source?.userPrompt;
  if (!sameText) return !old.source && !row.source?.truncated && old.narrative === prompt;

  // Moving a note behind the request can hide edits outside the narrative.
  const source = old.source;
  if (source) {
    if (row.source?.originalBytes !== source.originalBytes) return false;
    if (source.userPrompt && !prompt.startsWith(source.userPrompt)) return false;
    if (source.searchPrompt && !row.source.searchPrompt?.startsWith(source.searchPrompt)) return false;
  }
  if (row.narrative.endsWith("…") && row.narrative !== syntheticNarrative(prompt)) {
    return syntheticNarrative(source?.userPrompt ?? "") === syntheticNarrative(prompt);
  }
  return true;
}

async function coversHistory(
  file: string, profileId: string, roots: string[], parsed: ParsedTranscript,
  incoming: CompressedObservation[], saved: CompressedObservation[], native: boolean, project: string,
): Promise<boolean> {
  const { sessionId } = parsed;
  // Derive related paths from the canonical filename, never from JSONL text.
  const agents = dirname(file);
  const child = basename(agents) === "subagents" && basename(dirname(agents)) === sessionId;
  const sessionDir = child ? dirname(agents) : file.slice(0, -".jsonl".length);
  const readParent = () => relatedTranscript(sessionDir + ".jsonl", sessionId, profileId, roots);
  if (native) {
    const main = child ? await readParent() : parsed;
    return !!main && coversNativePrompts(saved, main.observations, project);
  }

  const prior = new Map(saved.map(row => [row.id, row]));
  if (!prior.size) return false;
  // A shared prefix is not proof of continuity. Account for every stored event
  // across the parent and any previously imported subagent transcripts.
  const remaining = new Set(prior.keys());
  function matches(rows: CompressedObservation[], generatedTimeCount: number) {
    for (const [i, row] of rows.entries()) {
      const old = prior.get(row.id);
      if (!old) continue;
      if (i >= generatedTimeCount && old.timestamp !== row.timestamp) return false;
      if (!matchesReplayEvent(old, row)) return false;
      remaining.delete(row.id);
    }
    return true;
  }
  if (!matches(incoming, parsed.generatedTimeCount)) return false;
  if (!remaining.size) return true;
  if (basename(sessionDir) !== sessionId) return false;
  if (child) {
    const parent = await readParent();
    if (!parent || !matches(parent.observations.map((obs) => buildSyntheticCompression(obs)), parent.generatedTimeCount)) return false;
    if (!remaining.size) return true;
  }
  const children = join(sessionDir, "subagents");
  try {
    if (!(await lstat(sessionDir)).isDirectory() || !(await lstat(children)).isDirectory()) return false;
    const names = await readdir(children);
    if (names.length > MAX_FILES_UPPER_BOUND) return false;
    for (const name of names) {
      if (!name.endsWith(".jsonl") || join(children, name) === file) continue;
      const sibling = await relatedTranscript(join(children, name), sessionId, profileId, roots);
      if (!sibling) continue;
      if (!matches(sibling.observations.map((obs) => buildSyntheticCompression(obs)), sibling.generatedTimeCount)) return false;
      if (!remaining.size) return true;
    }
  } catch {
    return false;
  }
  return false;
}

const profileConflict = {
  success: false, error: "Transcript session ID belongs to a different profile, project or agent.", conflicts: 1,
} as const;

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

// What a session takes from the prompts that a person typed in a transcript.
function takeFromTranscript(session: Partial<Session>, observations: RawObservation[]): Partial<Session> {
  const taken: Partial<Session> = {};
  for (const obs of observations) {
    if (obs.userPrompt && !isUntyped(obs)) Object.assign(taken, takeFromPrompt({ ...session, ...taken }, obs.userPrompt, obs.timestamp));
  }
  return taken;
}

export function registerReplayFunctions(sdk: IIIClient, kv: StateKV): void {
  // An import can replace a row while its embeddings are pending. Even a changed
  // transcript can have the same compressedAt, narrative and truncated source.
  const pendingSummaries = new Map<string, symbol>();

  sdk.registerFunction(
    "mem::replay::load",
    async (data: { sessionId: string }): Promise<
      | { success: true; timeline: Timeline; session: Session | null; sourceRetention: SourceRetention[] }
      | { success: false; error: string }
    > => {
      if (!data?.sessionId || typeof data.sessionId !== "string") {
        return { success: false, error: "sessionId is required" };
      }
      const sessionId = safeSessionId(data.sessionId);
      const session = await kv.get<Session>(KV.sessions, sessionId);
      const { observations, sourceRetention } = await loadObservations(kv, sessionId);
      const timeline = projectTimeline(observations);
      const result = { success: true as const, timeline, session: session && publicSession(session), sourceRetention };
      return checkPayloadFrameSize(result, "this session is too large to replay in one response") ?? result;
    },
  );

  sdk.registerFunction(
    "mem::replay::sessions",
    async (): Promise<{ success: true; sessions: Session[] }> => {
      const sessions = await kv.list<Session>(KV.sessions);
      sessions.sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""));
      return { success: true, sessions: sessions.map(publicSession) };
    },
  );

  sdk.registerFunction(
    "mem::replay::import-jsonl",
    async (
      data: { path?: string; maxFiles?: number; rebindProfile?: boolean; rebindSessionId?: string; agentId?: string } = {},
    ): Promise<
      | {
          success: true;
          imported: number;
          conflicts?: number;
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
      | { success: false; error: string; imported?: number; conflicts?: number; sessionIds?: string[]; observations?: number }
    > => {
      const rebind = data.rebindProfile === true;
      const target = data.rebindSessionId;
      if (target !== undefined && (!rebind || !isRebindSessionId(target))) {
        return { success: false, error: "A saved path-based session ID requires explicit profile rebinding." };
      }
      const requestAgentId = typeof data.agentId === "string" ? capAgentId(data.agentId) || undefined : undefined;
      const defaultRoot = resolve(claudeConfigDir(), "projects");
      const transcriptRoots = new Set([defaultRoot, join(homedir(), ".claude", "projects")]);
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
      // confinePath resolves its allowed roots too. A projects link must not grant access to its target.
      const projectRoots: string[] = [];
      for (const root of transcriptRoots) {
        try {
          if ((await lstat(root)).isDirectory()) projectRoots.push(await realpath(root));
        } catch {
          if (requested === root) return { success: false, error: "path not found" };
        }
      }
      projectRoots.sort((a, b) => b.length - a.length);
      const confined = await confinePath(requested, allowedFileRoots(projectRoots));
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

      if (rebind && (!data.path || !stat.isFile() || !abs.endsWith(".jsonl"))) {
        return { success: false, error: "Rebinding requires one explicit .jsonl file in a Claude profile." };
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

      const sessionIds = new Set<string>();
      let imported = 0;
      let observationCount = 0;
      let conflicts = 0;
      let sourceTruncated = 0;
      let sourceOmitted = 0;

      for (const file of files) {
        if (isSensitive(file)) continue;
        if (await isSymlink(file)) continue;
        let text: string;
        let canonicalFile: string;
        try {
          canonicalFile = projectRoots.length ? await realpath(file) : file;
          text = await readFile(canonicalFile, "utf-8");
        } catch (err) {
          logger.warn("replay: failed to read jsonl", {
            file,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }

        const replayProfileId = profileForFile(canonicalFile, projectRoots);
        const parsed = parseReplayTranscript(text, fingerprintId("sess", file));
        if (parsed.observations.length === 0) continue;

        if (target && !parsed.pathSessionId) {
          return { success: false, error: "Cannot override a session ID recorded in the transcript." };
        }
        const incoming = parsed.observations.map((obs) => {
          const synthetic = buildSyntheticCompression(obs);
          synthetic.origin = importOrigin(synthetic.origin, synthetic.timestamp, isUntyped(obs) ? UNTYPED_PROMPT : "jsonl");
          return synthetic;
        });
        const commit = () => withKeyedLock(`obs:${parsed.sessionId}`, async () => {
          const existing = await kv.get<Session>(KV.sessions, parsed.sessionId);
          if (existing) {
            const sameCwd = parsed.project !== "unknown" && (existing.cwd === parsed.cwd || existing.firstCwd === parsed.cwd);
            const project = sameCwd ? existing.project : parsed.project;
            if (existing.id && existing.id !== parsed.sessionId) return profileConflict;
            if (sessionOwnerConflict(existing, project, requestAgentId)) return profileConflict;
            if (replayProfileId && existing.project !== project) return profileConflict;
            if (existing.replayProfileId && existing.replayProfileId !== replayProfileId && !rebind) return profileConflict;
          }
          if (rebind && (!existing || !replayProfileId)) return profileConflict;
          const existingRows = await kv.list<CompressedObservation>(KV.observations(parsed.sessionId));
          const byId = new Map(existingRows.map(row => [row.id, row]));
          if (replayProfileId && (rebind || !existing?.replayProfileId)) {
            const replayRows = existingRows.filter(isReplayRow);
            if (target && !replayRows.length) return profileConflict;
            const native = !replayRows.length && !existing?.tags?.includes("jsonl-import");
            if (native && existing && (parsed.project === "unknown" ||
                (existing.cwd !== parsed.cwd && existing.firstCwd !== parsed.cwd))) return profileConflict;
            const saved = replayRows.length ? replayRows : existingRows;
            if (rebind || !native || saved.length || existing?.observationCount) {
              if (!await coversHistory(canonicalFile, replayProfileId, projectRoots, parsed, incoming, saved, native, existing?.project ?? parsed.project)) {
                return profileConflict;
              }
            }
          }
          for (const [i, row] of incoming.entries()) {
            const old = byId.get(row.id);
            if (!old) continue;
            if (i < parsed.generatedTimeCount) {
              parsed.observations[i]!.timestamp = row.timestamp = old.timestamp;
              if (row.origin) row.origin.capturedAt = old.timestamp;
            }
            if (old.compressedAt) row.compressedAt = old.compressedAt;
          }
          const agentId = existing ? existing.agentId : requestAgentId ?? getAgentId();
          if (agentId) for (const row of incoming) row.agentId = agentId;
          const planned = budgetImportedObservationSources(incoming, existingRows);
          if (!planned.success) return planned;
          const sessionRow: Session = existing ? { ...existing } : {
            id: parsed.sessionId,
            project: parsed.project,
            cwd: parsed.cwd,
            startedAt: parsed.startedAt,
            endedAt: parsed.endedAt,
            status: "completed",
            observationCount: 0,
            tags: ["jsonl-import"],
            ...(agentId ? { agentId } : {}),
          };
          sessionRow.id ||= parsed.sessionId;
          if (replayProfileId) sessionRow.replayProfileId = replayProfileId;
          if (rebind && parsed.pathSessionId) sessionRow.replaySourceId = parsed.pathSessionId;
          const added = new Set(planned.observations.filter(row => !byId.has(row.id)).map(row => row.id)).size;
          sessionRow.observationCount = Math.max(sessionRow.observationCount || 0, byId.size) + added;
          if (existing && existing.status !== "active" && added) {
            // Summarizing an import does not transfer ownership of the session clock.
            const native = !existing.tags?.includes("jsonl-import") || existingRows.some(row => !isReplayRow(row));
            if (native || await kv.get(KV.summaries, parsed.sessionId) || await kv.get(KV.summaryRepairs, parsed.sessionId)) {
              await requestSummaryRefresh(kv, parsed.sessionId);
            }
            if (!native && parsed.endedAt > (sessionRow.endedAt || "")) sessionRow.endedAt = parsed.endedAt;
          }
          Object.assign(sessionRow, takeFromTranscript(sessionRow, parsed.observations));
          for (let i = 0; i < planned.observations.length; i += 20) {
            const batch = planned.observations.slice(i, i + 20);
            const results = await Promise.allSettled(batch.map((obs) => kv.set(KV.observations(parsed.sessionId), obs.id, obs)));
            const failure = results.find((result) => result.status === "rejected");
            if (failure) throw failure.reason;
          }
          await kv.set(KV.sessions, parsed.sessionId, sessionRow);
          // Add the rows and register their vector revisions before a forget can remove them.
          // The embedding work can finish outside the lock. A removed revision is discarded.
          const indexing = indexImported(planned.observations, kv);
          const revision = Symbol();
          const keys = planned.observations.map(row => `${parsed.sessionId}:${row.id}`);
          for (const key of keys) pendingSummaries.set(key, revision);
          return { ...planned, sessionRow, added, indexing, keys, revision };
        });
        // Only path-derived IDs need an alias lookup. Serialize the lookup and write
        // so an ordinary import cannot create a second session during a move.
        const pathId = parsed.pathSessionId;
        const committed = pathId && replayProfileId ? await withKeyedLock(`replay-path:${pathId}`, async () => {
          const owners = (await kv.list<Session>(KV.sessions)).filter(s => s.id === pathId || s.replaySourceId === pathId);
          if (owners.length > 1 || (target && owners.length && owners[0]!.id !== target)) return profileConflict;
          const id = target ?? owners[0]?.id ?? pathId;
          if (id !== pathId) {
            parsed.sessionId = id;
            for (const row of parsed.observations) row.sessionId = id;
            for (const row of incoming) row.sessionId = id;
          }
          return commit();
        }) : await commit();
        if (!committed.success) {
          if (stat.isDirectory() && "conflicts" in committed) {
            conflicts++;
            continue;
          }
          return { ...committed, imported, sessionIds: [...sessionIds], observations: observationCount };
        }
        const { sessionRow, observations: compressed } = committed;
        try {
          // Prompts that say too little leave a session without a title. It is then named after the files it edited.
          await nameSession(kv, parsed.sessionId);
          sourceTruncated += committed.sourceTruncated;
          sourceOmitted += committed.sourceOmitted;
          await addSessionToProjectIndex(kv, sessionRow.project, {
            id: sessionRow.id,
            startedAt: sessionRow.startedAt,
            ...(sessionRow.agentId ? { agentId: sessionRow.agentId } : {}),
          }).catch(() => {});

          await committed.indexing;
          observationCount += committed.added;
          imported++;
          sessionIds.add(parsed.sessionId);

          // Indexing leaves time for a forget or another import to replace rows with the same transcript UUID.
          await withKeyedLock(`obs:${parsed.sessionId}`, async () => {
            if (committed.keys.some(key => pendingSummaries.get(key) !== committed.revision)) return;
            const surviving = await kv.list<CompressedObservation>(KV.observations(parsed.sessionId));
            if (!surviving.length && !(await kv.get(KV.sessions, parsed.sessionId))) return;
            const current = new Map(surviving.map(row => [row.id, row]));
            const liveRaw: RawObservation[] = [];
            const liveCompressed: CompressedObservation[] = [];
            for (const [i, row] of compressed.entries()) {
              const live = current.get(row.id);
              if (!live) continue;
              // A replacement owns the summary, even if only part of the transcript overlapped.
              if (live.compressedAt !== row.compressedAt || live.timestamp !== row.timestamp || live.narrative !== row.narrative ||
                  live.source?.assistantResponse !== row.source?.assistantResponse ||
                  live.source?.userPrompt !== row.source?.userPrompt || live.source?.searchPrompt !== row.source?.searchPrompt ||
                  live.origin?.detail !== row.origin?.detail) return;
              liveRaw.push(parsed.observations[i]);
              liveCompressed.push(live);
            }
            await deriveCrystalAndLessons(kv, parsed.sessionId, sessionRow.project || parsed.project, liveRaw, liveCompressed, surviving);
          }).catch((err) => {
            logger.warn("Replay summary failed", { sessionId: parsed.sessionId, error: err instanceof Error ? err.message : String(err) });
          });
        } finally {
          for (const key of committed.keys) {
            if (pendingSummaries.get(key) === committed.revision) pendingSummaries.delete(key);
          }
        }
      }

      if (rebind && !imported) {
        return { success: false, error: "Could not verify the moved transcript against saved events." };
      }
      const counts = {
        imported,
        sessionIds: [...sessionIds],
        observations: observationCount,
        discovered,
        truncated,
        traversalCapped,
        maxFiles,
        maxFilesUpperBound: MAX_FILES_UPPER_BOUND,
        sourceTruncated,
        sourceOmitted,
        ...(conflicts ? { conflicts } : {}),
      };
      if (conflicts && !imported) return { ...profileConflict, ...counts };
      await safeAudit(kv, "import", "mem::replay::import-jsonl", counts.sessionIds, {
        source: "jsonl",
        path: abs,
        files: imported,
        ...(conflicts ? { conflicts } : {}),
        ...(rebind ? { rebindProfile: true } : {}),
        observations: observationCount,
      });
      return { success: true, ...counts };
    },
  );
}
