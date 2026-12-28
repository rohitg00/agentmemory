import { describe, expect, it } from "vitest";
import { SearchIndex } from "../src/state/search-index.js";

function indexNotes() {
  const index = new SearchIndex();
  for (const [id, narrative] of Object.entries({
    subject: "lighthouse permit",
    context: "many she her with about",
    file: "src/web/about.ts",
    suffix: "hereafter withdrawal",
    framing: "name likely types passed since",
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
      "What about 'lighthouse' permits", "What about 's' lighthouse permits",
      "What about Rosa's permit when she moved", "What about Rosa's web/about.ts permit",
    ]) {
      const original = index.search(query);
      expect(original.map(row => row.obsId)).toContain("context");
      expect(index.search(query + "?")).toEqual(original);
    }
  });

  it.each(["'", "’"])("focuses possessive questions with %s and respects scope", apostrophe => {
    const index = indexNotes();
    const question = "How many of Rosa" + apostrophe + "s lighthouse permits were about her?";
    expect(index.search(question)).toEqual(index.search("Rosa lighthouse permits"));
    expect(index.search(question, 5, "all", id => id === "context")).toEqual([]);
    expect(index.search(question.slice(0, -1)).map(row => row.obsId)).toContain("context");
  });

  it("distinguishes question framing from names, likelihood and literal acronyms", () => {
    const index = indexNotes();
    const expected = index.search("lighthouse permit");
    expect(index.search("What is the name of the lighthouse permit?")).toEqual(expected);
    expect(index.search("What would likely permit a lighthouse?")).toEqual(expected);
    expect(index.search("What would a lighthouse permit likely be?")).toEqual(expected);
    expect(index.search("What would a lighthouse be likely to permit?")).toEqual(expected);
    expect(index.search("Which types of lighthouse permits?")).toEqual(expected);
    expect(index.search("How many days have passed since the lighthouse permit?")).toEqual(index.search("days lighthouse permit"));
    for (const q of [
      "What is the name of the permit?", "What is the NAME of the lighthouse permit?",
      "Which lighthouse permit is likely?", "Who changed the lighthouse permit name?",
      "What is the name of the 'lighthouse' permit?",
      "How many tests have passed since the lighthouse permit?",
      "How many days have passed since the lighthouse permit passed?",
      "What is the name of Rosa's lighthouse permit?",
    ]) expect(index.search(q).map(row => row.obsId)).toContain("framing");
  });

  it("keeps a literal likely hint even in questions about hypothetical changes", () => {
    const index = indexNotes();
    for (const query of [
      "Which likely flag would fail validation?",
      "Would the likely flag fail validation?",
      "Would likely flag fail validation?",
      "Would likely be a useful branch hint?",
      "What would change the likely branch hint?",
      "Which likely flag would likely fail validation?",
      "What would LIKELY permit a lighthouse?",
      "How would I deploy Likely on staging?",
      "Which lighthouse permit would be likely?",
      "What would the staging URL for Likely be?",
      "What would Likely deploy on staging?",
    ]) {
      expect(index.search(query).map(row => row.obsId), query).toContain("framing");
    }
  });

  it("keeps longer words that begin with a removable term and respects scope filters", () => {
    const index = indexNotes();
    const results = index.search("What did she say about withdrawal hereafter?", 10, "all", id => id === "suffix");
    expect(results.map(row => row.obsId)).toEqual(["suffix"]);
    expect(index.search("What did she say about withdrawal hereafter?", 10, "all", id => id === "context")).toEqual([]);
  });
});
