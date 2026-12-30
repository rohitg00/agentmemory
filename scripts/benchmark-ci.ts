import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { sessionObservation } from "../eval/runner/adapters/bm25.js";
import { compareRuns } from "../eval/runner/compare.js";
import { sessionText } from "../eval/runner/input.js";
import { isolateQuestion, loadLongMemEval } from "../eval/runner/load.js";
import { ensureDataset, LOCOMO10, LONGMEMEVAL_S } from "../eval/runner/qa/datasets.js";
import { loadLocomo } from "../eval/runner/qa/locomo.js";
import { runHandlerSmoke } from "../eval/runner/handler-smoke.js";
import { longMemEvalSmoke, longMemEvalTable, lostPassageEvidence } from "../eval/runner/retrieval-guard.js";
import { runEvaluation } from "../eval/runner/run.js";
import type { Adapter, Question, Session } from "../eval/runner/types.js";
import * as search from "../src/functions/search.js";
import { SearchIndex } from "../src/state/search-index.js";
import { hotpotSample, replayPassages, savedMemory } from "./benchmark-hotpot.js";
import { replayTurns, studyTokenizer, tokenizerRevision } from "./benchmark-passages.js";
import { archivedPanels, matchedPanels, measuredPanel, prepareCompactReport, previousTag, promptChecks, render, renderPerformance, type Panel } from "./benchmark-charts.js";
import { runBenchmarkChecks, type PerformanceReport } from "./benchmark-performance.js";

function lexical(name: string, Index: typeof SearchIndex): Adapter<SearchIndex> {
  let last: { sessions: Session[]; index: SearchIndex } | undefined;
  return {
    name,
    async init(sessions) {
      // LoCoMo repeats a conversation across many questions. Cache just the last identical source set.
      if (last && isDeepStrictEqual(sessions, last.sessions)) return last.index;
      const index = new Index();
      for (const session of sessions) index.add(sessionObservation(session));
      last = { sessions, index };
      return index;
    },
    async query(question, index, k) {
      return index.search(question, k).map(({ sessionId, score }) => ({ sessionId, score }));
    },
  };
}

const sqlite: Adapter<DatabaseSync> = {
  name: "sqlite",
  async init(sessions) {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE docs USING fts5(id UNINDEXED, body, tokenize='porter unicode61')");
    const insert = db.prepare("INSERT INTO docs VALUES (?, ?)");
    for (const session of sessions) insert.run(session.id, sessionText(session));
    return db;
  },
  async query(question, db, k) {
    const tokens = question.match(/[\p{L}\p{N}]+/gu);
    if (!tokens) return [];
    const query = tokens.map(token => '"' + token + '"').join(" OR ");
    return db.prepare("SELECT id, rank FROM docs WHERE docs MATCH ? ORDER BY rank, rowid LIMIT ?")
      .all(query, k).map(row => ({ sessionId: String(row.id), score: -Number(row.rank) }));
  },
  async teardown(db) { db.close(); },
};

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
const hasLocalChanges = () => Boolean(git("status", "--porcelain", "--untracked-files=normal"));
const { values } = parseArgs({ options: {
  base: { type: "string" }, full: { type: "boolean" }, out: { type: "string" },
} });
const reports = resolve("eval/reports");
const destination = resolve(values.out ?? "eval/reports/ci");
mkdirSync(reports, { recursive: true });
mkdirSync(destination);
const source = mkdtempSync(join(reports, "release-"));
// Each workload fingerprints the checkout again. Keep custom reports out of Git until all of them finish.
const output = values.out === undefined ? destination : join(source, "report");

function prepareComparison() {
  const summary = join(output, "summary.md");
  writeFileSync(summary, [
    "## Retrieval comparison incomplete",
    "",
    "See the failed step for the error. The artifact includes any evidence collected before the run stopped.",
    "",
  ].join("\n"));
  const dirty = hasLocalChanges();
  appendFileSync(summary, dirty ? "Checkout had local changes.\n" : "Checkout was clean.\n");
  if (values.base !== undefined && !values.base.trim()) throw new Error("Missing base revision");
  const tag = values.base !== undefined ? "PR base" :
    previousTag(git("tag", "--merged", "HEAD^1", "--sort=-version:refname").split("\n"));
  const baseline = git("rev-parse", "--verify", "--end-of-options", (values.base ?? tag) + "^{commit}");
  const candidate = git("rev-parse", "HEAD");
  return { tag, baseline, candidate, dirty };
}

async function benchmarkRetrieval(Index: typeof SearchIndex, priorSearch: typeof search,
  Previous: typeof import("../src/functions/evidence.js").EvidenceIndex,
  { tag, baseline, candidate, dirty }: ReturnType<typeof prepareComparison>, performance: PerformanceReport | undefined) {
  const lexicalAdapters = [lexical("previous", Index), lexical("candidate", SearchIndex), sqlite];
  const panels: Panel[] = [];
  const losses: string[] = [];
  const coverage: { label: string; scored: number; baseline: number; candidate: number }[] = [];
  let costSummary = "## Search performance\n\nMeasurement failed. See the worker error in the job log.\n";
  if (performance) {
    const costs = renderPerformance(performance,
      candidate.slice(0, 8) + (dirty ? " + local changes" : "") + " vs " + baseline.slice(0, 8));
    writeFileSync(join(output, "performance.json"), JSON.stringify({ baseline, candidate, dirty, ...performance }, null, 2));
    writeFileSync(join(output, "performance.svg"), costs.svg);
    costSummary = costs.summary;
  }
  appendFileSync(join(output, "summary.md"), "\n" + costSummary);
  await runHandlerSmoke();
  const isolation = "Smart search, scoped context and skill matching passed.";
  appendFileSync(join(output, "summary.md"), "\n" + isolation + "\n");

  function addPanel(label: string, pair: ReturnType<typeof compareRuns>["totals"], control: typeof pair) {
    panels.push(measuredPanel(label, tag, pair, control));
    coverage.push({ label, scored: pair.scored, baseline: pair.baseline, candidate: pair.candidate });
  }

  async function run(id: string, name: string, questions: Question[], datasetFiles: string[], adapters: Adapter[] = lexicalAdapters) {
    const dir = join(output, id);
    await runEvaluation({ benchmark: id, questions, adapters, k: 5, outDir: dir, datasetFiles,
      config: { tag, baseline, candidate, sqlite: process.versions.sqlite,
        retrieval: id === "hotpot" ? "mem::search on one saved memory per article" : "SearchIndex on whole sessions" } });
    const paired = compareRuns(dir, "previous", dir, "candidate");
    const control = compareRuns(dir, "previous", dir, "sqlite");
    for (const row of paired.lostSources) losses.push(id + "/" + row.id);
    addPanel(name, paired.totals, control.totals);
    if (id === "locomo") {
      addPanel("LoCoMo multi-hop", paired.byType["multi-hop"], control.byType["multi-hop"]);
    }
    writeFileSync(join(dir, "paired.json"), JSON.stringify(paired, null, 2));
    return { paired, control };
  }

  const files = ["sessions", "queries"].map(file => "eval/data/coding-agent-life-v1/" + file + ".json");
  const sessions: Session[] = JSON.parse(readFileSync(files[0], "utf8"));
  const queries: Omit<Question, "haystack">[] = JSON.parse(readFileSync(files[1], "utf8"));
  await run("coding", "Coding Agent Life", queries.map(q => isolateQuestion({ ...q, haystack: sessions })), files);

  const pin = { download: true, allowUnpinned: false };
  const locomo = await ensureDataset(LOCOMO10, LOCOMO10.defaultPath, pin);
  const items = loadLocomo(locomo.path, { includeAdversarial: false });
  const scorable = items.filter(q => q.goldSessionIds.length && !q.unresolvedEvidence?.length);
  await run("locomo", "LoCoMo", scorable, [locomo.path]);

  const hotpot = await hotpotSample();
  await run("hotpot", "HotpotQA · articles", hotpot.questions, [hotpot.path], [
    savedMemory("previous", priorSearch), savedMemory("candidate", search), sqlite,
  ]);

  async function evaluateLongMemEval() {
    if (!values.full && values.base === undefined) return {};
    const long = await ensureDataset(LONGMEMEVAL_S, LONGMEMEVAL_S.defaultPath, pin);
    const questions = loadLongMemEval(long.path);
    const { paired, control } = await run("longmemeval", values.full ? "LongMemEval-S" : "LongMemEval-S smoke",
      values.full ? questions : longMemEvalSmoke(questions), [long.path]);
    const longMemEval = {
      unscorable: paired.totals.unscorable,
      panels: Object.entries(paired.byType).filter(([, row]) => row.scored)
        .map(([type, row]) => measuredPanel(type, tag, row, control.byType[type])),
    };
    return { paired, longMemEval, dataPath: long.path };
  }

  const archive = readFileSync("website/public/comparison-runs.json", "utf8");
  const published = JSON.parse(archive);
  const history = archivedPanels(published);
  const tokenizer = await studyTokenizer();
  const articles = await replayPassages(hotpot.path, priorSearch, search, tokenizer);
  const turns = replayTurns(locomo.path, Previous, tokenizer);
  const { cited } = articles;
  const packetPanel: Panel = {
    title: "HotpotQA · Cited JSON · 200 tokens", n: cited.length,
    delta: cited.filter(r => r.candidate && !r.previous).length + " gained · " +
      cited.filter(r => r.previous && !r.candidate).length + " lost with shared packer",
    scores: [{ label: "Candidate", hits: cited.filter(r => r.candidate).length },
      { label: tag, hits: cited.filter(r => r.previous).length }],
  };
  const matched = [packetPanel, ...matchedPanels(tag, "hotpot", articles.results, published),
    ...matchedPanels(tag, "locomo", turns.results, published)];
  writeFileSync(join(output, "passages.json"), JSON.stringify({
    tag, baseline, candidate, dirty, tokenizerRevision, hotpot: articles, locomo: turns,
  }, null, 2));
  writeFileSync(join(output, "comparison-runs.json"), archive);
  const { paired, longMemEval, dataPath } = await evaluateLongMemEval();
  writeFileSync(join(output, "history.svg"), render(panels, history, tag, baseline, candidate, dirty).svg);
  const passageLosses = [
    ...lostPassageEvidence("hotpot", articles.results, cited),
    ...lostPassageEvidence("locomo", turns.results),
  ];
  const guard = values.base === undefined ? isolation : [
    "## Retrieval guard",
    isolation,
    "Questions missing a previously retrieved gold source in the top five: " + losses.length,
    ...losses.slice(0, 20).map(id => "- `" + id + "`"),
    "Questions losing passage coverage or cited evidence: " + passageLosses.length,
    ...passageLosses.slice(0, 20).map(id => "- `" + id + "`"),
    "",
  ].join("\n");
  const prompts: NonNullable<ReturnType<typeof prepareCompactReport>["report"]>[] = [];
  function saveReport(status: string) {
    const { svg, summary } = render(panels, history, tag, baseline, candidate, dirty, matched, longMemEval, prompts);
    const report = [status, summary, costSummary, paired && longMemEvalTable(paired.byType), guard].filter(Boolean).join("\n");
    writeFileSync(join(output, "benchmarks.svg"), svg);
    writeFileSync(join(output, "summary.md"), report);
    return report;
  }

  const failures: Error[] = [];
  if (values.full && dataPath) {
    const deadline = process.env.COMPACT_DEADLINE_MS;
    const suites = [
      { key: "longmemeval", cli: "longmemeval-qa", data: dataPath, dir: "compact", args: [] },
      { key: "locomo", cli: "locomo", data: locomo.path, dir: "locomo-compact", args: ["--locomo-reader", "compact"] },
    ] as const;
    for (const { key, cli, data, dir, args } of suites) {
      const { name, cap } = promptChecks[key];
      saveReport("## " + name + " prompt preparation incomplete\n");
      const result = prepareCompactReport(timeout => {
        const out = join(output, dir);
        // Measure each worker's peak RSS independently and keep the other reports on failure.
        execFileSync(process.execPath, ["--import", "tsx", "eval/runner/" + cli + ".ts", "--prepare-only", "--offline",
          "--adapter", "bm25", "--k", "30", "--context-tokens", String(cap), "--data", data, "--out", out, ...args], {
          stdio: "inherit", timeout, killSignal: "SIGKILL",
        });
        return readFileSync(join(out, "summary.json"), "utf8");
      }, deadline === undefined ? undefined : Number(deadline), key);
      if (result.error) failures.push(result.error);
      else {
        prompts.push(result.report);
        if (result.report.regressions.length) {
          failures.push(new Error(name + " lost complete turn coverage for " + result.report.regressions.join(", ")));
        }
      }
    }
  }
  console.log(saveReport(failures.map(error => "## " + error.message + "\n").join("\n")));
  if (failures.length) throw new AggregateError(failures, "Prompt checks failed. See the benchmark artifacts.");
  if (values.base !== undefined && (losses.length || passageLosses.length || performance?.regressions.length)) {
    throw new Error(
      "Questions with lost gold sources: " + losses.length +
      ". Questions losing passage or citation coverage: " + passageLosses.length +
      ". Performance regressions: " + (performance?.regressions.length ?? "unavailable") +
      ". See the benchmark artifacts.",
    );
  }
  const longPrompts = prompts.find(report => report.suite === "longmemeval");
  const locomoPrompts = prompts.find(report => report.suite === "locomo");
  if (performance && paired && longPrompts && locomoPrompts && !dirty && !hasLocalChanges() && git("rev-parse", "HEAD") === candidate) {
    const { benchmark, datasetSha256, k, metric, baselineAdapter, candidateAdapter, maxPossible, totals, byType } = paired;
    const { fixtures, rounds, platform, node, rows, regressions } = performance;
    writeFileSync(join(output, "retrieval-report.json"), JSON.stringify({
      baseline, candidate, date: new Date().toISOString().slice(0, 10), coverage,
      packing: longPrompts.packing, locomoPacking: locomoPrompts.packing,
      longmemeval: { benchmark, datasetSha256, k, metric, baselineAdapter, candidateAdapter, maxPossible, totals, byType },
      performance: { fixtures, rounds, platform, node, rows, regressions },
    }, null, 2) + "\n");
  }
}

try {
  if (output !== destination) mkdirSync(output);
  const comparison = prepareComparison();
  // Both implementations receive the candidate's identical input transform and scorer.
  const archive = execFileSync("git", ["archive", comparison.baseline, "src"], { maxBuffer: 64 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", source], { input: archive });
  const release = await import(pathToFileURL(join(source, "src/state/search-index.ts")).href);
  const priorSearch = await import(pathToFileURL(join(source, "src/functions/search.ts")).href);
  const priorEvidence = await import(pathToFileURL(join(source, "src/functions/evidence.ts")).href);
  if (process.env.RERANK_ENABLED === "true") throw new Error("Unset RERANK_ENABLED for deterministic retrieval");
  await runBenchmarkChecks(source, performance =>
    benchmarkRetrieval(release.SearchIndex, priorSearch, priorEvidence.EvidenceIndex, comparison, performance));
} finally {
  if (output !== destination) {
    for (const file of readdirSync(output)) {
      cpSync(join(output, file), join(destination, file), { recursive: true, force: false, errorOnExist: true });
    }
  }
  rmSync(source, { recursive: true, force: true });
}
