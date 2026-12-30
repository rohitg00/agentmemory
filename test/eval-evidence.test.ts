import { describe, expect, it, vi } from "vitest";
import { EvidenceIndex } from "../src/state/evidence-index.js";
import { evidenceAdapter } from "../eval/runner/adapters/evidence.js";
import { createEvidenceLocal, dot, evidenceLocalAdapter, evidenceMode, evidenceReceipt } from "../eval/runner/adapters/evidence-local.js";
import { indexTurns, rankLinked } from "../eval/runner/passages.js";
import { adapters } from "../eval/runner/cli.js";

const vector = (axis: number) => {
  const row = new Float32Array(384);
  row[axis] = 1;
  return row;
};

describe("evidence retrieval", () => {
  it("preserves the original dot-product order, including slices and short tails", () => {
    const a = Float32Array.from({ length: 390 }, (_, i) => [1e14, 1, -1e14, 0.25, 2][i % 5]);
    const b = Float32Array.from(a, (_, i) => i % 3 ? 1 : 0.1);
    for (const n of [0, 1, 2, 3, 4, 5, 7, 13, 383, 384, 385]) {
      const x = a.subarray(1, n + 1), y = b.subarray(2, n + 2);
      expect(dot(x, y)).toBe(x.reduce((s, v, j) => s + v * y[j], 0));
    }
  });

  it("uses structured roles for weighting but keeps assistant-only terms searchable", async () => {
    const quote = "[user] pinned " + "pinned ".repeat(200) + "nectarine";
    const state = await evidenceAdapter.init([
      { id: "1", content: quote, turns: [{ role: "assistant", content: quote }] },
      { id: "2", content: "pinned the build", timestamp: "Monday", turns: [{ role: "human", content: "pinned the build" }] },
    ]);
    const results = await evidenceAdapter.query("what did I pin? pinned", state, 2);
    expect(results[0]).toMatchObject({ sessionId: "2", content: "[Source session date: Monday]\npinned the build" });
    expect((await evidenceAdapter.query("nectarine", state, 1))[0].content).toBe(quote);
    expect(await evidenceAdapter.query("unrelated", state, 5)).toEqual([]);
  });

  it("does not count an all-user history twice or depend on the order of opaque IDs", async () => {
    const docs = ["hazel two", "hazel three", "hazel one"].map((content, i) => ({ id: String(i), content }));
    const mixed = docs.map(doc => ({ ...doc, turns: [{ role: "user", content: doc.content }] }));
    const index = await evidenceAdapter.init(mixed);
    expect(index.search("hazel", 3)).toEqual(new EvidenceIndex(docs).search("hazel", 3));
    const other = new EvidenceIndex(docs.reverse().map((d, i) => ({ ...d, id: "gold-" + i })));
    expect(other.search("hazel", 3).map(r => r.content)).toEqual(index.search("hazel", 3).map(r => r.content));
  });

  it("scores plain documents identically in a mixed index with a scoped user field", () => {
    const docs = [
      { id: "a", content: "train ticket ticket" },
      { id: "b", content: "ticket", userTurns: [] },
      { id: "c", content: "train updates" },
    ];
    const plain = new EvidenceIndex(docs);
    const mixed = new EvidenceIndex([...docs, { id: "d", content: "train", userTurns: ["ticket", "unlisted"] }]);
    for (const query of ["ticket train", "train", "your ticket", "unlisted"]) {
      expect(mixed.search(query, 4, i => i < docs.length)).toEqual(plain.search(query, 4));
    }
    expect(mixed.search("unlisted", 1)[0].id).toBe("d");
  });

  it("keeps packed scores identical across block boundaries, filters and alternating broad and narrow queries", () => {
    const counts = new Map([[0, 256], [1, 255], [127, 257], [8191, 4096], [8192, 256], [8193, 257]]);
    const docs = Array.from({ length: 8201 }, (_, i) => ({
      id: String(i),
      content: [
        i % 2 ? "pear pear" : "plum", i < 8192 ? "orchard" : "harvest",
        i % 127 === 0 ? "grape" : "", i === 8193 ? "unique" : "",
        "apple ".repeat(counts.get(i) ?? 1), i === 8192 ? "pear ".repeat(256) : "",
      ].join(" "),
    }));
    const packed = new EvidenceIndex(docs);
    // An excluded second field forces an independent, uncompressed scoring path.
    const reference = new EvidenceIndex([...docs, { id: "other", content: "", userTurns: ["pear"] }]);
    for (const include of [undefined, (i: number) => i % 5 !== 0, (i: number) => i % 127 === 0]) {
      for (const query of ["unique pear", "orchard", "pear plum grape", "harvest", "missing", "unique", "grape pear", "apple", "apple pear", "unique apple harvest"]) {
        const expected = reference.search(query, 8, i => i < docs.length && (!include || include(i)));
        expect(packed.search(query, 8, include)).toEqual(expected);
      }
    }
    expect(packed.search("unique", 1)[0].id).toBe("8193");
  });

  it("keeps late winners and stable ties after long runs below the cutoff", () => {
    const docs = Array.from({ length: 2048 }, (_, i) => ({
      id: String(i),
      content: i < 512 ? "receipt zebra" : i < 1408 ? "receipt extra filler words" : "unrelated",
    }));
    docs[2044].content = "receipt apple";
    docs[2045].content = "receipt apple";
    docs[2047].content = "receipt priority";
    const dense = new EvidenceIndex(docs);
    // A projection uses the sparse path. Asking for all hits avoids pruning.
    const sparse = new EvidenceIndex(docs, text => text);
    for (const include of [undefined, (i: number) => i % 3 !== 0]) {
      for (const query of ["receipt priority", "receipt", "priority", "absent", "receipt"]) {
        const all = sparse.search(query, docs.length, include);
        for (const limit of [1, 5, 60, 256, 513]) {
          expect(dense.search(query, limit, include)).toEqual(all.slice(0, limit));
        }
      }
    }
  });

  it("keeps first-match order for identical sources indexed with different text", () => {
    const docs = Array.from({ length: 1024 }, (_, i) => ({ id: String(i), content: "receipt" }));
    const index = new EvidenceIndex(docs, (_, i) => i % 2 ? "pear" : "plum");
    expect(index.search("pear plum", 2).map(hit => hit.id)).toEqual(["1", "3"]);
    expect(index.search("plum pear", 2).map(hit => hit.id)).toEqual(["0", "2"]);
  });

  it("preserves content ties and first matches when selecting a small prefix", () => {
    const docs = [..."zzzyxwvutsrqponmlkjihgfedcbaaa"].map((letter, i) => ({
      id: String(i), content: "invoice " + letter,
    }));
    const index = new EvidenceIndex(docs);
    const all = index.search("invoice", docs.length);
    expect(all.map(hit => hit.id)).toEqual(
      [...docs].sort((a, b) => a.content.localeCompare(b.content)).map(doc => doc.id),
    );
    for (const limit of [1, 2, 5, 12, Number.MAX_SAFE_INTEGER]) {
      expect(index.search("invoice", limit)).toEqual(all.slice(0, limit));
    }
    const same = new EvidenceIndex([
      { id: "late", content: "receipt", userTurns: ["pear"] },
      { id: "early", content: "receipt", userTurns: ["plum"] },
    ]);
    expect(same.search("plum pear", 1)[0].id).toBe("early");
    expect(same.search("pear plum", 1)[0].id).toBe("late");
  });

  it("counts both fields independently and clears all matching scores between searches", () => {
    const index = new EvidenceIndex([
      { id: "a", content: "pear pear", userTurns: ["pear", "pear"] },
      { id: "b", content: "plum plum", userTurns: ["pear"] },
      { id: "c", content: "grape plum" },
    ]);
    const weight = Math.log(4 / 2.5) ** 1.25;
    const first = index.search("pear pear", 1);
    expect(first[0].id).toBe("a");
    expect(first[0].score).toBeCloseTo(weight * (2 / 3.2 + 6 / 3.2), 12);
    first[0].score = 0;
    expect(index.search("unmatched", 1)).toEqual([]);
    expect(index.search("plum", 1)[0].id).toBe("b");
    const hits = index.search("your pear", 3);
    expect(hits.map(hit => hit.id)).toEqual(["a", "b"]);
    expect(hits[0].score).toBeCloseTo(weight * 4 / 3.2, 12);
    expect(hits[1].score).toBeCloseTo(weight / 2.2, 12);
  });

  it("handles Unicode separators without splitting words that contain non-ASCII letters, marks or digits", () => {
    const index = new EvidenceIndex([
      { id: "plain", content: "ORBIT 2026 launch" },
      { id: "quoted", content: "“Orbit”\u2009\u2014\u20092026… launch €" },
      { id: "other", content: "orbitø 2026\u0661 launch\u0301" },
    ]);
    const hits = index.search("orbit 2026 launch", 3);
    expect(hits.map(hit => hit.id)).toEqual(["plain", "quoted"]);
    expect(hits[0].score).toBe(hits[1].score);
    expect(index.search("orbitø 2026\u0661 launch\u0301", 3).map(hit => hit.id)).toEqual(["other"]);
  });

  it("matches accented keywords across precomposed and decomposed Unicode forms", () => {
    const nfc = "caf\u00e9";
    const nfd = "cafe\u0301";
    const index = new EvidenceIndex([
      { id: "a", content: `Met at the ${nfc}` },
      { id: "b", content: `Ordered ${nfd} beans` },
    ]);
    expect(index.search(nfd, 2).map(r => r.id).sort()).toEqual(["a", "b"]);
    expect(index.search(nfc, 2).map(r => r.id).sort()).toEqual(["a", "b"]);
  });

  it("keeps rare subjects above time modifiers, supports CJK and rejects bad inputs", () => {
    const docs = [{ id: "a", content: "last week" }, { id: "b", content: "tulip bulb" }, { id: "c", content: "東京" }];
    const index = new EvidenceIndex(docs);
    expect(index.search("tulips last week", 1)[0].id).toBe("b");
    expect(index.search("東京", 1)[0].id).toBe("c");
    expect(index.search("....", 5)).toEqual([]);
    expect(new EvidenceIndex([]).search("test", 1)).toEqual([]);
    expect(() => new EvidenceIndex([...docs, docs[0]])).toThrow("Duplicate");
    expect(() => index.search("tulip", 0)).toThrow("limit");
  });

  it("matches the best human passage, returns original sources and keeps nested prefixes", async () => {
    const encode = vi.fn(async (batch: string[]) => batch.map(s => vector(["kayak", "canoe"].includes(s) ? 0 : 1)));
    const local = createEvidenceLocal(encode);
    const turns = [{ role: "user", content: "mountain lake" }, { role: "assistant", content: "paddle" }, { role: "user", content: "canoe" }];
    const state = await local.init([
      { id: "z", content: "mountain lake\npaddle\ncanoe", turns },
      { id: "a", content: "A: river\nB: boat" },
      { id: "b", content: "ticket" },
    ]);
    expect(state.documents[0].vectors.map(v => v[0])).toEqual([0, 1]);
    expect(encode.mock.calls[0][0].sort()).toEqual(["A: river", "B: boat", "canoe", "mountain lake", "ticket"]);
    const full = await local.query("kayak", state, 3);
    expect(full[0]).toMatchObject({ sessionId: "z", content: "mountain lake\npaddle\ncanoe" });
    expect(await local.query("kayak", state, 1)).toEqual(full.slice(0, 1));
    expect(await local.query(" ", state, 2)).toEqual([]);
    await expect(local.query("kayak", state, -1)).rejects.toThrow("limit");
  });

  it("keeps lexical evidence when embeddings tie across differently sized batches", async () => {
    const local = createEvidenceLocal(async batch => batch.map(() => vector(0)));
    const state = await local.init(Array.from({ length: 35 }, (_, i) => ({ id: String(i), content: i === 34 ? "parrot" : "other" })));
    const rows = await local.query("parrot", state, 5);
    expect(rows[0].sessionId).toBe("34");
    expect(rows.every(r => Number.isFinite(r.score))).toBe(true);
  });

  it("refuses missing, truncated or nonfinite embeddings", async () => {
    for (const bad of [[], [new Float32Array(1)], [new Float32Array(384).fill(NaN)]]) {
      const local = createEvidenceLocal(async () => bad);
      await expect(local.init([{ id: "1", content: "hello" }])).rejects.toThrow("Invalid evidence");
    }
  });

  it("only declares the pinned model for the real opt-in encoder", () => {
    expect(evidenceMode("evidence")).toBe(adapters.evidence);
    expect(evidenceMode("evidence-local")).toBe(adapters["evidence-local"]);
    expect(evidenceMode("bm25")).toBeUndefined();
    expect(evidenceReceipt(adapters.bm25)).toEqual({});
    expect(evidenceReceipt(evidenceAdapter)).not.toHaveProperty("embedding");
    expect(evidenceReceipt(evidenceLocalAdapter)).toMatchObject({ embedding: { maxTokens: 256, pooling: "cls" } });
  });
});

describe("passage reranking", () => {
  it("looks at adjacent turns only in the same session, then returns complete original turns", async () => {
    const adapter = createEvidenceLocal(async batch => batch.map(() => vector(0)));
    const score = vi.fn(async (_query: string, texts: string[]) => texts.map(text =>
      text === "blue" || text === "red\nblue\ngreen" ? 1 : 0));
    const query = await indexTurns([
      [{ id: "1", content: "red" }, { id: "2", content: "blue" }, { id: "3", content: "green" }],
      [{ id: "4", content: "violet" }],
    ], adapter, score);
    const ranked = await query("red");
    expect(ranked[0]).toMatchObject({ sessionId: "2", content: "blue" });
    expect(score.mock.calls[0][1].slice(4).sort()).toEqual(["blue\ngreen", "red\nblue", "red\nblue\ngreen", "violet"]);
    expect(ranked).toHaveLength(4);
    await expect(indexTurns([[{ id: "a", content: "x" }], [{ id: "a", content: "y" }]], adapter)).rejects.toThrow("distinct");
  });

  it("rejects a foreign singleton and uses only canonical turn text", async () => {
    const adapter = createEvidenceLocal(async batch => batch.map(() => vector(0)));
    const query = await indexTurns([[{ id: "source", content: "original" }]], adapter);
    adapter.query = async () => [{ sessionId: "unknown", content: "foreign", score: 1 }];
    await expect(query("keyword")).rejects.toThrow("Invalid ranked turn");
    adapter.query = async () => [{ sessionId: "source", content: "changed", score: 1 }];
    expect((await query("keyword"))[0].content).toBe("original");
  });

  it("scores at most 30 turns twice and never links distinct sessions", async () => {
    const adapter = createEvidenceLocal(async batch => batch.map(() => vector(0)));
    const score = vi.fn(async (_query: string, texts: string[]) => texts.map(() => 1));
    const docs = Array.from({ length: 50 }, (_, i) => ({ id: String(i), content: "red " + i }));
    const before = await adapter.query("red", await adapter.init(docs), 100);
    const search = await indexTurns(docs.map(doc => [doc]), adapter, score);
    const rows = await search("red");
    expect(rows.map(row => row.sessionId)).toEqual(before.map(row => row.sessionId));
    expect(score.mock.calls[0][1]).toHaveLength(60);
  });

  it("preserves the first ten and can restore an adjacent reply missing from the shortlist", async () => {
    const adapter = createEvidenceLocal(async batch => batch.map(() => vector(0)));
    const docs = Array.from({ length: 105 }, (_, i) => ({ id: String(i), content: "note " + i }));
    const before = await adapter.query("note", await adapter.init(docs), 100);
    const anchor = docs.find(doc => doc.id === before[0].sessionId)!;
    const missing = docs.filter(doc => !before.some(hit => hit.sessionId === doc.id));
    const rest = docs.filter(doc => doc !== anchor && !missing.includes(doc));
    const search = await indexTurns([[anchor, ...missing], ...rest.map(doc => [doc])], adapter,
      async (_, texts) => texts.map(() => 1));
    const rows = await search("note");
    expect(rows.slice(0, 10).map(row => row.sessionId)).toEqual(before.slice(0, 10).map(row => row.sessionId));
    expect(rows[10].sessionId).toBe(missing[0].id);
    expect(rows.some(row => row.sessionId === missing[1].id)).toBe(false);
    expect(new Set(rows.map(row => row.sessionId)).size).toBe(100);
    expect(rows.every((row, i) => !i || row.score <= rows[i - 1].score)).toBe(true);
  });

  it("links whole title mentions once, even with repeated references and tied model scores", () => {
    const docs = [
      { id: "a", title: "Swifts", content: "Swifts use River Bend. River Bend." },
      { id: "b", title: "River", content: "Riverside" },
      { id: "c", title: "River Bend (reserve)", content: "A reserve" },
      { id: "d", title: "Swift", content: "Rivers" },
    ];
    const scores = [1, 1, 1, 1];
    const rows = rankLinked("Swifts?", docs, scores, scores);
    expect(rows[0].sessionId).toBe("a");
    expect(rows.find(r => r.sessionId === "c")!.score).toBeCloseTo(0.07);
    expect(rows.find(r => r.sessionId === "d")!.score).toBe(0);
    expect(() => rankLinked("test", docs, scores, [NaN])).toThrow("scores");
    expect(() => rankLinked("test", Array(101).fill(docs[0]), [], [])).toThrow("100");
  });
});
