import { describe, expect, it } from "vitest";
import { SearchIndex } from "../src/state/search-index.js";
import type { CompressedObservation } from "../src/types.js";

function row(id: string, narrative: string): CompressedObservation {
  return {
    id, sessionId: "s", timestamp: "2026-01-01T00:00:00Z", type: "discovery",
    title: "", narrative, facts: [], concepts: [], files: [], importance: 5,
  };
}

describe("search posting frequencies", () => {
  it("loads existing snapshots without using reverse-list order to break score ties", () => {
    const ids = ["first", "second", "third"];
    const snapshot = {
      v: 5,
      entries: ids.map(obsId => [obsId, { obsId, sessionId: "s", termCount: 3, layer: "observation" }]),
      inverted: [["cobalt", ["second", "first", "third"]], ["quartz", ["third", "second", "first"]]],
      docTerms: ids.map(id => [id, [["cobalt", id === "third" ? 1 : 2], ["quartz", id === "third" ? 2 : 1]]]),
      totalDocLength: 9,
    };
    const index = SearchIndex.deserialize(JSON.stringify(snapshot));
    expect(JSON.parse(index.serialize())).toEqual(snapshot);
    const hits = index.search("cobalt");
    expect(hits.map(h => h.obsId)).toEqual(["second", "first", "third"]);
    expect(hits[0].score).toBe(hits[1].score);
    expect(hits[0].score).toBeGreaterThan(hits[2].score);
    expect(index.search("quar", 2).map(h => h.obsId)).toEqual(["third", "second"]);
  });

  it("updates exact and prefix scores independently after replacement, removal and restore", () => {
    const index = new SearchIndex({ indexType: false });
    index.add(row("a", "cobalt cobalt cobalt coral"), "observation", "team");
    index.add(row("b", "cobalt coral coral coral"), "observation", "team");
    index.add(row("c", "cobalt cobalt cobalt cobalt"), "memory", "other");
    const copy = new SearchIndex();
    copy.restoreFrom(index);
    const original = copy.serialize();
    for (const current of [index, SearchIndex.deserialize(original)]) {
      expect(current.search("cob", 1, "all", current.scopeFilter("team"))[0].obsId).toBe("a");
      expect(current.search("coral", 1)[0].obsId).toBe("b");
      current.add(row("a", "copper"));
      current.remove("b");
      expect(current.search("cobalt", 1, "observation")).toEqual([]);
      expect(current.search("cob").map(h => h.obsId)).toEqual(["c"]);
      expect(current.search("cor")).toEqual([]);
      expect(current.search("cop").map(h => h.obsId)).toEqual(["a"]);
      current.clear();
      expect(current.size).toBe(0);
    }
    expect(copy.serialize()).toBe(original);
    expect(SearchIndex.deserialize(original).search("cobalt")).toEqual(copy.search("cobalt"));
  });

  it("keeps scores local across nested, interrupted and repeated searches", () => {
    const index = new SearchIndex({ indexType: false });
    index.add(row("a", "cobalt coral"));
    index.add(row("b", "quartz coral"));
    index.add(row("c", "quartz cobalt"));
    const saved = index.serialize();
    const queries = ["coral quartz", "cobalt coral", "quartz cobalt"];
    const expected = queries.map(query => SearchIndex.deserialize(saved).search(query));
    const revision = index.watchRevision("c");
    expect(index.search(queries[0], 2, "all", id => {
      expect(index.search(queries[1])).toEqual(expected[1]);
      return id !== "b";
    })).toEqual(expected[0].filter(hit => hit.obsId !== "b"));
    expect(() => index.search(queries[2], 1, "all", () => { throw new Error("stop"); })).toThrow("stop");
    expect(queries.map(query => index.search(query))).toEqual(expected);
    expect(index.serialize()).toBe(saved);
    expect(revision.isCurrent()).toBe(true);
    revision.release();
  });

  it("round trips an empty reverse list alongside searchable documents", () => {
    const index = new SearchIndex({ indexType: false });
    index.add(row("empty", ""));
    index.add(row("other", "copper"));
    const encoded = index.serialize();
    expect(JSON.parse(encoded).docTerms[0]).toEqual(["empty", []]);
    const copy = SearchIndex.deserialize(encoded);
    expect(copy.serialize()).toBe(encoded);
    expect(copy.search("copper")).toEqual(index.search("copper"));
    copy.remove("empty");
    expect(copy.size).toBe(1);
    expect(copy.search("copper")[0].obsId).toBe("other");
  });

  it("rejects invalid frequencies during snapshot restore", () => {
    const index = new SearchIndex({ indexType: false });
    index.add(row("a", "cobalt"));
    const snapshot = JSON.parse(index.serialize());
    for (const count of [0, -1, 1.5, Number.NaN, "2", Number.MAX_SAFE_INTEGER + 1]) {
      snapshot.docTerms[0][1][0][1] = count;
      expect(SearchIndex.deserialize(JSON.stringify(snapshot)).size, String(count)).toBe(0);
    }
  });

  it("rejects missing, duplicate and asymmetric frequencies even for an existing ID", () => {
    const index = new SearchIndex({ indexType: false });
    index.add(row("a", "cobalt"));
    index.add(row("b", "coral"));
    const encoded = index.serialize();
    for (const damage of ["orphan", "unknown", "missingEntry", "emptyPosting", "duplicateId", "duplicateTerm", "duplicateRow", "missingRow"]) {
      const damaged = JSON.parse(encoded);
      if (damage === "orphan") damaged.inverted[0][1].push("b");
      if (damage === "unknown") damaged.docTerms[0][1][0][0] = "coral";
      if (damage === "missingEntry") damaged.entries.pop();
      if (damage === "emptyPosting") damaged.entries[0][1].termCount = 0;
      if (damage === "duplicateId") damaged.inverted[0][1].push("a");
      if (damage === "duplicateTerm") damaged.docTerms[0][1].push(["cobalt", 1]);
      if (damage === "duplicateRow") damaged.docTerms.push(damaged.docTerms[0]);
      if (damage === "missingRow") damaged.docTerms.pop();
      expect(SearchIndex.deserialize(JSON.stringify(damaged)).size, damage).toBe(0);
    }
  });
});
