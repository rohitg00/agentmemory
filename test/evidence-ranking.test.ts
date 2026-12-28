import { describe, expect, it } from "vitest";
import { EvidenceIndex } from "../src/functions/evidence.js";
import type { WorkspaceRecord } from "../src/types.js";

const turns = [
  "Lane: Mina, did you choose a rollback threshold?",
  "Mina: I chose a rollback threshold of three errors.",
  "Lane: Why three?",
  "Mina: Our test data had two transient failures.",
];
const query = "What rollback threshold did Mina choose?";

function record(content: string[], tagged = true): WorkspaceRecord {
  return {
    id: "source", session: "review", author: "engineer", fingerprint: "fixture",
    createdAt: "2026-01-01T00:00:00Z",
    messages: content.map((text, i) => ({
      content: text, role: tagged ? (i % 2 ? "assistant" : "user") : "note", timestamp: 100 + i,
    })),
  };
}

describe("workspace passage ranking", () => {
  it("stems the last word of a sentence the same way as a bare word", () => {
    const index = new EvidenceIndex([record(["Confirm deliveries.", "Confirm deliveries"])]);
    const hits = index.search("deliveries", 2, false);
    expect(hits).toHaveLength(2);
    expect(hits[0].score).toBe(hits[1].score);
  });

  it("ranks a named participant's answer ahead of the question that mentions them", () => {
    const index = new EvidenceIndex([]);
    expect(index.append(record(turns))).toBe(true);
    expect(index.search(query, 1, false)[0].content).toBe(turns[0]);
    expect(index.search(query, 1)[0].content).toBe(turns[1]);
    expect(index.search(query.toLowerCase(), 1)[0].content).toBe(turns[1]);
    expect(index.search(query, 4)).toEqual(new EvidenceIndex([record(turns)]).search(query, 4));
  });

  it("leaves ambiguous names and partial conversations at their normal ranks", () => {
    const index = new EvidenceIndex([record(turns)]);
    const plain = new EvidenceIndex([record(turns, false)]);
    for (const text of [query.replace("Mina", "Mina and Lane"), query.replace("Mina", "Minal"), "Mina rollback threshold"]) {
      expect(index.search(text, 4).map(h => h.score)).toEqual(plain.search(text, 4).map(h => h.score));
    }
    for (const filters of [{ from: 101 }, { until: 103 }, { exclude: ["source.3.0"] }]) {
      expect(index.search(query, 4, true, filters).map(h => h.score))
        .toEqual(plain.search(query, 4, true, filters).map(h => h.score));
    }
  });

  it("does not infer speakers from quotes, headers, one-off labels or conflicting roles", () => {
    for (const lines of [
      turns.map(t => "> " + t),
      turns.map(t => t.replace("Lane:", "From:")),
      turns.map(t => t.replace(": ", ": > ")),
      turns.slice(0, 2),
      [...turns.slice(0, 3), "Kim: I approve."],
    ]) {
      const rank = (tagged: boolean) => new EvidenceIndex([record(lines, tagged)]).search(query, 4).map(h => h.score);
      expect(rank(true)).toEqual(rank(false));
    }
  });
});
