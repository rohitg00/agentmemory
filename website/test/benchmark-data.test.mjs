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
    ["LoCoMo", "locomo-compact-bge-dated-v1", 30, 4760],
  ]);
  for (const { reader, revision, embeddingPreparation: prep } of variants) {
    assert.match(revision, /^[0-9a-f]{40}$/);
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
  const { tiers, mode } = runs.beamPreparation;
  assert.equal(mode, "beam-hybrid-dated-v1");
  assert.deepEqual(tiers.map(t => [t.tier, t.prepared, t.excluded]), [
    ["100K", 400, 9], ["500K", 700, 20], ["1M", 700, 22], ["10M", 200, 7],
  ]);
  for (const row of tiers) {
    assert.match(row.revision, /^[0-9a-f]{40}$/);
    assert.ok(Number.isSafeInteger(row.k) && row.k > 0);
    assert.ok(row.mean > 0 && row.mean <= row.max && row.max <= row.cap);
    assert.equal(row.score, undefined);
    assert.equal(row.accuracy, undefined);
  }
});

const grades = load("benchmark-grades");
const suite = id => runs.suites.find(s => s.id === id);
const comparison = name => grades.comparisons.find(c => c.name === name);

test("the charts count failed answers and use receipts for each PersonaMem tier", () => {
  const names = grades.comparisons.map(c => c.name);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(grades.personamem.map(run => run.questions), [589, 2727, 2674]);
  for (const run of grades.personamem) {
    const chart = comparison("PersonaMem " + run.tier.toUpperCase());
    const view = suite("personamem").views.find(v => v.id === run.tier.toLowerCase());
    assert.equal(view.revision, run.revision);
    assert.equal(view.n, run.questions);
    assert.deepEqual(view.values, [run.correct]);
    assert.equal(chart.score, run.correct / run.questions);
    assert.equal(chart.tokens, run.inputMean);
    assert.ok(run.failed <= run.modelCalls && run.modelCalls <= run.questions);
    assert.ok(run.correct - run.localCorrect <= run.modelCalls - run.failed);
    assert.ok(run.localCorrect <= run.questions - run.modelCalls);
    for (const hash of [run.receipts, run.prompts, run.weights, run.routedSha256, run.setupSha256]) {
      assert.match(hash, /^[a-f0-9]{64}$/);
    }
  }
});

test("MemoryAgentBench task charts use the named split, never a partial suite average", () => {
  const { tasks, groups } = grades.memoryAgentBench;
  const views = suite("memoryagentbench").views;
  const sum = (list, field) => list.reduce((total, row) => total + row[field], 0);
  for (const [i, key] of ["classification", "events", "facts", "recommendations"].entries()) {
    const task = tasks[key];
    assert.equal(views[i].revision, task.revision);
    assert.deepEqual(views[i].values, [task.score]);
    assert.match(task.receiptsSha256, /^[a-f0-9]{64}$/);
    assert.equal(sum(groups[key], "questions"), task.questions);
    assert.equal(new Set(groups[key].map(g => g.source)).size, task.sources);
    if (key !== "recommendations") assert.equal(sum(groups[key], "correct"), task.correct);
  }
  assert.equal(comparison("MemoryAgentBench"), undefined);
  const full = groups.events.filter(g => g.source === "eventqa_full");
  assert.equal(sum(full, "questions"), 500);
  assert.equal(comparison("EventQA").score, sum(full, "correct") / 500);
  assert.equal(comparison("Classification").score, tasks.classification.correct / 500);
  for (const [name, hop] of [["single hop", "sh"], ["multi-hop", "mh"]]) {
    const group = groups.facts.find(g => g.source === "factconsolidation_" + hop + "_262k");
    assert.equal(comparison("Facts · " + name).score, group.correct / group.questions);
  }
  assert.equal(comparison("ReDial").score, groups.recommendations[0].meanRecallAt5);
});

test("recall and bounded source coverage stay separate from answer and action scores", () => {
  const { atmRetrieval: atm, enterpriseRag: ent, dolphinBench: dolphin } = grades;
  assert.equal(comparison("ATM retrieval").score, atm.overall.metrics["recall@10"]);
  assert.equal(suite("atmbench").views[0].values[0], comparison("ATM retrieval").score);
  assert.equal(ent.windows.scored, 470);
  assert.equal(ent.windows.scored, ent.baseline.scored);
  assert.equal(ent.windows.corpus, ent.baseline.corpus);
  assert.equal(comparison("EnterpriseRAG-Bench").score, ent.windows.score);
  assert.deepEqual(suite("enterpriseragbench").views[0].values, [ent.windows.score, ent.baseline.score]);
  const { full, dev, held } = dolphin;
  assert.ok(full.max <= dolphin.limit);
  assert.equal(full.n, 600);
  assert.equal(dev.n + held.n, full.n);
  assert.equal(dev.all + held.all, full.all);
  assert.equal(full.all, full.k10 + full.gain - full.lost);
  assert.deepEqual(suite("dolphinbench").views[0].values.slice(0, 2), [full.facts, full.k10Facts]);
  assert.deepEqual(suite("dolphinbench").views[1].values.slice(0, 2), [full.all, full.k10]);
});
