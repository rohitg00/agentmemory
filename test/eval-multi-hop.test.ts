import { describe, expect, it, vi } from "vitest";
import { packEvidence, rankBridges, scoreSentences } from "../eval/runner/multi-hop.js";
import type { Article } from "../eval/runner/passages.js";

const equal = async (_: string, inputs: string[]) => inputs.map(() => 0);
function rank(articles: Article[], query = "Who approved the Oak rollout?") {
  const tied = articles.map(() => 1);
  return rankBridges(query, articles, tied, tied);
}

describe("multi-hop evidence", () => {
  it("connects a named project to an unmentioned review and recovers both sides", () => {
    const docs = [
      { id: "a", title: "Oak", content: "The rollout followed the River Review." },
      { id: "b", title: "Oak notes", content: "Oak rollout passed staging." },
      { id: "c", title: "River Review", content: "Dana approved the change." },
    ];
    for (const input of [docs, [...docs].reverse()]) {
      const rows = rank(input);
      expect(new Set(rows.slice(0, 2).map(r => r.id))).toEqual(new Set(["a", "c"]));
      expect(rows[0].score).toBe(rows[1].score);
      expect(rows[1].score).toBeGreaterThan(rows[2].score);
    }
  });

  it("prefers two distinct subjects over repeated references to the same subject", () => {
    const docs = [
      { id: "a", title: "Mill", content: "Mill opened in June." },
      { id: "b", title: "Mill (factory)", content: "Mill reopened in July." },
      { id: "c", title: "Station", content: "Station started in May." },
    ];
    expect(rank(docs, "Compare Mill and Station").slice(0, 2).map(x => x.id)).toContain("c");
  });

  it("does not create a bridge from a shared title or its disambiguators", () => {
    const rows = rank([
      { id: "a", title: "River (book)", content: "River (book)\nOne." },
      { id: "b", title: "River (film)", content: "River (film)\nTwo." },
    ]);
    for (const row of rows) {
      expect(row.score).toBe(0);
      expect(row.inbound).toBe(false);
      expect(row.partner).toBeUndefined();
    }
  });

  it("uses the selected pair for sentence support in both directions after a tie", () => {
    const rows = rankBridges("When was Alpha born?", [
      { id: "a", title: "Alpha", content: "Beta hosted it." },
      { id: "b", title: "Beta", content: "Alpha arrived. Gamma left." },
      { id: "c", title: "Gamma", content: "Beta filed plans." },
      { id: "d", title: "Delta", content: "Other." },
    ], [0, 0, 1, 0], [0, 0, 0, 1]);
    expect(rows[0].partner).toBe(rows[1].name);
    expect(rows[1].partner).toBe(rows[0].name);
  });

  it("rejects duplicate sources, mismatched scores and nonfinite sentence scores", async () => {
    const a = { id: "x", content: "Short." };
    expect(() => rank([a, a])).toThrow("distinct");
    expect(() => rankBridges("?", [a], [1], [])).toThrow("scores");
    expect(rank([])).toEqual([]);
    expect(Number.isFinite(rank([a])[0].score)).toBe(true);
    for (const bad of [[], [NaN], [Infinity]]) {
      await expect(scoreSentences("?", rank([a]), async () => bad)).rejects.toThrow("sentence");
    }
  });

  it("preserves UTF-16 offsets, abbreviations, internal whitespace and source order", async () => {
    const content = "Oak\n  Dr.  Li wrote 𝄞.  Dana approved it.";
    const rows = rank([{ id: "a", title: "Oak", content }]);
    const candidates = await scoreSentences("?", rows, async () => [-10, 5]);
    expect(candidates.map(c => c.text)).toEqual(["Dana approved it.", "Dr.  Li wrote 𝄞."]);
    const pack = packEvidence(candidates, 60, text => text.length);
    const text = pack.spans.map(s => content.slice(s.start, s.end)).join("\n");
    expect(text).toBe("Dr.  Li wrote 𝄞.\nDana approved it.");
    expect(pack.tokens).toBe(text.length);
    expect(pack.spans.every(s => s.id === "a")).toBe(true);
  });

  it("skips oversized spans, charges separators and keeps each sentence once", async () => {
    const rows = rank(["Long text.", "Two.", "Two.", "One."].map((content, n) => ({ content, id: String(n) })));
    const candidates = await scoreSentences("?", rows, equal);
    const cost = (s: string) => s.length;
    expect(packEvidence(candidates, 3, cost).spans).toEqual([]);
    expect(packEvidence(candidates, 8, cost).spans).toHaveLength(1);
    expect(packEvidence(candidates, 9, cost)).toMatchObject({ tokens: 9, spans: [{ id: "1" }, { id: "3" }] });
    expect(() => packEvidence(candidates, -1, cost)).toThrow("budget");
    expect(() => packEvidence(candidates, 1, () => NaN)).toThrow("count");
  });

  it("bounds the number of sentence comparisons even for many long articles", async () => {
    const rows = rank(Array.from({ length: 30 }, (_, i) => ({
      id: String(i), content: "One sentence. ".repeat(100),
    })));
    const score = vi.fn(equal);
    await scoreSentences("?", rows, score);
    expect(score.mock.calls[0][1]).toHaveLength(144);
    expect(score).toHaveBeenCalledTimes(1);
  });
});
