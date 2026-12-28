import { createHash } from "node:crypto";
import { z } from "zod";
import type { Outcome } from "./benchmark-passages.js";
import type { PerformanceReport } from "./benchmark-performance.js";
import type { summarizePacking } from "../eval/runner/qa/compact-report.js";

export function previousTag(tagsByVersion: string[]) {
  const tag = tagsByVersion.find(value => /^v\d+\.\d+\.\d+$/.test(value));
  if (!tag) throw new Error("No preceding stable tag. Fetch the full history with tags.");
  return tag;
}

type Score = { label: string; hits: number };
export type Panel = { title: string; n: number; scores: Score[]; delta?: string };
type Totals = { scored: number; baseline: number; candidate: number; gains: number; regressions: number };

export function measuredPanel(title: string, tag: string, a: Totals, b: Totals): Panel {
  if (!a?.scored || a.scored !== b?.scored || a.baseline !== b.baseline) throw new Error("Mismatched paired runs");
  const pp = (100 * (a.candidate - a.baseline) / a.scored).toFixed(2);
  return {
    title, n: a.scored, scores: [
      { label: "Candidate", hits: a.candidate }, { label: tag, hits: a.baseline },
      { label: "SQLite FTS5", hits: b.candidate },
    ],
    delta: (a.candidate > a.baseline ? "+" : "") + pp + " pp · " + a.gains + " gained · " + a.regressions + " lost",
  };
}

const systems = {
  hybrid: "AgentMemory hybrid", lexical: "AgentMemory lexical", mem0: "Mem0",
  supermemory: "Supermemory Local", hindsight: "Hindsight", langgraph: "LangGraph", sqlite: "SQLite FTS5",
};
const counts = z.record(z.string(), z.object({ hits: z.number().int().nonnegative() }));
const dataset = z.object({
  scoresSha256: z.string().regex(/^[0-9a-f]{64}$/),
  views: z.array(z.object({
    id: z.string(), n: z.number().int().positive(),
    original: z.object({ five: counts, short: counts, long: counts }),
  })),
});

export function archivedPanels(value: unknown) {
  const { date, revision, datasets, cutoffs } = z.object({
    date: z.iso.date(), revision: z.string().regex(/^[0-9a-f]{40}$/),
    workloadSha256: z.string().regex(/^[0-9a-f]{64}$/),
    cutoffs: z.object({
      five: z.literal("First five results"), short: z.literal("First 400 tokens"), long: z.literal("First 1200 tokens"),
    }),
    datasets: z.object({ locomo: dataset, hotpot: dataset }),
  }).parse(value);
  const panels = [datasets.locomo, datasets.hotpot].flatMap(({ views }, i) => {
    const all = views.filter(view => view.id === "all");
    if (all.length !== 1) throw new Error("Expected exactly one all-question view");
    const { n, original } = all[0];
    return (["five", "short", "long"] as const).map((cutoff): Panel => {
      const scores = Object.entries(systems).map(([key, label]) => {
        const score = original[cutoff][key];
        if (!score || score.hits > n) throw new Error("Invalid archived count for " + key);
        return { label, hits: score.hits };
      }).sort((a, b) => b.hits - a.hits);
      return { title: ["LoCoMo", "HotpotQA"][i] + " · " + cutoffs[cutoff], n, scores };
    });
  });
  return { date, revision, panels };
}

const studies = {
  hotpot: { title: "HotpotQA", n: 200, sha: "24e45966e655b502599a00d0b6a44abeb22ba63278bd96d1725803182a41db3f" },
  locomo: { title: "LoCoMo", n: 1531, sha: "8e1548702055b3e18c4001ba381fb9bbc6a7c922c5eaede9a00f92218f719c0c" },
};

export function matchedPanels(tag: string, name: keyof typeof studies, results: Outcome[], archive: unknown): Panel[] {
  // The embedded score hashes describe the upstream files, not this aggregate.
  const digest = createHash("sha256").update(JSON.stringify(archive)).digest("hex");
  if (digest !== "049d3de013fe70e58a5aaf4e753f24c2d5f287fbe41a143d3c9a2d6449bfa423") {
    throw new Error("Incompatible peer study. Recheck inputs and scoring before updating the archive digest.");
  }
  const data = z.object({ datasets: z.object({ hotpot: dataset, locomo: dataset }) }).parse(archive).datasets[name];
  const view = data.views.find(view => view.id === "all");
  const { title, n, sha } = studies[name];
  if (data.scoresSha256 !== sha || view?.n !== n || results.length !== n || new Set(results.map(r => r.id)).size !== n) {
    throw new Error("Incompatible peer study");
  }
  const names = { five: "First five results", compact: "Raw · 200 tokens", short: "400 tokens", long: "1,200 tokens" };
  return (["five", "compact", "short", "long"] as const).map(cutoff => {
    const peers = cutoff === "compact" ? [] : (["mem0", "hindsight", "supermemory", "langgraph", "sqlite"] as const)
      .map(key => ({ label: systems[key] + " (archived)", hits: view.original[cutoff][key].hits }));
    const gains = results.filter(r => r.candidate[cutoff] && !r.previous[cutoff]).length;
    const losses = results.filter(r => r.previous[cutoff] && !r.candidate[cutoff]).length;
    return {
      title: title + " · " + names[cutoff], n, delta: gains + " gained · " + losses + " lost vs " + tag,
      scores: [{ label: "Candidate", hits: results.filter(r => r.candidate[cutoff]).length },
        { label: tag, hits: results.filter(r => r.previous[cutoff]).length }, ...peers].sort((a, b) => b.hits - a.hits),
    };
  });
}

function escapeText(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function renderPerformance(report: PerformanceReport, revision: string) {
  const { keyword, vector } = report.fixtures;
  const labels = {
    p50Ms: "Search p50 (ms)", p95Ms: "Search p95 (ms)", cpuMsPerQuery: "CPU per search (ms)",
    retainedMiB: "Retained memory (MiB)", writeCpuMsPer1k: "Write CPU per 1,000 (ms)",
  };
  const detail = `Median of ${report.rounds} pairs · ${report.platform} · Node ${report.node} · Lower is better`;
  const md = ["## Search performance", "", detail, "",
    "Synthetic in-process indexes. Memory includes heap and array buffers retained after garbage collection. Each pair of bars shares a scale starting at zero.", ""];
  const body: string[] = [];
  let y = 35;
  const text = (x: number, value: string, size = 15, fill = "#334155") =>
    body.push(`<text x="${x}" y="${y}" font-size="${size}" fill="${fill}">${escapeText(value)}</text>`);
  text(30, "Search performance · " + revision, 23);
  y += 28;
  text(30, detail);
  for (const workload of ["keyword", "vector"] as const) {
    const title = workload === "keyword"
      ? `Keyword · ${keyword.records} records · top ${keyword.k}`
      : `Exact vector · ${vector.records} records × ${vector.dimensions} dimensions · top ${vector.k}`;
    md.push("### " + title, "", "| Metric | Baseline | Candidate | Change | Limit | Result |", "|:---|---:|---:|---:|---:|:---|");
    y += 44;
    text(30, title, 19);
    y += 28;
    text(30, "Metric");
    text(256, "Baseline", 15, "#356584");
    text(365, "Candidate", 15, "#b84b0e");
    text(650, "Change");
    text(750, "Limit");
    text(850, "Result");
    for (const { metric, baseline, candidate, limit, failed, workload: key } of report.rows) {
      if (key !== workload) continue;
      const percent = Number(((candidate / baseline - 1) * 100).toFixed(1));
      const change = (percent > 0 ? "+" : "") + percent.toFixed(1) + "%";
      const result = failed ? "Over limit" : "Pass";
      const values = [labels[metric], baseline.toFixed(3), candidate.toFixed(3), change, limit.toFixed(3), result];
      md.push("| " + values.join(" | ") + " |");
      y += 46;
      text(30, values[0]);
      const scale = 280 / Math.max(baseline, candidate);
      for (const [i, value] of [baseline, candidate].entries()) {
        const fill = i === 0 ? "#356584" : "#b84b0e";
        const top = y - 19 + i * 17;
        body.push(`<rect x="256" y="${top}" width="${value * scale}" height="10" fill="${fill}"/>`,
          `<text x="550" y="${top + 10}" fill="${fill}" font-size="14">${values[i + 1]}</text>`);
      }
      text(650, change);
      text(750, values[4]);
      text(850, result, 15, failed ? "#b91c1c" : "#047857");
    }
    md.push("");
  }
  y += 44;
  text(30, "Each row starts at zero. Retained memory measures heap and array buffers after garbage collection.");
  const height = y + 24;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="${height}" viewBox="0 0 960 ${height}" font-family="system-ui, sans-serif" role="img">
<title>Baseline and candidate search performance</title>
<rect width="100%" height="100%" fill="white"/>
${body.join("\n")}
</svg>\n`;
  return { svg, summary: md.join("\n") };
}

type PackingSummary = ReturnType<typeof summarizePacking>;

export const promptChecks = {
  longmemeval: {
    name: "LongMemEval-S", expected: 500, cap: 5012, marked: 886,
    overall: "All answerable questions", excluded: "30 unanswerable questions",
    // Each row specifies the number of questions and the minimum complete prompts.
    categories: [
      ["multi-session", 121, 114], ["temporal-reasoning", 127, 125], ["knowledge-update", 72, 72],
      ["single-session-assistant", 56, 56], ["single-session-user", 64, 64], ["single-session-preference", 30, 28],
    ],
  },
  locomo: {
    name: "LoCoMo", expected: 1540, cap: 4760, marked: 2342,
    overall: "All scorable questions", excluded: "9 questions with missing or unresolved turn references",
    categories: [["multi-hop", 279, 177], ["temporal", 320, 304], ["open-domain", 92, 52], ["single-hop", 840, 828]],
  },
} as const;
type PromptSuite = keyof typeof promptChecks;

export function compactPanels(packing: PackingSummary, suite: PromptSuite = "longmemeval") {
  const check = promptChecks[suite];
  const { name, expected, cap, categories } = check;
  const questions = categories.reduce((sum, [, n]) => sum + n, 0);
  const floor = categories.reduce((sum, [, , minimum]) => sum + minimum, 0);
  const { compact, sessionOrder, readerMs, judgeMs, processPeakRssMiB } = packing;
  for (const run of [compact, sessionOrder]) {
    if (run.inputTokens?.n !== expected || !Number.isSafeInteger(run.inputTokens.max) || run.inputTokens.max < 1 ||
        run.inputTokens.max > cap || run.coverage.questions !== questions ||
        run.coverage.marked !== check.marked || readerMs !== null || judgeMs !== null) {
      throw new Error("Expected " + expected + " unjudged " + name + " prompts within the token cap and all pinned labels");
    }
    if (!Number.isFinite(run.inputTokens.mean) || run.inputTokens.mean < 1 || run.inputTokens.mean > run.inputTokens.max ||
        run.latencyMs?.n !== expected || run.cpuMs?.n !== expected ||
        ![run.latencyMs.p50, run.latencyMs.p95, run.cpuMs.p50, processPeakRssMiB].every(n => Number.isFinite(n) && n >= 0)) {
      throw new Error("Incomplete " + name + " prompt measurements");
    }
  }
  const regressions: string[] = [];
  const panels: Panel[] = [];
  function add(title: string, candidate: typeof compact.coverage, control: typeof compact.coverage, n: number, floor: number) {
    if (candidate?.questions !== n || control?.questions !== n ||
        [candidate, control].some(r => !Number.isInteger(r.complete) || r.complete < 0 || r.complete > n)) {
      throw new Error("Inconsistent packed evidence for " + title);
    }
    if (candidate.complete < floor || candidate.complete < control.complete) regressions.push(title);
    panels.push({ title, n, scores: [
      { label: "Compact", hits: candidate.complete }, { label: "Session order", hits: control.complete },
    ] });
  }
  add(check.overall, compact.coverage, sessionOrder.coverage, questions, floor);
  for (const [type, n, minimum] of categories) add(type, compact.byType[type], sessionOrder.byType[type], n, minimum);
  for (const run of [compact, sessionOrder]) {
    if (categories.reduce((sum, [type]) => sum + run.byType[type].complete, 0) !== run.coverage.complete) {
      throw new Error("Inconsistent " + name + " category totals");
    }
  }
  return { packing, panels, regressions, suite };
}

export function prepareCompactReport(prepare: (timeoutMs: number) => string, deadlineMs = Infinity, suite: PromptSuite = "longmemeval") {
  const { name, expected } = promptChecks[suite];
  try {
    const timeoutMs = Math.min(10 * 60_000, deadlineMs - Date.now());
    // A zero child-process timeout disables the limit.
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("Prompt preparation deadline unavailable or expired");
    const summary = JSON.parse(prepare(timeoutMs));
    if (summary.prepared !== expected || summary.failed !== 0 || summary.accuracy !== null || !summary.packing) {
      throw new Error("Incomplete " + name + " prompt preparation");
    }
    return { report: compactPanels(summary.packing, suite) };
  } catch (cause) {
    return { error: new Error(name + " prompt preparation failed", { cause }) };
  }
}

export function render(
  live: Panel[], history: ReturnType<typeof archivedPanels>, tag: string, baseline: string, candidate: string,
  dirty = false, matched?: Panel[], longMemEval?: { panels: Panel[]; unscorable: number },
  promptReports: ReturnType<typeof compactPanels>[] = [],
) {
  const body: string[] = [];
  const md: string[] = [];
  let y = 16;
  const text = (x: number, value: string, size = 15, color = "#334155") => {
    const safe = escapeText(value);
    body.push(`<text x="${x}" y="${y}" fill="${color}" font-size="${size}">${safe}</text>`);
  };
  function section(title: string, detail: string, panels: Panel[]) {
    md.push("## " + title, "", detail, "");
    y += 35;
    text(30, title, 24, "#0f172a");
    y += 27;
    text(30, detail);
    for (const { title, n, scores, delta } of panels) {
      md.push("### " + title, "", ...(delta ? [delta, ""] : []),
        "| System | Coverage | Hits | 0 to 100% |", "|:---|---:|---:|:---|");
      y += 38;
      text(30, title, 18, "#0f172a");
      if (delta) text(375, delta);
      for (const { label, hits } of scores) {
        const pct = (100 * hits / n).toFixed(2) + "%";
        const bar = "█".repeat(Math.round(20 * hits / n)).padEnd(20, "░");
        md.push(`| ${label} | ${pct} | ${hits} / ${n} | \`${bar}\` |`);
        y += 27;
        text(30, label, label.length > 25 ? 13 : 15);
        const fill = label === "Candidate" || label === "Compact" ? "#b84b0e" : delta ? "#356584" : "#657489";
        body.push(`<rect x="254" y="${y - 12}" width="440" height="12" fill="#e7edf3"/>`,
          `<rect x="254" y="${y - 12}" width="${440 * hits / n}" height="12" fill="${fill}"/>`);
        text(720, pct);
        text(816, hits + " / " + n);
      }
      md.push("");
    }
    y += 18;
  }
  section(`Retrieval · ${candidate.slice(0, 8)}${dirty ? " + local changes" : ""} vs ${tag} (${baseline.slice(0, 8)})`,
    "All sources in the top five · Saved-memory search on HotpotQA rows 6000 to 6199 · BM25 on other sets", live);
  md.push("LoCoMo multi-hop is a subset. The candidate and baseline share the same scoring code. No answers were generated.", "");
  if (longMemEval) {
    section("LongMemEval-S coverage by question type",
      `All required sessions in the top five · ${longMemEval.unscorable} questions excluded because they lack reference sessions`,
      longMemEval.panels);
  }
  for (const { packing, panels, suite } of promptReports) {
    const { name, expected, cap, excluded } = promptChecks[suite];
    const { compact, sessionOrder } = packing;
    section(name + " · complete marked turns in the prompt",
      "Same top 30 sessions · " + cap.toLocaleString("en-US") + " input tokens maximum · All marked turns must fit · No model calls", panels);
    md.push("The " + expected + " prompts averaged " + compact.inputTokens!.mean.toFixed(0) + " tokens with compact selection and " +
      sessionOrder.inputTokens!.mean.toFixed(0) + " in session order (o200k_base). " +
      "Coverage excludes " + excluded + ". Answer accuracy requires a separate judged run.", "",
      "Compact selection took " + compact.latencyMs!.p50.toFixed(2) + " ms at p50 and " + compact.latencyMs!.p95.toFixed(2) +
      " ms at p95. Median packing CPU was " + compact.cpuMs!.p50.toFixed(2) + " ms. Peak RSS for the evaluation process, " +
      "including dataset loading and indexing, was " + packing.processPeakRssMiB.toFixed(0) + " MiB.", "");
  }
  if (matched) {
    section("Matched passage coverage", "Original order · AgentMemory rerun · Local peers from " + history.date + " · 200 tokens compares the two builds only", matched);
    md.push("Cited JSON uses the same candidate packer over each revision’s top five and charges for IDs and offsets. " +
      "Raw budgets take the original passage prefix.", "",
      "These samples informed development. We reran both AgentMemory revisions on the same turns and passages. " +
      "Peer bars use the archived local configurations. Supermemory Local used BGE-small and chunk search. " +
      "See comparison-runs.json for version and configuration details.", "");
  } else {
    section(`Archived peer results · ${history.date} · ${history.revision.slice(0, 8)}`,
      "Historical builds only · All required text within each cutoff · Original rankings · Separate samples and metric", history.panels);
  }
  md.push("Download the benchmark artifact for the SVG, historical chart, dataset fingerprints and paired outcomes.", "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="${y + 24}" viewBox="0 0 960 ${y + 24}" font-family="system-ui, sans-serif" role="img">
<title>Retrieval coverage with archived local peers labeled</title>
<rect width="100%" height="100%" fill="white"/>
${body.join("\n")}
</svg>\n`;
  return { svg, summary: md.join("\n") };
}
