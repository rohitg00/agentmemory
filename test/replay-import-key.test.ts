import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerRememberFunction } from "../src/functions/remember.js";
import { normalizeObservationSource } from "../src/functions/observation-source.js";
import { registerReplayFunctions } from "../src/functions/replay.js";
import { nameSession } from "../src/functions/session-title.js";
import { parseJsonlText } from "../src/replay/jsonl-parser.js";
import { fingerprintId, KV } from "../src/state/schema.js";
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

  it.each([false, true])("isolates anonymous entries after forget (late session metadata: %s)", async late => {
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    registerRememberFunction(sdk, kv as never);
    const load = async (name: string) => {
      const path = join(tmpRoot, name + ".jsonl");
      const entry = JSON.stringify({ type: "user", message: { role: "user", content: name } });
      writeFileSync(path, late ? entry + "\n" + JSON.stringify({ type: "system", sessionId: name }) : entry);
      return sdk.trigger("mem::replay::import-jsonl", { path });
    };
    const first = (await load("first")).sessionIds[0];
    const [row] = await kv.list<{ id: string }>(KV.observations(first));
    expect(await sdk.trigger("mem::forget", { sessionId: first, observationIds: [row.id] })).toMatchObject({ deleted: 1 });
    const second = (await load("second")).sessionIds[0];
    expect(second).not.toBe(first);
    const [other] = await kv.list<{ id: string }>(KV.observations(second));
    expect(other.id).toBe(parseJsonlText(JSON.stringify({ type: "user", message: { role: "user", content: "second" } }), second).observations[0].id);
    expect(other.id).not.toBe(row.id);
    expect(await load("second")).toMatchObject({ success: true, observations: 0 });
    expect(await kv.get(KV.forgottenObservations, row.id)).toMatchObject({ sessionId: first });
  });

  it.each([undefined, "", "  "])("keeps old and new same-position messages separate (uuid %j)", async uuid => {
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    const sessionId = "shared";
    const scope = KV.observations(sessionId);
    const load = (content: string, late: boolean) => {
      const path = join(tmpRoot, content + ".jsonl");
      const message = { type: "user", uuid, message: { role: "user", content } };
      writeFileSync(path, late
        ? JSON.stringify(message) + "\n" + JSON.stringify({ type: "system", sessionId })
        : JSON.stringify({ ...message, sessionId }));
      return sdk.trigger("mem::replay::import-jsonl", { path });
    };
    await load("original", false);
    const [row] = await kv.list<{ id: string }>(scope);
    const id = fingerprintId("obs", (uuid ?? "shared:0") + ":0");
    await kv.delete(scope, row.id);
    await kv.set(scope, id, { ...row, id });
    for (const added of [1, 0]) {
      expect(await load("different", true)).toMatchObject({ observations: added });
      expect(await load("original", false)).toMatchObject({ observations: 0 });
    }
    expect(await kv.get(scope, id)).toMatchObject({ narrative: "original" });
    expect(await kv.list(scope)).toHaveLength(2);
    expect(await kv.get(KV.sessions, sessionId)).toMatchObject({ observationCount: 2 });
  });

  it.each(["session", "row", "omitted"])("preserves an ambiguous positional row with a %s source budget", async budget => {
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    const sessionId = "legacy-prefix";
    const scope = KV.observations(sessionId);
    const original = "x".repeat(budget === "row" ? 100_000 : 2_000) + "AAA";
    const changed = original.slice(0, -3) + "BBB";
    const path = join(tmpRoot, "similar.jsonl");
    const load = (content: string) => {
      writeFileSync(path, JSON.stringify({
        type: "user", sessionId, timestamp: "2026-12-18T01:00:00Z", message: { role: "user", content },
      }));
      return sdk.trigger("mem::replay::import-jsonl", { path });
    };
    await load(original);
    const [row] = await kv.list<{ id: string; source: unknown }>(scope);
    const id = fingerprintId("obs", "legacy-prefix:0:0");
    const source = budget === "omitted" ? undefined
      : normalizeObservationSource(row.source, budget === "row" ? undefined : 900);
    if (source) expect(source.truncated).toBe(true);
    const legacy = { ...row, id, source };
    await kv.delete(scope, row.id);
    await kv.set(scope, id, legacy);
    for (const observations of [1, 0]) {
      expect(await load(changed)).toMatchObject({ success: true, observations });
      expect(await kv.get(scope, id)).toEqual(legacy);
    }
    expect(await kv.list(scope)).toHaveLength(2);
    expect(await kv.get(KV.sessions, sessionId)).toMatchObject({ observationCount: 2 });
  });

  it("preserves a long legacy row when even the original file cannot prove a full content match", async () => {
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    const sessionId = "budget";
    const scope = KV.observations(sessionId);
    const path = join(tmpRoot, "budget.jsonl");
    const load = (content: string) => {
      writeFileSync(path, JSON.stringify({ type: "user", sessionId, message: { role: "user", content } }));
      return sdk.trigger("mem::replay::import-jsonl", { path });
    };
    const original = "a".repeat(1500);
    await load(original);
    const [row] = await kv.list<{ id: string; source: unknown }>(scope);
    const id = fingerprintId("obs", "budget:0:0");
    const source = normalizeObservationSource(row.source, 900);
    expect(source?.truncated).toBe(true);
    await kv.delete(scope, row.id);
    await kv.set(scope, id, { ...row, id, source });
    expect(await load(original.slice(0, 500) + "b" + original.slice(501))).toMatchObject({ observations: 1 });
    expect(await load(original + "x")).toMatchObject({ observations: 1 });
    expect(await load(original)).toMatchObject({ observations: 1 });
    expect(await load(original)).toMatchObject({ observations: 0 });
    expect(await kv.get(scope, id)).toEqual({ ...row, id, source });
    expect(await kv.list(scope)).toHaveLength(4);
    expect(await kv.get(KV.sessions, sessionId)).toMatchObject({ observationCount: 4 });
  });

  it("reuses a legacy row whose narrative retains the entire shortened prompt", async () => {
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    const sessionId = "short";
    const scope = KV.observations(sessionId);
    const path = join(tmpRoot, "short.jsonl");
    const content = "hello".repeat(60);
    writeFileSync(path, JSON.stringify({ type: "user", sessionId, message: { role: "user", content } }));
    const load = () => sdk.trigger("mem::replay::import-jsonl", { path });
    await load();
    const [row] = await kv.list<{ id: string; source: unknown }>(scope);
    const id = fingerprintId("obs", "short:0:0");
    const source = normalizeObservationSource(row.source, 160);
    expect(source?.truncated).toBe(true);
    await kv.delete(scope, row.id);
    await kv.set(scope, id, { ...row, id, source });
    expect(await load()).toMatchObject({ observations: 0 });
    expect(await kv.list(scope)).toMatchObject([{ id, narrative: content }]);
  });

  it("reuses a pre-upgrade positional ID only in its existing session", async () => {
    const kv = mockKV();
    const sdk = mockSdk(kv);
    registerReplayFunctions(sdk, kv as never);
    const id = fingerprintId("obs", ":0:0");
    const path = join(tmpRoot, "legacy.jsonl");
    const sessionId = "legacy";
    writeFileSync(path, JSON.stringify({ type: "user", message: { role: "user", content: "legacy" } })
      + "\n" + JSON.stringify({ type: "system", sessionId }));
    await kv.set(KV.pendingForget, sessionId, { sessionId, ids: [id] });
    await expect(sdk.trigger("mem::replay::import-jsonl", { path })).rejects.toThrow(/deletion still pending/);
    expect(await kv.list(KV.observations(sessionId))).toEqual([]);
    await kv.delete(KV.pendingForget, sessionId);
    await kv.set(KV.observations(sessionId), id, { id, sessionId, narrative: "legacy", title: "prompt_submit" });
    expect(await sdk.trigger("mem::replay::import-jsonl", { path })).toMatchObject({ success: true, observations: 0 });
    expect(await kv.list(KV.observations(sessionId))).toMatchObject([{ id, sessionId }]);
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
