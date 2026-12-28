import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { normalizeLessonSourceIds, registerLessonsFunctions, resetLessonIndex } from "../src/functions/lessons.js";
import { currentAuditScope } from "./helpers/mocks.js";
import { fingerprintId, KV } from "../src/state/schema.js";
import type { Lesson } from "../src/types.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    get: async <T>(scope: string, key: string): Promise<T | null> => {
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    set: async <T>(scope: string, key: string, data: T): Promise<T> => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, data);
      return data;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> => {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

function mockSdk() {
  const functions = new Map<string, Function>();
  return {
    registerFunction: (idOrOpts: string | { id: string }, handler: Function) => {
      const id = typeof idOrOpts === "string" ? idOrOpts : idOrOpts.id;
      functions.set(id, handler);
    },
    registerTrigger: () => {},
    trigger: async (idOrInput: string | { function_id: string; payload: unknown }, data?: unknown) => {
      const id = typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload = typeof idOrInput === "string" ? data : idOrInput.payload;
      const fn = functions.get(id);
      if (!fn) throw new Error(`No function: ${id}`);
      return fn(payload);
    },
  };
}

describe("Lessons", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    resetLessonIndex();
    sdk = mockSdk();
    kv = mockKV();
    registerLessonsFunctions(sdk as never, kv as never);
  });

  describe("mem::lesson-save", () => {
    it("creates a lesson with default confidence 0.5", async () => {
      const result = (await sdk.trigger("mem::lesson-save", {
        content: "Always use execFile instead of exec",
        context: "Security best practice",
        project: "/test",
        tags: ["security"],
      })) as { success: boolean; action: string; lesson: Lesson };

      expect(result.success).toBe(true);
      expect(result.action).toBe("created");
      expect(result.lesson.confidence).toBe(0.5);
      expect(result.lesson.content).toBe("Always use execFile instead of exec");
      expect(result.lesson.source).toBe("manual");
      expect(result.lesson.reinforcements).toBe(0);
    });

    it("accepts custom confidence", async () => {
      const result = (await sdk.trigger("mem::lesson-save", {
        content: "Test lesson",
        confidence: 0.8,
      })) as { lesson: Lesson };

      expect(result.lesson.confidence).toBe(0.8);
    });

    it("clamps invalid confidence to default", async () => {
      const result = (await sdk.trigger("mem::lesson-save", {
        content: "Bad confidence",
        confidence: 5.0,
      })) as { lesson: Lesson };

      expect(result.lesson.confidence).toBe(0.5);
    });

    it("strengthens existing lesson on duplicate content", async () => {
      const first = (await sdk.trigger("mem::lesson-save", {
        content: "Duplicate lesson",
      })) as { action: string; lesson: Lesson };

      expect(first.action).toBe("created");
      const originalId = first.lesson.id;

      const second = (await sdk.trigger("mem::lesson-save", {
        content: "Duplicate lesson",
      })) as { action: string; lesson: Lesson };

      expect(second.action).toBe("strengthened");
      expect(second.lesson.id).toBe(originalId);
      expect(second.lesson.reinforcements).toBe(1);
      expect(second.lesson.confidence).toBeGreaterThan(0.5);
    });

    it("rejects empty content", async () => {
      const result = (await sdk.trigger("mem::lesson-save", {
        content: "",
      })) as { success: boolean };

      expect(result.success).toBe(false);
    });

    it("sets crystal source and sourceIds when provided", async () => {
      const result = (await sdk.trigger("mem::lesson-save", {
        content: "Crystal-derived lesson",
        source: "crystal",
        sourceIds: ["crys_123"],
        confidence: 0.6,
      })) as { lesson: Lesson };

      expect(result.lesson.source).toBe("crystal");
      expect(result.lesson.sourceIds).toEqual(["crys_123"]);
      expect(result.lesson.confidence).toBe(0.6);
    });

    it("merges new sourceIds into an existing lesson when it is strengthened", async () => {
      await sdk.trigger("mem::lesson-save", { content: "Run tsc first", sourceIds: ["ses_a", "mem_1"] });
      const result = (await sdk.trigger("mem::lesson-save", {
        content: "Run tsc first",
        sourceIds: ["mem_1", "ses_b"],
      })) as { action: string; lesson: Lesson };

      expect(result.action).toBe("strengthened");
      expect(result.lesson.sourceIds).toEqual(["ses_a", "mem_1", "ses_b"]);
    });

    it("does not count repeated evidence as a use or restart the decay clock", async () => {
      const data = { content: "Require a canary release", sourceIds: ["obs_1", "obs_2"] };
      const { lesson } = await sdk.trigger("mem::lesson-save", data);
      const original = structuredClone(lesson);
      const writes = vi.spyOn(kv, "set");
      const retries = await Promise.all(Array.from({ length: 10 }, () =>
        sdk.trigger("mem::lesson-save", { ...data, sourceIds: [" obs_2 ", "obs_2"] }),
      ));
      expect(await kv.get(KV.lessons, original.id)).toEqual(original);
      expect(retries.every(({ action }) => action === "unchanged")).toBe(true);
      expect(writes).not.toHaveBeenCalled();
    });

    it("fills missing context and refreshes the search index without crediting the same source", async () => {
      const data = { content: "Run the verification script", sourceIds: ["ses_a"] };
      const { lesson } = await sdk.trigger("mem::lesson-save", data);
      const query = { query: "coldstart" };
      expect((await sdk.trigger("mem::lesson-recall", query)).lessons).toEqual([]);
      const enriched = await sdk.trigger("mem::lesson-save", { ...data, context: "  coldstart  " });
      expect(enriched).toMatchObject({
        action: "updated", lesson: { id: lesson.id, context: "coldstart", confidence: 0.5, reinforcements: 0 },
      });
      expect(enriched.lesson.lastReinforcedAt).toBeUndefined();
      expect((await sdk.trigger("mem::lesson-recall", query)).lessons[0].id).toBe(lesson.id);
      const repeat = await sdk.trigger("mem::lesson-save", { ...data, context: "overwrite" });
      expect(repeat).toMatchObject({ action: "unchanged", lesson: { context: "coldstart" } });
      const rows = await kv.list<{ operation: string }>(currentAuditScope());
      expect(rows.some(row => row.operation === "lesson_strengthen")).toBe(false);
    });

    it("counts a concurrent batch once and keeps its evidence when the source window rolls over", async () => {
      const content = "Test the staged migration";
      const sourceIds = Array.from({ length: 50 }, (_, i) => `obs_${i}`);
      await sdk.trigger("mem::lesson-save", { content, sourceIds });
      const batch = { content, sourceIds: ["obs_0", "obs_new", "obs_other"] };
      const results = await Promise.all(Array.from({ length: 5 }, () => sdk.trigger("mem::lesson-save", batch)));
      expect(results.filter(r => r.action === "strengthened")).toHaveLength(1);
      const [saved] = await kv.list<Lesson>(KV.lessons);
      expect(saved.reinforcements).toBe(1);
      expect(saved.confidence).toBeCloseTo(0.55);
      expect(saved.sourceIds).toHaveLength(50);
      expect(saved.sourceIds).toEqual(expect.arrayContaining(batch.sourceIds));
    });

    it("keeps identical rules, confidence and source IDs separate across projects and unscoped saves", async () => {
      const content = "Validate migration order";
      const requests = ["lib", "app", undefined].map(project => ({ content, project, sourceIds: [project ?? "none"] }));
      const rows = await Promise.all(requests.map(data => sdk.trigger("mem::lesson-save", data)));
      expect(new Set(rows.map(r => r.lesson.id)).size).toBe(3);
      for (const [i, data] of requests.entries()) {
        expect(rows[i]).toMatchObject({ action: "created", lesson: { sourceIds: data.sourceIds, reinforcements: 0 } });
        const retry = await sdk.trigger("mem::lesson-save", { ...data, content: "  VALIDATE MIGRATION ORDER " });
        expect(retry).toMatchObject({ action: "unchanged", lesson: { id: rows[i].lesson.id } });
      }
      const recall = await sdk.trigger("mem::lesson-recall", { project: "app", query: "migration" });
      expect(recall.lessons.map((l: Lesson) => l.id)).toEqual([rows[1].lesson.id]);
    });

    it.each(["lib", undefined])("keeps a legacy ID in its original scope (%s)", async (project) => {
      const content = "Recheck imports";
      const id = fingerprintId("lsn", content.toLowerCase());
      const old = { id, project, content, sourceIds: ["ses_old"], confidence: 0.5, reinforcements: 0 };
      await kv.set(KV.lessons, id, old);
      const duplicate = await sdk.trigger("mem::lesson-save", { content, project, sourceIds: ["ses_old"] });
      expect(duplicate).toMatchObject({ action: "unchanged", lesson: { id } });
      for (const other of ["app", project ? undefined : "lib"]) {
        const result = await sdk.trigger("mem::lesson-save", { content, project: other, sourceIds: ["ses_other"] });
        expect(result.lesson.id).not.toBe(id);
      }
      const revised = await sdk.trigger("mem::lesson-save", { content, project, sourceIds: ["ses_new"] });
      expect(revised).toMatchObject({ action: "strengthened", lesson: { id, sourceIds: ["ses_old", "ses_new"] } });
      await sdk.trigger("mem::lesson-delete", { lessonId: id });
      const fresh = await sdk.trigger("mem::lesson-save", { content, project });
      expect(fresh).toMatchObject({ action: "created", lesson: { id, sourceIds: [] } });
    });

    it("does not alias a legacy rule that looks like a serialized project and rule", async () => {
      const project = "lib:core";
      const content = "lint";
      const legacyContent = JSON.stringify([project, content]);
      const id = fingerprintId("lsn", legacyContent);
      await kv.set(KV.lessons, id, { id, content: legacyContent, sourceIds: ["obs_old"] });
      const scoped = await sdk.trigger("mem::lesson-save", { content, project });
      const other = await sdk.trigger("mem::lesson-save", { content: "core:lint", project: "lib" });
      expect(new Set([id, scoped.lesson.id, other.lesson.id]).size).toBe(3);
      expect((await kv.get<Lesson>(KV.lessons, id))?.content).toBe(legacyContent);
    });

    it("does not expose or change a restored lesson whose project disagrees with its ID", async () => {
      const data = { project: "app", content: "Check the lockfile", sourceIds: ["obs_1"] };
      const { lesson } = await sdk.trigger("mem::lesson-save", data);
      const restored = { ...lesson, project: "other" };
      await kv.set(KV.lessons, lesson.id, restored);
      const result = await sdk.trigger("mem::lesson-save", data);
      expect(result.success).toBe(false);
      expect(result).not.toHaveProperty("lesson");
      expect(await kv.get(KV.lessons, lesson.id)).toEqual(restored);
    });

    it("does not resurrect deleted rules on a sourced retry, but allows an intentional re-save", async () => {
      const data = { project: "app", content: "Rebuild native modules", sourceIds: ["obs_a"] };
      const { lesson } = await sdk.trigger("mem::lesson-save", data);
      await sdk.trigger("mem::lesson-delete", { lessonId: lesson.id });
      const retry = await sdk.trigger("mem::lesson-save", data);
      expect(retry).toMatchObject({ action: "unchanged" });
      expect(retry).not.toHaveProperty("lesson");
      expect((await kv.get<Lesson>(KV.lessons, lesson.id))?.deleted).toBe(true);
      const fresh = await sdk.trigger("mem::lesson-save", { project: "app", content: data.content });
      expect(fresh).toMatchObject({ action: "created", lesson: { id: lesson.id, sourceIds: [] } });
    });
  });

  describe("normalizeLessonSourceIds", () => {
    it("trims, dedupes and accepts a missing value", () => {
      expect(normalizeLessonSourceIds(undefined)).toEqual([]);
      expect(normalizeLessonSourceIds([" ses_1 ", "ses_1", "mem_2"])).toEqual(["ses_1", "mem_2"]);
    });

    it("rejects anything that is not a short list of id strings", () => {
      expect(normalizeLessonSourceIds("ses_1")).toBeNull();
      expect(normalizeLessonSourceIds([1])).toBeNull();
      expect(normalizeLessonSourceIds([""])).toBeNull();
      expect(normalizeLessonSourceIds(["two words"])).toBeNull();
      expect(normalizeLessonSourceIds(["x".repeat(201)])).toBeNull();
      expect(normalizeLessonSourceIds(Array.from({ length: 51 }, (_, i) => `ses_${i}`))).toBeNull();
    });
  });

  describe("mem::lesson-recall", () => {
    beforeEach(async () => {
      await sdk.trigger("mem::lesson-save", {
        content: "Database indexing improves query performance",
        project: "/app",
        tags: ["database"],
        confidence: 0.9,
      });
      await sdk.trigger("mem::lesson-save", {
        content: "Always validate user input at boundaries",
        project: "/app",
        tags: ["security"],
        confidence: 0.3,
      });
      await sdk.trigger("mem::lesson-save", {
        content: "Use TypeScript strict mode for type safety",
        project: "/other",
        tags: ["typescript"],
      });
    });

    it("finds lessons matching query", async () => {
      const result = (await sdk.trigger("mem::lesson-recall", {
        query: "database performance",
      })) as { success: boolean; lessons: Array<Lesson & { score: number }> };

      expect(result.success).toBe(true);
      expect(result.lessons.length).toBeGreaterThan(0);
      expect(result.lessons[0].content).toContain("Database indexing");
    });

    it("filters by project", async () => {
      const result = (await sdk.trigger("mem::lesson-recall", {
        query: "type safety typescript",
        project: "/other",
      })) as { lessons: Lesson[] };

      expect(result.lessons.length).toBe(1);
      expect(result.lessons[0].project).toBe("/other");
    });

    it("filters by minConfidence", async () => {
      const result = (await sdk.trigger("mem::lesson-recall", {
        query: "validate input",
        minConfidence: 0.5,
      })) as { lessons: Lesson[] };

      expect(result.lessons.length).toBe(0);
    });

    it("returns empty for no matches", async () => {
      const result = (await sdk.trigger("mem::lesson-recall", {
        query: "xyznonexistent",
      })) as { lessons: Lesson[] };

      expect(result.lessons.length).toBe(0);
    });

    it("rejects empty query", async () => {
      const result = (await sdk.trigger("mem::lesson-recall", {
        query: "",
      })) as { success: boolean };

      expect(result.success).toBe(false);
    });

    it("keeps short queries whole in the lesson_recall audit row", async () => {
      await sdk.trigger("mem::lesson-recall", { query: "database performance" });

      const auditRows = (await kv.list(currentAuditScope())) as Array<{
        operation: string;
        details: Record<string, unknown>;
      }>;
      const row = auditRows.find((r) => r.operation === "lesson_recall");
      expect(row!.details.query).toBe("database performance");
      expect(row!.details).not.toHaveProperty("queryLength");
    });

    it("stores a bounded prefix of a prompt-sized query in the lesson_recall audit row", async () => {
      const query = "database performance " + "context ".repeat(2000);

      await sdk.trigger("mem::lesson-recall", { query });

      const auditRows = (await kv.list(currentAuditScope())) as Array<{
        operation: string;
        details: Record<string, unknown>;
      }>;
      const row = auditRows.find((r) => r.operation === "lesson_recall");
      expect(row!.details.query).toBe(query.slice(0, 500));
      expect(row!.details.queryLength).toBe(query.length);
    });
  });

  describe("mem::lesson-list", () => {
    beforeEach(async () => {
      await sdk.trigger("mem::lesson-save", { content: "Lesson A", confidence: 0.9, project: "/app" });
      await sdk.trigger("mem::lesson-save", { content: "Lesson B", confidence: 0.3, project: "/app" });
      await sdk.trigger("mem::lesson-save", { content: "Lesson C", confidence: 0.7, source: "crystal" });
    });

    it("lists all lessons sorted by confidence", async () => {
      const result = (await sdk.trigger("mem::lesson-list", {})) as { lessons: Lesson[] };

      expect(result.lessons.length).toBe(3);
      expect(result.lessons[0].confidence).toBe(0.9);
      expect(result.lessons[2].confidence).toBe(0.3);
    });

    it("filters by project", async () => {
      const result = (await sdk.trigger("mem::lesson-list", { project: "/app" })) as { lessons: Lesson[] };
      expect(result.lessons.length).toBe(2);
    });

    it("filters by source", async () => {
      const result = (await sdk.trigger("mem::lesson-list", { source: "crystal" })) as { lessons: Lesson[] };
      expect(result.lessons.length).toBe(1);
    });

    it("filters by minConfidence", async () => {
      const result = (await sdk.trigger("mem::lesson-list", { minConfidence: 0.5 })) as { lessons: Lesson[] };
      expect(result.lessons.length).toBe(2);
    });

    it("respects limit", async () => {
      const result = (await sdk.trigger("mem::lesson-list", { limit: 1 })) as { lessons: Lesson[] };
      expect(result.lessons.length).toBe(1);
    });
  });

  describe("mem::lesson-strengthen", () => {
    it("increases confidence with diminishing returns", async () => {
      const saved = (await sdk.trigger("mem::lesson-save", {
        content: "Strengthen me",
        confidence: 0.5,
      })) as { lesson: Lesson };

      const result = (await sdk.trigger("mem::lesson-strengthen", {
        lessonId: saved.lesson.id,
      })) as { success: boolean; lesson: Lesson };

      expect(result.success).toBe(true);
      expect(result.lesson.reinforcements).toBe(1);
      expect(result.lesson.confidence).toBeCloseTo(0.55, 2);
      expect(result.lesson.lastReinforcedAt).toBeDefined();
    });

    it("caps confidence at 1.0", async () => {
      const saved = (await sdk.trigger("mem::lesson-save", {
        content: "High confidence",
        confidence: 0.95,
      })) as { lesson: Lesson };

      const result = (await sdk.trigger("mem::lesson-strengthen", {
        lessonId: saved.lesson.id,
      })) as { lesson: Lesson };

      expect(result.lesson.confidence).toBeLessThanOrEqual(1.0);
    });

    it("fails for missing lessonId", async () => {
      const result = (await sdk.trigger("mem::lesson-strengthen", {
        lessonId: "nonexistent",
      })) as { success: boolean };

      expect(result.success).toBe(false);
    });
  });

  describe("mem::lesson-decay-sweep", () => {
    it("decays old lessons incrementally", async () => {
      const saved = (await sdk.trigger("mem::lesson-save", {
        content: "Old lesson",
        confidence: 0.8,
      })) as { lesson: Lesson };

      const lessons = await kv.list<Lesson>("mem:lessons");
      const lesson = lessons[0];
      lesson.createdAt = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
      await kv.set("mem:lessons", lesson.id, lesson);

      const result = (await sdk.trigger("mem::lesson-decay-sweep", {})) as {
        decayed: number;
        softDeleted: number;
      };

      expect(result.decayed).toBe(1);

      const after = await kv.get<Lesson>("mem:lessons", lesson.id);
      expect(after!.confidence).toBeLessThan(0.8);
      expect(after!.lastDecayedAt).toBeDefined();
    });

    it("does not decay lessons less than 1 week old", async () => {
      await sdk.trigger("mem::lesson-save", {
        content: "Recent lesson",
        confidence: 0.5,
      });

      const result = (await sdk.trigger("mem::lesson-decay-sweep", {})) as {
        decayed: number;
      };

      expect(result.decayed).toBe(0);
    });

    it("soft-deletes low-confidence unreinforced lessons", async () => {
      const saved = (await sdk.trigger("mem::lesson-save", {
        content: "Weak lesson",
        confidence: 0.12,
      })) as { lesson: Lesson };

      const lesson = await kv.get<Lesson>("mem:lessons", saved.lesson.id);
      lesson!.createdAt = new Date(Date.now() - 21 * 24 * 60 * 60 * 1000).toISOString();
      await kv.set("mem:lessons", lesson!.id, lesson!);

      const result = (await sdk.trigger("mem::lesson-decay-sweep", {})) as {
        softDeleted: number;
      };

      expect(result.softDeleted).toBe(1);

      const after = await kv.get<Lesson>("mem:lessons", saved.lesson.id);
      expect(after!.deleted).toBe(true);
    });

    it("uses lastDecayedAt for incremental delta (not full age)", async () => {
      const saved = (await sdk.trigger("mem::lesson-save", {
        content: "Incremental decay",
        confidence: 0.8,
      })) as { lesson: Lesson };

      const lesson = await kv.get<Lesson>("mem:lessons", saved.lesson.id);
      lesson!.createdAt = new Date(Date.now() - 28 * 24 * 60 * 60 * 1000).toISOString();
      lesson!.lastDecayedAt = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      lesson!.confidence = 0.6;
      await kv.set("mem:lessons", lesson!.id, lesson!);

      await sdk.trigger("mem::lesson-decay-sweep", {});

      const after = await kv.get<Lesson>("mem:lessons", saved.lesson.id);
      expect(after!.confidence).toBeCloseTo(0.55, 2);
      expect(after!.confidence).toBeGreaterThan(0.4);
    });
  });

  describe("mem::lesson-delete", () => {
    it("soft-deletes an existing lesson", async () => {
      const saved = (await sdk.trigger("mem::lesson-save", {
        content: "Delete me",
        confidence: 0.7,
      })) as { lesson: Lesson };

      const result = (await sdk.trigger("mem::lesson-delete", {
        lessonId: saved.lesson.id,
      })) as { success: boolean; lesson: Lesson };

      expect(result.success).toBe(true);
      expect(result.lesson.deleted).toBe(true);

      const stored = await kv.get<Lesson>("mem:lessons", saved.lesson.id);
      expect(stored!.deleted).toBe(true);
    });

    it("excludes a soft-deleted lesson from recall and list", async () => {
      const saved = (await sdk.trigger("mem::lesson-save", {
        content: "Hide me from recall",
        confidence: 0.9,
      })) as { lesson: Lesson };

      await sdk.trigger("mem::lesson-delete", { lessonId: saved.lesson.id });

      const recall = (await sdk.trigger("mem::lesson-recall", {
        query: "hide recall",
      })) as { lessons: Lesson[] };
      expect(recall.lessons.some((l) => l.id === saved.lesson.id)).toBe(false);

      const list = (await sdk.trigger("mem::lesson-list", {})) as {
        lessons: Lesson[];
      };
      expect(list.lessons.some((l) => l.id === saved.lesson.id)).toBe(false);
    });

    it("returns not found for an already-deleted lesson", async () => {
      const saved = (await sdk.trigger("mem::lesson-save", {
        content: "Double delete",
      })) as { lesson: Lesson };

      await sdk.trigger("mem::lesson-delete", { lessonId: saved.lesson.id });
      const second = (await sdk.trigger("mem::lesson-delete", {
        lessonId: saved.lesson.id,
      })) as { success: boolean; error?: string };

      expect(second.success).toBe(false);
      expect(second.error).toBe("lesson not found");
    });

    it("returns not found for a nonexistent lessonId", async () => {
      const result = (await sdk.trigger("mem::lesson-delete", {
        lessonId: "lsn_nonexistent",
      })) as { success: boolean; error?: string };

      expect(result.success).toBe(false);
      expect(result.error).toBe("lesson not found");
    });

    it("rejects a missing lessonId", async () => {
      const result = (await sdk.trigger("mem::lesson-delete", {})) as {
        success: boolean;
        error?: string;
      };

      expect(result.success).toBe(false);
      expect(result.error).toBe("lessonId is required");
    });

    it("creates a fresh lesson when deleted content is re-saved", async () => {
      const saved = (await sdk.trigger("mem::lesson-save", {
        content: "Resave after delete",
      })) as { lesson: Lesson };

      await sdk.trigger("mem::lesson-delete", { lessonId: saved.lesson.id });

      const resaved = (await sdk.trigger("mem::lesson-save", {
        content: "Resave after delete",
      })) as { action: string; lesson: Lesson };

      expect(resaved.action).toBe("created");
      expect(resaved.lesson.id).toBe(saved.lesson.id);
      expect(resaved.lesson.deleted).toBeUndefined();
    });

    it("records a lesson_delete audit row", async () => {
      const saved = (await sdk.trigger("mem::lesson-save", {
        content: "Audited delete",
      })) as { lesson: Lesson };

      await sdk.trigger("mem::lesson-delete", { lessonId: saved.lesson.id });

      const auditRows = (await kv.list(currentAuditScope())) as Array<{
        operation: string;
        targetIds: string[];
      }>;
      const row = auditRows.find((r) => r.operation === "lesson_delete");
      expect(row).toBeDefined();
      expect(row!.targetIds).toEqual([saved.lesson.id]);
    });
  });
});
