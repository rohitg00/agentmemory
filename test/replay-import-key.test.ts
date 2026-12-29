import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerRememberFunction } from "../src/functions/remember.js";
import { MAX_FILES_DEFAULT, MAX_FILES_UPPER_BOUND, registerReplayFunctions } from "../src/functions/replay.js";
import { nameSession } from "../src/functions/session-title.js";
import { KV } from "../src/state/schema.js";
import { isKeyedLockHeld } from "../src/state/keyed-mutex.js";
import { withoutObservationSource } from "../src/functions/observation-source.js";
import { ownWordsFirst } from "../src/capture/editor-notes.js";
import { buildSyntheticCompression } from "../src/functions/compress-synthetic.js";
import type { CompressedObservation, Crystal } from "../src/types.js";
import {
  getSearchIndex,
  setVectorIndex,
  setEmbeddingProvider,
} from "../src/functions/search.js";
import { VectorIndex } from "../src/state/vector-index.js";
import type { EmbeddingProvider } from "../src/types.js";

function mockKV() {
  const store = new Map<string, Map<string, unknown>>();
  const setCalls: Array<{ scope: string; key: string | undefined; value: any }> = [];
  return {
    get: async <T>(scope: string, key: string): Promise<T | null> =>
      (store.get(scope)?.get(key) as T) ?? null,
    set: async <T>(scope: string, key: string, value: T): Promise<T> => {
      setCalls.push({ scope, key, value });
      if (!store.has(scope)) store.set(scope, new Map());
      // Mirror the engine: a state::set with key=undefined fails. We
      // surface this via setCalls so the test can assert key !== undefined.
      if (key === undefined) {
        throw new Error("missing field `key`");
      }
      store.get(scope)!.set(key, value);
      return value;
    },
    update: async (scope: string, key: string, ops: Array<{ path: string; value?: unknown }>) => {
      const row = { ...(store.get(scope)?.get(key) as Record<string, unknown>) };
      for (const { path, value } of ops) row[path] = value;
      store.get(scope)?.set(key, row);
    },
    delete: async (scope: string, key: string) => {
      store.get(scope)?.delete(key);
    },
    list: async <T>(scope: string): Promise<T[]> =>
      Array.from(store.get(scope)?.values() ?? []) as T[],
    getSetCalls: () => setCalls,
  };
}

function mockSdk(kv: ReturnType<typeof mockKV>) {
  const fns = new Map<string, Function>();
  return {
    registerFunction: (id: string, handler: Function) => fns.set(id, handler),
    registerTrigger: () => {},
    trigger: async (
      idOrInput: string | { function_id: string; payload?: unknown },
      data?: unknown,
    ) => {
      const id =
        typeof idOrInput === "string" ? idOrInput : idOrInput.function_id;
      const payload =
        typeof idOrInput === "string" ? data : (idOrInput as any).payload;
      const fn = fns.get(id);
      if (!fn) return { success: true };
      return fn(payload);
    },
    _kv: kv,
  } as any;
}

describe("import-jsonl re-key on parsed.sessionId", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "replay-import-key-"));
    process.env.AGENTMEMORY_IMPORT_ROOT = tmpRoot;
  });

  function writeFixture(sessionId: string, ts = "2026-04-17T10:00:00.000Z", prompt = "hello") {
    const dir = join(tmpRoot, "proj");
    rmSync(dir, { recursive: true, force: true });
    require("node:fs").mkdirSync(dir, { recursive: true });
    const lines = [
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId,
        timestamp: ts,
        cwd: tmpRoot,
        message: {
          role: "user",
          content: [{ type: "text", text: prompt }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        sessionId,
        timestamp: ts,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "world" }],
        },
      }),
    ];
    writeFileSync(join(dir, `${sessionId}.jsonl`), lines.join("\n") + "\n");
  }

  it.each([
    [2, 2],
    [0, MAX_FILES_DEFAULT],
    [2.75, MAX_FILES_DEFAULT],
    [Number.MAX_SAFE_INTEGER, MAX_FILES_UPPER_BOUND],
  ])("bounds maxFiles=%s before traversing the import directory", async (maxFiles, limit) => {
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    const result = await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot, maxFiles });
    expect(result).toMatchObject({ success: true, imported: 0, maxFiles: limit });
  });

  it("re-imports a session whose stored row is missing the `id` field without aborting the batch", async () => {
    writeFixture("sess-no-id");
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);

    // Seed an existing session row that is MISSING `id` — the
    // pre-fix code would re-key on `existing.id` (undefined) and
    // throw `missing field \`key\``, aborting the whole import.
    await kv.set(KV.sessions, "sess-no-id", {
      project: "proj",
      cwd: tmpRoot,
      startedAt: "2026-04-17T09:00:00Z",
      endedAt: "2026-04-17T09:30:00Z",
      status: "completed",
      observationCount: 2,
      tags: [],
    });

    const result = (await sdk.trigger("mem::replay::import-jsonl", {
      path: tmpRoot,
    })) as { success: boolean; imported?: number; error?: string };

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);

    const undefinedKeyWrites = kv
      .getSetCalls()
      .filter((c) => c.scope === KV.sessions && c.key === undefined);
    expect(undefinedKeyWrites.length).toBe(0);

    const sessionWrites = kv
      .getSetCalls()
      .filter((c) => c.scope === KV.sessions && c.key === "sess-no-id");
    expect(sessionWrites.length).toBeGreaterThan(0);
    // The handler also backfills the missing id field so future reads
    // are well-formed.
    expect((sessionWrites.at(-1)!.value as any).id).toBe("sess-no-id");
  });

  it("names a new import after the first line of its prompt, as live capture does", async () => {
    writeFixture("sess-named", undefined, "Fix the login redirect\nAdd a regression test");
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
    expect(await kv.get(KV.sessions, "sess-named")).toMatchObject({
      title: "Fix the login redirect",
      titleAt: "2026-04-17T10:00:00.000Z",
      firstPrompt: "Fix the login redirect Add a regression test",
      firstPromptAt: "2026-04-17T10:00:00.000Z",
    });
  });

  it("gives a session that only saw a task notice the first prompt of its transcript", async () => {
    writeFixture("sess-late", undefined, "Fix the login redirect");
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    await kv.set(KV.sessions, "sess-late", {
      id: "sess-late", project: "proj", cwd: tmpRoot, startedAt: "2026-04-17T10:05:00.000Z", status: "active", observationCount: 1,
      firstPrompt: "<task-notification> <task-id>b9</task-id>", firstPromptAt: "2026-04-17T10:05:00.000Z",
    });
    await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
    expect(await kv.get(KV.sessions, "sess-late")).toMatchObject({
      title: "Fix the login redirect",
      firstPrompt: "Fix the login redirect",
      firstPromptAt: "2026-04-17T10:00:00.000Z",
    });
  });

  it("names a session after the files it edited when its prompts say too little, and after a command as it was typed", async () => {
    const line = (minute: number, type: "user" | "assistant", content: unknown) => JSON.stringify({
      type, uuid: `u${minute}`, sessionId: "sess-files", timestamp: `2026-04-17T10:0${minute}:00.000Z`, cwd: tmpRoot, message: { role: type, content },
    });
    const write = (...lines: string[]) => writeFileSync(join(tmpRoot, "sess-files.jsonl"), lines.join("\n") + "\n");
    const edited = [line(1, "user", "status?"), line(2, "assistant", [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/src/app/cart.ts" } }])];
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);

    write(...edited);
    await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
    expect(await kv.get(KV.sessions, "sess-files")).toMatchObject({ firstPrompt: "status?", fallbackTitle: "Edited cart.ts" });

    write(...edited, line(3, "user", "<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>the checkout flow for races</command-args>"));
    await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
    expect(await kv.get(KV.sessions, "sess-files")).toMatchObject({ title: "/review the checkout flow for races", titleAt: "2026-04-17T10:03:00.000Z" });
  });

  it.each(["isMeta", "isSidechain", "isCompactSummary"])("never names a session after a line that the transcript marks with %s", async (flag) => {
    const line = (minute: number, text: string, marks = {}) => JSON.stringify({
      type: "user", uuid: `u${minute}`, sessionId: "sess-marked", timestamp: `2026-04-17T10:0${minute}:00.000Z`, cwd: tmpRoot,
      message: { role: "user", content: text }, ...marks,
    });
    const marked = line(1, "You are an expert code reviewer. Report every defect", { [flag]: true });
    const write = (...lines: string[]) => writeFileSync(join(tmpRoot, "sess-marked.jsonl"), lines.join("\n") + "\n");
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);

    write(marked, line(2, "status?"));
    await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
    await nameSession(kv as never, "sess-marked");
    expect(await kv.get(KV.sessions, "sess-marked")).toMatchObject({ firstPrompt: "status?" });
    expect(await kv.get(KV.sessions, "sess-marked")).not.toHaveProperty("title");

    write(marked, line(2, "status?"), line(3, "fix the login redirect"));
    await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
    expect(await kv.get(KV.sessions, "sess-marked")).toMatchObject({ title: "fix the login redirect", firstPrompt: "status?" });

    write(marked);
    await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
    expect(await kv.list(KV.crystals)).toMatchObject([{ sessionId: "sess-marked", narrative: "status?" }]);

    write(line(4, "<task-notification>Build finished</task-notification>"));
    await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
    expect(await kv.list(KV.crystals)).toMatchObject([{ sessionId: "sess-marked", narrative: "status?" }]);

    write(marked, line(3, "fix the login redirect"));
    await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
    expect(await kv.get(KV.sessions, "sess-marked")).toMatchObject({ firstPrompt: "status?" });
    expect(await kv.list(KV.crystals)).toMatchObject([{ sessionId: "sess-marked", narrative: "fix the login redirect" }]);

    write(marked);
    await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
    expect(await kv.list(KV.crystals)).toMatchObject([{ sessionId: "sess-marked", narrative: "fix the login redirect" }]);

    const rows = await kv.list<{ id: string; narrative: string }>(KV.observations("sess-marked"));
    for (const { id, narrative } of rows) if (narrative === "fix the login redirect") await kv.delete(KV.observations("sess-marked"), id);
    await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
    expect(await kv.list(KV.crystals)).toMatchObject([{ sessionId: "sess-marked", narrative: expect.stringContaining("expert code reviewer") }]);
  });

  it("takes a forgotten prompt out of a crystal, also when another prompt of the session starts in the same way", async () => {
    const start = "Please look at the cart page and the checkout flow of the shop, and tell me what is wrong with the totals: ";
    const line = (minute: number, type: "user" | "assistant", content: unknown) => JSON.stringify({
      type, uuid: `u${minute}`, sessionId: "sess-alike", timestamp: `2026-04-17T10:0${minute}:00.000Z`, cwd: tmpRoot, message: { role: type, content },
    });
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    const load = async (...lines: string[]) => {
      writeFileSync(join(tmpRoot, "sess-alike.jsonl"), lines.join("\n") + "\n");
      await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
      return (await kv.list<{ narrative: string }>(KV.crystals))[0].narrative;
    };
    const answer = line(3, "assistant", [{ type: "text", text: "The totals are fine." }]);
    expect(await load(line(1, "user", `${start}call Ada`), line(2, "user", `${start}add tests`))).toContain("call Ada");
    expect(await load(answer)).toContain("call Ada");
    for (const row of await kv.list<{ id: string; narrative: string }>(KV.observations("sess-alike"))) {
      if (row.narrative.includes("call Ada")) await kv.delete(KV.observations("sess-alike"), row.id);
    }
    expect(await load(answer)).toBe("The totals are fine.");
  });

  it("keeps the first request when a sidechain follows a preview cut at a space", async () => {
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    const path = join(tmpRoot, "boundary.jsonl");
    const typed = "Fix cart. ".repeat(21);
    for (const side of [false, true]) {
      writeFileSync(path, JSON.stringify({
        type: "user", uuid: side ? "side" : "main", sessionId: "sess-boundary", isSidechain: side,
        timestamp: "2026-04-17T10:00:00.000Z", cwd: tmpRoot,
        message: { role: "user", content: side ? "Review the patch" : "<browser_instruction>Browser tools</browser_instruction>\n" + typed },
      }));
      expect(await sdk.trigger("mem::replay::import-jsonl", { path })).toMatchObject({ success: true });
      expect((await kv.list<Crystal>(KV.crystals))[0].narrative).toBe(typed.slice(0, 200).trimEnd());
    }
  });

  it("keeps a legacy literal question behind a note when importing a sidechain", async () => {
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    const question = "<browser_instruction>Why does this tag appear? " + "More context. ".repeat(20);
    const prompt = "<ide_opened_file>The user opened the file cart.ts</ide_opened_file>\n" + question;
    const path = join(tmpRoot, "question.jsonl");
    const load = async (side: boolean) => {
      writeFileSync(path, JSON.stringify({
        type: "user", uuid: side ? "side" : "main", sessionId: "sess-question", isSidechain: side,
        timestamp: "2026-04-17T10:00:00.000Z", cwd: tmpRoot,
        message: { role: "user", content: side ? "Review the patch" : prompt },
      }));
      expect(await sdk.trigger("mem::replay::import-jsonl", { path })).toMatchObject({ success: true });
      return (await kv.list<Crystal>(KV.crystals))[0];
    };
    const crystal = await load(false);
    for (const narrative of [question.slice(0, 200), question.slice(0, 199).trimEnd()]) {
      await kv.set(KV.crystals, crystal.id, { ...crystal, narrative });
      expect((await load(true)).narrative).toBe(narrative);
    }
  });

  it.each(["source", "original", "reordered", "cut", "ide", "paste", "partial"] as const)("checks the whole crystal against a surviving prompt (%s)", async (shape) => {
    const sessionId = "sess-notes";
    const scope = KV.observations(sessionId);
    const note = shape === "ide" ? "<ide_opened_file>The user opened checkout.ts</ide_opened_file>" :
      `<browser_instruction>Browser tools for checkout${" instructions".repeat(shape === "partial" ? 1600 : shape === "cut" ? 50 : 0)}</browser_instruction>`;
    const typed = "Fix the checkout total";
    const paste = shape === "paste" ? "\n<pasted_content>log</pasted_content>" : "";
    const prompt = `[Image #1] ${note}\n[File #2] ${typed}${paste}`;
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    const path = join(tmpRoot, "notes.jsonl");
    const load = async (sidechain: boolean) => {
      writeFileSync(path, JSON.stringify({
        type: "user", uuid: sidechain ? "task" : "prompt", sessionId, isSidechain: sidechain,
        timestamp: "2026-04-17T10:00:00.000Z", cwd: tmpRoot,
        message: { role: "user", content: sidechain ? "Review the patch" : prompt },
      }));
      expect(await sdk.trigger("mem::replay::import-jsonl", { path })).toMatchObject({ success: true });
      return (await kv.list<Crystal>(KV.crystals))[0];
    };
    const crystal = await load(false);
    expect(crystal.narrative).toBe(typed);
    const [row] = await kv.list<CompressedObservation>(scope);
    if (shape !== "source") {
      const { id, timestamp } = row;
      const copy = buildSyntheticCompression({ id, sessionId, timestamp, hookType: "prompt_submit", userPrompt: ownWordsFirst(prompt), raw: {} });
      if (shape === "cut" || shape === "partial") expect(copy.narrative).toMatch(/…$/);
      if (shape === "partial") {
        expect(row.source?.truncated).toBe(true);
        expect(row.source?.userPrompt).not.toContain(typed);
        await kv.set(scope, row.id, { ...row, narrative: copy.narrative });
      } else {
        await kv.set(scope, row.id, { ...withoutObservationSource(row), narrative: shape === "original" || shape === "ide" ? prompt : copy.narrative });
      }
    }
    expect((await load(true)).narrative).toBe(typed);
    if (shape !== "cut" && shape !== "partial" && shape !== "paste") {
      const legacy = `${note} ${typed}`;
      await kv.set(KV.crystals, crystal.id, { ...crystal, narrative: legacy });
      expect((await load(true)).narrative).toBe(legacy);
    }
    const stale = "<browser_instruction>Browser tools for a forgotten page</browser_instruction>";
    await kv.set(KV.crystals, crystal.id, { ...crystal, narrative: `${stale} ${typed}` });
    expect((await load(true)).narrative).toBe("Review the patch");
  });

  it.each([false, true])("excludes a forgotten prompt from the crystal and its fallback (all rows forgotten: %s)", async (all) => {
    const sessionId = "sess-race";
    writeFixture(sessionId, undefined, `<browser_instruction>${"Browser tools ".repeat(50)}</browser_instruction>\nForgotten request`);
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    registerRememberFunction(sdk, kv as never);
    const set = kv.set;
    const writes: boolean[] = [];
    kv.set = async (scope, key, value) => {
      if (scope === KV.projectSessionsIndex) {
        const rows = await kv.list<CompressedObservation>(KV.observations(sessionId));
        const prompt = rows.find(row => row.title === "prompt_submit")!;
        await sdk.trigger("mem::forget", { sessionId, observationIds: all ? rows.map(row => row.id) : [prompt.id] });
      }
      if (scope === KV.crystals) writes.push(isKeyedLockHeld(`obs:${sessionId}`));
      return set(scope, key, value);
    };
    expect(await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot })).toMatchObject({ success: true });
    expect(await kv.list(KV.observations(sessionId))).toMatchObject(all ? [] : [{ narrative: "world" }]);
    expect(getSearchIndex().search("Forgotten")).toHaveLength(0);
    expect(await kv.list(KV.crystals)).toMatchObject([{ narrative: all ? "Session sess-race (0 observations)" : "world" }]);
    expect(writes).toEqual([true]);
  });

  it("makes the crystal of a transcript without prompts again when the transcript has grown", async () => {
    const said = (minute: number, text: string) => JSON.stringify({
      type: "assistant", uuid: `u${minute}`, sessionId: "sess-silent", timestamp: `2026-04-17T10:0${minute}:00.000Z`, cwd: tmpRoot,
      message: { role: "assistant", content: [{ type: "text", text }] },
    });
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    const lines = [said(1, "Started the build.")];
    for (const next of ["The build passed.", "Deployed it."]) {
      lines.push(said(lines.length + 1, next));
      writeFileSync(join(tmpRoot, "sess-silent.jsonl"), lines.join("\n") + "\n");
      await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });
      expect(await kv.list(KV.crystals)).toMatchObject([{ sessionId: "sess-silent", narrative: expect.stringContaining(next) }]);
    }
  });

  it("makes the crystal from its transcript, without a prompt that is forgotten while the import runs", async () => {
    const typed = "Fix the login redirect. Always run the smoke test before deploying.";
    writeFixture("sess-live", undefined, typed);
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    registerRememberFunction(sdk, kv as never);
    const live = { id: "live", sessionId: "sess-live", timestamp: "2026-04-17T09:59:00.000Z", type: "conversation", title: "prompt_submit", facts: [], narrative: "call Ada on 555-0100", concepts: [], files: [], importance: 5 };
    await kv.set(KV.observations("sess-live"), live.id, live);
    await kv.set(KV.sessions, "sess-live", {
      id: "sess-live", project: "proj", cwd: tmpRoot, startedAt: live.timestamp, status: "active", observationCount: 1,
      title: live.narrative, titleAt: live.timestamp, firstPrompt: live.narrative, firstPromptAt: live.timestamp,
    });
    const set = kv.set;
    kv.set = async (scope, key, value) => {
      // The import adds a session to the index of its project once its rows are written.
      if (scope === KV.projectSessionsIndex) await sdk.trigger("mem::forget", { sessionId: "sess-live", observationIds: [live.id] });
      return set(scope, key, value);
    };

    await sdk.trigger("mem::replay::import-jsonl", { path: tmpRoot });

    expect(await kv.get(KV.observations("sess-live"), live.id)).toBeNull();
    expect(await kv.get(KV.sessions, "sess-live")).toMatchObject({ title: "Fix the login redirect", firstPrompt: typed });
    expect(await kv.list(KV.crystals)).toMatchObject([{ sessionId: "sess-live", narrative: typed }]);
    expect(await kv.list(KV.lessons)).toMatchObject([{ content: "Always run the smoke test before deploying.", context: typed }]);
  });

  it("fresh import (no existing row) still writes session keyed by parsed.sessionId", async () => {
    writeFixture("sess-fresh");
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);

    const result = (await sdk.trigger("mem::replay::import-jsonl", {
      path: tmpRoot,
    })) as { success: boolean; imported?: number };

    expect(result.success).toBe(true);
    expect(result.imported).toBe(1);
    const sessionWrites = kv
      .getSetCalls()
      .filter((c) => c.scope === KV.sessions && c.key === "sess-fresh");
    expect(sessionWrites.length).toBe(1);
  });
});

describe("import-jsonl indexes observations into BM25 AND vector", () => {
  const mockEmbedder: EmbeddingProvider = {
    name: "test",
    dimensions: 3,
    embed: async () => new Float32Array([0.1, 0.2, 0.3]),
    embedBatch: async (texts: string[]) =>
      texts.map(() => new Float32Array([0.1, 0.2, 0.3])),
  };
  let tmpRoot: string;
  let vectorIndex: VectorIndex;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "replay-import-index-"));
    process.env.AGENTMEMORY_IMPORT_ROOT = tmpRoot;
    getSearchIndex().clear();
    vectorIndex = new VectorIndex();
    setVectorIndex(vectorIndex);
    setEmbeddingProvider(mockEmbedder);
  });

  afterEach(() => {
    setVectorIndex(null);
    setEmbeddingProvider(null);
    getSearchIndex().clear();
  });

  function writeFixture(sessionId: string) {
    const dir = join(tmpRoot, "proj");
    require("node:fs").mkdirSync(dir, { recursive: true });
    const ts = "2026-04-17T10:00:00.000Z";
    const lines = [
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId,
        timestamp: ts,
        cwd: tmpRoot,
        message: { role: "user", content: [{ type: "text", text: "how do I fix the flaky retry" }] },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        sessionId,
        timestamp: ts,
        message: { role: "assistant", content: [{ type: "text", text: "await the fetch before asserting" }] },
      }),
    ];
    writeFileSync(join(dir, `${sessionId}.jsonl`), lines.join("\n") + "\n");
  }

  it.each([
    ["user", 0],
    ["assistant", 250],
    ["assistant", 20_000],
  ] as const)("keeps the newer crystal when old embeddings finish last (%s, padding %i)", async (role, padding) => {
    const sessionId = "sess-overlap";
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    const path = join(tmpRoot, "overlap.jsonl");
    const load = (text: string) => {
      const content = padding ? "a".repeat(padding) + "\n\n" + text + "\n\n" + "b".repeat(padding) : text;
      writeFileSync(path, JSON.stringify({
        type: role, uuid: "same", sessionId, timestamp: "2026-04-17T10:00:00.000Z",
        cwd: tmpRoot, message: { role, content },
      }));
      return sdk.trigger("mem::replay::import-jsonl", { path });
    };
    let resume!: () => void;
    const pending = new Promise<void>((resolve) => { resume = resolve; });
    const embed = vi.spyOn(mockEmbedder, "embedBatch").mockImplementationOnce(async (texts) => {
      await pending;
      return texts.map(() => new Float32Array([0.1, 0.2, 0.3]));
    });
    const older = load("Review the cart.");
    try {
      await vi.waitFor(() => expect(embed).toHaveBeenCalled());
      expect(await load("Always run the smoke test before deploying.")).toMatchObject({ success: true });
      const [newer] = await kv.list<Crystal>(KV.crystals);
      expect(newer.lessons).toHaveLength(1);
      resume();
      expect(await older).toMatchObject({ success: true });
      expect(await kv.list(KV.crystals)).toEqual([newer]);
    } finally {
      resume();
      embed.mockRestore();
    }
  });

  it("populates the vector index (regression: replay used to BM25-add only, leaving imports unsearchable by meaning)", async () => {
    writeFixture("sess-index");
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);

    expect(vectorIndex.size).toBe(0);
    expect(getSearchIndex().size).toBe(0);

    const result = (await sdk.trigger("mem::replay::import-jsonl", {
      path: tmpRoot,
    })) as { success: boolean; imported?: number };

    expect(result.success).toBe(true);
    // Both lanes must be populated. The old code left vectorIndex at 0.
    expect(vectorIndex.size).toBeGreaterThan(0);
    expect(getSearchIndex().size).toBeGreaterThan(0);
    expect(vectorIndex.size).toBe(getSearchIndex().size);
  });

  it("skips the vector lane cleanly when no embedding provider is configured (keyless install)", async () => {
    setVectorIndex(null);
    setEmbeddingProvider(null);
    writeFixture("sess-keyless");
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);

    const result = (await sdk.trigger("mem::replay::import-jsonl", {
      path: tmpRoot,
    })) as { success: boolean };

    // BM25 still works; no crash from the absent vector index.
    expect(result.success).toBe(true);
    expect(getSearchIndex().size).toBeGreaterThan(0);
  });
});
