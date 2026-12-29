import { describe, expect, it } from "vitest";
import { EvidenceIndex } from "../src/state/evidence-index.js";
import { countInput } from "../eval/runner/qa/compact-text.js";
import { createTrajectorySearch, phraseCoverage, trajectoryBlocks, type V2Question } from "../eval/runner/qa/trajectory.js";

function state(lines: string[], action: string | null = null) {
  return { accessibility_tree: ["Projects", ...lines].join("\n"), action, thought: "hidden rationale" };
}

const task = { id: "one", goal: "Review tasks", domain: "web" };

describe("LongMemEval-V2 text preparation", () => {
  it("follows changed controls and the observed action target, ignoring transient IDs and action arguments", () => {
    const lines = ["[1] heading 'Inbox'", "[2] textbox 'Search', focused", "[3] option 'Pending'"];
    const moved = lines.map(line => line.replace("[", "[1"));
    const trace = { ...task, states: [
      state(lines), state(moved, "fill('2', 'private input')"), state(moved),
      state([...moved.slice(0, 2), "[13] option 'Complete', selected=true"]),
    ] };
    const docs = trajectoryBlocks(trace, "changes");
    expect(docs).toHaveLength(2);
    expect(docs[0]).toContain("Action: fill textbox Search");
    expect(docs[1]).toContain("textbox Search\noption Complete selected=true");
    for (const view of ["raw", "changes"] as const) {
      expect(trajectoryBlocks(trace, view).join(" ")).not.toMatch(/private input|hidden rationale/);
    }
    expect(trajectoryBlocks(trace, "raw")).toHaveLength(4);
  });

  it("keeps reordered labels even if all options were present before", () => {
    const trace = { ...task, states: [state(["Orange", "Pear", "Apple"]), state(["Apple", "Orange", "Pear"])] };
    expect(trajectoryBlocks(trace, "changes").at(-1)).toContain("Apple\nOrange\nPear");
  });

  it("keeps UTF-16 characters intact at chunk boundaries and tolerates absent trees", () => {
    const long = "x".repeat(1199) + "🌍tail";
    const trace = { ...task, states: [{ accessibility_tree: null, action: null }, state([long])] };
    for (const view of ["changes", "raw"] as const) {
      const texts = trajectoryBlocks(trace, view);
      expect(texts).toHaveLength(2);
      expect(texts[1]).toContain("🌍tail");
      expect(texts[0].endsWith("x")).toBe(true);
    }
  });

  it("keeps title-only observations and signals omitted rows when packing repeated controls", () => {
    const screen = trajectoryBlocks({ ...task, states: [{ accessibility_tree: "Catalog", action: null }] }, "changes");
    expect(screen).toHaveLength(1);
    expect(screen[0]).toContain("Catalog");
    const sources = new Map([["a", ["Dashboard\n\norders orders", "Catalog\n\nBefore\norders orders\nAfter"]]]);
    const search = createTrajectorySearch(sources, "changes");
    const first = search("orders", ["a"], 100);
    expect(first.packed[1]).toContain("Before\n…\nAfter");
    expect(search("orders", ["a"], 100).digest).toBe(first.digest);
  });

  it("retrieves a final state through its page title without widening the requested history", () => {
    const booking = [
      "Harbor ferry\nTask: Change departure\nAction: click Reschedule\n\nSelect a date",
      "Confirmation\nTask: Change departure\n\nFriday at 14:00",
    ];
    const sources = new Map([
      ["a", booking],
      ["b", ["Harbor ferry\nTask: Change departure\n\nPrivate departure", "Private confirmation\n\nThursday"]],
    ]);
    const search = createTrajectorySearch(sources, "changes");
    const expected = createTrajectorySearch(new Map([["a", booking]]), "changes");
    const result = search("harbor ferry", ["a"], 200);
    expect(result.digest).toBe(expected("harbor ferry", ["a"], 200).digest);
    expect(result.packed[0]).toContain("Harbor ferry");
    expect(result.packed.join("\n")).toContain("Friday at 14:00");
    expect(result.packed.join("\n")).not.toMatch(/Private|Thursday/);
    expect(search("harbor ferry", ["b"], 200).packed.join("\n")).toContain("Thursday");
    expect(search("harbor ferry", ["a"], 200).digest).toBe(result.digest);
    expect(createTrajectorySearch(sources, "raw")("harbor ferry", ["a"], 200).packed.join("\n")).not.toContain("Friday");
    expect(search("harbor ferry", ["a"], 9).tokens).toBeLessThanOrEqual(9);
  });

  it("counts a repeated goal on actions and the final state but returns the full matched excerpt", () => {
    const pages = ["Map\nTask: Reserve mooring\n\nDockside", "Map\nTask: Reserve mooring\n\nPier 9"];
    const search = createTrajectorySearch(new Map([["a", pages]]), "changes");
    expect(search("mooring", ["a"], 100).packed).toEqual([pages[1]]);
    expect(search("dockside", ["a"], 100).packed).toEqual([pages[0]]);
    const withAction = pages[0].replace("\n\n", "\nAction: click Hold\n\n");
    const updated = createTrajectorySearch(new Map([["a", [withAction, pages[1]]]]), "changes");
    expect(updated("mooring", ["a"], 100).packed.join("\n")).toContain("Action: click Hold");
  });

  it("recomputes term frequencies and length normalization for each allowed history", () => {
    const docs = [
      { id: "a", content: "quiet ferry", userTurns: ["quiet"] },
      { id: "b", content: "ferry ".repeat(80) + "port" },
      { id: "c", content: "port" },
      { id: "d", content: "ferry service" },
      { id: "e", content: "" },
    ];
    const index = new EvidenceIndex(docs);
    for (const scope of ["acde", "b", "", "acde", "abcd", "abcde"]) {
      const selected = new EvidenceIndex(docs.filter(doc => scope.includes(doc.id)));
      for (const k of [1, 3, 10]) {
        const q = "quiet ferry port";
        expect(index.search(q, k, i => scope.includes(docs[i].id))).toEqual(selected.search(q, k));
      }
    }
  });

  it("rejects invalid histories and prevents a caller from widening a scope by mutating the source map", () => {
    const sources = new Map([["a", ["kite string"]], ["b", ["kite kite spool"]]]);
    const search = createTrajectorySearch(sources, "changes");
    sources.delete("b");
    expect(search("kite", ["a"], 20).packed).toEqual(["kite string"]);
    expect(search("kite", ["b"], 20).packed).toEqual(["kite kite spool"]);
    for (const ids of [[], ["a", "a"], ["missing"]]) expect(() => search("kite", ids, 10)).toThrow(/history/);
    expect(() => search("kite", ["a"], 0)).toThrow(/token/);
  });

  it("keeps distinct page titles with repeated bodies and charges the exact joined context", () => {
    const sources = new Map([["a", ["One\n\nkite", "Two\n\nkite", "kite reel", "kite guide"]]]);
    const search = createTrajectorySearch(sources, "changes");
    const result = search("kite", ["a"], 100);
    expect(result.packed).toHaveLength(4);
    expect(result.packed.join("\n")).toMatch(/One[\s\S]*Two/);
    expect(result.packed.filter(p => p.endsWith("kite"))).toHaveLength(1);
    for (const budget of [1, 3, 6, 12, 100]) {
      const { packed, tokens } = search("kite", ["a"], budget);
      expect(tokens).toBe(countInput(packed.join("\n\n")));
      expect(tokens).toBeLessThanOrEqual(budget);
    }
    expect(createTrajectorySearch(sources, "raw")("kite", ["a"], 100).packed).toHaveLength(4);
  });

  it.each(["raw", "changes"] as const)("preserves o200k boundaries across repeated %s lines", view => {
    const texts = ["Kite!\n/flight\n\nMenu\n\nBranch", "Kite.\n \n  Login\n\nRésumé\n\tA",
      "Kite\n\nα\n//路径\n\n©\r\n/\n<|endoftext|>", "Kite\n\n🪁\nLogin\nMenu"];
    const search = createTrajectorySearch(new Map([["flight", texts]]), view);
    for (const budget of [200, 27, 18, 7, 200]) {
      const { packed, tokens } = search("kite", ["flight"], budget);
      if (budget === 200) expect(packed).toHaveLength(texts.length);
      expect(tokens).toBe(countInput(packed.join("\n\n")));
      expect(tokens).toBeLessThanOrEqual(budget);
    }
  });

  it("counts normalized phrases only after retrieval, without bridging excerpts or counting partial words", () => {
    const row: V2Question = { id: "q", domain: "web", image: null, question: "Which projects?",
      eval_function: "norm_phrase_set_match_ordered|separators=,;|require_non_empty=true", answer: "West-End;CAFÉ, Pine" };
    expect(phraseCoverage(row, ["Café, Pine", "West end"])).toEqual({ hits: 3, phrases: 3, complete: true });
    expect(phraseCoverage(row, ["Cafe\u0301 West", "end Pineapple"])).toEqual({ hits: 1, phrases: 3, complete: false });
    expect(phraseCoverage(row, ["West\nEnd"])).toMatchObject({ hits: 0 });
    expect(phraseCoverage({ ...row, image: "screenshot.png" }, [])).toBeNull();
    expect(phraseCoverage({ ...row, eval_function: "judge" }, [])).toBeNull();
    expect(() => phraseCoverage({ ...row, eval_function: "norm_phrase_set_match|separators=?|" }, [])).toThrow(/separator/);
  });
});
