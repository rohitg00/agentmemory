import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerRelationsFunction } from "../src/functions/relations.js";
import { releaseImageRef, type StoredEmbedding } from "../src/functions/image-refs.js";
import { getSearchIndex } from "../src/functions/search.js";
import { deleteMemoryUnderLock, memoryToObservation } from "../src/state/memory-utils.js";
import { KV } from "../src/state/schema.js";
import type { Memory } from "../src/types.js";
import { IMAGES_DIR } from "../src/utils/image-store.js";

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
    getFunction: (id: string) => functions.get(id),
  };
}

function makeMemory(overrides: Partial<Memory> = {}): Memory {
  return {
    id: "mem_1",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    type: "pattern",
    title: "Test memory",
    content: "This is a test memory",
    concepts: ["test"],
    files: [],
    sessionIds: ["ses_1"],
    strength: 5,
    version: 1,
    isLatest: true,
    ...overrides,
  };
}

describe("Relations Functions", () => {
  let sdk: ReturnType<typeof mockSdk>;
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    sdk = mockSdk();
    kv = mockKV();
    registerRelationsFunction(sdk as never, kv as never);
  });

  describe("mem::relate", () => {
    it("creates a relation between two memories", async () => {
      const mem1 = makeMemory({ id: "mem_1" });
      const mem2 = makeMemory({ id: "mem_2" });
      await kv.set("mem:memories", "mem_1", mem1);
      await kv.set("mem:memories", "mem_2", mem2);

      const result = await sdk.trigger("mem::relate", {
        sourceId: "mem_1",
        targetId: "mem_2",
        type: "related",
      });

      expect((result as { success: boolean }).success).toBe(true);

      const updated1 = await kv.get<Memory>("mem:memories", "mem_1");
      const updated2 = await kv.get<Memory>("mem:memories", "mem_2");
      expect(updated1!.relatedIds).toContain("mem_2");
      expect(updated2!.relatedIds).toContain("mem_1");
    });

    it("returns error when source memory not found", async () => {
      const mem2 = makeMemory({ id: "mem_2" });
      await kv.set("mem:memories", "mem_2", mem2);

      const result = await sdk.trigger("mem::relate", {
        sourceId: "mem_missing",
        targetId: "mem_2",
        type: "related",
      });

      expect((result as { success: boolean }).success).toBe(false);
    });

    it("does not duplicate relatedIds on repeated calls", async () => {
      const mem1 = makeMemory({ id: "mem_1", relatedIds: ["mem_2"] });
      const mem2 = makeMemory({ id: "mem_2", relatedIds: ["mem_1"] });
      await kv.set("mem:memories", "mem_1", mem1);
      await kv.set("mem:memories", "mem_2", mem2);

      await sdk.trigger("mem::relate", {
        sourceId: "mem_1",
        targetId: "mem_2",
        type: "related",
      });

      const updated1 = await kv.get<Memory>("mem:memories", "mem_1");
      expect(updated1!.relatedIds!.filter((id) => id === "mem_2").length).toBe(1);
    });
  });

  describe("mem::evolve", () => {
    it("marks old memory as not latest and creates new version", async () => {
      const original = makeMemory({
        id: "mem_old",
        version: 1,
        updatedAt: "2020-01-01T00:00:00.000Z",
      });
      await kv.set("mem:memories", "mem_old", original);

      const result = (await sdk.trigger("mem::evolve", {
        memoryId: "mem_old",
        newContent: "Updated content",
        newTitle: "Updated title",
      })) as { success: boolean; memory: Memory; previousId: string };

      expect(result.success).toBe(true);
      expect(result.memory.version).toBe(2);
      expect(result.memory.content).toBe("Updated content");
      expect(result.memory.title).toBe("Updated title");
      expect(result.memory.parentId).toBe("mem_old");
      expect(result.memory.isLatest).toBe(true);

      const old = await kv.get<Memory>("mem:memories", "mem_old");
      expect(old!.isLatest).toBe(false);
      expect(old!.updatedAt).not.toBe("2020-01-01T00:00:00.000Z");
      expect(await kv.list(KV.imageRefs)).toHaveLength(0);
    });

    it("keeps the shared image embedding when the previous version is deleted", async () => {
      const imageRef = "/tmp/evolve-image.png";
      const original = makeMemory({ id: "mem_old", imageRef });
      const embedding: StoredEmbedding = {
        imageRef,
        vector: [1],
        modelName: "test",
        dimensions: 1,
        updatedAt: original.updatedAt,
      };
      await kv.set(KV.memories, original.id, original);
      await kv.set(KV.imageRefs, imageRef, 1);
      await kv.set(KV.imageEmbeddings, imageRef, embedding);

      const result = (await sdk.trigger("mem::evolve", {
        memoryId: original.id,
        newContent: "Updated content",
      })) as { success: boolean; memory: Memory };
      expect(result.success).toBe(true);
      expect.soft(await kv.get(KV.imageRefs, imageRef)).toBe(2);

      const deleted = await deleteMemoryUnderLock(kv as never, KV.memories, original.id);
      expect(deleted?.isLatest).toBe(false);
      await releaseImageRef(kv as never, sdk as never, original.id, deleted!.imageRef!);

      expect(await kv.get(KV.memories, original.id)).toBeNull();
      const evolved = await kv.get<Memory>(KV.memories, result.memory.id);
      expect(evolved).toMatchObject({ imageRef, isLatest: true });
      expect.soft(await kv.get(KV.imageRefs, imageRef)).toBe(1);
      expect(await kv.get(KV.imageEmbeddings, imageRef)).toEqual(embedding);
      getSearchIndex().remove(result.memory.id);
    });

    it.each([1, null])("keeps the old version latest when the new version cannot be written (initial image count %s)", async (initialCount) => {
      const imageRef = "/tmp/evolve-image.png";
      await kv.set("mem:memories", "mem_old", makeMemory({ id: "mem_old", imageRef }));
      if (initialCount !== null) await kv.set(KV.imageRefs, imageRef, initialCount);
      const set = kv.set;
      kv.set = (async (scope: string, key: string, data: unknown) => {
        if (scope === "mem:memories" && key !== "mem_old") throw new Error("state write failed");
        return set(scope, key, data);
      }) as typeof kv.set;

      await expect(
        sdk.trigger("mem::evolve", { memoryId: "mem_old", newContent: "Updated content" }),
      ).rejects.toThrow("state write failed");

      expect((await kv.get<Memory>("mem:memories", "mem_old"))!.isLatest).toBe(true);
      expect(await kv.list("mem:memories")).toHaveLength(1);
      expect(await kv.get(KV.imageRefs, imageRef)).toBe(1);
    });

    it("keeps the managed image and embedding when a concurrent delete races a failed evolve", async () => {
      await mkdir(IMAGES_DIR, { recursive: true });
      const imageDir = await mkdtemp(join(IMAGES_DIR, "evolve-rollback-"));
      try {
        const imageRef = join(imageDir, "shared.png");
        const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1kAAAAASUVORK5CYII=", "base64");
        await writeFile(imageRef, image);
        const original = makeMemory({ id: "mem_old", imageRef });
        const obsId = "obs_other";
        const obsScope = KV.observations("ses_1");
        const embedding: StoredEmbedding = {
          imageRef, vector: [1], modelName: "test", dimensions: 1, updatedAt: original.updatedAt,
        };
        await kv.set(KV.memories, original.id, original);
        await kv.set(obsScope, obsId, { imageRef });
        // Reproduce a legacy undercount shared by the memory and the observation.
        await kv.set(KV.imageRefs, imageRef, 1);
        await kv.set(KV.imageEmbeddings, imageRef, embedding);

        const set = kv.set;
        kv.set = (async (scope: string, key: string, data: unknown) => {
          if (scope === KV.memories && key !== original.id) {
            expect(await kv.get(KV.imageRefs, imageRef)).toBe(2);
            await kv.delete(obsScope, obsId);
            await releaseImageRef(kv as never, sdk as never, obsId, imageRef);
            expect(await kv.get(KV.imageRefs, imageRef)).toBe(1);
            throw new Error("state write failed");
          }
          return set(scope, key, data);
        }) as typeof kv.set;

        await expect(
          sdk.trigger("mem::evolve", { memoryId: original.id, newContent: "Updated content" }),
        ).rejects.toThrow("state write failed");

        expect(await kv.list(KV.memories)).toEqual([original]);
        expect.soft(await kv.get(KV.imageRefs, imageRef)).toBe(1);
        expect.soft(await kv.get(KV.imageEmbeddings, imageRef)).toEqual(embedding);
        expect(await readFile(imageRef)).toEqual(image);
      } finally {
        await rm(imageDir, { recursive: true, force: true });
      }
    });

    it("keeps the old version latest when the image reference cannot be counted", async () => {
      const imageRef = "/tmp/evolve-image.png";
      const original = makeMemory({ id: "mem_old", imageRef });
      await kv.set(KV.memories, original.id, original);
      await kv.set(KV.imageRefs, imageRef, 1);
      const set = kv.set;
      kv.set = (async (scope: string, key: string, data: unknown) => {
        if (scope === KV.imageRefs) throw new Error("image count write failed");
        return set(scope, key, data);
      }) as typeof kv.set;

      await expect(
        sdk.trigger("mem::evolve", { memoryId: original.id, newContent: "Updated content" }),
      ).rejects.toThrow("image count write failed");

      expect(await kv.list(KV.memories)).toEqual([original]);
      expect(await kv.get(KV.imageRefs, imageRef)).toBe(1);
    });

    it("returns error when memory not found", async () => {
      const result = await sdk.trigger("mem::evolve", {
        memoryId: "mem_missing",
        newContent: "Updated content",
      });

      expect((result as { success: boolean }).success).toBe(false);
    });

    it("refuses to fork an older version, an unchanged edit or an unknown type", async () => {
      await kv.set("mem:memories", "mem_old", makeMemory({ id: "mem_old", isLatest: false }));
      await kv.set("mem:memories", "mem_cur", makeMemory({ id: "mem_cur" }));

      const older = (await sdk.trigger("mem::evolve", { memoryId: "mem_old", newContent: "x" })) as { success: boolean; code: string };
      expect(older).toMatchObject({ success: false, code: "not_latest" });
      const same = (await sdk.trigger("mem::evolve", { memoryId: "mem_cur", newContent: "This is a test memory" })) as { success: boolean; code: string };
      expect(same).toMatchObject({ success: false, code: "unchanged" });
      const badType = (await sdk.trigger("mem::evolve", { memoryId: "mem_cur", newContent: "y", newType: "nope" })) as { success: boolean };
      expect(badType.success).toBe(false);
      expect((await kv.get<Memory>("mem:memories", "mem_cur"))!.isLatest).toBe(true);
    });

    it("re-derives a content-derived title, applies a new type and moves the search entry", async () => {
      const content = "Checkout applies coupons before shipping thresholds";
      await kv.set("mem:memories", "mem_t", makeMemory({ id: "mem_t", title: content, content, type: "fact" }));
      getSearchIndex().add(memoryToObservation(makeMemory({ id: "mem_t", title: content, content })));

      const result = (await sdk.trigger("mem::evolve", {
        memoryId: "mem_t",
        newContent: "Checkout applies gift cards after coupons",
        newType: "bug",
      })) as { success: boolean; memory: Memory };

      expect(result.success).toBe(true);
      expect(result.memory.title).toBe("Checkout applies gift cards after coupons");
      expect(result.memory.type).toBe("bug");
      expect(result.memory.supersedes).toEqual(["mem_t"]);
      const hits = getSearchIndex().search("gift cards", 5).map((h) => h.obsId);
      expect(hits).toContain(result.memory.id);
      expect(getSearchIndex().search("thresholds", 5).map((h) => h.obsId)).not.toContain("mem_t");
      getSearchIndex().remove(result.memory.id);
    });
  });

  describe("mem::get-related", () => {
    it("retrieves related memories within 1 hop", async () => {
      const mem1 = makeMemory({ id: "mem_1", relatedIds: ["mem_2"] });
      const mem2 = makeMemory({ id: "mem_2", relatedIds: ["mem_1", "mem_3"] });
      const mem3 = makeMemory({ id: "mem_3", relatedIds: ["mem_2"] });
      await kv.set("mem:memories", "mem_1", mem1);
      await kv.set("mem:memories", "mem_2", mem2);
      await kv.set("mem:memories", "mem_3", mem3);

      const result = (await sdk.trigger("mem::get-related", {
        memoryId: "mem_1",
        maxHops: 1,
      })) as { results: Array<{ memory: Memory; hop: number }> };

      expect(result.results.length).toBe(1);
      expect(result.results[0].memory.id).toBe("mem_2");
      expect(result.results[0].hop).toBe(1);
    });

    it("retrieves related memories within 2 hops", async () => {
      const mem1 = makeMemory({ id: "mem_1", relatedIds: ["mem_2"] });
      const mem2 = makeMemory({ id: "mem_2", relatedIds: ["mem_1", "mem_3"] });
      const mem3 = makeMemory({ id: "mem_3", relatedIds: ["mem_2"] });
      await kv.set("mem:memories", "mem_1", mem1);
      await kv.set("mem:memories", "mem_2", mem2);
      await kv.set("mem:memories", "mem_3", mem3);

      const result = (await sdk.trigger("mem::get-related", {
        memoryId: "mem_1",
        maxHops: 2,
      })) as { results: Array<{ memory: Memory; hop: number }> };

      expect(result.results.length).toBe(2);
      const ids = result.results.map((r) => r.memory.id);
      expect(ids).toContain("mem_2");
      expect(ids).toContain("mem_3");
    });

    it("preserves link order and confidence across incoming, outgoing and multi-hop relations", async () => {
      const root = makeMemory({
        id: "root",
        relatedIds: ["listed", "missing"],
        supersedes: ["superseded"],
        parentId: "parent",
      });
      const [listed, superseded, parent, incoming, outgoing, leaf, throughListed] =
        ["listed", "superseded", "parent", "incoming", "outgoing", "leaf", "through-listed"]
          .map(id => makeMemory({ id }));
      for (const memory of [root, listed, superseded, parent, incoming, outgoing, leaf, throughListed]) {
        await kv.set("mem:memories", memory.id, memory);
      }
      const relations = [
        ["incoming", "root", 0.7],
        ["root", "outgoing", 0.2],
        ["outgoing", "root", 0.7],
        ["incoming", "leaf", 0.9],
        ["leaf", "leaf", 0.95],
        ["missing", "leaf", 0.94],
        ["outgoing", "listed", 0.1],
        ["listed", "through-listed", 0.85],
      ] as const;
      for (const [i, [sourceId, targetId, confidence]] of relations.entries()) {
        await kv.set("mem:relations", `rel_${i}`, { sourceId, targetId, confidence });
      }

      const incomingResult = { memory: incoming, hop: 1, confidence: 0.7 };
      const outgoingResult = { memory: outgoing, hop: 1, confidence: 0.7 };
      expect(await sdk.trigger("mem::get-related", { memoryId: root.id, maxHops: 1 }))
        .toEqual({
          results: [
            incomingResult,
            outgoingResult,
            { memory: listed, hop: 1, confidence: 0.5 },
            { memory: superseded, hop: 1, confidence: 0.5 },
            { memory: parent, hop: 1, confidence: 0.5 },
          ],
        });
      expect(await sdk.trigger("mem::get-related", { memoryId: root.id, maxHops: 2, minConfidence: 0.7 }))
        .toEqual({
          results: [
            { memory: leaf, hop: 2, confidence: 0.95 },
            { memory: throughListed, hop: 2, confidence: 0.85 },
            incomingResult,
            outgoingResult,
          ],
        });
    });

    it("uses memory links if reading relations fails", async () => {
      const linked = makeMemory({ id: "linked" });
      await kv.set("mem:memories", "root", makeMemory({ id: "root", relatedIds: [linked.id] }));
      await kv.set("mem:memories", linked.id, linked);
      vi.spyOn(kv, "list").mockRejectedValueOnce(new Error("relations unavailable"));

      expect(await sdk.trigger("mem::get-related", { memoryId: "root" })).toEqual({
        results: [{ memory: linked, hop: 1, confidence: 0.5 }],
      });
    });

    it("returns no results for a missing root", async () => {
      expect(await sdk.trigger("mem::get-related", { memoryId: "missing" })).toEqual({ results: [] });
    });

    it("does not rescan unrelated endpoints for each visited memory", async () => {
      await kv.set("mem:memories", "root", makeMemory({ id: "root" }));
      let sourceReads = 0;
      for (let i = 0; i < 1_000; i++) {
        const id = `peer_${i}`;
        if (i < 100) await kv.set("mem:memories", id, makeMemory({ id }));
        await kv.set("mem:relations", `rel_${i}`, {
          get sourceId() {
            sourceReads++;
            return i < 100 ? "root" : "unrelated";
          },
          targetId: id,
        });
      }
      const result = (await sdk.trigger("mem::get-related", {
        memoryId: "root",
        maxHops: 1,
      })) as { results: unknown[] };

      expect(result.results).toHaveLength(100);
      expect(sourceReads).toBeLessThanOrEqual(2_000);
    });
  });
});
