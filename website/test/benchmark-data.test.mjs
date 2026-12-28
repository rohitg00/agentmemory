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
    for (const { coverage: c, inputTokens } of [packing.sessionOrder, packing.compact]) {
      assert.equal(c.questions, annotated);
      assert.ok(0 <= c.complete && c.complete <= c.all && c.all <= c.any && c.any <= c.questions);
      assert.equal(inputTokens.n, prepared);
      assert.ok(inputTokens.mean > 0 && inputTokens.mean <= inputTokens.max && inputTokens.max <= cap);
    }
    for (const extra of variants.filter(row => row.bench === name)) {
      assert.equal(extra.prepared, prepared);
      assert.equal(extra.scorable, annotated);
      assert.equal(extra.inputTokens.n, prepared);
      assert.ok(extra.inputTokens.mean > 0 && extra.inputTokens.mean <= extra.inputTokens.max);
      assert.ok(extra.inputTokens.max <= extra.cap);
      assert.equal(extra.accuracy, undefined);
      for (const value of [extra.sessionOrder, extra.complete]) {
        assert.ok(Number.isInteger(value) && value >= 0 && value <= annotated);
      }
    }
  }
});

test("all optional inputs have distinct settings and report local encoder costs separately", () => {
  assert.deepEqual(variants.map(v => [v.bench, v.reader, v.k, v.cap]), [
    ["LongMemEval-S", "compact-bge-v2", 45, 5012],
    ["LongMemEval-S", "timeline-v1", 64, 16000],
    ["LoCoMo", "locomo-compact-bge-v1", 30, 4760],
  ]);
  for (const { reader, embeddingPreparation: prep } of variants) {
    if (reader.includes("bge")) {
      assert.equal(prep.model.name, "BAAI/bge-small-en-v1.5");
      assert.ok(Number.isSafeInteger(prep.texts) && prep.texts > 0);
      assert.ok(prep.latencyMs > 0 && prep.cpuMs > 0);
    } else {
      assert.equal(prep, undefined);
    }
  }
});

test("LongMemEval-V2 uses a common text budget and keeps phrase checks separate from answers", () => {
  const data = runs.trajectoryEvidence;
  assert.match(data.revision, /^[0-9a-f]{40}$/);
  assert.match(data.dataset, /^[0-9a-f]{40}$/);
  assert.deepEqual([data.prepared, data.eligible, data.withImages, data.cap], [451, 225, 29, 20000]);
  assert.deepEqual(data.tiers.map(t => t.tier), ["small", "medium"]);
  for (const { raw, changes } of data.tiers) {
    for (const v of [raw, changes]) {
      assert.ok(Number.isInteger(v.complete) && v.complete >= 0 && v.complete <= data.eligible);
      assert.ok(v.meanTokens > 0 && v.meanTokens <= v.maxTokens && v.maxTokens <= data.cap);
      assert.ok(v.searchP95Ms > 0 && v.totalMs > 0 && v.peakRssMiB > 0);
      assert.ok(v.setupCpuMs > 0 && v.setupWallMs > 0);
      assert.ok(v.totalCpuMs >= v.searchCpuMs && v.searchCpuMs > 0);
      assert.equal(v.accuracy, undefined);
      assert.equal(v.score, undefined);
    }
  }
});

test("all four BEAM prompt counts include the audit exclusions and carry no answer scores", () => {
  const { tiers, revision, mode } = runs.beamPreparation;
  assert.equal(mode, "beam-compact-v2");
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
