import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const load = name => JSON.parse(readFileSync(new URL("../public/" + name + ".json", import.meta.url), "utf8"));
const runs = load("benchmark-runs");
const report = load("retrieval-report");
const { variants, longMemEvalDepth, revision } = runs.readerEvidence;

test("the session depth chart reconstructs the same top five as the published build", () => {
  assert.equal(revision, report.candidate, "refresh the depth table and reader variants with the report");
  const { totals, k } = report.longmemeval;
  const suite = runs.suites.find(row => row.id === "longmemeval");
  const index = suite.rows.findIndex(row => row.revision === revision);
  assert.ok(index >= 0);
  let previous = { k: 0, any: 0, all: 0 };
  for (const row of longMemEvalDepth) {
    assert.ok(Number.isSafeInteger(row.k) && row.k > previous.k);
    assert.ok(Number.isSafeInteger(row.any) && row.any >= previous.any && row.any <= totals.scored);
    assert.ok(Number.isSafeInteger(row.all) && row.all >= previous.all && row.all <= row.any);
    previous = row;
  }
  const top = longMemEvalDepth.find(row => row.k === k);
  assert.equal(top.all, totals.candidate);
  for (const [view, expected] of [["all", top.all], ["hit", top.any]]) {
    const row = suite.views.find(item => item.id === view);
    assert.equal(row.n, totals.scored);
    assert.equal(row.values[index], expected);
  }
});

test("input coverage only counts marked questions and full, bounded prompts", () => {
  for (const [name, packing, cap, prepared, annotated] of [
    ["LongMemEval-S", report.packing, 5012, 500, 470],
    ["LoCoMo", report.locomoPacking, 4760, 1540, 1531],
  ]) {
    const extra = variants.find(row => row.bench === name);
    assert.equal(extra.prepared, prepared);
    assert.equal(extra.scorable, annotated);
    for (const value of [extra.sessionOrder, extra.complete]) {
      assert.ok(Number.isInteger(value) && value >= 0 && value <= annotated);
    }
    for (const { coverage: c, inputTokens } of [packing.sessionOrder, packing.compact]) {
      assert.equal(c.questions, annotated);
      assert.ok(0 <= c.complete && c.complete <= c.all && c.all <= c.any && c.any <= c.questions);
      assert.equal(inputTokens.n, prepared);
      assert.ok(inputTokens.mean > 0 && inputTokens.mean <= inputTokens.max && inputTokens.max <= cap);
    }
    assert.equal(extra.inputTokens.n, prepared);
    assert.ok(extra.inputTokens.mean > 0 && extra.inputTokens.mean <= extra.inputTokens.max);
    assert.ok(extra.inputTokens.max <= extra.cap);
  }
});

test("all four BEAM prompt counts include the audit exclusions and carry no answer scores", () => {
  const { tiers, revision } = runs.beamPreparation;
  assert.match(revision, /^[0-9a-f]{40}$/);
  assert.deepEqual(tiers.map(t => [t.tier, t.prepared, t.excluded]), [
    ["100K", 400, 9], ["500K", 700, 20], ["1M", 700, 22], ["10M", 200, 7],
  ]);
  for (const row of tiers) {
    assert.ok(Number.isSafeInteger(row.k) && row.k > 0);
    assert.ok(row.mean > 0 && row.mean <= row.max && row.max <= row.cap);
    assert.equal(row.score, undefined);
    assert.equal(row.accuracy, undefined);
  }
});
