import { z } from "zod";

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
  supermemory: "Supermemory", hindsight: "Hindsight", langgraph: "LangGraph", sqlite: "SQLite FTS5",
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

export function matchedPanel(tag: string, results: { previous: boolean; candidate: boolean }[], archive: unknown): Panel {
  const data = z.object({ datasets: z.object({ hotpot: dataset }) }).parse(archive).datasets.hotpot;
  const view = data.views.find(view => view.id === "all");
  if (data.scoresSha256 !== "24e45966e655b502599a00d0b6a44abeb22ba63278bd96d1725803182a41db3f" ||
      view?.n !== 200 || results.length !== view.n) throw new Error("Incompatible peer study");
  const peers = (["mem0", "hindsight", "supermemory", "langgraph", "sqlite"] as const)
    .map(key => ({ label: systems[key] + " (archived)", hits: view.original.five[key].hits }));
  const gains = results.filter(r => r.candidate && !r.previous).length;
  const losses = results.filter(r => r.previous && !r.candidate).length;
  return {
    title: "HotpotQA · passages", n: view.n, delta: gains + " gained · " + losses + " lost vs " + tag,
    scores: [{ label: "Candidate", hits: results.filter(r => r.candidate).length },
      { label: tag, hits: results.filter(r => r.previous).length }, ...peers].sort((a, b) => b.hits - a.hits),
  };
}

export function render(live: Panel[], history: ReturnType<typeof archivedPanels>, tag: string, baseline: string, candidate: string, dirty = false, matched?: Panel) {
  const body: string[] = [];
  const md: string[] = [];
  let y = 16;
  const text = (x: number, value: string, size = 15, color = "#334155") => {
    const safe = value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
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
      if (delta) text(254, delta);
      for (const { label, hits } of scores) {
        const pct = (100 * hits / n).toFixed(2) + "%";
        const bar = "█".repeat(Math.round(20 * hits / n)).padEnd(20, "░");
        md.push(`| ${label} | ${pct} | ${hits} / ${n} | \`${bar}\` |`);
        y += 27;
        text(30, label);
        const fill = label === "Candidate" ? "#b84b0e" : delta ? "#356584" : "#657489";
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
  if (matched) {
    section("Matched passage coverage", "All supporting text in five results · Same 200 cases · AgentMemory rerun · Local peer runs from " + history.date, [matched]);
    md.push("This development set informed tuning. Peer software was not rerun. See comparison-runs.json for local settings.", "");
  }
  section(`Archived peer results · ${history.date} · ${history.revision.slice(0, 8)}`,
    "Historical builds only · All required text within each cutoff · Original rankings · Separate samples and metric", history.panels);
  md.push("The archive uses local configurations. See comparison-runs.json for versions and disabled features.",
    "Download the benchmark artifact for the SVG chart, dataset fingerprints and paired outcomes.", "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="${y + 24}" viewBox="0 0 960 ${y + 24}" font-family="system-ui, sans-serif" role="img">
<title>Retrieval coverage, measured and archived separately</title>
<rect width="100%" height="100%" fill="white"/>
${body.join("\n")}
</svg>\n`;
  return { svg, summary: md.join("\n") };
}
