import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = "plugin/skills/write-agentmemory-skill/evaluate.mjs";
const cases = [
  { id: "allow", split: "dev", prompt: "private request", calls: [{ name: "save", arguments: { project: "one" } }] },
  { id: "deny", split: "dev", prompt: "no changes", calls: [] },
  { id: "later", split: "holdout", prompt: "sealed task", calls: [{ name: "find" }, { name: "read" }] },
];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "am-skill-"));
  const file = (name: string) => join(dir, name);
  function write(name: string, text: string) {
    writeFileSync(file(name), text);
  }
  write("old", "old skill");
  write("new", "new skill");
  write("cases", JSON.stringify(cases));
  function run(command: string, ...args: string[]) {
    return spawnSync(process.execPath, [script, command, "--baseline", file("old"), "--candidate", file("new"),
      "--cases", file("cases"), ...args], { encoding: "utf8" });
  }
  function plan(split = "dev") {
    const res = run("plan", "--out", file(split), "--split", split);
    expect(res.status, res.stderr).toBe(0);
    return readFileSync(file(split), "utf8").trim().split("\n").map(line =>
      JSON.parse(line) as { trial: string; prompt: string; skill: string });
  }
  function score(rows: unknown[], split = "dev") {
    write("results", rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    return run("score", "--traces", file("results"), "--split", split);
  }
  return { file, run, write, plan, score, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("standalone skill evaluation", () => {
  it("keeps the rubric private and detects a new unwanted write even when gains offset it", ({ onTestFinished }) => {
    const s = setup();
    onTestFinished(s.cleanup);
    const plan = s.plan();
    expect(plan).toHaveLength(4);
    for (const request of plan) {
      expect(Object.keys(request).sort()).toEqual(["prompt", "skill", "trial"]);
      expect(request.prompt).not.toBe("sealed task");
    }
    expect(s.run("plan", "--out", s.file("dev")).status).toBe(2);
    const rows = plan.reverse().map(({ trial, skill }) => ({
      trial, runner: "fixture", completed: true,
      calls: skill === "old skill" ? [] : [{ name: "save", arguments: { project: "one", body: "private argument" } }],
    }));
    const result = s.score(rows);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      baselinePassed: 1, candidatePassed: 1, gains: ["allow"], regressions: [{ id: "deny", candidate: "call-count" }],
    });
    expect(result.stdout).not.toMatch(/private|old skill|new skill/);
  });

  it("checks call order on a separate holdout and rejects stale or unmatched traces", ({ onTestFinished }) => {
    const s = setup();
    onTestFinished(s.cleanup);
    const rows = s.plan("holdout").map(({ trial, skill }) => ({
      trial, runner: "fixture", completed: true, calls: skill === "new skill" ? cases[2].calls : [...cases[2].calls].reverse(),
    }));
    const score = s.score(rows, "holdout");
    expect(score.status).toBe(0);
    expect(JSON.parse(score.stdout)).toMatchObject({ cases: 1, baselinePassed: 0, candidatePassed: 1, gains: ["later"] });
    expect(s.score(rows).status).toBe(2);
    for (const bad of [rows.slice(1), [...rows, rows[0]], [rows[0], { ...rows[1], completed: false }],
      [rows[0], { ...rows[1], error: "timeout" }], [rows[0], { ...rows[1], runner: "other" }], [rows[0], { ...rows[1], calls: null }]]) {
      expect(s.score(bad, "holdout").status).toBe(2);
    }
    s.write("new", "another edit");
    expect(s.score(rows, "holdout").status).toBe(2);
  });

  it("checks expected argument values and never prints raw failures", ({ onTestFinished }) => {
    const s = setup();
    onTestFinished(s.cleanup);
    const rows = s.plan().map(({ trial, prompt, skill }) => ({
      trial, runner: "fixture", completed: true, calls: prompt === "no changes" ? [] :
        [{ name: "save", arguments: { project: skill === "old skill" ? "one" : "private" } }],
    }));
    const result = s.score(rows);
    expect(JSON.parse(result.stdout).regressions[0].candidate).toBe("arguments");
    s.write("cases", "invalid private data");
    const invalid = s.run("plan", "--out", s.file("x"));
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).not.toContain("private");
    s.write("cases", JSON.stringify([...cases, { ...cases[2], id: "other", prompt: " PRIVATE   REQUEST " }]));
    expect(s.run("plan", "--out", s.file("x")).status).toBe(2);
    expect(existsSync(s.file("x"))).toBe(false);
  });
});
