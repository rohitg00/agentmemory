import { describe, expect, it } from "vitest";
import { maintenance } from "../src/mcp/app/maintenance.js";
import type { Page } from "../src/mcp/app/results.js";

const hidden = "PRIVATE-DATA";
const first = "2026-01-01T00:00:00Z";
const second = "2026-01-02T00:00:00Z";

function metrics(page: Page) {
  return Object.fromEntries((page.metrics ?? []).map(({ label, value }) => [label, value]));
}

function checkPrivacy(page: Page) {
  expect(JSON.stringify(page)).not.toContain(hidden);
  expect(page.entries.every(item => !("source" in item))).toBe(true);
}

describe("maintenance reports", () => {
  it("never confirms an empty response or copies unstructured failures", () => {
    for (const present of Object.values(maintenance)) {
      for (const data of [{}, { plainText: hidden }, { success: false, error: `Error: ${hidden}\n at ${hidden}` }]) {
        const page = present(data, {});
        expect(page.entries).toEqual([]);
        expect(metrics(page)).toEqual({});
        expect(page.notice).toBeTruthy();
        checkPrivacy(page);
      }
    }
  });

  it("groups checks by severity and keeps real zeros, not missing or invalid counts", () => {
    const page = maintenance.memory_diagnose({
      success: true, summary: { pass: 0, fail: 1, warn: "2", fixable: -1 },
      checks: [
        { name: "expired-lease", category: "leases", message: "Lease expired", status: "fail", fixable: true },
        { name: "lesson-bad-confidence", message: `Lesson <private>${hidden}</private>`, status: "warn" },
      ],
    }, {});
    expect(page.entries.map(item => item.group)).toEqual(["fail", "warn"]);
    expect(page.entries[0]).toMatchObject({ title: "Lease expired", label: expect.stringContaining("Fixable") });
    expect(metrics(page)).toEqual({ Passed: 0, Failed: 1 });
    checkPrivacy(page);
  });

  it("distinguishes proposed and applied repairs without echoing lesson fragments", () => {
    const data = { success: true, fixed: 1, skipped: 0, details: [`Reset reinforcements on auto-imported lesson ${hidden}`] };
    const applied = maintenance.memory_heal(data, { dryRun: "false" });
    expect(metrics(applied)).toEqual({ Fixed: 1, Skipped: 0 });
    checkPrivacy(applied);
    for (const preview of [
      maintenance.memory_heal(data, { dryRun: "true" }),
      maintenance.memory_heal({ ...data, details: [`[dry-run] Would unblock action ${hidden}`] }, {}),
    ]) {
      expect(preview.notice).toMatch(/dry run/i);
      expect(metrics(preview)).toEqual({ "Would fix": 1, Skipped: 0 });
      checkPrivacy(preview);
    }
  });

  it("shows the verified record with its citations or session, using only valid dates and scores", () => {
    const page = maintenance.memory_verify({
      success: true, type: "memory", memory: { id: "m", title: "Decision", createdAt: second, strength: 7, content: hidden },
      citationCount: 1, citations: [{ observationId: "o", title: "Evidence", timestamp: first, confidence: 0.75 }],
    }, {});
    expect(page.initial).toBe("timeline");
    expect(page.entries.map(item => item.meter)).toEqual([{ value: 7, max: 10 }, { value: 0.75, max: 1 }]);
    expect(page.entries[0].label).toContain("Strength 7/10");
    expect(page.entries[1].label).toContain("Confidence 75%");
    for (const [strength, expected] of [[0, 0], [0.65, 6.5], [1, 10], [4, 4], [10, 10]]) {
      const [item] = maintenance.memory_verify({ memory: { id: "m", strength } }, {}).entries;
      expect(item.meter).toEqual({ value: expected, max: 10 });
      expect(item.label).toContain(`Strength ${expected}/10`);
    }
    expect(metrics(page)).toEqual({ Citations: 1 });
    checkPrivacy(page);
    const observation = maintenance.memory_verify({
      success: true, type: "observation", observation: { id: "o", timestamp: second, confidence: 2 },
      session: { id: "s", project: "Project", startedAt: "bad" }, citations: [], citationCount: 0,
    }, {});
    expect(observation.entries.map(item => item.group)).toEqual(["Observation", "Session"]);
    expect(observation.entries[0].meter).toBeUndefined();
    expect(observation.initial).toBe("list");
    expect(maintenance.memory_verify({ success: false, error: "not found" }, {}).notice).toMatch(/not found/i);
  });

  it("keeps audit operations and target counts while withholding IDs, queries and log details", () => {
    const event = { operation: "remember", functionId: "mem::remember", timestamp: first,
      userId: hidden, targetIds: [hidden], details: { query: hidden } };
    const page = maintenance.memory_audit({ entries: [event, { ...event, timestamp: second }], legacyFrozen: true }, {});
    expect(page.initial).toBe("timeline");
    expect(page.entries[0]).toMatchObject({ group: "remember", title: "mem::remember", body: "Targets: 1" });
    expect(page.notice).toMatch(/frozen/i);
    checkPrivacy(page);
    expect(maintenance.memory_audit({ items: [event] }, {}).initial).toBe("list");
  });

  it("counts only selected export collections and nested observation buckets, never the payload", () => {
    const page = maintenance.memory_export({
      sessions: [{ id: hidden }], observations: { [hidden]: [{}, {}], other: [{}] }, summaries: [],
      memories: [{ content: hidden }], lessons: [{ content: hidden }], accessLogs: [{ query: hidden }], [hidden]: [1],
      pagination: { total: 8, hasMore: true },
      collectionPagination: { collections: ["sessions", "memories", "accessLogs"], totals: { memories: 12, [hidden]: 42 } },
    }, {});
    expect(page.entries.map(item => item.title)).toEqual(["Sessions", "Observations", "Memories", "Access logs"]);
    expect(page.entries[0].meter).toEqual({ value: 1, max: 8 });
    expect(page.entries[1].label).toBe("3");
    expect(page.entries[2].meter).toEqual({ value: 1, max: 12 });
    expect(metrics(page)).toEqual({ "Records returned": 6 });
    expect(page.notice).toMatch(/more/i);
    checkPrivacy(page);
  });

  it("supports local exports and refuses to present an oversized response as an empty backup", () => {
    const local = maintenance.memory_export({ version: "1", memories: [{ title: hidden }], sessions: [] }, {});
    expect(local.entries.map(item => item.label)).toEqual(["0", "1"]);
    checkPrivacy(local);
    const oversized = maintenance.memory_export({ success: false, oversized: true, bytes: 150, limitBytes: 100, error: hidden }, {});
    expect(metrics(oversized)).toEqual({ Bytes: 150, "Limit (bytes)": 100 });
    expect(oversized.notice).toMatch(/size limit/i);
    checkPrivacy(oversized);
  });

  it.each([
    { label: "empty", memories: [], sessions: [], total: 0 },
    { label: "populated", memories: [{ title: hidden }], sessions: [{ id: hidden }], total: 2 },
  ])("labels $label local fallback exports", ({ memories, sessions, total }) => {
    const page = maintenance.memory_export({ version: "1", memories, sessions }, {});
    expect(metrics(page)).toEqual({ "Records returned": total });
    expect(page.notice).toBe("This export only includes records from the local fallback store. The AgentMemory server was unavailable.");
    checkPrivacy(page);
  });

  it("distinguishes snapshot receipts from no-op responses", () => {
    const page = maintenance.memory_snapshot_create({ success: true, snapshot: {
      id: "snap", createdAt: first, commitHash: "abcdef0123456789", message: hidden, stats: { sessions: 1, graphNodes: 0 },
    } }, {});
    expect(page.entries[0]).toMatchObject({ title: "abcdef012345", time: Date.parse(first) });
    expect(metrics(page)).toEqual({ Sessions: 1, "Graph nodes": 0 });
    checkPrivacy(page);
    for (const message of ["Snapshot already in progress", "No changes to snapshot"]) {
      expect(maintenance.memory_snapshot_create({ success: true, message }, {})).toMatchObject({ entries: [], notice: message });
    }
  });

  it("reports larger files, skipped files and rejected edits without leaking paths or headings", () => {
    const larger = maintenance.memory_compress_file({ success: true, originalChars: 8, compressedChars: 10, filePath: hidden }, {});
    expect(larger.entries[0].title).toContain("added");
    expect(larger.entries[0].meter).toBeUndefined();
    checkPrivacy(larger);
    expect(maintenance.memory_compress_file({ success: true, skipped: true, reason: "file is empty" }, {}).notice).toMatch(/empty/);
    const rejected = maintenance.memory_compress_file({ success: false, error: "compression validation failed", details: [hidden] }, {});
    expect(metrics(rejected)).toEqual({ "Validation errors": 1 });
    checkPrivacy(rejected);
  });

  it("surfaces failed and skipped consolidation stages even on overall success", () => {
    const page = maintenance.memory_consolidate({ success: true, results: {
      semantic: { skipped: true, reason: "fewer than 5 summaries" },
      reflect: { success: false, newInsights: 1, failedClusters: 2 },
      procedural: { cacheHit: true, newProcedures: 0, patternsAnalyzed: 4 },
      decay: { semantic: { scanned: 8, written: 3 } },
      obsidianExport: { success: false, error: hidden }, [hidden]: { success: true },
    } }, {});
    expect(page.entries.map(item => item.group)).toEqual(["Skipped", "Failed", "Cached", "Results", "Failed"]);
    expect(page.entries[3].meter).toEqual({ value: 3, max: 8 });
    expect(page.notice).toMatch(/failed/);
    checkPrivacy(page);
    const disabled = maintenance.memory_consolidate({ success: false, skipped: true, reason: `Consolidation disabled: ${hidden}` }, {});
    expect(disabled.notice).toMatch(/disabled/);
    checkPrivacy(disabled);
  });

  it("shows a semantic batch that was not applied", () => {
    const group = (semantic: object) =>
      maintenance.memory_consolidate({ success: true, results: { semantic } }, {}).entries[0].group;
    expect(group({ newFacts: 0, totalSummaries: 6, applied: false, remaining: 6 })).toBe("Retry pending");
    expect(group({ newFacts: 1, totalSummaries: 30, applied: true, remaining: 5 })).toBe("Results");
  });

  it("summarizes bridge reads, missing files and unchanged writes without revealing content", () => {
    const read = maintenance.memory_claude_bridge_sync({ success: true, content: hidden, sections: { [hidden]: hidden } }, {});
    expect(metrics(read)).toEqual({ Characters: hidden.length, Sections: 1 });
    checkPrivacy(read);
    expect(maintenance.memory_claude_bridge_sync({ success: true, parsed: false, content: "" }, {}).notice).toMatch(/no memory file/i);
    const write = maintenance.memory_claude_bridge_sync({ success: true, changed: false, lines: 0, path: hidden }, {});
    expect(write.entries[0].title).toContain("unchanged");
    checkPrivacy(write);
  });

  it("preserves partial deletion counts and warns when only the local store responded", () => {
    const partial = maintenance.memory_governance_delete({
      success: false, total: 3, deleted: 1, notFound: ["m2"], failed: 1, failures: [{ id: "m3", error: hidden }],
    }, {});
    expect(metrics(partial)).toEqual({ Requested: 3, Deleted: 1, Failed: 1, "Not found": 1 });
    expect(partial.notice).toMatch(/fail/i);
    checkPrivacy(partial);
    const local = maintenance.memory_governance_delete({ requested: 2, deleted: 1, storage: "local", warning: hidden, reason: hidden }, {});
    expect(metrics(local)).toEqual({ Requested: 2, Deleted: 1 });
    expect(local.notice).toMatch(/local fallback/i);
    checkPrivacy(local);
  });

  it("displays peer and note errors as counts, not logs, even on overall success", () => {
    const mesh = maintenance.memory_mesh_sync({ success: true, results: [
      { peerName: "North", pushed: 4, pulled: 0, errors: [hidden] }, { peerId: "p2", pushed: 0, pulled: 2, errors: [] },
    ] }, {});
    expect(mesh.entries[0].body).toContain("Errors: 1");
    expect(mesh.notice).toMatch(/errors/);
    checkPrivacy(mesh);
    const notes = maintenance.memory_obsidian_export({
      success: true, exported: { lessons: 2, crystals: 0, [hidden]: 9 }, errors: [{ error: hidden, path: hidden }], vaultDir: hidden,
    }, {});
    expect(metrics(notes)).toEqual({ Errors: 1 });
    expect(notes.entries.map(item => item.title)).toEqual(["Lessons", "Crystals"]);
    expect(notes.notice).toMatch(/could not/);
    checkPrivacy(notes);
  });

  it("separates the action digest from lessons and outcomes without exposing source actions", () => {
    const page = maintenance.memory_crystallize({ success: true, crystal: {
      narrative: "Released", createdAt: first, filesAffected: ["index.ts"], keyOutcomes: ["Published"],
      lessons: ["Test before shipping"], sourceActionIds: [hidden], logs: hidden,
    } }, {});
    expect(page.entries.map(item => item.group)).toEqual(["Summary", "Outcome", "Lesson"]);
    expect(page.entries[0].files).toEqual(["index.ts"]);
    expect(metrics(page)).toEqual({ Actions: 1, Files: 1 });
    checkPrivacy(page);
  });
});
