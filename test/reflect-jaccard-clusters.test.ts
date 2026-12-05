import { describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  buildJaccardClusters,
  buildJaccardClustersYielding,
  registerReflectFunctions,
} from "../src/functions/reflect.js";
import { KV } from "../src/state/schema.js";
import type { Lesson, SemanticMemory } from "../src/types.js";

function pairwiseJaccardClusters(
  semanticMemories: SemanticMemory[],
  lessons: Lesson[],
  maxClusters: number,
): string[][] {
  const allConcepts = new Map<string, Set<string>>();
  for (const sem of semanticMemories) {
    for (const term of sem.fact.toLowerCase().split(/\s+/).filter((t) => t.length > 3)) {
      if (!allConcepts.has(term)) allConcepts.set(term, new Set());
      allConcepts.get(term)!.add(sem.id);
    }
  }
  for (const lesson of lessons) {
    for (const tag of lesson.tags) {
      const key = tag.toLowerCase();
      if (!allConcepts.has(key)) allConcepts.set(key, new Set());
      allConcepts.get(key)!.add(lesson.id);
    }
  }
  const conceptList = [...allConcepts.keys()].filter((k) => allConcepts.get(k)!.size >= 2);
  const visited = new Set<string>();
  const clusters: string[][] = [];
  for (const concept of conceptList) {
    if (clusters.length >= maxClusters) break;
    if (visited.has(concept)) continue;
    const cluster = [concept];
    visited.add(concept);
    const docsA = allConcepts.get(concept)!;
    for (const other of conceptList) {
      if (visited.has(other)) continue;
      const docsB = allConcepts.get(other)!;
      let intersection = 0;
      for (const d of docsA) if (docsB.has(d)) intersection++;
      const union = docsA.size + docsB.size - intersection;
      if (union > 0 && intersection / union > 0.3) {
        cluster.push(other);
        visited.add(other);
      }
    }
    if (cluster.length >= 2) clusters.push(cluster);
  }
  return clusters;
}

function random(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

function corpus(seed: number, facts: number, vocabulary: number, skew: number) {
  const next = random(seed);
  const word = () => `word${Math.floor(vocabulary * Math.pow(next(), skew))}`;
  const topics = Array.from({ length: Math.max(4, Math.floor(facts / 20)) }, (_, t) =>
    Array.from({ length: 3 + (t % 5) }, (_, w) => `topic${t}w${w}`));
  const semantic = Array.from({ length: facts }, (_, i) => {
    const topic = topics[Math.floor(topics.length * Math.pow(next(), 2))];
    const words = topic.filter(() => next() < 0.7);
    for (let n = 1 + Math.floor(next() * 8); n > 0; n--) words.push(word());
    if (next() < 0.2) words.push("tiny", words[0]?.toUpperCase() ?? "TINY");
    return { id: `sem_${i}`, fact: words.join(next() < 0.5 ? " " : "  ") } as SemanticMemory;
  });
  const lessons = Array.from({ length: Math.floor(facts / 4) }, (_, i) => ({
    id: next() < 0.1 ? `sem_${i}` : `lesson_${i}`,
    tags: Array.from({ length: 1 + Math.floor(next() * 4) }, () => (next() < 0.5 ? word() : "ab")),
    content: "",
  }) as unknown as Lesson);
  return { semantic, lessons };
}

describe("buildJaccardClusters", () => {
  it("returns the clusters the pairwise scan returned", () => {
    let compared = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const { semantic, lessons } = corpus(seed, 20 + seed * 8, 10 + seed * 3, 1 + (seed % 4));
      for (const limit of [1, 3, 10, 50]) {
        const expected = pairwiseJaccardClusters(semantic, lessons, limit);
        expect(buildJaccardClusters(semantic, lessons, limit)).toEqual(expected);
        compared += expected.length;
      }
    }
    expect(compared).toBeGreaterThan(500);
  }, 60_000);

  it("returns the same clusters when it yields to the event loop", async () => {
    const { semantic, lessons } = corpus(99, 3000, 400, 2);
    const expected = pairwiseJaccardClusters(semantic, lessons, 50);
    expect(expected.length).toBeGreaterThan(5);
    expect(await buildJaccardClustersYielding(semantic, lessons, 50)).toEqual(expected);
  });

  async function eventLoopGaps(work: () => Promise<unknown>): Promise<{ longest: number; total: number }> {
    const started = performance.now();
    let last = started;
    let longest = 0;
    const tick = () => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    };
    const ticker = setInterval(tick, 5);
    try {
      await work();
      tick();
    } finally {
      clearInterval(ticker);
    }
    return { longest, total: performance.now() - started };
  }
  const longestEventLoopGap = async (work: () => Promise<unknown>) => (await eventLoopGaps(work)).longest;

  it("yields while it indexes a store with many lessons", async () => {
    const lessons = Array.from({ length: 600_000 }, (_, i) => ({
      id: `lesson_${i}`,
      tags: [`tag${i}`, `tag${i + 1}`, `group${i % 5000}`, `kind${i % 7}`],
      content: "",
    }) as unknown as Lesson);
    expect(await longestEventLoopGap(() => buildJaccardClustersYielding([], lessons, 50))).toBeLessThan(250);
  }, 60_000);

  it("yields inside one lesson with a very long tag list", async () => {
    const tags = Array.from({ length: 1_500_000 }, (_, i) => `tag${i}`);
    const lessons = [
      { id: "lesson_a", tags, content: "" },
      { id: "lesson_b", tags: tags.slice(0, 1000), content: "" },
    ] as unknown as Lesson[];
    const { longest, total } = await eventLoopGaps(() => buildJaccardClustersYielding([], lessons, 50));
    expect(longest).toBeLessThan(total / 3);
  }, 60_000);

  it("yields inside the posting list of a term every fact shares", async () => {
    const semantic = Array.from({ length: 400_000 }, (_, i) => (
      { id: `sem_${i}`, fact: `shared common word${i} other${i % 3}` }) as SemanticMemory);
    const lessons = [{ id: "sem_0", tags: ["shared"], content: "" }] as unknown as Lesson[];
    expect(await longestEventLoopGap(() => buildJaccardClustersYielding(semantic, lessons, 50))).toBeLessThan(250);
  }, 60_000);

  it("clusters a large store in bounded time", () => {
    const { semantic, lessons } = corpus(7, 60_000, 30_000, 3);
    const started = performance.now();
    const clusters = buildJaccardClusters(semantic, lessons, 50);
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(clusters.length).toBeGreaterThan(0);
  }, 60_000);
});

describe("mem::reflect on a large store without a concept graph", () => {
  it("keeps the event loop responsive while it clusters", async () => {
    const { semantic } = corpus(11, 60_000, 30_000, 3);
    const scopes = new Map<string, Map<string, unknown>>([
      [KV.semantic, new Map(semantic.map((s) => [s.id, s]))],
    ]);
    const kv = {
      get: async (scope: string, key: string) => scopes.get(scope)?.get(key) ?? null,
      set: async (scope: string, key: string, value: unknown) => {
        if (!scopes.has(scope)) scopes.set(scope, new Map());
        scopes.get(scope)!.set(key, value);
        return value;
      },
      delete: async (scope: string, key: string) => { scopes.get(scope)?.delete(key); },
      list: async (scope: string) => [...(scopes.get(scope)?.values() ?? [])],
    };
    const functions = new Map<string, Function>();
    const sdk = {
      registerFunction: (id: string, handler: Function) => functions.set(id, handler),
      registerTrigger: () => {},
      trigger: async () => ({}),
    };
    const provider = { name: "test", summarize: async () => "<insights></insights>", compress: async () => "" };
    registerReflectFunctions(sdk as never, kv as never, provider as never);

    let last = performance.now();
    let longestGap = 0;
    const tick = () => {
      const now = performance.now();
      longestGap = Math.max(longestGap, now - last);
      last = now;
    };
    const ticker = setInterval(tick, 5);
    try {
      const result = await functions.get("mem::reflect")!({ skipUnchanged: true, maxClusters: 1 });
      tick();
      expect(result.clusterStrategy).toBe("jaccard");
    } finally {
      clearInterval(ticker);
    }
    expect(longestGap).toBeLessThan(1_000);
  }, 120_000);
});
