import { describe, expect, it } from "vitest";
import { longMemEvalSmoke, longMemEvalTable } from "../eval/runner/retrieval-guard.js";
import type { Question } from "../eval/runner/types.js";

describe("retrieval quality checks", () => {
  it("selects 50 answerable questions in pinned order and refuses an incomplete category", () => {
    const questions = [
      "single-session-user", "knowledge-update", "multi-session", "single-session-assistant",
      "temporal-reasoning", "single-session-preference",
    ].flatMap(type => Array.from({ length: 12 }, (_, i): Question => ({
      id: type + i, type, question: "Which?", haystack: [], goldSessionIds: i ? ["g"] : [],
    })));
    const selected = longMemEvalSmoke(questions);
    expect(new Set(selected.map(q => q.id)).size).toBe(50);
    expect(selected.every(q => q.goldSessionIds.length)).toBe(true);
    expect(selected.filter(q => q.type === "multi-session").at(-1)?.id).toBe("multi-session9");
    expect(() => longMemEvalSmoke(questions.slice(5))).toThrow("single-session-user");
  });

  it("adjusts paired probabilities across scored categories and treats ties symmetrically", () => {
    const table = longMemEvalTable({
      gain: { scored: 9, baseline: 1, candidate: 8, gains: 8, regressions: 1 },
      loss: { scored: 9, baseline: 8, candidate: 1, gains: 1, regressions: 8 },
      same: { scored: 3, baseline: 2, candidate: 2, gains: 0, regressions: 0 },
      empty: { scored: 0, baseline: 0, candidate: 0, gains: 0, regressions: 0 },
    });
    expect(table.match(/0\.117/g)).toHaveLength(2);
    expect(table).toContain("same | 3 | 2 | 2 | 0 | 0 | 1.00");
    expect(table).not.toContain("empty");
  });
});
