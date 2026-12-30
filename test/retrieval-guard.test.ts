import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBuiltin } from "node:module";
import { describe, expect, it } from "vitest";
import { longMemEvalSmoke, longMemEvalTable, lostPassageEvidence } from "../eval/runner/retrieval-guard.js";
import type { Question } from "../eval/runner/types.js";

describe("retrieval quality checks", () => {
  it.skipIf(!isBuiltin("node:sqlite")).each([false, true])("reports checkout state before writing --out, dirty=%s", dirty => {
    const dir = mkdtempSync(join(tmpdir(), "retrieval-ci-"));
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
      execFileSync("git", ["init", "--quiet", dir], { env });
      if (dirty) writeFileSync(join(dir, "pending.ts"), "export {};");
      const out = join(dir, "report");
      const result = spawnSync(process.execPath, [
        "--import", "tsx", "scripts/benchmark-ci.ts", "--full", "--base", " ", "--out", out,
      ], { encoding: "utf8", timeout: 15_000,
        env: { ...env, GIT_DIR: join(dir, ".git"), GIT_WORK_TREE: dir } });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Missing base revision");
      const report = readFileSync(join(out, "summary.md"), "utf8");
      expect(report).toMatch(/incomplete/i);
      expect(report).toContain(dirty ? "Checkout had local changes" : "Checkout was clean");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("reports lost passages and citations per question even if another question improves", () => {
    const lost = { five: true, compact: true, short: true };
    const missed = { five: false, compact: false, short: true };
    const rows = [
      { id: "first", previous: lost, candidate: missed },
      { id: "second", previous: missed, candidate: lost },
      { id: "third", previous: lost, candidate: lost },
    ];
    expect(lostPassageEvidence("articles", rows, [
      { id: "first", previous: true, candidate: false },
      { id: "second", previous: false, candidate: true },
      { id: "third", previous: true, candidate: false },
    ])).toEqual(["articles/first (five, compact, cited)", "articles/third (cited)"]);
    expect(lostPassageEvidence("turns", rows.slice(1))).toEqual([]);
    expect(lostPassageEvidence("turns", rows)).toEqual(["turns/first (five, compact)"]);
  });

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
