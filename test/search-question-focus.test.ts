import { describe, expect, it } from "vitest";
import { SearchIndex } from "../src/state/search-index.js";

function indexNotes() {
  const index = new SearchIndex();
  for (const [id, narrative] of Object.entries({
    subject: "lighthouse permit",
    context: "many she her with about",
    file: "src/web/about.ts",
    suffix: "hereafter withdrawal",
  })) {
    index.add({
      id, sessionId: id, narrative, timestamp: "2026-01-01T00:00:00Z", type: "discovery",
      title: "", facts: [], concepts: [], files: [], importance: 5,
    });
  }
  return index;
}

describe("question focus in keyword search", () => {
  it("uses the subject of a plain question while preserving the original keyword search", () => {
    const index = indexNotes();
    const question = "How many lighthouse permits did she get";
    expect(index.search(question + "?")).toEqual(index.search("lighthouse permits get"));
    expect(index.search(question + "？")).toEqual(index.search("lighthouse permits get"));
    expect(index.search(question).map(row => row.obsId)).toContain("context");
  });

  it("keeps short questions, literal syntax, paths and acronyms intact", () => {
    const index = indexNotes();
    for (const query of [
      "What about her permit", "How many permits", "Does HER lighthouse permit work",
      'What about "lighthouse" permits', "What about web/about.ts permits",
      "What about lighthouse_permit dates", "What about lighthouse-permit dates",
    ]) {
      const original = index.search(query);
      expect(original.map(row => row.obsId)).toContain("context");
      expect(index.search(query + "?")).toEqual(original);
    }
  });

  it("keeps longer words that begin with a removable term and respects scope filters", () => {
    const index = indexNotes();
    const results = index.search("What did she say about withdrawal hereafter?", 10, "all", id => id === "suffix");
    expect(results.map(row => row.obsId)).toEqual(["suffix"]);
    expect(index.search("What did she say about withdrawal hereafter?", 10, "all", id => id === "context")).toEqual([]);
  });
});
