import type { IIIClient } from "iii-sdk";
import type { StateKV } from "../state/kv.js";
import { KV, fingerprintId } from "../state/schema.js";
import type { Facet, Lesson } from "../types.js";
import { SearchIndex } from "../state/search-index.js";
import { lessonToObservation } from "../state/memory-utils.js";
import { auditQueryDetails, recordAudit } from "./audit.js";
import { deleteFacetsForTargets } from "./facets.js";
import { withKeyedLock, withKeyedLocks } from "../state/keyed-mutex.js";

// Dedicated BM25 index for lessons, with the full records cached
// alongside it. Recall previously listed every lesson from KV and
// substring-matched per query — O(corpus) per call with no term
// weighting. Index and record cache are built lazily from one KV list
// (the same cost a single recall used to pay) and kept current
// incrementally on save/delete/decay. Confidence x recency reranking
// stays exactly as before — the index only replaces the relevance term,
// and the record cache keeps recall at zero KV round-trips.
let lessonIndex: SearchIndex | null = null;
const lessonRecords = new Map<string, Lesson>();
let lessonIndexBuild: Promise<void> | null = null;
let lessonIndexGeneration = 0;

export function resetLessonIndex(): void {
  lessonIndexGeneration++;
  lessonIndex = null;
  lessonRecords.clear();
}

function noteLessonMutation(): void {
  if (!lessonIndex && lessonIndexBuild) resetLessonIndex();
}

async function ensureLessonIndex(kv: StateKV): Promise<SearchIndex> {
  if (lessonIndex) return lessonIndex;
  if (!lessonIndexBuild) {
    const generation = lessonIndexGeneration;
    lessonIndexBuild = (async () => {
      const idx = new SearchIndex();
      const all = await kv.list<Lesson>(KV.lessons);
      if (generation !== lessonIndexGeneration) return;
      for (const l of all) {
        if (!l.deleted) {
          idx.add(lessonToObservation(l), "lesson");
          lessonRecords.set(l.id, l);
        }
      }
      lessonIndex = idx;
    })().finally(() => {
      lessonIndexBuild = null;
    });
  }
  await lessonIndexBuild;
  return lessonIndex ?? ensureLessonIndex(kv);
}

export function lessonLockKey(id: string): string {
  return `mem:lesson:${id}`;
}

// Replay and direct saves keep distinct ID prefixes. Lock both generations so
// deletion or reinforcement cannot race a lookup of an existing content-only ID.
export function withProjectLesson<T>(
  kv: StateKV,
  source: "direct" | { replaySessionId: string },
  project: string | undefined,
  content: string,
  write: (id: string, existing: Lesson | null) => Promise<T>,
): Promise<T | null> {
  const replay = source !== "direct";
  const prefix = replay ? "lesson" : "lsn";
  const normalized = content.trim().toLowerCase();
  const scopedId = fingerprintId(`${prefix}_v1`, JSON.stringify([project, normalized]));
  const legacyId = fingerprintId(prefix, normalized);
  return withKeyedLocks([lessonLockKey(scopedId), lessonLockKey(legacyId)], async () => {
    const scoped = await kv.get<Lesson>(KV.lessons, scopedId);
    if (scoped && (scoped.project || undefined) !== project) return null;
    const legacy = !scoped || replay ? await kv.get<Lesson>(KV.lessons, legacyId) : null;
    // Older imports used the transcript's project even when the stored session
    // had another project. Its deletion follows that session across the mismatch.
    if (replay && legacy?.deleted && legacy.sourceIds?.includes(source.replaySessionId)) return null;
    if (scoped) return write(scopedId, scoped);
    if (legacy && (legacy.project || undefined) === project) return write(legacyId, legacy);
    return write(scopedId, null);
  });
}

export function reinforceLesson(lesson: Lesson): void {
  const now = new Date().toISOString();
  lesson.reinforcements++;
  lesson.confidence = Math.min(
    1.0,
    lesson.confidence + 0.1 * (1 - lesson.confidence),
  );
  lesson.lastReinforcedAt = now;
  lesson.updatedAt = now;
}

export const LESSON_SOURCE_IDS_MAX = 50;
const LESSON_SOURCE_ID_MAX_LENGTH = 200;

export function normalizeLessonSourceIds(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > LESSON_SOURCE_IDS_MAX) return null;
  const ids: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") return null;
    const id = raw.trim();
    if (!id || id.length > LESSON_SOURCE_ID_MAX_LENGTH || /\s/.test(id)) return null;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function mergeSourceIds(existing: string[] | undefined, incoming: string[]): string[] {
  // Keep the whole accepted batch so its immediate retry remains a no-op at capacity.
  const older = (existing ?? []).filter((id) => !incoming.includes(id));
  return [...older, ...incoming].slice(-LESSON_SOURCE_IDS_MAX);
}

interface DecayEvent {
  id: string;
  action: "decay" | "soft-delete";
  beforeConfidence: number;
  afterConfidence: number;
  beforeDeleted: boolean;
  afterDeleted: boolean;
}

function decayLesson(lesson: Lesson, now: number, timestamp: string): DecayEvent | null {
  const baseline = Math.max(
    ...[lesson.createdAt, lesson.lastReinforcedAt, lesson.lastDecayedAt]
      .map((at) => (at ? new Date(at).getTime() : Number.NaN))
      .filter((at) => Number.isFinite(at)),
  );
  const weeksSinceBaseline = (now - baseline) / (1000 * 60 * 60 * 24 * 7);
  if (weeksSinceBaseline < 1) return null;

  const newConfidence = Math.max(0.05, lesson.confidence - lesson.decayRate * weeksSinceBaseline);
  const retirable = lesson.confidence <= 0.05 && lesson.reinforcements === 0;
  if (newConfidence === lesson.confidence && !retirable) return null;

  const beforeConfidence = lesson.confidence;
  const beforeDeleted = !!lesson.deleted;
  lesson.confidence = Math.round(newConfidence * 1000) / 1000;
  lesson.lastDecayedAt = timestamp;
  lesson.updatedAt = timestamp;
  if (lesson.confidence <= 0.1 && lesson.reinforcements === 0) lesson.deleted = true;
  return {
    id: lesson.id,
    action: lesson.deleted ? "soft-delete" : "decay",
    beforeConfidence,
    afterConfidence: lesson.confidence,
    beforeDeleted,
    afterDeleted: !!lesson.deleted,
  };
}

export function registerLessonsFunctions(sdk: IIIClient, kv: StateKV): void {
  sdk.registerFunction("mem::lesson-save", 
    async (data: {
      content: string;
      context?: string;
      confidence?: number;
      project?: string;
      tags?: string[];
      source?: "crystal" | "manual" | "consolidation";
      sourceIds?: string[];
    }) => {
      if (!data.content?.trim()) {
        return { success: false, error: "content is required" };
      }

      const sourceIds = normalizeLessonSourceIds(data.sourceIds);
      if (!sourceIds) return { success: false, error: "invalid lesson sourceIds" };
      const project = data.project || undefined;
      const context = typeof data.context === "string" ? data.context.trim() : "";
      const result = await withProjectLesson(kv, "direct", project, data.content, async (id, existing) => {
        const repeated = sourceIds.length > 0 &&
          sourceIds.every((id) => existing?.sourceIds?.includes(id));
        if (existing?.deleted && repeated) {
          return { success: true, action: "unchanged", deleted: true };
        }

        if (existing && !existing.deleted) {
          const indexedTextChanged = !!context && !existing.context;
          if (repeated && !indexedTextChanged) {
            return { success: true, action: "unchanged", lesson: existing };
          }
          if (indexedTextChanged) existing.context = context;
          if (repeated) {
            existing.updatedAt = new Date().toISOString();
          } else {
            reinforceLesson(existing);
            if (sourceIds.length) existing.sourceIds = mergeSourceIds(existing.sourceIds, sourceIds);
          }
          await kv.set(KV.lessons, existing.id, existing);
          lessonRecords.set(existing.id, existing);
          if (indexedTextChanged && lessonIndex) {
            lessonIndex.remove(existing.id);
            lessonIndex.add(lessonToObservation(existing), "lesson");
          }
          noteLessonMutation();

          try {
            await recordAudit(kv, repeated ? "lesson_save" : "lesson_strengthen", "mem::lesson-save", [
              existing.id,
            ]);
          } catch {}

          return {
            success: true,
            action: repeated ? "updated" : "strengthened",
            lesson: existing,
          };
        }

        const confidence =
          typeof data.confidence === "number" &&
          data.confidence >= 0 &&
          data.confidence <= 1
            ? data.confidence
            : 0.5;

        const now = new Date().toISOString();
        const lesson: Lesson = {
          id,
          content: data.content.trim(),
          context,
          confidence,
          reinforcements: 0,
          source: data.source || "manual",
          sourceIds,
          project,
          tags: data.tags || [],
          createdAt: now,
          updatedAt: now,
          decayRate: 0.05,
        };

        await kv.set(KV.lessons, lesson.id, lesson);
        lessonRecords.set(lesson.id, lesson);
        if (lessonIndex) lessonIndex.add(lessonToObservation(lesson), "lesson");
        noteLessonMutation();

        try {
          await recordAudit(kv, "lesson_save", "mem::lesson-save", [lesson.id]);
        } catch {}

        return { success: true, action: "created", lesson };
      });
      return result ?? { success: false, error: "lesson ID belongs to a different project" };
    },
  );

  sdk.registerFunction("mem::lesson-recall", 
    async (data: {
      query: string;
      project?: string;
      minConfidence?: number;
      limit?: number;
    }) => {
      if (!data.query?.trim()) {
        return { success: false, error: "query is required" };
      }

      const minConfidence = data.minConfidence ?? 0;
      const limit = data.limit ?? 10;

      const idx = await ensureLessonIndex(kv);
      const activeLesson = (id: string) => {
        const lesson = lessonRecords.get(id);
        if (!lesson || lesson.deleted || (data.project && lesson.project !== data.project)) return undefined;
        return lesson;
      };
      // A weak keyword match can win after confidence and recency weighting.
      // Scope the full match set before applying the cutoff or the result limit.
      const inScope = (id: string) => !!activeLesson(id);
      const matches = idx.search(data.query, idx.size, "all", inScope);
      const passes = ({ obsId }: { obsId: string }) => lessonRecords.get(obsId)!.confidence >= minConfidence;
      const cutoffFallback = matches.length > 0 && !matches.some(passes);
      // The old default fell back to literal search when every keyword hit
      // was below 0.1. Those stronger results belong to the default set too.
      const strong = ({ obsId }: { obsId: string }) => lessonRecords.get(obsId)!.confidence >= 0.1;
      const weakOnly = matches.length > 0 && !matches.some(strong);
      const literal = weakOnly || cutoffFallback
        ? idx.searchLiteralFallback(data.query, idx.size, "all", inScope)
        : [];
      const defaultMatches = weakOnly ? matches.concat(literal.filter(strong)) : matches;
      const visible = defaultMatches.filter(passes);
      const hiddenBelowMinConfidence = defaultMatches.length - visible.length;
      // A cutoff-induced literal fallback must not inflate the hidden count.
      const hits = cutoffFallback ? literal.filter(passes) : visible;
      const maxHit = hits.reduce((max, hit) => Math.max(max, hit.score), 0);

      const scored: Array<{ lesson: Lesson; score: number }> = [];
      for (let i = 0; i < hits.length; i++) {
        const l = lessonRecords.get(hits[i].obsId);
        if (!l) continue;

        const relevance = maxHit > 0 ? hits[i].score / maxHit : 0;
        const daysSinceReinforced = l.lastReinforcedAt
          ? (Date.now() - new Date(l.lastReinforcedAt).getTime()) /
            (1000 * 60 * 60 * 24)
          : (Date.now() - new Date(l.createdAt).getTime()) /
            (1000 * 60 * 60 * 24);
        const recencyBoost = 1 / (1 + daysSinceReinforced * 0.01);
        scored.push({ lesson: l, score: l.confidence * relevance * recencyBoost });
      }

      scored.sort(
        (a, b) =>
          b.score - a.score ||
          (a.lesson.id < b.lesson.id ? -1 : a.lesson.id > b.lesson.id ? 1 : 0),
      );

      try {
        await recordAudit(kv, "lesson_recall", "mem::lesson-recall", [], {
          ...auditQueryDetails(data.query),
          resultCount: scored.length,
        });
      } catch {}

      return {
        success: true,
        hiddenBelowMinConfidence,
        lessons: scored.slice(0, limit).map((s) => ({
          ...s.lesson,
          score: Math.round(s.score * 1000) / 1000,
        })),
      };
    },
  );

  sdk.registerFunction("mem::lesson-list", 
    async (data: {
      project?: string;
      source?: string;
      minConfidence?: number;
      limit?: number;
    }) => {
      const limit = data.limit ?? 50;
      const minConfidence = data.minConfidence ?? 0;
      let lessons = await kv.list<Lesson>(KV.lessons);

      lessons = lessons.filter(
        (l) => !l.deleted && l.confidence >= minConfidence,
      );

      if (data.project) {
        lessons = lessons.filter((l) => l.project === data.project);
      }
      if (data.source) {
        lessons = lessons.filter((l) => l.source === data.source);
      }

      lessons.sort((a, b) => b.confidence - a.confidence);

      return { success: true, lessons: lessons.slice(0, limit) };
    },
  );

  sdk.registerFunction("mem::lesson-strengthen", 
    async (data: { lessonId: string }) => {
      if (!data.lessonId) {
        return { success: false, error: "lessonId is required" };
      }

      const lesson = await withKeyedLock(lessonLockKey(data.lessonId), async () => {
        const current = await kv.get<Lesson>(KV.lessons, data.lessonId);
        if (!current || current.deleted) return null;
        reinforceLesson(current);
        await kv.set(KV.lessons, current.id, current);
        return current;
      });
      if (!lesson) {
        return { success: false, error: "lesson not found" };
      }

      lessonRecords.set(lesson.id, lesson);
      noteLessonMutation();

      try {
        await recordAudit(kv, "lesson_strengthen", "mem::lesson-strengthen", [
          lesson.id,
        ]);
      } catch {}

      return { success: true, lesson };
    },
  );

  sdk.registerFunction("mem::lesson-delete",
    async (data: { lessonId: string }) => {
      if (!data.lessonId) {
        return { success: false, error: "lessonId is required" };
      }

      const lesson = await withKeyedLock(lessonLockKey(data.lessonId), async () => {
        const current = await kv.get<Lesson>(KV.lessons, data.lessonId);
        if (!current || current.deleted) return null;
        current.deleted = true;
        current.updatedAt = new Date().toISOString();
        await kv.set(KV.lessons, current.id, current);
        lessonRecords.delete(current.id);
        if (lessonIndex) lessonIndex.remove(current.id);
        noteLessonMutation();
        await deleteFacetsForTargets(kv, [current.id]);
        return current;
      });
      if (!lesson) {
        return { success: false, error: "lesson not found" };
      }


      try {
        await recordAudit(kv, "lesson_delete", "mem::lesson-delete", [
          lesson.id,
        ]);
      } catch {}

      return { success: true, lesson };
    },
  );

  sdk.registerFunction("mem::lesson-decay-sweep", 
    async () => {
      const lessons = await kv.list<Lesson>(KV.lessons);
      let decayed = 0;
      let softDeleted = 0;
      const now = Date.now();
      const timestamp = new Date().toISOString();
      const auditEvents: DecayEvent[] = [];

      const swept = await Promise.allSettled(
        lessons
          .filter((listed) => !listed.deleted && decayLesson({ ...listed }, now, timestamp))
          .map((listed) =>
            withKeyedLock(lessonLockKey(listed.id), async () => {
              const lesson = await kv.get<Lesson>(KV.lessons, listed.id);
              if (!lesson || lesson.deleted) return null;
              const event = decayLesson(lesson, now, timestamp);
              if (!event) return null;
              await kv.set(KV.lessons, lesson.id, lesson);
              if (lesson.deleted) {
                lessonRecords.delete(lesson.id);
                if (lessonIndex) lessonIndex.remove(lesson.id);
              } else {
                lessonRecords.set(lesson.id, lesson);
              }
              noteLessonMutation();
              return event;
            }),
          ),
      );
      const failures: unknown[] = [];
      for (const result of swept) {
        if (result.status === "rejected") {
          failures.push(result.reason);
          continue;
        }
        if (!result.value) continue;
        auditEvents.push(result.value);
        if (result.value.afterDeleted) softDeleted++;
        else decayed++;
      }
      const retiredIds = auditEvents.filter((event) => event.afterDeleted).map((event) => event.id);
      if (retiredIds.length > 0) {
        const snapshot = await kv.list<Facet>(KV.facets).catch(() => null);
        const facetsByTarget = new Map<string, Facet[]>(retiredIds.map((id) => [id, []]));
        for (const facet of snapshot ?? []) facetsByTarget.get(facet.targetId)?.push(facet);
        await Promise.all(
          retiredIds.map((id) =>
            withKeyedLock(lessonLockKey(id), () =>
              deleteFacetsForTargets(kv, [id], snapshot ? { facets: facetsByTarget.get(id) } : undefined),
            ),
          ),
        );
      }
      await Promise.all(
        auditEvents.map((event) =>
          recordAudit(kv, "lesson_strengthen", "mem::lesson-decay-sweep", [event.id], {
            action: event.action,
            actor: "system",
            reason: "decay-sweep",
            before: {
              confidence: event.beforeConfidence,
              deleted: event.beforeDeleted,
            },
            after: {
              confidence: event.afterConfidence,
              deleted: event.afterDeleted,
            },
          }),
        ),
      );

      if (failures.length > 0) throw failures[0];
      return { success: true, decayed, softDeleted, total: lessons.length };
    },
  );
}
