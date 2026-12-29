import { describe, expect, it, vi } from "vitest";
import { VectorIndex } from "../src/state/vector-index.js";

// Keep the original accumulation order as an independent reference for ranking.
function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function vector(dim: number, offset: number) {
  return Float32Array.from({ length: dim }, (_, i) => Math.sin(i * offset + 1));
}

describe("exact vector search", () => {
  it.each([1, 7, 8, 9, 14, 385, 1537, 3072])("preserves scores and top-k order in %i dimensions", dim => {
    const index = new VectorIndex();
    const query = vector(dim, 0.42);
    const expected = Array.from({ length: 31 }, (_, i) => {
      const embedding = vector(dim, i + 1);
      const obsId = `obs_${i}`;
      index.add(obsId, "session", embedding);
      return { obsId, sessionId: "session", score: cosine(query, embedding) };
    }).sort((a, b) => b.score - a.score);
    expect(index.search(query, 8)).toEqual(expected.slice(0, 8));
    expect(index.search(query, expected.length)).toEqual(expected);
  });

  it("scores every filtered tail once without moving zero or mismatched rows", () => {
    const index = new VectorIndex();
    const query = vector(384, 0.3);
    const allowed = new Set<string>();
    const expected = [];
    for (let i = 0; i < 35; i++) {
      const obsId = "obs_" + i;
      const embedding = i === 11 ? new Float32Array(384) : vector(i === 23 ? 385 : 384, i + 1);
      index.add(obsId, "session", embedding);
      if (i % 4 === 0) continue;
      allowed.add(obsId);
      expected.push({ obsId, sessionId: "session", score: cosine(query, embedding) });
      const results = index.search(query, 40, "all", undefined, id => allowed.has(id));
      expect(results).toEqual([...expected].sort((a, b) => b.score - a.score));
    }
  });

  it("keeps zero-score ties in scan order across mixed dimensions and non-finite entries", () => {
    const index = new VectorIndex();
    const query = Float32Array.of(1, 0, 0);
    const rows = [
      [0, 1, 0], [1], [0, 0, 1], [0, 0, 0], [0, 1, 1],
      [Infinity, 1, 0], [0, 1, 2], [0, 3, 4], [0, 4, 3],
    ];
    rows.forEach((row, i) => index.add(String(i), "s", Float32Array.from(row)));
    expect(index.search(query, 3).map(hit => hit.obsId)).toEqual(["0", "1", "2"]);
    const results = index.search(query);
    expect(results.map(hit => hit.obsId)).toEqual(["0", "1", "2", "3", "4", "6", "7", "8", "5"]);
    expect(Number.isNaN(results.at(-1)?.score)).toBe(true);
  });

  it("retains zero scores and tie order for mismatched and zero vectors", () => {
    const index = new VectorIndex();
    index.add("obs_a", "s", new Float32Array(3));
    index.add("obs_b", "s", Float32Array.of(1, 2));
    for (const query of [new Float32Array(2), Float32Array.of(1, 2, 3)]) {
      expect(index.search(query)).toEqual([
        { obsId: "obs_a", sessionId: "s", score: 0 },
        { obsId: "obs_b", sessionId: "s", score: 0 },
      ]);
    }
  });

  it.each(["add", "loadPersisted", "get", "entries", "listener"])("does not share indexed floats through %s", source => {
    const index = new VectorIndex();
    const input = Float32Array.of(1, 0);
    const change = (entry: { sessionId: string; embedding: Float32Array }) => {
      entry.embedding[0] = 2;
      entry.sessionId = "changed";
    };
    if (source === "listener") index.setChangeListener((_, entry) => { if (entry) change(entry); });
    if (source === "loadPersisted") index.loadPersisted("x", "original", input);
    else index.add("x", "original", input);
    if (source === "add" || source === "loadPersisted") input[0] = 2;
    if (source === "get") change(index.get("x")!);
    if (source === "entries") change([...index.entries()][0][1]);

    expect(index.search(Float32Array.of(1, 0))).toEqual([{ obsId: "x", sessionId: "original", score: 1 }]);
    expect(index.get("x")).toEqual({ sessionId: "original", embedding: Float32Array.of(1, 0) });
    expect(VectorIndex.deserialize(index.serialize()).get("x")).toEqual(index.get("x"));
  });

  it("moves an exclusive buffer without exposing it through observers or restored indexes", () => {
    const index = new VectorIndex();
    const source = Float32Array.of(3, 4);
    const alias = source.subarray(0);
    index.setChangeListener((_, entry) => entry?.embedding.fill(0));
    index.addTransferred("a", "s", source);
    expect(alias.byteLength).toBe(0);
    const restored = new VectorIndex();
    restored.restoreFrom(index);
    index.addTransferred("a", "s", Float32Array.of(0, 1));
    expect(restored.search(Float32Array.of(1, 0))[0].score).toBe(0.6);
    expect(index.search(Float32Array.of(1, 0))[0].score).toBe(0);
  });

  it("copies partial and shared buffers without detaching unrelated views", () => {
    const backing = Float32Array.of(9, 3, 4);
    const shared = new Float32Array(new SharedArrayBuffer(8));
    shared.set([3, 4]);
    const index = new VectorIndex();
    for (const input of [backing.subarray(1), shared]) {
      index.addTransferred("a", "s", input);
      input.fill(0);
      expect(index.get("a")?.embedding).toEqual(Float32Array.of(3, 4));
    }
    expect(backing[0]).toBe(9);
  });

  it("holds a stable query vector while user filters run", () => {
    const query = Float32Array.of(1, 0);
    const index = new VectorIndex();
    index.add("one", "session", Float32Array.of(1, 0));
    expect(index.search(query, 1, "all", undefined, () => {
      query[0] = 2;
      return true;
    })[0].score).toBe(1);
  });

  it("keeps accepted snapshots when callbacks replace earlier and later entries during a scan", () => {
    const index = new VectorIndex();
    const query = Float32Array.of(1, 0);
    for (const id of ["a", "hidden", "b", "other", "c", "d", "e"]) index.add(id, "old", query);
    const resolved: string[] = [];
    const hits = index.search(query, 10, "memory", id => {
      resolved.push(id);
      if (id === "b") {
        query.fill(0);
        index.add("a", "new", Float32Array.of(0, 1));
        index.add("c", "new", Float32Array.of(0, 1));
      }
      return id === "other" ? "observation" : "memory";
    }, id => id !== "hidden");
    expect(resolved).toEqual(["a", "b", "other", "c", "d", "e"]);
    expect(hits.map(hit => [hit.obsId, hit.sessionId, hit.score])).toEqual([
      ["a", "old", 1], ["b", "old", 1], ["d", "old", 1], ["e", "old", 1], ["c", "new", 0],
    ]);
  });

  it("loads the saved bytes without sharing mutations or changing the recorded norm", () => {
    const source = new VectorIndex();
    source.add("a", "s", Float32Array.of(3, 4));
    const saved = source.encodedEntry("a")!;
    const loaded = new VectorIndex();
    loaded.loadPersisted("a", saved.sessionId, saved.embedding);
    saved.embedding = "";
    loaded.get("a")!.embedding.fill(0);
    expect(loaded.search(Float32Array.of(1, 0))).toEqual([{ obsId: "a", sessionId: "s", score: 0.6 }]);
    expect(loaded.serialize()).toBe(source.serialize());
    expect(loaded.pendingChanges).toBe(0);
    expect(loaded.encodedEntry("absent")).toBeUndefined();
  });

  it("keeps restored entries and pending changes independent of their source", () => {
    const source = new VectorIndex();
    source.add("a", "original", Float32Array.of(1, 0));
    source.add("b", "original", Float32Array.of(0, 1));
    const restored = new VectorIndex();
    restored.restoreFrom(source);
    source.add("a", "newer", Float32Array.of(0, 1));
    restored.remove("b");
    restored.get("a")!.embedding.fill(0);

    expect(restored.search(Float32Array.of(1, 0))).toEqual([{ obsId: "a", sessionId: "original", score: 1 }]);
    expect(source.get("a")?.sessionId).toBe("newer");
    expect(source.has("b")).toBe(true);
    expect(restored.takeChanges()).toEqual(new Map([["a", true], ["b", false]]));
    expect(source.takeChanges()).toEqual(new Map([["a", true], ["b", true]]));
  });

  it("releases pooled storage when restored local embeddings are removed or replaced", () => {
    const index = new VectorIndex();
    const values = new Float32Array(384);
    values.set([-0, 2 ** -149, -(2 ** -149), 3, 4]);
    const encoded = Buffer.from(values.buffer).toString("base64");
    for (let i = 0; i < 100; i++) index.loadPersisted(String(i), "s", encoded);
    expect(index.pendingChanges).toBe(0);
    for (let i = 0; i < 100; i++) {
      if (i % 5 === 0) continue;
      if (i % 2) index.remove(String(i));
      else index.add(String(i), "new", new Float32Array(384));
    }
    // Public accessors return copies, so inspect only the live backing stores.
    const buffers = new Set(Array.from(index["vectors"].values(), row => row.embedding.buffer));
    const retained = Array.from(buffers).reduce((total, buffer) => total + buffer.byteLength, 0);
    expect(retained).toBe(index.size * values.byteLength);
    expect(index.encodedEntry("0")?.embedding).toBe(encoded);
    expect(index.search(values, 1)).toEqual([{ obsId: "0", sessionId: "s", score: 1 }]);
  });

  it("uses the replacement embedding after updates and persistence round trips", () => {
    const index = new VectorIndex();
    const query = Float32Array.of(1, 0);
    index.add("obs_a", "s", query);
    index.add("obs_a", "s", Float32Array.of(3, 4));
    index.loadPersisted("obs_b", "s", Float32Array.of(4, 3));
    const serialized = index.serialize();
    expect(Object.keys(JSON.parse(serialized)[0][1]).sort()).toEqual(["embedding", "sessionId"]);
    const restored = new VectorIndex();
    restored.restoreFrom(index);
    for (const candidate of [index, restored, VectorIndex.deserialize(serialized)]) {
      expect(candidate.search(query)).toEqual([
        { obsId: "obs_b", sessionId: "s", score: 0.8 },
        { obsId: "obs_a", sessionId: "s", score: 0.6 },
      ]);
    }
  });

  it("matches baseline top-k selection and tie ordering across orders, ties, and limits", () => {
    const referenceSearch = (
      entries: Array<{ obsId: string; sessionId: string; embedding: Float32Array }>,
      query: Float32Array,
      limit: number,
      accepts?: (obsId: string) => boolean,
    ) => {
      const results: Array<{ obsId: string; sessionId: string; score: number }> = [];
      let minScore = -Infinity;
      for (const entry of entries) {
        if (accepts && !accepts(entry.obsId)) continue;
        const score = cosine(query, entry.embedding);
        if (results.length < limit) {
          results.push({ obsId: entry.obsId, sessionId: entry.sessionId, score });
          if (results.length === limit) {
            results.sort((a, b) => a.score - b.score);
            minScore = results[0].score;
          }
        } else if (score > minScore) {
          results[0] = { obsId: entry.obsId, sessionId: entry.sessionId, score };
          results.sort((a, b) => a.score - b.score);
          minScore = results[0].score;
        }
      }
      results.sort((a, b) => b.score - a.score);
      return results;
    };

    const query = Float32Array.of(1, 0, 0, 0);
    const makeVec = (angle: number) => Float32Array.of(Math.cos(angle), Math.sin(angle), 0, 0);

    let seed = 1337;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };

    const tieAngles = [Math.PI, Math.PI * 0.75, Math.PI * 0.5, Math.PI * 0.25, 0];
    const datasets: Record<string, Array<{ obsId: string; sessionId: string; embedding: Float32Array }>> = {
      ascending: Array.from({ length: 120 }, (_, i) => ({
        obsId: `asc_${i}`,
        sessionId: `s_${i % 4}`,
        embedding: makeVec(Math.PI * (1 - i / 120)),
      })),
      descending: Array.from({ length: 120 }, (_, i) => ({
        obsId: `desc_${i}`,
        sessionId: `s_${i % 4}`,
        embedding: makeVec(Math.PI * (i / 120)),
      })),
      random: Array.from({ length: 120 }, (_, i) => ({
        obsId: `rand_${i}`,
        sessionId: `s_${i % 4}`,
        embedding: makeVec(Math.PI * nextRand()),
      })),
      heavyTies: Array.from({ length: 120 }, (_, i) => ({
        obsId: `tie_${i}`,
        sessionId: `s_${i % 3}`,
        embedding: makeVec(tieAngles[Math.floor(nextRand() * tieAngles.length)]),
      })),
      allEqual: Array.from({ length: 40 }, (_, i) => ({
        obsId: `eq_${i}`,
        sessionId: "s",
        embedding: makeVec(Math.PI * 0.25),
      })),
    };

    for (const [name, entries] of Object.entries(datasets)) {
      const index = new VectorIndex();
      for (const e of entries) index.add(e.obsId, e.sessionId, e.embedding);

      for (const limit of [1, 2, 5, 13, 40, 120, 150]) {
        expect(index.search(query, limit), `${name} limit=${limit}`).toEqual(
          referenceSearch(entries, query, limit),
        );
      }

      const accepts = (obsId: string) => Number(obsId.split("_")[1]) % 2 === 0;
      expect(index.search(query, 15, "all", undefined, accepts), `${name} filtered`).toEqual(
        referenceSearch(entries, query, 15, accepts),
      );
    }
  });

  it("handles non-positive, non-finite, and fractional limits safely", () => {
    const index = new VectorIndex();
    for (let i = 0; i < 5; i++) {
      index.add(`obs_${i}`, "s", Float32Array.of(i + 1, 1));
    }
    const query = Float32Array.of(1, 0);

    expect(index.search(query, 0)).toEqual([]);
    expect(index.search(query, -3)).toEqual([]);
    expect(index.search(query, Number.NaN)).toEqual([]);
    expect(index.search(query, 0.9)).toEqual([]);
    expect(index.search(query, 2.9)).toHaveLength(2);
    expect(index.search(query, Number.POSITIVE_INFINITY)).toHaveLength(5);
  });

  it("evicts NaN-scoring embeddings before valid hits and keeps valid ranking intact", () => {
    const index = new VectorIndex();
    const query = Float32Array.of(1, 0);
    index.add("bad_1", "s", Float32Array.of(Number.NaN, 0));
    index.add("weak", "s", Float32Array.of(0.1, 0.995));
    index.add("bad_2", "s", Float32Array.of(Number.NaN, 1));
    index.add("strong_1", "s", Float32Array.of(0.95, 0.312));
    index.add("strong_2", "s", Float32Array.of(1, 0));
    index.add("bad_3", "s", Float32Array.of(Number.NaN, 0));

    const top2 = index.search(query, 2);
    expect(top2.map(hit => hit.obsId)).toEqual(["strong_2", "strong_1"]);

    const top4 = index.search(query, 4);
    expect(top4.map(hit => hit.obsId)).toEqual(["strong_2", "strong_1", "weak", "bad_2"]);
    expect(Number.isNaN(top4[3].score)).toBe(true);
  });

  it("sorts at most once during ascending top-k selection", () => {
    const index = new VectorIndex();
    const query = Float32Array.of(1, 0);
    for (let i = 0; i < 1_000; i++) {
      const angle = Math.PI * (1 - i / 1_000);
      index.add(`obs_${i}`, "s", Float32Array.of(Math.cos(angle), Math.sin(angle)));
    }

    const sortSpy = vi.spyOn(Array.prototype, "sort");
    try {
      const results = index.search(query, 100);
      expect(results).toHaveLength(100);
      expect(results[0].obsId).toBe("obs_999");
      expect(results[99].obsId).toBe("obs_900");
      expect(sortSpy.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      sortSpy.mockRestore();
    }
  });
});
