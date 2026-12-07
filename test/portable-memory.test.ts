import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import Schema from "typebox/schema";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { registerExportImportFunction } from "../src/functions/export-import.js";
import { registerGovernanceFunction } from "../src/functions/governance.js";
import { registerLessonsFunctions } from "../src/functions/lessons.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { registerMcpEndpoints } from "../src/mcp/server.js";
import { recordAudit } from "../src/functions/audit.js";
import { deleteMemoryUnderLock } from "../src/state/memory-utils.js";
import { PORTABLE_FORMAT, type PortableDocument, type PortableRecord } from "../src/functions/portable-memory.js";
import { getSearchIndex } from "../src/functions/search.js";
import { KV, fingerprintId } from "../src/state/schema.js";
import { VERSION } from "../src/version.js";
import type {
  CompressedObservation,
  Lesson,
  Memory,
  MemoryRelation,
  Session,
  SessionSummary,
} from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const AUTH_VALUE = ["portable", "test", "auth"].join("-");
const FAKE_KEY = "abcdefghijklmnopqrstuvwxyz" + "0123456789";
const schema = JSON.parse(
  readFileSync(new URL("../docs/spec/portable-agent-memory.schema.json", import.meta.url), "utf8"),
);
const validator = Schema.Compile(schema);

function schemaErrors(doc: unknown): unknown[] {
  return validator.Check(doc) ? [] : [...validator.Errors(doc)];
}

const session: Session = {
  id: "ses_1",
  project: "billing",
  cwd: "/work/billing",
  startedAt: "2026-11-30T09:00:00.000Z",
  endedAt: "2026-11-30T10:00:00.000Z",
  status: "completed",
  observationCount: 1,
  agentId: "claude-code",
};

const summary: SessionSummary = {
  sessionId: "ses_1",
  project: "billing",
  createdAt: "2026-11-30T10:00:00.000Z",
  title: "Moved to pnpm",
  narrative: "Switched the workspace to pnpm.",
  keyDecisions: ["Use pnpm"],
  filesModified: ["package.json"],
  concepts: ["pnpm"],
  observationCount: 1,
};

const observation: CompressedObservation = {
  id: "obs_1",
  sessionId: "ses_1",
  timestamp: "2026-11-30T09:10:00.000Z",
  type: "command_run",
  title: "pnpm install",
  facts: ["install passed"],
  narrative: "Ran pnpm install",
  concepts: ["pnpm"],
  files: ["pnpm-lock.yaml"],
  importance: 6,
  source: { hookType: "post_tool_use", originalBytes: 40, truncated: false, toolName: "Bash", toolInput: "raw-tool-payload" },
  imageData: "data:image/png;base64,AAAA",
};

const kept: Memory = {
  id: "mem_keep",
  createdAt: "2026-11-30T09:12:44.000Z",
  updatedAt: "2026-12-02T16:05:10.000Z",
  type: "preference",
  title: "Use pnpm, not npm",
  content: "This repo uses pnpm workspaces. Run pnpm install.",
  concepts: ["pnpm", "tooling"],
  files: ["package.json"],
  sessionIds: ["ses_1"],
  strength: 8,
  version: 2,
  supersedes: ["mem_old"],
  relatedIds: ["mem_old"],
  isLatest: true,
  agentId: "claude-code",
  project: "billing",
  origin: { channel: "user", capturedAt: "2026-11-30T09:12:44.000Z" },
};

const older: Memory = {
  id: "mem_old",
  createdAt: "2026-11-01T09:00:00.000Z",
  updatedAt: "2026-12-02T16:05:10.000Z",
  type: "preference",
  title: "Use npm",
  content: "Run npm install.",
  concepts: [],
  files: [],
  sessionIds: [],
  strength: 5,
  version: 1,
  isLatest: false,
  origin: { channel: "agent", capturedAt: "2026-11-01T09:00:00.000Z" },
};

const leaky: Memory = {
  id: "mem_leaky",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  type: "fact",
  title: "Deploy key",
  content: `deploy with ${"api"}_key=${FAKE_KEY}`,
  concepts: [],
  files: [],
  sessionIds: [],
  strength: 6,
  version: 1,
  isLatest: true,
  imageData: "data:image/png;base64,BBBB",
};

const forgotten: Memory = {
  id: "mem_forgotten",
  createdAt: "2026-12-03T00:00:00.000Z",
  updatedAt: "2026-12-03T00:00:00.000Z",
  type: "fact",
  title: "Private",
  content: "Something the user asked to forget",
  concepts: [],
  files: [],
  sessionIds: [],
  strength: 5,
  version: 1,
  isLatest: true,
};

const lesson: Lesson = {
  id: "lsn_1",
  content: "Run the migration before the seed script.",
  context: "seed failed on a fresh clone",
  confidence: 0.7,
  reinforcements: 2,
  source: "manual",
  sourceIds: [],
  project: "billing",
  tags: ["database"],
  createdAt: "2026-12-01T11:00:00.000Z",
  updatedAt: "2026-12-01T11:00:00.000Z",
  decayRate: 0.05,
};

const droppedLesson: Lesson = {
  ...lesson,
  id: "lsn_dropped",
  content: "A lesson the user deleted.",
  tags: [],
};

const relation: MemoryRelation = {
  type: "supersedes",
  sourceId: "mem_keep",
  targetId: "mem_old",
  createdAt: "2026-12-02T16:05:10.000Z",
  confidence: 0.9,
};

type Kv = ReturnType<typeof mockKV>;
type Sdk = ReturnType<typeof mockSdk>;

function setup(): { kv: Kv; sdk: Sdk } {
  const kv = mockKV();
  const sdk = mockSdk();
  registerExportImportFunction(sdk as never, kv as never);
  registerGovernanceFunction(sdk as never, kv as never);
  registerLessonsFunctions(sdk as never, kv as never);
  return { kv, sdk };
}

async function seed(kv: Kv): Promise<void> {
  await kv.set(KV.sessions, session.id, session);
  await kv.set(KV.summaries, summary.sessionId, summary);
  await kv.set(KV.observations(session.id), observation.id, observation);
  for (const memory of [kept, older, leaky, forgotten]) await kv.set(KV.memories, memory.id, structuredClone(memory));
  for (const row of [lesson, droppedLesson]) await kv.set(KV.lessons, row.id, structuredClone(row));
  await kv.set(KV.relations, "rel_abc", relation);
}

async function seedAndForget(kv: Kv, sdk: Sdk): Promise<void> {
  await seed(kv);
  await sdk.trigger("mem::governance-delete", { memoryIds: [forgotten.id], reason: "user asked" });
  await sdk.trigger("mem::lesson-delete", { lessonId: droppedLesson.id });
}

async function exportPortable(sdk: Sdk, extra: Record<string, unknown> = {}): Promise<PortableDocument> {
  return (await sdk.trigger("mem::export", { format: PORTABLE_FORMAT, ...extra })) as PortableDocument;
}

function byKind(doc: PortableDocument, kind: PortableRecord["kind"]): PortableRecord[] {
  return doc.records.filter((record) => record.kind === kind);
}

function withoutImage(memory: Memory): Memory {
  const { imageData: _imageData, ...rest } = memory;
  return rest as Memory;
}

beforeEach(() => {
  getSearchIndex().clear();
});

describe("default export stays agentmemory's own format", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is byte-identical to the documented export shape when format is absent", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T12:00:00.000Z"));
    const { kv, sdk } = setup();
    await seed(kv);

    const result = await sdk.trigger("mem::export", {});
    const expected = {
      version: VERSION,
      exportedAt: "2026-12-07T12:00:00.000Z",
      sessions: [session],
      observations: { ses_1: [observation] },
      memories: [kept, older, leaky, forgotten],
      summaries: [summary],
      lessons: [lesson, droppedLesson],
    };

    expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
    expect(JSON.stringify(await sdk.trigger("mem::export", undefined))).toBe(JSON.stringify(expected));
  });

  it("refuses a format it does not know instead of guessing", async () => {
    const { sdk } = setup();
    const result = (await sdk.trigger("mem::export", { format: "letta-af" })) as { success: boolean; error: string };
    expect(result.success).toBe(false);
    expect(result.error).toContain("Unsupported export format");
  });
});

describe("portable export", () => {
  it("validates against the published JSON Schema", async () => {
    const { kv, sdk } = setup();
    await seedAndForget(kv, sdk);

    const doc = await exportPortable(sdk);
    const full = await exportPortable(sdk, { include: "sessions,observations" });

    expect(schemaErrors(doc)).toEqual([]);
    expect(schemaErrors(full)).toEqual([]);
    expect(doc.format).toBe(PORTABLE_FORMAT);
    expect(doc.version).toBe("0.1");
    expect(doc.producer).toEqual({ name: "agentmemory", version: VERSION });
  });

  it("validates the example document in the spec", () => {
    const spec = readFileSync(new URL("../docs/spec/portable-agent-memory.md", import.meta.url), "utf8");
    const example = /```json\n([\s\S]*?)\n```/.exec(spec)?.[1];
    expect(example).toBeDefined();
    expect(schemaErrors(JSON.parse(example!))).toEqual([]);
  });

  it("leaves sessions and observations out unless asked, and says so", async () => {
    const { kv, sdk } = setup();
    await seed(kv);

    const doc = await exportPortable(sdk);
    expect(byKind(doc, "session")).toEqual([]);
    expect(byKind(doc, "observation")).toEqual([]);
    expect(doc.redaction?.omittedKinds).toEqual(["sessions", "observations"]);

    const full = await exportPortable(sdk, { include: ["sessions", "observations"] });
    expect(byKind(full, "session").map((record) => record.id)).toEqual(["ses_1"]);
    expect(byKind(full, "observation").map((record) => record.id)).toEqual(["obs_1"]);
    expect(full.redaction?.omittedKinds).toEqual([]);
  });

  it("rejects include names outside the spec", async () => {
    const { sdk } = setup();
    const result = (await sdk.trigger("mem::export", { format: PORTABLE_FORMAT, include: "audit" })) as {
      success: boolean;
      error: string;
    };
    expect(result.success).toBe(false);
    expect(result.error).toContain("Unsupported include");
  });

  it("strips known secrets, inline images and raw tool payloads", async () => {
    const { kv, sdk } = setup();
    await seed(kv);

    const doc = await exportPortable(sdk, { include: "observations" });
    const text = JSON.stringify(doc);

    expect(text).not.toContain(FAKE_KEY);
    expect(byKind(doc, "memory").find((record) => record.id === "mem_leaky")?.text).toContain("[REDACTED_SECRET]");
    expect(doc.redaction?.recordsChanged).toBeGreaterThanOrEqual(1);
    expect(text).not.toContain("base64");
    expect(text).not.toContain("raw-tool-payload");
    expect(byKind(doc, "observation")[0]?.["x-agentmemory"]).not.toHaveProperty("source");
    expect(byKind(doc, "observation")[0]?.provenance?.tool).toBe("Bash");
  });

  it("exports content-free tombstones for forgotten memories and deleted lessons", async () => {
    const { kv, sdk } = setup();
    await seedAndForget(kv, sdk);

    const doc = await exportPortable(sdk);
    const tombstones = doc.records.filter((record) => record.deletedAt);

    expect(tombstones.map((record) => `${record.kind}:${record.id}`).sort()).toEqual([
      "lesson:lsn_dropped",
      "memory:mem_forgotten",
    ]);
    for (const tombstone of tombstones) {
      expect(Object.keys(tombstone).sort()).toEqual(["createdAt", "deletedAt", "id", "kind"]);
    }
    expect(JSON.stringify(doc)).not.toContain("asked to forget");
    expect(JSON.stringify(doc)).not.toContain("A lesson the user deleted");
  });

  it("does not read observations for a sessions-only export", async () => {
    const { kv, sdk } = setup();
    await seed(kv);
    const scopes: string[] = [];
    const list = kv.list.bind(kv);
    kv.list = (async (scope: string) => {
      scopes.push(scope);
      return list(scope);
    }) as typeof kv.list;

    const doc = await exportPortable(sdk, { include: "sessions" });
    expect(byKind(doc, "session")).toHaveLength(1);
    expect(scopes).not.toContain(KV.observations("ses_1"));
  });

  it("pages and selects relations and tombstones like the other kinds", async () => {
    const { kv, sdk } = setup();
    await seedAndForget(kv, sdk);

    const onlyRelations = await exportPortable(sdk, { collections: "relations" });
    expect(onlyRelations.records.map((record) => record.kind)).toEqual(["relation"]);
    const lessonsOnly = await exportPortable(sdk, { collections: "lessons" });
    expect(lessonsOnly.records.every((record) => record.kind === "lesson")).toBe(true);
    const beyond = await exportPortable(sdk, { collectionLimit: 1, collectionOffset: 5 });
    expect(beyond.records.filter((record) => record.kind === "relation" || (record.kind === "memory" && record.deletedAt))).toEqual([]);
  });

  it("keeps observations when collections leaves sessions out", async () => {
    const { kv, sdk } = setup();
    await seed(kv);
    const doc = await exportPortable(sdk, { include: "observations", collections: "memories" });
    expect(byKind(doc, "observation").map((record) => record.id)).toEqual(["obs_1"]);
    expect(byKind(doc, "session")).toEqual([]);
  });

  it("rejects a tombstone that carries content or extensions", () => {
    const base = { format: PORTABLE_FORMAT, version: "0.1", exportedAt: "2026-12-07T00:00:00.000Z", producer: { name: "x" } };
    const tombstone = { id: "m", kind: "memory", createdAt: "2026-12-07T00:00:00.000Z", deletedAt: "2026-12-07T00:00:00.000Z" };
    expect(schemaErrors({ ...base, records: [tombstone] })).toEqual([]);
    expect(schemaErrors({ ...base, records: [{ ...tombstone, "x-agentmemory": { content: "secret" } }] })).not.toEqual([]);
    expect(schemaErrors({ ...base, records: [{ ...tombstone, category: "fact" }] })).not.toEqual([]);
  });

  it("pages tombstones, deleted lessons included, with honest paging metadata", async () => {
    const { kv, sdk } = setup();
    await seedAndForget(kv, sdk);

    const first = await exportPortable(sdk, { collections: "tombstones", collectionLimit: 1 });
    const second = await exportPortable(sdk, { collections: "tombstones", collectionLimit: 1, collectionOffset: 1 });
    const pages = [first, second].map((doc) => doc["x-agentmemory"]?.collectionPagination as Record<string, unknown>);

    expect([...first.records, ...second.records].map((record) => `${record.kind}:${record.id}`).sort()).toEqual([
      "lesson:lsn_dropped",
      "memory:mem_forgotten",
    ]);
    expect(pages[0]).toMatchObject({ collections: ["tombstones"], totals: { tombstones: 2 }, hasMore: true });
    expect(pages[1]).toMatchObject({ hasMore: false });
  });

  it("leaves session records out when collections excludes them", async () => {
    const { kv, sdk } = setup();
    await seed(kv);
    const doc = await exportPortable(sdk, { include: "sessions,observations", collections: "memories" });
    expect(byKind(doc, "session")).toEqual([]);
    expect(byKind(doc, "observation").map((record) => record.id)).toEqual(["obs_1"]);
  });

  it("exports one relation per edge, keeping the strongest", async () => {
    const { kv, sdk } = setup();
    await kv.set(KV.relations, "rel_weak", { ...relation, confidence: 0.3 });
    await kv.set(KV.relations, "rel_strong", { ...relation, confidence: 0.9 });
    const doc = await exportPortable(sdk);
    expect(byKind(doc, "relation")).toEqual([expect.objectContaining({ confidence: 0.9 })]);
  });

  it("normalizes fractional paging values the same way as the native export", async () => {
    const { kv, sdk } = setup();
    await seed(kv);
    const doc = await exportPortable(sdk, { collections: "memories", collectionLimit: 1.5, collectionOffset: 1.5 });
    expect(byKind(doc, "memory").map((record) => record.id)).toEqual(["mem_old"]);
    expect(doc["x-agentmemory"]?.collectionPagination).toMatchObject({ offset: 1, limit: 1, hasMore: true });
  });

  it("treats a page size below one as no paging", async () => {
    const { kv, sdk } = setup();
    await seedAndForget(kv, sdk);
    const doc = await exportPortable(sdk, { collectionLimit: 0.5 });
    expect(byKind(doc, "memory").filter((record) => !record.deletedAt)).toHaveLength(3);
    expect(doc.records.filter((record) => record.deletedAt)).toHaveLength(2);
    expect(doc["x-agentmemory"]).toBeUndefined();
  });

  it("scrubs secrets that sit in dictionary keys", async () => {
    const { kv, sdk } = setup();
    await kv.set(KV.memories, "mem_keys", {
      ...structuredClone(kept),
      id: "mem_keys",
      consolidationKeys: { [`${"api"}_key=${FAKE_KEY}`]: "x" },
    });
    const doc = await exportPortable(sdk);
    expect(JSON.stringify(doc)).not.toContain(FAKE_KEY);
  });

  it("does not export routine evictions as tombstones", async () => {
    const { kv, sdk } = setup();
    await seed(kv);
    await kv.delete(KV.memories, forgotten.id);
    await recordAudit(kv as never, "delete", "mem::evict", [forgotten.id], { resource: "memory" });

    const doc = await exportPortable(sdk);
    expect(doc.records.filter((record) => record.deletedAt && record.kind === "memory")).toEqual([]);
  });
});

describe("portable import", () => {
  it("round-trips memories, lessons, relations, provenance and tombstones", async () => {
    const source = setup();
    await seedAndForget(source.kv, source.sdk);
    const doc = await exportPortable(source.sdk, { include: "sessions,observations" });

    const target = setup();
    await target.kv.set(KV.memories, forgotten.id, structuredClone(forgotten));
    await target.kv.set(KV.lessons, droppedLesson.id, structuredClone(droppedLesson));
    const result = (await target.sdk.trigger("mem::import", { exportData: doc })) as Record<string, unknown>;

    expect(result).toMatchObject({ success: true, format: PORTABLE_FORMAT, memories: 3, relations: 1, tombstonesApplied: 2 });

    const memories = await target.kv.list<Memory>(KV.memories);
    expect(memories.map((memory) => memory.id).sort()).toEqual(["mem_keep", "mem_leaky", "mem_old"]);
    expect(await target.kv.get(KV.memories, "mem_keep")).toEqual(kept);
    expect(await target.kv.get(KV.memories, "mem_old")).toEqual(older);
    const importedLeaky = await target.kv.get<Memory>(KV.memories, "mem_leaky");
    expect(withoutImage({ ...importedLeaky!, content: leaky.content })).toEqual({
      ...withoutImage(leaky),
      origin: { channel: "import", capturedAt: leaky.createdAt, detail: "portable-agent-memory:agentmemory" },
    });
    expect(importedLeaky!.content).toContain("[REDACTED_SECRET]");

    expect(await target.kv.get(KV.lessons, "lsn_1")).toEqual(lesson);
    expect((await target.kv.get<Lesson>(KV.lessons, "lsn_dropped"))?.deleted).toBe(true);

    expect(await target.kv.list<MemoryRelation>(KV.relations)).toEqual([relation]);

    expect(await target.kv.get(KV.sessions, "ses_1")).toEqual(session);
    expect(await target.kv.get(KV.summaries, "ses_1")).toEqual(summary);
    const importedObservation = await target.kv.get<CompressedObservation>(KV.observations("ses_1"), "obs_1");
    const { source: _source, imageData: _image, ...portableObservation } = observation;
    expect(importedObservation).toMatchObject(portableObservation);
  });

  it("does not duplicate on re-import", async () => {
    const source = setup();
    await seedAndForget(source.kv, source.sdk);
    const doc = await exportPortable(source.sdk);

    const target = setup();
    await target.sdk.trigger("mem::import", { exportData: structuredClone(doc) });
    await target.sdk.trigger("mem::import", { exportData: structuredClone(doc) });

    expect(await target.kv.list(KV.memories)).toHaveLength(3);
    expect(await target.kv.list(KV.lessons)).toHaveLength(1);
    expect(await target.kv.list(KV.relations)).toHaveLength(1);
  });

  it("does not resurrect a forgotten memory from an older document", async () => {
    const source = setup();
    await seed(source.kv);
    const before = await exportPortable(source.sdk);
    await source.sdk.trigger("mem::governance-delete", { memoryIds: [forgotten.id] });
    await source.sdk.trigger("mem::lesson-delete", { lessonId: droppedLesson.id });

    const result = (await source.sdk.trigger("mem::import", { exportData: before })) as Record<string, unknown>;

    expect(result.success).toBe(true);
    expect(await source.kv.get(KV.memories, forgotten.id)).toBeNull();
    expect((await source.kv.get<Lesson>(KV.lessons, droppedLesson.id))?.deleted).toBe(true);
    expect(result.recordsSkipped).toMatchObject({ tombstoned: 2 });
  });

  it("remembers a tombstone for an item it never held", async () => {
    const { kv, sdk } = setup();
    const envelope = {
      format: PORTABLE_FORMAT,
      version: "0.1",
      exportedAt: "2026-12-07T00:00:00.000Z",
      producer: { name: "other-tool" },
    };
    await sdk.trigger("mem::import", {
      exportData: {
        ...envelope,
        records: [
          { id: "7", kind: "memory", createdAt: "2026-12-06T00:00:00.000Z", deletedAt: "2026-12-06T00:00:00.000Z" },
          { id: "l7", kind: "lesson", createdAt: "2026-12-06T00:00:00.000Z", deletedAt: "2026-12-06T00:00:00.000Z" },
        ],
      },
    });
    const result = (await sdk.trigger("mem::import", {
      exportData: {
        ...envelope,
        records: [
          { id: "7", kind: "memory", createdAt: "2026-12-01T00:00:00.000Z", text: "older copy" },
          { id: "l7", kind: "lesson", createdAt: "2026-12-01T00:00:00.000Z", text: "older lesson" },
        ],
      },
    })) as Record<string, unknown>;

    expect(result.recordsSkipped).toMatchObject({ tombstoned: 2 });
    expect(await kv.list(KV.memories)).toEqual([]);
    expect(await kv.list(KV.lessons)).toEqual([]);
    const doc = await exportPortable(sdk);
    expect(doc.records.map((record) => `${record.kind}:${record.id}:${Boolean(record.deletedAt)}`).sort()).toEqual([
      `lesson:${fingerprintId("lsn", JSON.stringify(["other-tool", "l7"]))}:true`,
      `memory:${fingerprintId("mem", JSON.stringify(["other-tool", "7"]))}:true`,
    ]);
  });

  it("lets a tombstone win over a live record with the same id in one document", async () => {
    const { kv, sdk } = setup();
    const doc: PortableDocument = {
      format: PORTABLE_FORMAT,
      version: "0.1",
      exportedAt: "2026-12-07T00:00:00.000Z",
      producer: { name: "agentmemory" },
      records: [
        { id: "mem_x", kind: "memory", createdAt: "2026-12-05T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z", text: "live" },
        { id: "mem_x", kind: "memory", createdAt: "2026-12-01T00:00:00.000Z", deletedAt: "2026-12-01T00:00:00.000Z" },
      ],
    };

    const result = (await sdk.trigger("mem::import", { exportData: doc })) as Record<string, unknown>;
    expect(result).toMatchObject({ success: true, recordsSkipped: { tombstoned: 1 } });
    expect(await kv.get(KV.memories, "mem_x")).toBeNull();

    await sdk.trigger("mem::import", { exportData: { ...doc, records: [doc.records[0]] } });
    expect(await kv.get(KV.memories, "mem_x")).toBeNull();
  });

  it("rejects an unknown major version", async () => {
    const { kv, sdk } = setup();
    for (const version of ["1.0", "2.3", "one"]) {
      const result = (await sdk.trigger("mem::import", {
        exportData: {
          format: PORTABLE_FORMAT,
          version,
          exportedAt: "2026-12-07T00:00:00.000Z",
          producer: { name: "agentmemory" },
          records: [{ id: "mem_v", kind: "memory", createdAt: "2026-12-07T00:00:00.000Z", text: "x" }],
        },
      })) as { success: boolean; error: string };
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/major version|MAJOR\.MINOR/);
    }
    expect(await kv.list(KV.memories)).toEqual([]);
  });

  it("accepts a newer minor version and skips kinds it does not know", async () => {
    const { kv, sdk } = setup();
    const result = (await sdk.trigger("mem::import", {
      exportData: {
        format: PORTABLE_FORMAT,
        version: "0.7",
        exportedAt: "2026-12-07T00:00:00.000Z",
        producer: { name: "agentmemory" },
        records: [
          { id: "mem_n", kind: "memory", createdAt: "2026-12-07T00:00:00.000Z", text: "kept", futureField: 1 },
          { id: "goal_1", kind: "goal", createdAt: "2026-12-07T00:00:00.000Z", text: "unknown kind" },
          { id: "proto_1", kind: "toString", createdAt: "2026-12-07T00:00:00.000Z", text: "prototype key" },
        ],
      },
    })) as Record<string, unknown>;

    expect(result.success).toBe(true);
    expect(result.recordsSkipped).toMatchObject({ unknownKind: 2 });
    expect((await kv.get<Memory>(KV.memories, "mem_n"))?.content).toBe("kept");
    expect(await kv.get(KV.memories, "mem_n")).not.toHaveProperty("futureField");
  });

  it("ignores other vendors' x- fields and restores its own", async () => {
    const { kv, sdk } = setup();
    const result = (await sdk.trigger("mem::import", {
      exportData: {
        format: PORTABLE_FORMAT,
        version: "0.1",
        exportedAt: "2026-12-07T00:00:00.000Z",
        producer: { name: "agentmemory", "x-acme": { build: 7 } },
        "x-acme": { cursor: "abc" },
        records: [
          {
            id: "mem_vendor",
            kind: "memory",
            createdAt: "2026-12-07T00:00:00.000Z",
            text: "vendor fields",
            provenance: { agent: "codex", "x-acme": { trace: "t1" } },
            "x-acme": { score: 99 },
            "x-agentmemory": { version: 4, isLatest: true, strength: 9, parentId: "mem_parent" },
          },
        ],
      },
    })) as Record<string, unknown>;

    expect(result.success).toBe(true);
    const stored = await kv.get<Memory & Record<string, unknown>>(KV.memories, "mem_vendor");
    expect(stored).toMatchObject({ version: 4, strength: 9, parentId: "mem_parent", agentId: "codex" });
    expect(JSON.stringify(stored)).not.toContain("acme");
    expect(JSON.stringify(stored)).not.toContain("x-agentmemory");
  });

  it("maps a foreign producer's ids deterministically, relations included", async () => {
    const { kv, sdk } = setup();
    const doc = {
      format: PORTABLE_FORMAT,
      version: "0.1",
      exportedAt: "2026-12-07T00:00:00.000Z",
      producer: { name: "other-tool", version: "3.1" },
      scope: { project: "billing" },
      records: [
        { id: "1", kind: "memory", createdAt: "2026-12-07T00:00:00.000Z", text: "User prefers tabs", category: "preference", confidence: 0.9 },
        { id: "2", kind: "memory", createdAt: "2026-12-07T00:00:00.000Z", text: "User prefers spaces", category: "opinion" },
        { id: "r1", kind: "relation", createdAt: "2026-12-07T00:00:00.000Z", from: "1", to: "2", relationType: "contradicts" },
      ],
    };

    await sdk.trigger("mem::import", { exportData: structuredClone(doc) });
    await sdk.trigger("mem::import", { exportData: structuredClone(doc) });

    const first = fingerprintId("mem", JSON.stringify(["other-tool", "1"]));
    const second = fingerprintId("mem", JSON.stringify(["other-tool", "2"]));
    const memories = await kv.list<Memory>(KV.memories);
    expect(memories.map((memory) => memory.id).sort()).toEqual([first, second].sort());
    expect(await kv.get(KV.memories, first)).toMatchObject({
      type: "preference",
      strength: 9,
      project: "billing",
      isLatest: true,
      origin: { channel: "import", detail: "portable-agent-memory:other-tool" },
    });
    expect((await kv.get<Memory>(KV.memories, second))?.type).toBe("fact");
    expect(await kv.list(KV.relations)).toEqual([
      expect.objectContaining({ sourceId: first, targetId: second, type: "contradicts" }),
    ]);
  });

  it("keeps producer and id apart when deriving local ids", async () => {
    const { kv, sdk } = setup();
    const record = (id: string) => ({ id, kind: "memory", createdAt: "2026-12-07T00:00:00.000Z", text: id });
    const envelope = { format: PORTABLE_FORMAT, version: "0.1", exportedAt: "2026-12-07T00:00:00.000Z" };
    await sdk.trigger("mem::import", { exportData: { ...envelope, producer: { name: "a:b" }, records: [record("c")] } });
    await sdk.trigger("mem::import", { exportData: { ...envelope, producer: { name: "a" }, records: [record("b:c")] } });
    expect(await kv.list(KV.memories)).toHaveLength(2);
  });

  it("ignores a deletion flag smuggled in a live lesson's extension", async () => {
    const { kv, sdk } = setup();
    await kv.set(KV.lessons, lesson.id, structuredClone(lesson));
    await sdk.trigger("mem::import", {
      exportData: {
        format: PORTABLE_FORMAT,
        version: "0.1",
        exportedAt: "2026-12-07T00:00:00.000Z",
        producer: { name: "agentmemory" },
        records: [{ id: lesson.id, kind: "lesson", createdAt: lesson.createdAt, text: lesson.content, "x-agentmemory": { deleted: true } }],
      },
    });
    expect(await kv.get<Lesson>(KV.lessons, lesson.id)).not.toHaveProperty("deleted");
  });

  it("drops an incomplete session summary but keeps the session", async () => {
    const { kv, sdk } = setup();
    await sdk.trigger("mem::import", {
      exportData: {
        format: PORTABLE_FORMAT,
        version: "0.1",
        exportedAt: "2026-12-07T00:00:00.000Z",
        producer: { name: "agentmemory" },
        records: [{ id: "ses_9", kind: "session", createdAt: "2026-12-07T00:00:00.000Z", "x-agentmemory": { sessionSummary: { title: "only a title" } } }],
      },
    });
    expect(await kv.get(KV.sessions, "ses_9")).toMatchObject({ id: "ses_9", status: "completed" });
    expect(await kv.get(KV.summaries, "ses_9")).toBeNull();
  });

  it("keeps observations without a session record visible to the next export", async () => {
    const { kv, sdk } = setup();
    await sdk.trigger("mem::import", {
      exportData: {
        format: PORTABLE_FORMAT,
        version: "0.1",
        exportedAt: "2026-12-07T00:00:00.000Z",
        producer: { name: "agentmemory" },
        records: [{ id: "obs_9", kind: "observation", createdAt: "2026-12-07T00:00:00.000Z", text: "ran tests", provenance: { sessionId: "ses_orphan" } }],
      },
    });
    expect(await kv.get(KV.sessions, "ses_orphan")).toMatchObject({ project: "imported", observationCount: 1 });
    const doc = await exportPortable(sdk, { include: "observations" });
    expect(byKind(doc, "observation").map((record) => record.id)).toEqual(["obs_9"]);
  });

  it("reports tombstones it could not apply and does not audit them", async () => {
    const { kv, sdk } = setup();
    await kv.set(KV.memories, forgotten.id, structuredClone(forgotten));
    sdk.fns.set("mem::governance-delete", async () => ({ success: false, deleted: 0, failures: [{ id: forgotten.id, error: "delete_failed" }] }));

    const result = (await sdk.trigger("mem::import", {
      exportData: {
        format: PORTABLE_FORMAT,
        version: "0.1",
        exportedAt: "2026-12-07T00:00:00.000Z",
        producer: { name: "agentmemory" },
        records: [{ id: forgotten.id, kind: "memory", createdAt: forgotten.createdAt, deletedAt: "2026-12-07T00:00:00.000Z" }],
      },
    })) as Record<string, unknown>;

    expect(result).toMatchObject({ success: false, tombstoneFailures: [forgotten.id] });
    expect(await kv.get(KV.memories, forgotten.id)).not.toBeNull();
    const doc = await exportPortable(sdk);
    expect(doc.records.filter((record) => record.deletedAt)).toEqual([]);
  });

  it("counts tombstones of kinds it cannot delete", async () => {
    const { sdk } = setup();
    const result = (await sdk.trigger("mem::import", {
      exportData: {
        format: PORTABLE_FORMAT,
        version: "0.1",
        exportedAt: "2026-12-07T00:00:00.000Z",
        producer: { name: "agentmemory" },
        records: [{ id: "ses_x", kind: "session", createdAt: "2026-12-07T00:00:00.000Z", deletedAt: "2026-12-07T00:00:00.000Z" }],
      },
    })) as Record<string, unknown>;
    expect(result.recordsSkipped).toMatchObject({ unsupportedTombstones: 1 });
  });

  it("serializes concurrent portable imports so a tombstone is not undone", async () => {
    const { kv, sdk } = setup();
    const envelope = { format: PORTABLE_FORMAT, version: "0.1", exportedAt: "2026-12-07T00:00:00.000Z", producer: { name: "agentmemory" } };
    await Promise.all([
      sdk.trigger("mem::import", { exportData: { ...envelope, records: [{ id: "mem_race", kind: "memory", createdAt: "2026-12-01T00:00:00.000Z", text: "old" }] } }),
      sdk.trigger("mem::import", { exportData: { ...envelope, records: [{ id: "mem_race", kind: "memory", createdAt: "2026-12-01T00:00:00.000Z", deletedAt: "2026-12-02T00:00:00.000Z" }] } }),
    ]);
    const third = (await sdk.trigger("mem::import", {
      exportData: { ...envelope, records: [{ id: "mem_race", kind: "memory", createdAt: "2026-12-01T00:00:00.000Z", text: "old" }] },
    })) as Record<string, unknown>;
    expect(await kv.get(KV.memories, "mem_race")).toBeNull();
    expect(third.recordsSkipped).toMatchObject({ tombstoned: 1 });
  });

  it("deletes again a memory that was forgotten while the import was writing", async () => {
    const { kv, sdk } = setup();
    await seed(kv);
    const doc = await exportPortable(sdk, { include: "sessions" });
    const set = kv.set.bind(kv);
    let fired = false;
    kv.set = (async (scope: string, key: string, value: unknown) => {
      if (!fired && scope === KV.sessions) {
        fired = true;
        await sdk.trigger("mem::governance-delete", { memoryIds: [kept.id] });
      }
      return set(scope, key, value);
    }) as typeof kv.set;

    const result = (await sdk.trigger("mem::import", { exportData: doc })) as Record<string, unknown>;

    expect(fired).toBe(true);
    expect(result.success).toBe(true);
    expect(await kv.get(KV.memories, kept.id)).toBeNull();
  });

  it("does not erase a lesson the user saved again after a mid-import delete", async () => {
    const { kv, sdk } = setup();
    const doc = {
      format: PORTABLE_FORMAT,
      version: "0.1",
      exportedAt: "2026-12-07T00:00:00.000Z",
      producer: { name: "agentmemory" },
      records: [{ id: lesson.id, kind: "lesson", createdAt: lesson.createdAt, updatedAt: lesson.updatedAt, text: lesson.content }],
    };
    const set = kv.set.bind(kv);
    let fired = false;
    kv.set = (async (scope: string, key: string, value: unknown) => {
      const result = await set(scope, key, value);
      if (!fired && (value as { operation?: string } | null)?.operation === "import") {
        fired = true;
        await sdk.trigger("mem::lesson-delete", { lessonId: lesson.id });
        await set(KV.lessons, lesson.id, { ...lesson, content: "saved again", updatedAt: "2026-12-08T00:00:00.000Z" });
      }
      return result;
    }) as typeof kv.set;

    await sdk.trigger("mem::import", { exportData: doc });

    expect(fired).toBe(true);
    expect(await kv.get(KV.lessons, lesson.id)).toMatchObject({ content: "saved again" });
    expect(await kv.get<Lesson>(KV.lessons, lesson.id)).not.toHaveProperty("deleted", true);
  });

  it("gives a demoted memory a newer updatedAt for mesh sync", async () => {
    const { kv, sdk } = setup();
    await kv.set(KV.memories, older.id, { ...structuredClone(older), isLatest: true });
    await sdk.trigger("mem::import", {
      exportData: {
        format: PORTABLE_FORMAT,
        version: "0.1",
        exportedAt: "2026-12-07T00:00:00.000Z",
        producer: { name: "agentmemory" },
        records: [{ id: "mem_new", kind: "memory", createdAt: "2026-12-07T00:00:00.000Z", text: "Use pnpm", supersedes: [older.id] }],
      },
    });
    const demoted = await kv.get<Memory>(KV.memories, older.id);
    expect(demoted?.isLatest).toBe(false);
    expect(Date.parse(demoted!.updatedAt)).toBeGreaterThan(Date.parse(older.updatedAt));
  });

  it("keeps edited session text when there is no stored summary object", async () => {
    const { kv, sdk } = setup();
    await sdk.trigger("mem::import", {
      exportData: {
        format: PORTABLE_FORMAT,
        version: "0.1",
        exportedAt: "2026-12-07T00:00:00.000Z",
        producer: { name: "agentmemory" },
        records: [
          { id: "ses_a", kind: "session", createdAt: "2026-12-07T00:00:00.000Z", text: "new", "x-agentmemory": { summary: "old" } },
          { id: "ses_b", kind: "session", createdAt: "2026-12-07T00:00:00.000Z", text: "kept", "x-agentmemory": { sessionSummary: { title: "broken" } } },
        ],
      },
    });
    expect((await kv.get<Session>(KV.sessions, "ses_a"))?.summary).toBe("new");
    expect((await kv.get<Session>(KV.sessions, "ses_b"))?.summary).toBe("kept");
  });

  it("does not rewrite a memory deleted during the import whose audit entry is written late", async () => {
    const { kv, sdk } = setup();
    await seed(kv);
    const doc = await exportPortable(sdk, { include: "sessions" });
    const set = kv.set.bind(kv);
    let fired = false;
    kv.set = (async (scope: string, key: string, value: unknown) => {
      if (!fired && scope === KV.sessions) {
        fired = true;
        await deleteMemoryUnderLock(kv as never, KV.memories, kept.id);
      }
      return set(scope, key, value);
    }) as typeof kv.set;

    const result = (await sdk.trigger("mem::import", { exportData: doc })) as Record<string, unknown>;
    await recordAudit(kv as never, "delete", "mem::governance-delete", [kept.id], { reason: "late audit" });

    expect(fired).toBe(true);
    expect(result.success).toBe(true);
    expect(await kv.get(KV.memories, kept.id)).toBeNull();
  });

  it("deletes a restored lesson again even after decay touched it", async () => {
    const { kv, sdk } = setup();
    await kv.set(KV.lessons, lesson.id, structuredClone(lesson));
    const doc = {
      format: PORTABLE_FORMAT,
      version: "0.1",
      exportedAt: "2026-12-07T00:00:00.000Z",
      producer: { name: "agentmemory" },
      records: [
        { id: "ses_l", kind: "session", createdAt: "2026-12-07T00:00:00.000Z" },
        { id: lesson.id, kind: "lesson", createdAt: lesson.createdAt, updatedAt: lesson.updatedAt, text: lesson.content },
      ],
    };
    const set = kv.set.bind(kv);
    let deleted = false;
    let decayed = false;
    kv.set = (async (scope: string, key: string, value: unknown) => {
      if (!deleted && scope === KV.sessions) {
        deleted = true;
        await sdk.trigger("mem::lesson-delete", { lessonId: lesson.id });
      }
      const result = await set(scope, key, value);
      if (!decayed && (value as { operation?: string } | null)?.operation === "import") {
        decayed = true;
        const current = (await kv.get<Lesson>(KV.lessons, lesson.id))!;
        await set(KV.lessons, lesson.id, { ...current, confidence: 0.6, lastDecayedAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z" });
      }
      return result;
    }) as typeof kv.set;

    await sdk.trigger("mem::import", { exportData: doc, strategy: "merge" });

    expect(deleted && decayed).toBe(true);
    expect((await kv.get<Lesson>(KV.lessons, lesson.id))?.deleted).toBe(true);
  });

  it("legacy import of an older export brings back a deleted memory, portable import with its tombstone does not", async () => {
    const legacy = setup();
    await seed(legacy.kv);
    const olderLegacyExport = await legacy.sdk.trigger("mem::export", {});
    await legacy.sdk.trigger("mem::governance-delete", { memoryIds: [forgotten.id] });
    await legacy.sdk.trigger("mem::import", { exportData: olderLegacyExport, strategy: "merge" });
    expect(await legacy.kv.get(KV.memories, forgotten.id)).not.toBeNull();

    const portable = setup();
    await seed(portable.kv);
    const olderPortableExport = await exportPortable(portable.sdk);
    await portable.sdk.trigger("mem::governance-delete", { memoryIds: [forgotten.id] });
    const withTombstone = await exportPortable(portable.sdk);
    expect(withTombstone.records).toContainEqual(expect.objectContaining({ id: forgotten.id, deletedAt: expect.any(String) }));
    await portable.sdk.trigger("mem::import", { exportData: olderPortableExport });
    expect(await portable.kv.get(KV.memories, forgotten.id)).toBeNull();

    const peer = setup();
    await peer.kv.set(KV.memories, forgotten.id, structuredClone(forgotten));
    await peer.sdk.trigger("mem::import", { exportData: withTombstone });
    await peer.sdk.trigger("mem::import", { exportData: olderPortableExport });
    expect(await peer.kv.get(KV.memories, forgotten.id)).toBeNull();
  });

  it("demotes memories that a foreign record supersedes, in either page order", async () => {
    const envelope = { format: PORTABLE_FORMAT, version: "0.1", exportedAt: "2026-12-07T00:00:00.000Z", producer: { name: "other-tool" } };
    const oldRecord = { id: "1", kind: "memory", createdAt: "2026-12-01T00:00:00.000Z", text: "Use npm" };
    const newRecord = { id: "2", kind: "memory", createdAt: "2026-12-02T00:00:00.000Z", text: "Use pnpm", supersedes: ["1"] };
    const oldId = fingerprintId("mem", JSON.stringify(["other-tool", "1"]));
    const newId = fingerprintId("mem", JSON.stringify(["other-tool", "2"]));

    for (const order of [[oldRecord, newRecord], [newRecord, oldRecord]]) {
      const { kv, sdk } = setup();
      for (const record of order) {
        await sdk.trigger("mem::import", { exportData: { ...envelope, records: [record] } });
      }
      expect((await kv.get<Memory>(KV.memories, oldId))?.isLatest).toBe(false);
      expect((await kv.get<Memory>(KV.memories, newId))?.isLatest).toBe(true);
    }
  });

  it("prefers an edited common confidence over the stored extension strength", async () => {
    const { kv, sdk } = setup();
    await sdk.trigger("mem::import", {
      exportData: {
        format: PORTABLE_FORMAT,
        version: "0.1",
        exportedAt: "2026-12-07T00:00:00.000Z",
        producer: { name: "agentmemory" },
        records: [
          { id: "mem_a", kind: "memory", createdAt: "2026-12-07T00:00:00.000Z", text: "a", confidence: 0.2, "x-agentmemory": { strength: 8 } },
          { id: "mem_b", kind: "memory", createdAt: "2026-12-07T00:00:00.000Z", text: "b", confidence: 0.7, "x-agentmemory": { strength: 7 } },
        ],
      },
    });
    expect((await kv.get<Memory>(KV.memories, "mem_a"))?.strength).toBe(2);
    expect((await kv.get<Memory>(KV.memories, "mem_b"))?.strength).toBe(7);
  });

  it("refuses strategy replace for portable documents", async () => {
    const { kv, sdk } = setup();
    await seed(kv);
    const doc = await exportPortable(sdk);

    const result = (await sdk.trigger("mem::import", { exportData: doc, strategy: "replace" })) as {
      success: boolean;
      error: string;
    };

    expect(result.success).toBe(false);
    expect(result.error).toContain("replace");
    expect(await kv.get(KV.sessions, "ses_1")).toEqual(session);
  });

  it("keeps the native import path for agentmemory's own export", async () => {
    const source = setup();
    await seed(source.kv);
    const native = await source.sdk.trigger("mem::export", {});

    const target = setup();
    const result = (await target.sdk.trigger("mem::import", { exportData: native })) as Record<string, unknown>;

    expect(result).toMatchObject({ success: true, memories: 4 });
    expect(result).not.toHaveProperty("format");
  });
});

describe("REST and MCP boundaries", () => {
  function api() {
    const kv = mockKV();
    const sdk = mockSdk({ looseTrigger: true });
    registerExportImportFunction(sdk as never, kv as never);
    registerGovernanceFunction(sdk as never, kv as never);
    registerLessonsFunctions(sdk as never, kv as never);
    registerApiTriggers(sdk as never, kv as never, AUTH_VALUE);
    return { kv, sdk };
  }
  const auth = { authorization: `Bearer ${AUTH_VALUE}` };

  it("serves the portable document from GET /agentmemory/export?format=", async () => {
    const { kv, sdk } = api();
    await seed(kv);

    const res = (await sdk.fns.get("api::export")!({
      headers: auth,
      query_params: { format: PORTABLE_FORMAT, include: "sessions" },
    })) as { status_code: number; body: PortableDocument };

    expect(res.status_code).toBe(200);
    expect(schemaErrors(res.body)).toEqual([]);
    expect(byKind(res.body, "session")).toHaveLength(1);
    expect(byKind(res.body, "observation")).toHaveLength(0);
  });

  it("rejects an unknown format and still requires auth", async () => {
    const { sdk } = api();

    const bad = (await sdk.fns.get("api::export")!({
      headers: auth,
      query_params: { format: "csv" },
    })) as { status_code: number };
    const anonymous = (await sdk.fns.get("api::export")!({
      headers: {},
      query_params: { format: PORTABLE_FORMAT },
    })) as { status_code: number };

    expect(bad.status_code).toBe(400);
    expect(anonymous.status_code).toBe(401);
  });

  it("passes only exportData and strategy from POST /agentmemory/import", async () => {
    const { sdk } = api();
    let seen: unknown;
    sdk.fns.set("mem::import", async (payload: unknown) => {
      seen = payload;
      return { success: true };
    });

    const ok = (await sdk.fns.get("api::import")!({
      headers: auth,
      body: { exportData: { format: PORTABLE_FORMAT }, strategy: "skip", extra: "dropped" },
    })) as { status_code: number };
    const bad = (await sdk.fns.get("api::import")!({
      headers: auth,
      body: { exportData: { format: PORTABLE_FORMAT }, strategy: "wipe" },
    })) as { status_code: number };

    expect(ok.status_code).toBe(200);
    expect(seen).toEqual({ exportData: { format: PORTABLE_FORMAT }, strategy: "skip" });
    expect(bad.status_code).toBe(400);
  });

  it("forwards format and include from the memory_export MCP tool", async () => {
    const kv = mockKV();
    const sdk = mockSdk();
    registerMcpEndpoints(sdk as never, kv as never);
    let seen: unknown;
    sdk.fns.set("mem::export", async (payload: unknown) => {
      seen = payload;
      return { format: PORTABLE_FORMAT, records: [] };
    });
    const call = (args: unknown) =>
      sdk.fns.get("mcp::tools::call")!({
        body: { name: "memory_export", arguments: args },
        headers: {},
        query_params: {},
      }) as Promise<{ status_code: number }>;

    const ok = await call({ format: PORTABLE_FORMAT, include: "observations" });
    expect(ok.status_code).toBe(200);
    expect(seen).toEqual({ format: PORTABLE_FORMAT, include: "observations" });

    const bad = await call({ format: "yaml" });
    expect(bad.status_code).toBe(400);
  });
});
