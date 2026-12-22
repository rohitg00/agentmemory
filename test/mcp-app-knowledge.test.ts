import { describe, expect, it } from "vitest";
import { knowledge } from "../src/mcp/app/knowledge.js";
import { expansion, filterEntries } from "../src/mcp/app/results.js";

const createdAt = "2026-01-01T10:00:00Z";
const updatedAt = "2026-01-03T12:00:00Z";
const lesson = {
  id: "lsn_v1_a", content: "Check the version", context: "Before deploying", project: "cedar",
  source: "manual", sourceIds: ["obs_a", "session_b"], tags: ["deploy"],
  confidence: 0.8, reinforcements: 2, createdAt, updatedAt,
};

describe("project knowledge", () => {
  it("scales files and concepts separately and keeps cached notes searchable", () => {
    const result = knowledge.memory_profile({ cached: true, profile: {
      project: "cedar", sessionCount: 24, totalObservations: 90,
      topConcepts: [{ concept: "auth", frequency: 4 }, { concept: "ui", frequency: 8 }],
      topFiles: [{ file: "index.ts", frequency: 2 }], conventions: ["TypeScript project"],
      commonErrors: ["Timeout"], recentActivity: ["[2026-01-01] Released"],
    } }, {});
    expect(result.metrics?.map(metric => metric.value)).toEqual([24, 90]);
    expect(result.notice).toMatch(/cached/);
    expect(result.entries[0]).toMatchObject({ group: "Concepts", meter: { value: 4, max: 8 } });
    expect(result.entries[2]).toMatchObject({ group: "Files", meter: { value: 2, max: 2 } });
    expect(filterEntries(result.entries, "errors")[0].title).toBe("Timeout");
    expect(result.entries.some(item => item.source)).toBe(false);
    expect(knowledge.memory_profile({ profile: null, reason: "no_sessions" }, {}).notice).toMatch(/No sessions/);
  });

  it("distinguishes frequency from sessions and reports incomplete scans", () => {
    const result = knowledge.memory_patterns({ sessionsInScope: 4, sessionsProcessed: 3, sessionsSkipped: ["s4"], patterns: [
      { type: "co_change", description: "Changed together", files: ["a", "b"], frequency: 3, sessions: ["s1", "s2", "s3"] },
      { type: "error_repeat", description: "Timeout", frequency: 6, sessions: ["s1"] },
    ] }, {});
    expect(result.notice).toMatch(/skipped.*1/);
    expect(result.entries[0]).toMatchObject({ files: ["a", "b"], meter: { value: 3, max: 6 } });
    expect(result.entries[1]).toMatchObject({ group: "Recurring error", body: "Sessions: 1" });
    const capped = knowledge.memory_patterns({ sessionsInScope: 9, sessionsProcessed: 4, sessionsSkipped: [], patterns: [] }, {});
    expect(capped.notice).toMatch(/skipped.*5/);
  });

  it("shows matched facets and duplicate tags without pinning actions or facet IDs", () => {
    const target = { targetType: "memory", targetId: "mem_a" };
    const { entries } = knowledge.memory_facet_query({ success: true, results: [
      { ...target, matchedFacets: ["team:api", "priority:high"] },
      { targetType: "action", targetId: "act_1", matchedFacets: ["team:api"] },
      { targetType: "memory", targetId: "sem_1", matchedFacets: ["team:api"] },
      { targetType: "observation", targetId: "obs_1", matchedFacets: ["team:api"] },
      { targetType: "memory", targetId: lesson.id, matchedFacets: ["team:api"] },
    ] }, {});
    expect(entries[0].body).toContain("priority:high");
    expect(entries.map(item => item.source)).toEqual([
      { obsId: "mem_a" }, undefined, undefined, { obsId: "obs_1" }, { lessonId: lesson.id },
    ]);
    const facet = { ...target, id: "fct_1", dimension: "team", value: "api", createdAt };
    const result = knowledge.memory_facet_tag({ success: true, skipped: true, facet }, {});
    expect(result.heading).toMatch(/already/i);
    expect(result.entries[0]).toMatchObject({ body: "team:api", source: { obsId: "mem_a" } });
  });
});

describe("learning", () => {
  it("keeps lesson confidence distinct from recall score and selects only the lesson", () => {
    const result = knowledge.memory_lesson_recall({ success: true, lessons: [
      { ...lesson, score: 0.41 }, { ...lesson, id: "lesson_b", createdAt: updatedAt, source: "crystal" },
    ] }, { query: "deploy" });
    expect(result.initial).toBe("list");
    const first = result.entries[0];
    expect(first).toMatchObject({ group: "manual", meter: { value: 0.8, max: 1 }, source: { lessonId: lesson.id } });
    for (const term of ["Before deploying", "obs_a", "session_b", "deploy", "0.41"]) expect(first.body).toContain(term);
    expect(expansion(first, {})).toBeUndefined();
  });

  it("distinguishes reinforcement, replay and soft deletion", () => {
    const save = knowledge.memory_lesson_save;
    const result = save({ success: true, action: "strengthened", lesson }, {});
    expect(result.heading).toMatch(/strengthened/);
    expect(result.entries[0]).toMatchObject({ time: Date.parse(updatedAt), source: { lessonId: lesson.id } });
    const replay = save({ success: true, action: "unchanged", deleted: true }, { content: lesson.content });
    expect(replay).toMatchObject({ entries: [], notice: expect.stringMatching(/remains deleted/) });
    const deleted = knowledge.memory_lesson_delete({ success: true, lesson: { ...lesson, deleted: true } }, {});
    expect(deleted.entries[0].source).toBeUndefined();
    expect(JSON.stringify(deleted)).not.toContain(lesson.content);
  });

  it("keeps deleted records out of wrapped lists and their timeline", () => {
    const items = [{ ...lesson, lastReinforcedAt: updatedAt }, { ...lesson, deleted: true, content: "Removed" }];
    for (const present of [knowledge.memory_lesson_recall, knowledge.memory_insight_list]) {
      const result = present({ items }, {});
      expect(result.initial).toBe("list");
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0].body).toContain(`Last reinforced: ${updatedAt}`);
      expect(present({ items: [] }, {}).notice).toBeTruthy();
    }
  });

  it("exposes insight evidence without treating a synthesis as a selectable memory", () => {
    const result = knowledge.memory_insight_list({ success: true, insights: [{
      id: "ins_1", title: "Deployments", content: "Check versions", confidence: 0, createdAt,
      sourceConceptCluster: ["release"], sourceMemoryIds: ["sem_a"], sourceLessonIds: [lesson.id], sourceCrystalIds: ["cr_1"],
    }] }, {});
    const [insight] = result.entries;
    expect(insight.source).toBeUndefined();
    expect(insight.meter).toEqual({ value: 0, max: 1 });
    for (const term of ["Check versions", "release", "sem_a", lesson.id, "cr_1"]) expect(insight.body).toContain(term);
  });

  it("reports partial reflection counts and graph limitations, not invented insights", () => {
    const result = knowledge.memory_reflect({
      success: false, newInsights: 0, reinforced: 1, rejectedInsights: 2, failedClusters: 1,
      clusterStrategy: "jaccard", clustersProcessed: 4, outOfTime: true, graph: { status: "timeout", truncated: true },
    }, {});
    expect(result.metrics?.map(metric => metric.value)).toEqual([0, 1, 2]);
    expect(result.notice).toMatch(/failed.*time limit.*Graph/);
    expect(result.notice).toContain("concept overlap");
    expect(result.entries[0].body).toContain("Processed: 4");
  });
});

describe("image, team and save receipts", () => {
  it("keeps cosine scores and captions without copying image bytes, query images or full paths", () => {
    const blob = "data:image/png;base64,SECRET";
    const result = knowledge.memory_vision_search({ success: true, total: 20, results: [
      { imageRef: "/private/path/a.png", observationId: "obs_a", sessionId: "s", score: 0.98, updatedAt },
      { imageRef: blob, imageData: blob, imageDescription: "Login panel", score: -0.2, updatedAt: "invalid" },
      { imageRef: "blob:SECRET", description: `Screenshot: ${blob}`, vector: [1, 2, 3] },
    ] }, { queryImageBase64: blob, queryText: blob });
    expect(result.initial).toBe("list");
    expect(result.entries[0]).toMatchObject({ title: "a.png", source: { obsId: "obs_a", sessionId: "s" } });
    expect(result.entries[1]).toMatchObject({ title: "Login panel", label: expect.stringContaining("-0.200") });
    expect(result.entries[2].title).toBe("Image 3");
    expect(JSON.stringify(result)).not.toMatch(/private|SECRET/);
  });

  it("uses share dates and authors but never promotes team content to personal sources", () => {
    const sharedItem = {
      type: "observation", visibility: "shared", sharedAt: createdAt, sharedBy: "Kai", project: "cedar",
      content: { id: "obs_a", title: "Trace", narrative: "Root cause", facts: ["Timeout"], files: ["api.ts"], imageData: "SECRET" },
    };
    const result = knowledge.memory_team_feed({ total: 8, items: [
      sharedItem, { ...sharedItem, type: "memory", content: { id: "mem_a", content: "Fix" }, sharedAt: updatedAt },
      { ...sharedItem, visibility: "private", content: "SECRET" },
      { content: "SECRET" },
    ] }, {});
    expect(result.initial).toBe("timeline");
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]).toMatchObject({ label: expect.stringContaining("Kai"), body: "Root cause\nTimeout", files: ["api.ts"] });
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(result.entries.every(item => !item.source && !expansion(item, {}))).toBe(true);
    expect(knowledge.memory_team_share({ success: true, sharedItem }, {}).entries).toEqual([result.entries[0]]);
  });

  it("distinguishes the stored memory from an advisory match and a local-only fallback", () => {
    const memory = { id: "mem_a", title: "Stored", files: ["a.ts"], sourceObservationIds: ["obs_1"], forgetAfter: updatedAt };
    const result = knowledge.memory_save({ success: true, memory, similarTo: { id: "mem_b", title: "Similar", similarity: 0.6 } }, {});
    expect(result.entries[0]).toMatchObject({ source: { obsId: "mem_a" }, files: ["a.ts"] });
    expect(result.entries[0].body).toMatch(/obs_1.*Expires.*60%/s);
    const warning = "The in-memory fallback store is lost when the process exits.";
    const local = knowledge.memory_save({ storage: "local", saved: "mem_local", warning }, { content: "SECRET" });
    expect(local.notice).toBe(warning);
    expect(local.entries[0].source).toBeUndefined();
    expect(JSON.stringify(local)).not.toContain("SECRET");
  });

  it("requires a meaningful receipt even if the server returns a success flag", () => {
    const incomplete = { success: true, action: "created", lesson: { id: lesson.id }, sharedItem: { visibility: "shared" } };
    for (const present of [knowledge.memory_team_share, knowledge.memory_lesson_save, knowledge.memory_lesson_delete,
      knowledge.memory_facet_tag, knowledge.memory_save]) {
      expect(present(incomplete, {})).toMatchObject({ entries: [], notice: expect.stringMatching(/not confirmed/) });
    }
    expect(knowledge.memory_team_feed({ plainText: "Team memory not enabled. Set TEAM_ID and USER_ID" }, {}).notice)
      .toBe("Team memory is not enabled.");
    expect(knowledge.memory_vision_search({ success: false, error: "image embeddings disabled (set ...)" }, {}).notice)
      .toMatch(/disabled/);
  });

  it("does not turn failed or unconfirmed responses into successful writes or raw output", () => {
    for (const present of Object.values(knowledge)) {
      for (const data of [{ success: false, error: "SECRET" }, { plainText: "SECRET" }, {}]) {
        const result = present(data, { content: "SECRET" });
        expect(result.entries).toEqual([]);
        expect(result.notice).toBeTruthy();
        expect(JSON.stringify(result)).not.toContain("SECRET");
      }
    }
  });
});
