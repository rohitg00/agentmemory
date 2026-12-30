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

test("BEAM answer charts require a complete graded tier with matching prompt receipts", () => {
  const names = grades.beam.map(row => "BEAM " + row.tier);
  assert.ok(names.length > 0);
  assert.deepEqual(grades.comparisons.filter(row => row.name.startsWith("BEAM ")).map(row => row.name), names);
  for (const run of grades.beam) {
    const prep = runs.beamPreparation.tiers.find(t => t.tier === run.tier);
    const chart = comparison("BEAM " + run.tier);
    assert.equal(run.sourceRevision, prep.revision);
    assert.match(run.scoringRevision, /^[a-f0-9]{40}$/);
    assert.ok(Number.isSafeInteger(run.readerMaxTokens) && run.readerMaxTokens > 0);
    if (run.truncated) assert.equal(run.output.max, run.readerMaxTokens);
    assert.equal(run.questionCount, prep.prepared);
    assert.equal(run.retained, prep.prepared - prep.excluded);
    assert.ok(run.retainedTruncated <= run.truncated && run.truncated <= run.questionCount);
    assert.equal(run.tokenLimit, prep.cap);
    assert.equal(run.tokenizer, "o200k_base");
    assert.equal(run.input.mean, prep.mean);
    assert.equal(run.input.max, prep.max);
    assert.ok(run.nativeInput.mean > 0 && run.nativeInput.mean <= run.nativeInput.max);
    assert.ok(run.output.mean > 0 && run.output.max <= run.readerMaxTokens);
    assert.equal(run.comparable, false);
    assert.equal(run.calibration.controls, 3);
    for (const digest of [run.reader.sha256, run.judge.sha256, run.judge.setupSha256,
      run.promptSetSha256, run.responsesSha256, run.calibration.controlsSha256]) {
      assert.match(digest, /^[0-9a-f]{64}$/);
    }
    assert.ok(run.judgeCalls >= run.questionCount - run.truncated);
    assert.equal(Object.values(run.gradeCounts).reduce((sum, count) => sum + count, 0), run.judgeCalls);
    const abilities = Object.values(run.byType);
    assert.equal(abilities.length, 10);
    assert.ok(abilities.every(value => value >= 0 && value <= 1));
    assert.ok(Math.abs(abilities.reduce((a, b) => a + b, 0) / abilities.length - run.overall) < 1e-12);
    assert.equal(chart.score, run.overall);
    assert.equal(chart.tokens, run.input.mean);
  }
});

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
    assert.equal(views[i].n, task.questions);
    if (key !== "recommendations") {
      assert.equal(sum(groups[key], "correct"), task.correct);
      assert.equal(task.score, task.correct / task.questions);
    }
  }
  assert.equal(comparison("MemoryAgentBench"), undefined);
  const full = groups.events.filter(g => g.source === "eventqa_full");
  assert.equal(sum(full, "questions"), 500);
  assert.equal(comparison("EventQA").score, sum(full, "correct") / 500);
  assert.equal(comparison("Classification").score, tasks.classification.correct / 500);
  for (const [name, hop] of [["single hop", "sh"], ["multi-hop", "mh"]]) {
    const group = groups.facts.find(g => g.source === "factconsolidation_" + hop + "_262k");
    const chart = comparison("Facts · " + name);
    assert.equal(chart.score, group.correct / group.questions);
    assert.equal(chart.summary, `${group.correct} of ${group.questions} correct`);
  }
  assert.equal(comparison("ReDial").score, groups.recommendations[0].meanRecallAt5);
});

test("recall and bounded source coverage stay separate from answer and action scores", () => {
  const { atmRetrieval: atm, enterpriseRag: ent, dolphinBench: dolphin } = grades;
  assert.equal(comparison("ATM retrieval").score, atm.overall.metrics["recall@10"]);
  const archive = suite("atmbench");
  assert.equal(archive.rows[0].revision, atm.revision);
  assert.equal(archive.views[0].values[0], comparison("ATM retrieval").score);
  assert.equal(archive.views[0].n, atm.overall.count);
  const first = Math.round(atm.overall.metrics["hit@1"] * atm.overall.count);
  assert.ok(archive.views[0].insight.includes(`first on ${first} questions`));
  assert.equal(ent.windows.scored, 470);
  assert.equal(ent.windows.scored, ent.baseline.scored);
  assert.equal(ent.windows.corpus, ent.baseline.corpus);
  assert.equal(comparison("EnterpriseRAG-Bench").score, ent.windows.score);
  assert.deepEqual(suite("enterpriseragbench").views[0].values, [ent.windows.score, ent.baseline.score]);
  const { full, dev, held } = dolphin;
  const { rows, views } = suite("dolphinbench");
  assert.equal(full.n, 600);
  assert.equal(dolphin.planned, full.n);
  assert.equal(dolphin.limit, 4950);
  for (const sample of [dev, held, full]) {
    assert.ok(sample.mean <= sample.max && sample.max <= dolphin.limit);
    assert.ok(sample.facts <= sample.raw40Facts && sample.raw40Facts <= sample.required);
    assert.ok(sample.all <= sample.raw40 && sample.raw40 <= sample.n);
    assert.equal(sample.all, sample.k10 + sample.gain - sample.lost);
  }
  for (const key of ["n", "required", "facts", "all", "k10Facts", "k10", "raw40Facts", "raw40", "gain", "lost"]) {
    assert.equal(dev[key] + held[key], full[key], key);
  }
  for (const row of rows.slice(0, 2)) assert.equal(row.revision, dolphin.revision);
  assert.match(dolphin.receipts, /^[a-f0-9]{64}$/);
  assert.equal(views[0].n, full.required);
  assert.equal(views[1].n, full.n);
  assert.deepEqual(views[0].values.slice(0, 2), [full.facts, full.k10Facts]);
  assert.deepEqual(views[1].values.slice(0, 2), [full.all, full.k10]);
});

test("LoCoMo counts capped answers as misses and the category totals reconstruct the chart", () => {
  const run = grades.locomo;
  const control = variants.find(row => row.bench === "LoCoMo");
  assert.equal(run.sourceRevision, control.revision);
  assert.equal(run.sortedPromptSetSha256, control.promptSetSha256);
  assert.equal(run.questionCount, 1540);
  assert.equal(run.retained, run.questionCount);
  assert.equal(run.judgeCalls + run.truncated, run.retained);
  assert.equal(run.truncated, run.retainedTruncated);
  assert.ok(run.correct <= run.judgeCalls);
  assert.equal(run.overall, run.correct / run.retained);
  assert.equal(run.overall, run.allQuestions);
  assert.equal(run.comparable, false);
  assert.equal(run.tokenLimit, control.cap);
  assert.equal(run.input.mean, control.inputTokens.mean);
  assert.ok(run.input.max <= run.tokenLimit);
  for (const digest of [run.reader.sha256, run.judge.sha256, run.responsesSha256, run.promptSetSha256]) {
    assert.match(digest, /^[0-9a-f]{64}$/);
  }
  const rows = Object.entries(run.counts);
  assert.equal(rows.length, 4);
  assert.equal(rows.reduce((n, [, row]) => n + row.correct, 0), run.correct);
  assert.equal(rows.reduce((n, [, row]) => n + row.questions, 0), run.retained);
  for (const [key, row] of rows) assert.equal(run.byType[key], row.correct / row.questions);
  assert.equal(comparison("LoCoMo").score, run.overall);
  assert.equal(comparison("LoCoMo").tokens, run.input.mean);
});

test("LongMemEval-S retrieval and answer accuracy use separate cohorts and evidence", () => {
  const r = grades.longMemEvalRetrieval;
  const local = suite("longmemeval");
  const index = local.rows.findIndex(row => row.revision === r.revision);
  assert.ok(index >= 0);
  assert.equal(r.questions, 500);
  assert.equal(r.n, 470);
  assert.equal(r.scoreAt, 5);
  assert.ok(r.retrieved >= r.scoreAt && r.all <= r.any && r.any <= r.allRetrieved && r.allRetrieved <= r.n);
  assert.equal(comparison("LongMemEval-S"), undefined);
  assert.equal(comparison("LongMemEval-S retrieval").score, r.all / r.n);
  assert.equal(comparison("LongMemEval-S retrieval").tokens, null);
  for (const [key, view] of [["all", "all"], ["any", "hit"]]) {
    const v = local.views.find(item => item.id === view);
    assert.equal(v.n, r.n);
    assert.equal(v.values[index], r[key]);
  }
  assert.equal(r.evidence.questions, r.n);
  assert.equal(r.evidence.marked, 886);
  assert.ok(r.evidence.touched <= r.evidence.marked && r.evidence.complete <= r.allRetrieved);
  for (const field of ["n", "all", "any", "allRetrieved"]) {
    assert.equal(Object.values(r.types).reduce((n, t) => n + t[field], 0), r[field]);
  }
  for (const hash of [r.dataset, r.receiptsSha256, r.rankedSessionsSha256]) {
    assert.match(hash, /^[a-f0-9]{64}$/);
  }
});
