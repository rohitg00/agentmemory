import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareRuns } from "../eval/runner/compare.js";

const archive = "docs/benchmarks/receipts/2026-10-28";
const bm25 = "agentmemory-bm25-component";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "eval-compare-"));
  dirs.push(dir);
  const digest = "c".repeat(64);
  const manifest = {
    schemaVersion: 1, metricVersion: "distinct-session-retrieval-v2", benchmark: "coding-agent-life-v1",
    inputTransform: "v1", retrievalUnit: "session", k: 2,
    datasetFiles: [{ sha256: digest }], datasetSha256: createHash("sha256").update(JSON.stringify([digest])).digest("hex"),
    selectedQuestionIds: ["q"], adapters: ["local"], planned: 1,
  };
  const summary = { planned: 1, failed: 0, completed: 1 };
  const key = { questionId: "q", adapter: "local" };
  const scores = [{ ...key, questionType: "multi", status: "ok", answerability: "answerable",
    hit: true as boolean | null, recallAllAtK: 1 as number | null, k: 2, question: "PRIVATE QUESTION" }];
  const evidence = [{ ...key, goldSessionIds: ["a", "b"],
    returned: ["b", "b", "a"].map(sessionId => ({ sessionId, score: 1 })) }];
  function save() {
    for (const [name, data] of Object.entries({ manifest, summary })) {
      writeFileSync(join(dir, name + ".json"), JSON.stringify(data));
    }
    for (const [name, rows] of Object.entries({ scores, evidence })) {
      writeFileSync(join(dir, name + ".ndjson"), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    }
    return dir;
  }
  return { dir, manifest, summary, scores, evidence, save };
}

describe("paired retrieval comparison", () => {
  it("matches archived plain and compressed runs by ID and adapter, including different adapter sets", () => {
    const result = compareRuns("docs/benchmarks/data/2026-10-09/coding-prefix-fix", "grep", archive + "/coding", bm25);
    expect(result.totals).toMatchObject({ scored: 15, both: 14, gains: 0, regressions: 1 });
    expect(result.regressions).toEqual([{ id: "q-002", type: "single-session-infra" }]);
    expect(result.byType["single-session-infra"].regressions).toBe(1);
  });

  it("excludes unanswerable cases and distinguishes partial retrieval from complete evidence", () => {
    const run = archive + "/longmemeval";
    const strict = compareRuns(run, "grep", run, bm25);
    expect(strict.totals).toEqual({ scored: 470, unscorable: 30, baseline: 339, candidate: 398,
      both: 334, neither: 67, gains: 64, regressions: 5 });
    expect(strict.misses).toHaveLength(67);
    expect(compareRuns(run, "grep", run, bm25, "hit").totals)
      .toMatchObject({ scored: 470, unscorable: 30, baseline: 417, candidate: 452, gains: 38, regressions: 3 });
  });

  it("detects swapped gold sources even when both runs have the same partial recall", () => {
    const left = fixture();
    const right = fixture();
    right.evidence[0].returned.reverse();
    const a = left.save();
    const b = right.save();
    const result = compareRuns(a, "local", b, "local", "recall-all", 1);
    expect(result.totals.neither).toBe(1);
    expect(result.lostSources).toEqual([{ id: "q", type: "multi" }]);
    expect(compareRuns(a, "local", b, "local").lostSources).toEqual([]);
  });

  it("validates the recorded depth before measuring shorter prefixes and their strict ceiling", () => {
    const a = fixture();
    const path = a.save();
    const short = compareRuns(path, "local", path, "local", "recall-all", 1);
    expect(short).toMatchObject({ recordedK: 2, k: 1, maxPossible: 0, totals: { neither: 1 } });
    expect(compareRuns(path, "local", path, "local", "hit", 1).totals.both).toBe(1);
    expect(compareRuns(path, "local", path, "local", "recall-all", 2).totals.both).toBe(1);
    for (const k of [0, 1.5, 3, NaN]) {
      expect(() => compareRuns(path, "local", path, "local", "hit", k)).toThrow("--at");
    }
    a.scores[0].recallAllAtK = 0;
    expect(() => compareRuns(a.save(), "local", path, "local", "recall-all", 1)).toThrow("disagree");
  });

  it("deduplicates before the cutoff and does not print query text or gold IDs", () => {
    const left = fixture().save(), b = fixture();
    b.evidence[0].returned.unshift({ sessionId: "other", score: 2 });
    b.scores[0].recallAllAtK = 0;
    const right = b.save();
    const result = compareRuns(left, "local", right, "local");
    expect(result.regressions).toEqual([{ id: "q", type: "multi" }]);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|goldSessionIds|other/);
    expect(compareRuns(left, "local", right, "local", "hit").totals.both).toBe(1);
  });

  it.each([
    ["missing evidence", (b) => { b.evidence.length = 0; }],
    ["duplicate scores", (b) => { b.scores.push(b.scores[0]); }],
    ["mismatched digest", (b) => { b.manifest.datasetSha256 = "a".repeat(64); }],
    ["different transform", (b) => { b.manifest.inputTransform = "v2"; }],
    ["different depth", (b) => { b.manifest.k = b.scores[0].k = 3; }],
    ["different gold", (b) => { b.evidence[0].goldSessionIds = ["a"]; }],
    ["changed labels", (b) => { b.scores[0].questionType = "different"; }],
    ["failed attempt", (b) => { b.scores[0].status = "error"; }],
    ["incomplete run", (b) => { b.summary.completed = 0; }],
    ["score tampering", (b) => { b.scores[0].hit = false; }],
    ["different IDs", (b) => { b.manifest.selectedQuestionIds[0] = b.evidence[0].questionId = b.scores[0].questionId = "other"; }],
  ] as [string, (f: ReturnType<typeof fixture>) => void][])("rejects %s", (_, change) => {
    const b = fixture();
    change(b);
    expect(() => compareRuns(fixture().save(), "local", b.save(), "local")).toThrow();
  });

  it("refuses an entirely unscorable sample, unknown adapters and malformed private input", () => {
    const a = fixture();
    a.evidence[0].goldSessionIds = [];
    Object.assign(a.scores[0], { answerability: "unanswerable", hit: null, recallAllAtK: null });
    const run = a.save();
    expect(() => compareRuns(run, "local", run, "local")).toThrow("No scorable pairs");
    expect(() => compareRuns(run, "missing", run, "local")).toThrow("Adapter");
    writeFileSync(join(run, "scores.ndjson"), "PRIVATE DATA");
    expect(() => compareRuns(run, "local", run, "local")).toThrow(/^Missing or invalid scores.ndjson$/);
  });

  it("exits 1 on a gated regression despite net gains, 0 for reporting, 2 for invalid arguments", () => {
    const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "eval/runner/compare-cli.ts",
      "--baseline", archive + "/longmemeval", "--baseline-adapter", "grep", "--candidate-adapter", bm25, ...args], { encoding: "utf8" });
    const gated = run("--fail-on-regression");
    expect(gated.status).toBe(1);
    expect(JSON.parse(gated.stdout).regressions).toHaveLength(5);
    expect(run().status).toBe(0);
    expect(JSON.parse(run("--at", "3").stdout)).toMatchObject({ k: 3, recordedK: 5 });
    expect(run("--at", "6").status).toBe(2);
    expect(run("--metric", "accuracy").status).toBe(2);
  }, 15_000);
});
