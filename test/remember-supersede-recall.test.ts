import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { KV } from "../src/state/schema.js";
import type { CompressedObservation, Session } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

async function setup() {
  vi.resetModules();
  const search = await import("../src/functions/search.js");
  const { registerRememberFunction } = await import("../src/functions/remember.js");
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerRememberFunction(sdk as never, kv as never);
  return { sdk, kv, search };
}

describe("mem::remember supersession and recall hygiene", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("R17 C7 emits the stored revision from remember and evolve", async () => {
    const { sdk, kv } = await setup();
    const { registerRelationsFunction } = await import("../src/functions/relations.js");
    const { cascadeRevision } = await import("../src/state/memory-utils.js");
    registerRelationsFunction(sdk as never, kv as never);
    const dispatch = vi.fn(async () => ({ success: true }));
    sdk.registerFunction("mem::cascade-update", dispatch);
    const content = "the deploy pipeline uses blue green rollout with health gates";
    const first = await sdk.trigger("mem::remember", { content, project: "p" }) as { memory: { id: string } };
    const next = await sdk.trigger("mem::remember", { content: content + " always", project: "p" }) as { memory: { id: string } };
    await sdk.trigger("mem::evolve", { memoryId: next.memory.id, newContent: "a revised deployment process" });
    for (const { memory } of [first, next]) {
      const row = await kv.get<import("../src/types.js").Memory>(KV.memories, memory.id);
      expect(row!.isLatest).toBe(false);
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
        supersededMemoryId: memory.id, expectedRevision: cascadeRevision(row!),
      }));
    }
  });

  describe("BM25 duplicate candidates", () => {
    const sharedOpening = "canary gates protect releases ".repeat(10);

    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function setupWithIndexedMemory(content: string) {
      const { sdk, kv, search } = await setup();
      const first = (await sdk.trigger("mem::remember", { content })) as {
        memory: { id: string };
      };
      await search.rebuildIndex(kv as never);
      expect(search.isMemoryIndexReady()).toBe(true);
      return { sdk, kv, search, index: search.getSearchIndex(), firstId: first.memory.id };
    }

    it("keeps the version chain when distinct variants outrank an exact repeat", async () => {
      const content = "Deploy through blue green rollout with health gates and staged rollback approval";
      const { sdk, kv, search, index, firstId } = await setupWithIndexedMemory(content);
      for (let i = 0; i < 55; i++) {
        const variant = `${content} `.repeat(3) + `on runner ${i}`;
        expect(await sdk.trigger("mem::remember", { content: variant })).toMatchObject({ memory: { supersedes: [] } });
      }
      await search.rebuildIndex(kv as never);
      const shortlist = index.search(content, 50, "memory");
      expect(shortlist).toHaveLength(50);
      expect(shortlist.map(hit => hit.obsId)).not.toContain(firstId);

      const repeat = await sdk.trigger("mem::remember", { content }) as { memory: { id: string } };
      expect(repeat.memory).toMatchObject({ version: 2, recurrence: 2, parentId: firstId, supersedes: [firstId] });
      expect(await kv.get(KV.memories, firstId)).toMatchObject({ isLatest: false });
      expect(await sdk.trigger("mem::remember", { content })).toMatchObject({
        memory: { version: 3, recurrence: 3, supersedes: [repeat.memory.id] },
      });
      expect(index.size).toBe(56);
    });

    it("supersedes a near-duplicate that observations crowd out of the top 50", async () => {
      const content = sharedOpening + "Review each deployment after staging confirms steady response times.";
      const { sdk, kv, search, index, firstId } = await setupWithIndexedMemory(content);
      // A session observes its own saves, so the saved text comes back in the
      // tool call and its result. Each observation here repeats the text of the
      // next save, which makes every one of them score above the memory.
      const sessionId = "sess-crowd";
      await kv.set(KV.sessions, sessionId, {
        id: sessionId,
        project: "crowd",
        cwd: "/tmp",
        startedAt: new Date().toISOString(),
        status: "completed",
        observationCount: 60,
      } as Session);
      for (let i = 0; i < 60; i++) {
        const id = `obs_crowd_${i}`;
        await kv.set(KV.observations(sessionId), id, {
          id,
          sessionId,
          timestamp: new Date().toISOString(),
          type: "file_write",
          title: "memory_save",
          facts: [],
          narrative: `${content} Record approval. `.repeat(3),
          concepts: [],
          files: [],
          importance: 5,
        } as CompressedObservation);
      }
      await search.rebuildIndex(kv as never);
      expect(index.size).toBe(61);
      const lookup = vi.spyOn(index, "search");

      const result = await sdk.trigger("mem::remember", { content: content + " Record approval." });

      expect(lookup.mock.results[0]?.value.map((hit) => hit.obsId)).toContain(firstId);
      expect(result).toMatchObject({
        success: true,
        memory: { supersedes: [firstId], version: 2 },
      });
    });
  });

  it("persists the requested lifetime in days on the new memory", async () => {
    const { sdk, kv } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-02-28T12:00:00Z"));
      const { memory } = await sdk.trigger("mem::remember", {
        content: "Deploy the temporary staging environment",
        ttlDays: 2,
      }) as { memory: { id: string } };
      expect(await kv.get(KV.memories, memory.id)).toMatchObject({
        forgetAfter: "2026-03-02T12:00:00.000Z",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes the superseded version from the search index", async () => {
    const { sdk, search } = await setup();
    const first = (await sdk.trigger("mem::remember", {
      content: "the deploy pipeline uses blue green rollout with health gates",
      type: "architecture",
    })) as { memory: { id: string } };
    const idx = search.getSearchIndex();
    expect(idx.has(first.memory.id)).toBe(true);

    const second = (await sdk.trigger("mem::remember", {
      content: "the deploy pipeline uses blue green rollout with health gates always",
      type: "architecture",
    })) as { memory: { id: string; supersedes: string[] } };

    expect(second.memory.supersedes).toContain(first.memory.id);
    expect(idx.has(first.memory.id)).toBe(false);
    expect(idx.has(second.memory.id)).toBe(true);
  });

  it("keeps the previous version current when the new version cannot be written", async () => {
    const { sdk, kv, search } = await setup();
    const first = (await sdk.trigger("mem::remember", {
      content: "the deploy pipeline uses blue green rollout with health gates",
      type: "architecture",
    })) as { memory: { id: string } };
    const set = kv.set;
    kv.set = (async (scope: string, key: string, data: unknown) => {
      if (scope === KV.memories && key !== first.memory.id) throw new Error("state write failed");
      return set(scope, key, data);
    }) as typeof kv.set;

    await expect(
      sdk.trigger("mem::remember", {
        content: "the deploy pipeline uses blue green rollout with health gates always",
        type: "architecture",
      }),
    ).rejects.toThrow("state write failed");

    const stored = (await kv.get(KV.memories, first.memory.id)) as { isLatest: boolean };
    expect(stored.isLatest).toBe(true);
    expect(search.getSearchIndex().has(first.memory.id)).toBe(true);
  });

  it("removes the new version when the previous one cannot be marked superseded", async () => {
    const { sdk, kv, search } = await setup();
    const first = (await sdk.trigger("mem::remember", {
      content: "the deploy pipeline uses blue green rollout with health gates",
      type: "architecture",
    })) as { memory: { id: string } };
    const set = kv.set;
    kv.set = (async (scope: string, key: string, data: unknown) => {
      if (scope === KV.memories && (data as { isLatest?: boolean }).isLatest === false) {
        throw new Error("state write failed");
      }
      return set(scope, key, data);
    }) as typeof kv.set;

    await expect(
      sdk.trigger("mem::remember", {
        content: "the deploy pipeline uses blue green rollout with health gates always",
        type: "architecture",
      }),
    ).rejects.toThrow("state write failed");

    const memories = (await kv.list(KV.memories)) as Array<{ id: string; isLatest: boolean }>;
    expect(memories.map((m) => m.id)).toEqual([first.memory.id]);
    expect(memories[0].isLatest).toBe(true);
    expect(search.getSearchIndex().has(first.memory.id)).toBe(true);
  });

  it("counts each superseding save as a recurrence", async () => {
    const { sdk } = await setup();
    const content = "always run the migration dry run before applying schema changes";
    const first = (await sdk.trigger("mem::remember", { content, type: "pattern" })) as { memory: { recurrence?: number } };
    const second = (await sdk.trigger("mem::remember", { content: `${content} now`, type: "pattern" })) as { memory: { recurrence?: number } };
    const third = (await sdk.trigger("mem::remember", { content: `${content} now ok`, type: "pattern" })) as { memory: { recurrence?: number } };
    expect(first.memory.recurrence).toBeUndefined();
    expect(second.memory.recurrence).toBe(2);
    expect(third.memory.recurrence).toBe(3);
  });

  it.each([
    ["Use Node 20 for CI", "Use Node 22 for QA"],
    ["Use Node 20 for CI", "Use Node 20 for QA"],
    ["Use Node 20 for CI", "Use Node 22 for CI"],
    ["Run the production tests on runner", "Run the production tests on runner qa"],
    ["Run the production tests on runner", "Run the production tests on runner staging"],
    ["Allow requests from A to B", "Allow requests from B to A"],
    ["Allow requests from the API", "Allow no requests from the API"],
    ["Run smoke tests after deploy", "Run smoke tests after deploy in QA"],
    ["用户认证中间件需要去除请求头里的 Bearer 前缀然后校验令牌", "用户认证中间件不需要去除请求头里的 Bearer 前缀然后校验令牌"],
    [
      "Validate build outputs before publishing the signed application package to production",
      "Never validate build outputs before publishing the signed application package to production",
    ],
  ])("keeps distinct facts on save and sweep for %s and %s", async (previous, next) => {
    const { sdk, kv, search } = await setup();
    const { registerAutoForgetFunction } = await import("../src/functions/auto-forget.js");
    registerAutoForgetFunction(sdk as never, kv as never);
    const save = (content: string) => sdk.trigger("mem::remember", {
      content, project: "app", agentId: "build", concepts: ["release", "Release"],
    }) as Promise<{ memory: { id: string } }>;
    const first = await save(previous);
    const second = await save(next);
    expect(second).toMatchObject({
      memory: { version: 1, supersedes: [] },
      similarTo: { id: first.memory.id },
    });
    for (const dryRun of [true, false]) {
      await expect(sdk.trigger("mem::auto-forget", { dryRun })).resolves.toMatchObject({ contradictions: [] });
    }
    for (const { memory } of [first, second]) {
      expect(await kv.get(KV.memories, memory.id)).toMatchObject({ isLatest: true });
      expect(search.getSearchIndex().has(memory.id)).toBe(true);
    }
    await expect(save(next)).resolves.toMatchObject({ memory: { version: 2, supersedes: [second.memory.id] } });
  });

  it("reports a close-but-below-threshold match as similarTo without superseding", async () => {
    const { sdk } = await setup();
    const first = (await sdk.trigger("mem::remember", {
      content: "redis cache layer fronting the primary database for hot reads",
      type: "architecture",
    })) as { memory: { id: string } };

    const second = (await sdk.trigger("mem::remember", {
      content: "redis cache layer fronting the primary database misses cold writes entirely",
      type: "architecture",
    })) as {
      memory: { id: string; version: number };
      similarTo?: { id: string; similarity: number };
    };

    expect(second.memory.version).toBe(1);
    expect(second.similarTo).toBeDefined();
    expect(second.similarTo!.id).toBe(first.memory.id);
    expect(second.similarTo!.similarity).toBeGreaterThan(0.4);
    expect(second.similarTo!.similarity).toBeLessThanOrEqual(0.7);
  });

  it("still finds the supersession target through index-backed candidates", async () => {
    const { sdk } = await setup();
    for (let i = 0; i < 30; i++) {
      await sdk.trigger("mem::remember", {
        content: `unrelated filler memory number ${i} about topic-${i} with words w${i}a w${i}b`,
        type: "fact",
      });
    }
    const target = (await sdk.trigger("mem::remember", {
      content: "session tokens rotate every fifteen minutes via the auth broker",
      type: "workflow",
    })) as { memory: { id: string } };

    const update = (await sdk.trigger("mem::remember", {
      content: "session tokens rotate every fifteen minutes via the auth broker service",
      type: "workflow",
    })) as { memory: { supersedes: string[]; version: number } };

    expect(update.memory.supersedes).toContain(target.memory.id);
    expect(update.memory.version).toBe(2);
  });
  it.each([["alpha", "beta"], ["alpha", undefined], [undefined, "alpha"]])("does not supersede or suggest memories across agent scopes (%s, %s)", async (firstAgent, secondAgent) => {
    const { sdk, kv, search } = await setup();
    const content = "redis cache layer fronting the primary database for hot reads";
    const first = await sdk.trigger("mem::remember", { content, project: "shared", agentId: firstAgent }) as any;
    const duplicate = await sdk.trigger("mem::remember", { content, project: "shared", agentId: secondAgent }) as any;
    const near = await sdk.trigger("mem::remember", { content: "redis cache layer fronting the primary database misses cold writes entirely", project: "shared", agentId: secondAgent }) as any;
    expect(duplicate.memory.supersedes).toEqual([]);
    expect(duplicate.similarTo).toBeUndefined();
    expect(near.similarTo?.id).not.toBe(first.memory.id);
    expect((await kv.get(KV.memories, first.memory.id))?.isLatest).not.toBe(false);
    expect(search.getSearchIndex().has(first.memory.id)).toBe(true);
    const own = await sdk.trigger("mem::remember", { content, project: "shared", agentId: firstAgent }) as any;
    expect(own.memory.supersedes).toContain(first.memory.id);
  });

});
