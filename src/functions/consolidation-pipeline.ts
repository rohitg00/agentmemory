import type { IIIClient } from "iii-sdk";
import type {
  SemanticMemory,
  ProceduralMemory,
  SessionSummary,
  Memory,
  MemoryProvider,
} from "../types.js";
import { KV, fingerprintId, generateId, jaccardSimilarity } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { collectAll } from "../state/kv.js";
import { withKeyedLock } from "../state/keyed-mutex.js";
import { stableStringify } from "../capture/event-id.js";
import {
  SEMANTIC_MERGE_SYSTEM,
  buildSemanticMergePrompt,
  PROCEDURAL_EXTRACTION_SYSTEM,
  buildProceduralExtractionPrompt,
} from "../prompts/consolidation.js";
import { recordAudit } from "./audit.js";
import {
  CONSOLIDATION_LAST_RUN_KEY,
  PROCEDURAL_MIN_PATTERNS,
  PROCEDURAL_MIN_SESSIONS_PER_PATTERN,
  patternFrequency,
} from "./consolidation-status.js";
import { getConsolidationDecayDays, getReflectBudgetMs, isConsolidationEnabled } from "../config.js";
import { logger } from "../logger.js";
import {
  readSemanticProgress,
  watchSemanticStore,
  withSemanticCommitLock,
  withSemanticRunLock,
  writeSemanticProgress,
} from "../state/semantic-progress.js";
import { REFLECT_CALL_GRACE_MS } from "./reflect.js";
import { answerBlocks, answerText } from "../prompts/xml.js";

// Covers reflect's reads and writes around its LLM calls.
const REFLECT_TRIGGER_HEADROOM_MS = 60_000;

function applyDecay(
  items: Array<{
    strength: number;
    lastAccessedAt?: string;
    updatedAt: string;
    lastDecayedAt?: string;
  }>,
  decayDays: number,
): void {
  if (decayDays <= 0 || !Number.isFinite(decayDays)) return;
  const now = Date.now();
  for (const item of items) {
    const lastAccess = item.lastAccessedAt || item.updatedAt;
    const lastAccessTime = new Date(lastAccess).getTime();
    const lastDecayedTime = item.lastDecayedAt
      ? new Date(item.lastDecayedAt).getTime()
      : -Infinity;
    const anchor = Math.max(lastAccessTime, lastDecayedTime);
    const daysSince = (now - anchor) / (1000 * 60 * 60 * 24);
    if (daysSince > decayDays) {
      const decayPeriods = Math.floor(daysSince / decayDays);
      item.strength = Math.max(
        0.1,
        item.strength * Math.pow(0.9, decayPeriods),
      );
      item.lastDecayedAt = new Date(now).toISOString();
    }
  }
}

const DECAY_STRENGTH_EPSILON = 1e-9;
const KNOWN_FACTS_IN_PROMPT = 40;
const SEMANTIC_DUPLICATE_SIMILARITY = 0.8;

const MEANING_WORDS = new Set(["not", "no", "never", "none", "neither", "nor", "without", "cannot", "except", "unless", "only"]);

function factWords(text: string): string[] {
  return text.normalize("NFC").toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(Boolean);
}

function changesMeaning(word: string): boolean {
  return /\p{N}/u.test(word) || MEANING_WORDS.has(word) || word.endsWith("n't");
}

export function isRestatement(a: string, b: string): boolean {
  const wordsA = factWords(a);
  const wordsB = factWords(b);
  const [short, long] = wordsA.length <= wordsB.length ? [wordsA, wordsB] : [wordsB, wordsA];
  let matched = 0;
  const added: string[] = [];
  for (const word of long) {
    if (matched < short.length && word === short[matched]) matched++;
    else added.push(word);
  }
  return matched === short.length && !added.some(changesMeaning);
}

export function matchSemanticFact(existing: SemanticMemory[], fact: string, ref?: string): SemanticMemory | undefined {
  const referenced = ref ? existing.find((s) => s.id === ref) : undefined;
  if (referenced) return referenced;
  const lower = fact.toLowerCase();
  let best: SemanticMemory | undefined;
  let bestScore = SEMANTIC_DUPLICATE_SIMILARITY;
  for (const s of existing) {
    if (typeof s.fact !== "string") continue;
    const candidate = s.fact.toLowerCase();
    if (candidate === lower) return s;
    const score = jaccardSimilarity(candidate, lower);
    if (score >= bestScore && isRestatement(candidate, lower)) {
      best = s;
      bestScore = score;
    }
  }
  return best;
}

function strengthChanged(before: number, after: number): boolean {
  return Math.abs(after - before) > DECAY_STRENGTH_EPSILON;
}

async function decayAndWriteChanged<
  T extends {
    id: string;
    strength: number;
    lastAccessedAt?: string;
    updatedAt: string;
    lastDecayedAt?: string;
  },
>(
  kv: StateKV,
  scope: string,
  items: T[],
  decayDays: number,
): Promise<{ scanned: number; written: number }> {
  const before = items.map((item) => item.strength);
  applyDecay(items, decayDays);
  const dirty = items.filter((item, i) => strengthChanged(before[i], item.strength));
  for (const item of dirty) {
    await kv.set(scope, item.id, item);
  }
  return { scanned: items.length, written: dirty.length };
}

const SEMANTIC_BATCH = 20;
const RETRY = "retry:";

function summaryDigest(s: SessionSummary): string {
  return fingerprintId("summary", stableStringify([s.title, s.narrative, s.concepts]));
}

function readableSummary(s: SessionSummary): SessionSummary {
  return {
    ...s,
    title: s.title ?? "",
    narrative: s.narrative ?? "",
    concepts: Array.isArray(s.concepts) ? s.concepts : [],
  };
}

const failureCount = (mark: string) => Number(mark.slice(mark.lastIndexOf("#") + 1)) || 0;

async function unreadSummaries(kv: StateKV, summaries: SessionSummary[]) {
  const progress = await readSemanticProgress(kv);
  const marks = progress?.marks;
  const markOf = (s: SessionSummary) =>
    marks && Object.hasOwn(marks, s.sessionId) ? marks[s.sessionId] : undefined;
  const failedAt = (s: SessionSummary) => {
    const mark = markOf(s);
    return mark?.startsWith(RETRY) ? mark : "";
  };
  const newestFirst = [...summaries].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
  const digests = new Map(summaries.map((s) => [s, summaryDigest(s)]));
  const unread = marks
    ? newestFirst.filter((s) => markOf(s) !== digests.get(s)).reverse()
    : newestFirst;
  const fresh = unread.filter((s) => !failedAt(s));
  const retries = unread.filter(failedAt).sort((a, b) => failedAt(a).localeCompare(failedAt(b)));
  // Retries take turns with new summaries, in a batch that halves with each
  // failure, so one summary the model cannot handle ends up on its own.
  const retrying = retries.length > 0 && (fresh.length === 0 || progress?.retryTurn === true);
  const batch = retrying
    ? retries.slice(0, Math.max(1, SEMANTIC_BATCH >> failureCount(failedAt(retries[0]))))
    : fresh.slice(0, SEMANTIC_BATCH);

  const save = async (changes: Map<string, string>) => {
    const next = summaries.flatMap((s) => {
      const mark = changes.get(s.sessionId) ?? markOf(s);
      return mark ? [[s.sessionId, mark] as const] : [];
    });
    await writeSemanticProgress(kv, {
      marks: Object.fromEntries(next),
      retryTurn: !retrying && retries.length > 0,
    });
  };
  const markRead = () =>
    save(new Map((marks ? batch : summaries).map((s) => [s.sessionId, digests.get(s)!])));
  const markFailed = async (now: string) => {
    // A first run does not backfill, whether or not its batch succeeds.
    const older = marks ? [] : unread.slice(batch.length);
    await save(new Map([
      ...older.map((s) => [s.sessionId, digests.get(s)!] as const),
      ...batch.map((s) => [s.sessionId, `${RETRY}${now}#${failureCount(failedAt(s)) + 1}`] as const),
    ]));
  };
  const remaining = (applied: boolean) =>
    applied ? (marks ? unread.length - batch.length : 0) : marks ? unread.length : batch.length;
  // A fact can reach storage before the progress write does. Keep the versions
  // needed by pending batches even when a retry is split or runs after fresh work.
  const version = (s: SessionSummary) => fingerprintId("v", JSON.stringify([s.sessionId, digests.get(s)!]));
  const evidence = batch.map(version);
  const pending = new Set(marks && unread.length !== batch.length ? unread.map(version) : evidence);
  return { batch, evidence, pending, firstRun: !marks, markRead, markFailed, remaining };
}

function relevantFacts(facts: SemanticMemory[], summaries: SessionSummary[]): SemanticMemory[] {
  const context = new Set(
    factWords(summaries.map((s) => `${s.title} ${s.narrative} ${s.concepts.join(" ")}`).join(" ")),
  );
  return facts
    .filter((s) => s && typeof s.id === "string" && typeof s.fact === "string")
    .map((s) => {
      const words = factWords(s.fact).filter((w) => w.length > 3);
      const shared = words.filter((w) => context.has(w)).length;
      return { s, relevance: words.length ? shared / words.length : 0 };
    })
    .sort(
      (a, b) =>
        b.relevance - a.relevance ||
        (b.s.strength ?? 0) - (a.s.strength ?? 0) ||
        (b.s.updatedAt ?? "").localeCompare(a.s.updatedAt ?? ""),
    )
    .slice(0, KNOWN_FACTS_IN_PROMPT)
    .map(({ s }) => s);
}

const RECENT_SOURCE_LIMIT = 64;
const SHARED_SOURCE_LIMIT = 8192;
const PROCEDURAL_SOURCES = "consolidation:proceduralSources";
const PROCEDURAL_RUN = "consolidation:lastProceduralExtraction";

interface ProceduralRun {
  request: string;
  ids: string[];
  outputs: string;
}

function procedureDigest(rows: ProceduralMemory[]): string {
  return fingerprintId("procedures", stableStringify(rows.map(p =>
    [p.id, p.name, p.triggerCondition, p.steps, p.patternEvidence],
  )));
}

async function recurringPatterns(kv: StateKV, project?: string) {
  const memories = await collectAll<Memory>(kv, KV.memories);
  return memories
    .filter(m => m.isLatest && m.type === "pattern" && (!project || m.project === project))
    .map(m => ({ m, frequency: patternFrequency(m) }))
    .filter(({ frequency }) => frequency >= PROCEDURAL_MIN_SESSIONS_PER_PATTERN)
    .map(({ m, frequency }) => ({
      // Consolidation prepends the previous version to supersedes. A new row ID
      // alone is not new support for the workflow.
      id: (Array.isArray(m.supersedes) && m.supersedes.at(-1)) || m.parentId || m.id,
      project: m.project, agentId: m.agentId,
      sessionIds: [...new Set(m.sessionIds)].sort(),
      observationIds: [...new Set(m.sourceObservationIds)].sort(),
      content: m.content, frequency,
    }))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

type PatternEvidence = NonNullable<ProceduralMemory["patternEvidence"]>;
type ProjectEvidence = PatternEvidence["projects"][number];
type RecurringPatterns = Awaited<ReturnType<typeof recurringPatterns>>;

function groupEvidence(patterns: RecurringPatterns) {
  const groups = new Map<string | undefined, RecurringPatterns>();
  for (const pattern of patterns) {
    const group = groups.get(pattern.project) ?? [];
    group.push(pattern);
    groups.set(pattern.project, group);
  }

  // Prefer complete small projects. A partial list of sources cannot prove coverage.
  let remaining = RECENT_SOURCE_LIMIT;
  let shared = SHARED_SOURCE_LIMIT;
  return [...groups.values()].sort((a, b) => a.length - b.length).map(rows => {
    const sessions = rows.reduce((n, p) => n + p.sessionIds.length, 0);
    const observations = rows.reduce((n, p) => n + p.observationIds.length, 0);
    const size = rows.length + sessions + observations;
    const lineages = rows.length <= RECENT_SOURCE_LIMIT
      ? rows.map(p => fingerprintId("lineage", JSON.stringify([p.project, p.agentId, p.id])))
      : undefined;
    const project: ProjectEvidence = {
      scope: fingerprintId("scope", JSON.stringify(rows[0].project ?? null)),
      digest: fingerprintId("patterns", JSON.stringify(rows)),
      counts: [rows.length, sessions, observations, rows.reduce((n, p) => n + p.frequency, 0)],
      complete: size <= remaining,
    };
    if (project.complete) remaining -= size;
    else if (size <= shared) shared -= size;
    else return { project, lineages };
    const sources = new Map<string, number>();
    for (const { id, project, agentId, content, frequency, sessionIds, observationIds } of rows) {
      const key = fingerprintId("pattern", JSON.stringify([id, project, agentId, content]));
      sources.set(key, frequency);
      for (const session of sessionIds) sources.set(fingerprintId("session", key + session), 1);
      for (const obs of observationIds) sources.set(fingerprintId("observation", key + obs), 1);
    }
    return { project, lineages, sources };
  });
}

type SourceSnapshot = { digest: string; sources: [string, number][] };

// Store large source lists once, outside skill records. Exact replays never read this key.
async function sharedSources(kv: StateKV, groups: ReturnType<typeof groupEvidence>, existing: ProceduralMemory[]) {
  const current = new Map<string, [string, number][]>();
  for (const { project, sources } of groups) {
    if (!project.complete && sources) current.set(project.digest, [...sources]);
  }
  const needed = current.size || existing.some(p => Array.isArray(p.patternEvidence?.projects) &&
    p.patternEvidence.projects.some(project => project?.complete === false));
  const saved = needed ? await kv.get<SourceSnapshot[]>(KV.config, PROCEDURAL_SOURCES).catch(() => null) : null;
  const history = new Map<string, [string, number][]>();
  if (Array.isArray(saved)) {
    for (const row of saved) {
      if (Array.isArray(row?.sources) && row.sources.every(Array.isArray)) history.set(row.digest, row.sources);
    }
  }
  async function save(published: Iterable<ProceduralMemory>) {
    if (!current.size) return;
    const used = new Set<string>();
    for (const row of published) {
      for (const project of row.patternEvidence?.projects ?? []) used.add(project.digest);
    }
    for (const digest of current.keys()) {
      if (!used.has(digest) || history.has(digest)) current.delete(digest);
    }
    if (!current.size) return;
    const entries: SourceSnapshot[] = [];
    let remaining = SHARED_SOURCE_LIMIT;
    for (const [digest, sources] of [...current, ...history]) {
      if (sources.length > remaining) continue;
      entries.push({ digest, sources });
      remaining -= sources.length;
    }
    await kv.set(KV.config, PROCEDURAL_SOURCES, entries)
      .catch(() => logger.warn("Could not save the procedural source history"));
  }
  return { history, save };
}

function nextEvidence(batch: string, groups: ReturnType<typeof groupEvidence>,
  history: Map<string, [string, number][]>, prior?: PatternEvidence) {
  const batches = Array.isArray(prior?.batches) ? prior.batches : [];
  const projects = Array.isArray(prior?.projects) ? prior.projects.filter(p => typeof p?.digest === "string") : [];
  const previous = new Map(Array.isArray(prior?.sources) ? prior.sources.filter(Array.isArray) : []);
  const known = new Set([...batches, ...projects.map(p => p.digest)]);
  if (known.has(batch)) return;
  const covered = new Map(previous);
  for (const project of projects) {
    for (const [id, count] of history.get(project.digest) ?? []) {
      covered.set(id, Math.max(count, covered.get(id) ?? 0));
    }
  }
  const changed = groups.filter(({ project, sources }) =>
    !known.has(project.digest) && !(sources && [...sources].every(([id, count]) => (covered.get(id) ?? 0) >= count)),
  );
  if (!changed.length) return;
  // A complete lineage index can prove a new pattern even after its project's
  // source history rolls over. Never infer novelty from a truncated index.
  const lineages = !prior || Array.isArray(prior.lineages) ? new Set(prior?.lineages) : undefined;
  const reinforce = changed.some(({ project, sources, lineages: ids }) => {
    const sameScope = projects.filter(p => p.scope === project.scope);
    if (!sameScope.length || (sources && sameScope.every(p => p.complete || history.has(p.digest)))) return true;
    if (lineages && ids?.some(id => !lineages.has(id))) return true;
    // Without exact membership, a replacement can be an already counted source.
    return project.counts.some((n, i) => sameScope.every(p => n > (p.counts?.[i] ?? n)));
  });

  // Keep whole batches separately so one large extraction cannot evict every prior run.
  const support = new Map<string, number>();
  for (const { project, sources } of groups) {
    if (!project.complete) continue;
    for (const [id, count] of sources ?? []) support.set(id, Math.max(count, previous.get(id) ?? 0));
  }
  for (const [id, count] of previous) {
    if (support.size >= RECENT_SOURCE_LIMIT) break;
    if (!support.has(id)) support.set(id, count);
  }
  const current = groups.map(g => g.project);
  const digests = new Set(current.map(p => p.digest));
  const patternEvidence: PatternEvidence = {
    batches: [batch, ...batches].slice(0, 8),
    projects: [...current, ...projects.filter(p => !digests.has(p.digest))].slice(0, 32),
    sources: [...support],
  };
  if (lineages) {
    for (const group of groups) {
      if (!group.lineages) return { patternEvidence, reinforce };
      for (const id of group.lineages) lineages.add(id);
      if (lineages.size > RECENT_SOURCE_LIMIT) return { patternEvidence, reinforce };
    }
    patternEvidence.lineages = [...lineages];
  }
  return { patternEvidence, reinforce };
}

function procedureKey(name: string, trigger: string, steps: string[]): string {
  return JSON.stringify([name.trim().toLowerCase(), trigger.trim().toLowerCase(), steps]);
}

async function publishedProceduresExist(kv: StateKV, request: string) {
  const last = await kv.get<ProceduralRun>(KV.config, PROCEDURAL_RUN);
  if (last?.request !== request || !Array.isArray(last.ids)) return false;
  if (!last.ids.length) return last.outputs === procedureDigest([]);
  const outputs = typeof kv.getMany === "function"
    ? await kv.getMany<ProceduralMemory>(KV.procedural, last.ids)
    : await Promise.all(last.ids.map(id => kv.get<ProceduralMemory>(KV.procedural, id)));
  return outputs.length === last.ids.length &&
    outputs.every((output, i): output is ProceduralMemory => output?.id === last.ids[i]) &&
    procedureDigest(outputs) === last.outputs;
}

async function extractProcedures(kv: StateKV, provider: MemoryProvider, identity: string, project?: string) {
  const revision = kv.memoryRevision;
  const patterns = await recurringPatterns(kv, project);
  if (patterns.length < PROCEDURAL_MIN_PATTERNS) {
    return { skipped: true, reason: "fewer than 2 recurring patterns" };
  }

  // A model or prompt change warrants a fresh extraction but is not new supporting evidence.
  const evidence = fingerprintId("patterns", JSON.stringify(patterns));
  const prompt = buildProceduralExtractionPrompt(patterns);
  const request = fingerprintId("procedural", JSON.stringify([
    project, provider.name, identity, PROCEDURAL_EXTRACTION_SYSTEM, prompt, evidence,
  ]));
  const cache = process.env["AGENTMEMORY_EXTRACT_CACHE"] !== "false";
  if (cache && await publishedProceduresExist(kv, request).catch(() => false)) {
    return { newProcedures: 0, patternsAnalyzed: patterns.length, cacheHit: true };
  }

  const response = await provider.summarize(PROCEDURAL_EXTRACTION_SYSTEM, prompt);
  if ("memoryRevision" in kv && (revision === undefined || revision !== kv.memoryRevision)) {
    const current = await recurringPatterns(kv, project);
    if (fingerprintId("patterns", JSON.stringify(current)) !== evidence) {
      return { skipped: true, reason: "patterns changed during extraction" };
    }
  }

  const answer = answerText(response, "procedures");
  const blocks = answerBlocks(response, "procedures");
  const closed = blocks.every((block) => block.complete);
  const empty = blocks.length > 0 && closed && !answer.trim();
  const existing = empty ? [] : await collectAll<ProceduralMemory>(kv, KV.procedural);
  const byWorkflow = new Map<string, ProceduralMemory>();
  for (const row of existing) {
    if (typeof row.name !== "string" || typeof row.triggerCondition !== "string" || !Array.isArray(row.steps)) continue;
    byWorkflow.set(procedureKey(row.name, row.triggerCondition, row.steps), row);
  }
  const groups = groupEvidence(patterns);
  const shared = await sharedSources(kv, groups, existing);
  const published = new Map<string, ProceduralMemory>();
  const now = new Date().toISOString();
  let newProcedures = 0;
  const procRegex = /<procedure\s+name="([^"]+)"\s+trigger="([^"]+)">([\s\S]*?)<\/procedure>/g;
  let complete = closed && !answer.replace(procRegex, "").trim();
  for (const [, name, trigger, block] of answer.matchAll(procRegex)) {
    const stepRegex = /<step>([^<]+)<\/step>/g;
    const steps = [...block.matchAll(stepRegex)].map(m => m[1].trim()).filter(Boolean);
    if (!steps.length || block.replace(stepRegex, "").trim()) {
      complete = false;
      continue;
    }
    const key = procedureKey(name, trigger, steps);
    if (published.has(key)) continue;
    const prior = byWorkflow.get(key);
    const change = nextEvidence(evidence, groups, shared.history, prior?.patternEvidence);
    if (!change) {
      if (prior) published.set(key, prior);
      continue;
    }
    const { patternEvidence, reinforce } = change;
    if (prior) {
      const updated = {
        ...prior, patternEvidence,
        ...(reinforce && {
          frequency: prior.frequency + 1,
          strength: Math.min(1, prior.strength + 0.1), updatedAt: now,
        }),
      };
      await kv.set(KV.procedural, prior.id, updated);
      published.set(key, updated);
    } else {
      const proc: ProceduralMemory = {
        id: generateId("proc"), name, steps, triggerCondition: trigger,
        frequency: 1, patternEvidence, sourceSessionIds: [],
        strength: 0.5, createdAt: now, updatedAt: now,
      };
      await kv.set(KV.procedural, proc.id, proc);
      published.set(key, proc);
      newProcedures++;
    }
  }
  if (published.size) await shared.save(published.values());
  if (cache && complete && (published.size || empty)) {
    const rows = [...published.values()];
    await kv.set<ProceduralRun>(KV.config, PROCEDURAL_RUN, {
      request, ids: rows.map(row => row.id), outputs: procedureDigest(rows),
    }).catch(() => logger.warn("Could not save the procedural extraction receipt"));
  }
  return { newProcedures, patternsAnalyzed: patterns.length, cacheHit: false };
}

export function registerConsolidationPipelineFunction(
  sdk: IIIClient,
  kv: StateKV,
  provider: MemoryProvider,
  extractionIdentity = provider.name,
): void {
  sdk.registerFunction("mem::consolidate-pipeline", 
    async (data?: { tier?: string; force?: boolean; project?: string }) => {
      if (!data?.force && !isConsolidationEnabled()) {
        return { success: false, skipped: true, reason: "Consolidation disabled: set CONSOLIDATION_ENABLED=true or choose an LLM provider (AGENTMEMORY_LLM_PROVIDER=anthropic, openai, gemini, openrouter, requesty or minimax with that provider's key, or AGENTMEMORY_ALLOW_AGENT_SDK=true). A provider key alone does not turn on LLM use." };
      }
      const tier = data?.tier || "all";
      const decayDays = getConsolidationDecayDays();
      const results: Record<string, unknown> = {};

      if (tier === "all" || tier === "semantic") {
        await withSemanticRunLock(async () => {
          const storeUnchanged = watchSemanticStore();
          const summaries = (await kv.list<SessionSummary>(KV.summaries)).map(readableSummary);
          const existingSemantic = await collectAll<SemanticMemory>(kv, KV.semantic);

          const { batch: recentSummaries, evidence, pending, firstRun, markRead, markFailed, remaining } =
            await unreadSummaries(kv, summaries);

          if (summaries.length < 5 || recentSummaries.length === 0) {
            results.semantic = {
              skipped: true,
              reason: summaries.length < 5 ? "fewer than 5 summaries" : "no new or changed summaries",
            };
            return;
          }

          const known = relevantFacts(existingSemantic, recentSummaries)
            .map((s) => ({ id: s.id, fact: s.fact.slice(0, 300) }));
          const prompt = buildSemanticMergePrompt(
            recentSummaries.map((s) => ({
              title: s.title,
              narrative: s.narrative,
              concepts: s.concepts,
            })),
            known,
          );

          const commit = (write: () => Promise<void>) =>
            withSemanticCommitLock(async () => {
              if (storeUnchanged()) return write();
              results.semantic = {
                applied: false,
                remaining: remaining(false),
                reason: "store replaced during the run",
              };
            });

          try {
            const response = await provider.summarize(
              SEMANTIC_MERGE_SYSTEM,
              prompt,
            );

            await commit(async () => {
              const factRegex = /<fact\b([^>]*)>((?:(?!<\/?fact\b)[\s\S])*)<\/fact>/g;
              const answer = answerText(response, "facts");
              const blocks = answerBlocks(response, "facts");
              const wellFormed = blocks.length
                ? blocks.every((block) => block.complete)
                : answer.match(factRegex) !== null;
              const applied =
                wellFormed &&
                !answer.replace(factRegex, "").trim();
              let match;
              let newFacts = 0;
              const now = new Date().toISOString();
              const touched = new Map<string, SemanticMemory>();

              while ((match = factRegex.exec(answer)) !== null) {
                const attrs = match[1];
                const parsedConf = parseFloat(/confidence="([^"]*)"/.exec(attrs)?.[1] ?? "");
                const confidence = Number.isNaN(parsedConf) ? 0.5 : Math.min(1, Math.max(0, parsedConf));
                const fact = match[2].trim();
                if (!fact) continue;

                const prior = matchSemanticFact(existingSemantic, fact, /ref="([^"]*)"/.exec(attrs)?.[1]);
                if (prior) {
                  // A reply that is not accepted adds what is new and confirms nothing.
                  if (!applied) continue;
                  const existing = touched.get(prior.id) ?? { ...prior };
                  const previous = existing.summaryEvidence;
                  const seen = new Set(Array.isArray(previous) ? previous.filter((v) => pending.has(v)) : []);
                  const counted = previous === undefined && firstRun
                    ? recentSummaries.every((s) => existing.sourceSessionIds?.includes(s.sessionId))
                    : evidence.every((v) => seen.has(v));
                  for (const v of evidence) seen.add(v);
                  existing.summaryEvidence = [...seen];
                  if (!counted) {
                    existing.accessCount++;
                    existing.lastAccessedAt = now;
                  }
                  // Mesh sync sends only rows with a newer timestamp.
                  if (!counted || confidence > existing.confidence) existing.updatedAt = now;
                  existing.confidence = Math.max(existing.confidence, confidence);
                  touched.set(existing.id, existing);
                } else {
                  const sem: SemanticMemory = {
                    id: generateId("sem"),
                    fact,
                    confidence,
                    sourceSessionIds: recentSummaries.map((s) => s.sessionId),
                    summaryEvidence: evidence,
                    sourceMemoryIds: [],
                    accessCount: 1,
                    lastAccessedAt: now,
                    strength: confidence,
                    createdAt: now,
                    updatedAt: now,
                  };
                  touched.set(sem.id, sem);
                  existingSemantic.push(sem);
                  newFacts++;
                }
              }
              // A failed row must not release the commit lock while other writes are in flight.
              const writes = await Promise.allSettled(
                [...touched.values()].map(async (row) => kv.set(KV.semantic, row.id, row)),
              );
              const failed = writes.find((result) => result.status === "rejected");
              if (failed) throw failed.reason;
              await (applied ? markRead() : markFailed(now));
              results.semantic = {
                newFacts,
                totalSummaries: summaries.length,
                applied,
                remaining: remaining(applied),
              };
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.error("Semantic consolidation failed", { error: msg });
            await commit(async () => {
              results.semantic = { error: msg, applied: false, remaining: remaining(false) };
              await markFailed(new Date().toISOString()).catch((saveErr) => {
                logger.warn("Could not save the failed semantic batch", {
                  error: saveErr instanceof Error ? saveErr.message : String(saveErr),
                });
              });
            });
          }
        });
      }

      if (tier === "all" || tier === "reflect") {
        try {
          // Reflect makes one LLM call per cluster, one after another. It
          // stops starting calls when its budget runs short and skips clusters
          // whose evidence has not changed, so a slow provider finishes the
          // work over several runs. The wait covers the budget and the grace
          // a call started within it may use, so the pipeline never gives up
          // on a reflect that is still running.
          const budgetMs = getReflectBudgetMs();
          const reflectResult = await sdk.trigger({
            function_id: "mem::reflect",
            payload: {
              maxClusters: 10,
              project: data?.project,
              budgetMs,
              skipUnchanged: true,
            },
            timeoutMs: budgetMs + REFLECT_CALL_GRACE_MS + REFLECT_TRIGGER_HEADROOM_MS,
          });
          results.reflect = reflectResult;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn("Reflect tier failed", { error: msg });
          results.reflect = { error: msg };
        }
      }

      if (tier === "all" || tier === "procedural") {
        try {
          results.procedural = await withKeyedLock(PROCEDURAL_RUN, () =>
            extractProcedures(kv, provider, extractionIdentity, data?.project),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.error("Procedural extraction failed", { error: msg });
          results.procedural = { error: msg };
        }
      }

      if (tier === "all" || tier === "decay") {
        const semantic = await collectAll<SemanticMemory>(kv, KV.semantic);
        const semanticResult = await decayAndWriteChanged(
          kv,
          KV.semantic,
          semantic,
          decayDays,
        );
        const proceduralResult = await withKeyedLock(PROCEDURAL_RUN, async () => {
          const procedural = await collectAll<ProceduralMemory>(kv, KV.procedural);
          return decayAndWriteChanged(kv, KV.procedural, procedural, decayDays);
        });

        results.decay = {
          semantic: semanticResult,
          procedural: proceduralResult,
        };
      }

      if (process.env["OBSIDIAN_AUTO_EXPORT"] === "true") {
        try {
          await sdk.trigger({ function_id: "mem::obsidian-export", payload: {} });
          results.obsidianExport = { success: true };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn("Obsidian auto-export failed", { error: msg });
          results.obsidianExport = { success: false, error: msg };
        }
      }

      await recordAudit(kv, "consolidate", "mem::consolidate-pipeline", [], {
        tier,
        results,
      });

      await kv
        .set(KV.config, CONSOLIDATION_LAST_RUN_KEY, { at: new Date().toISOString(), tier, results })
        .catch(() => {});

      logger.info("Consolidation pipeline complete", { tier, results });
      return { success: true, results };
    },
  );
}
