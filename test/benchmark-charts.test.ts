import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as search from "../src/functions/search.js";
import { citedCoverage, passages, savedMemory } from "../scripts/benchmark-hotpot.js";
import { archivedPanels, matchedPanels, measuredPanel, previousTag, render, renderPerformance } from "../scripts/benchmark-charts.js";
import { fixtures } from "../scripts/benchmark-performance.js";

const archive = () => JSON.parse(readFileSync("website/public/comparison-runs.json", "utf8"));
const paired = { scored: 50, baseline: 45, candidate: 43, gains: 2, regressions: 4 };

describe("CI benchmark comparison", () => {
  it("accepts only stable version tags and refuses a missing baseline", () => {
    expect(previousTag(["v1.0.0-rc.1", "v0.9.42", "v0.9.4"])).toBe("v0.9.42");
    expect(() => previousTag(["v0.9.1-extra", "mcp-v1.0.0"])).toThrow("stable tag");
  });

  it("isolates the registered search handler across articles from different questions", async () => {
    const adapter = savedMemory("candidate", search);
    const first = await adapter.init([{ id: "a", content: "Coastal lighthouse\nGranite tower." }]);
    expect(await adapter.query("granite", first, 5)).toMatchObject([{ sessionId: "a" }]);
    const second = await adapter.init([{ id: "b", content: "Waterfront\nTimber dock." }]);
    expect(await adapter.query("granite", second, 5)).toEqual([]);
    expect(await adapter.query("timber", second, 5)).toMatchObject([{ sessionId: "b" }]);
  });

  it("charges for citations and scores only verbatim quotes", async () => {
    const handler = await savedMemory("candidate", search).init([{ id: "a", content: "Lighthouse\nA granite tower." }]);
    const { results } = await handler({ query: "granite", limit: 5, project: "benchmark", agentId: "benchmark", targetLayer: "memory" });
    const count = (text: string) => Buffer.byteLength(text);
    expect(await citedCoverage(results, "granite", ["A granite tower."], count)).toBe(true);
    expect(await citedCoverage(results, "granite", ["Lighthouse"], count)).toBe(false);
    expect(await citedCoverage(results, "granite", ["tower"], text => text.includes("tower") ? 201 : count(text))).toBe(false);
  });

  it("keeps paired regressions visible and separates fresh measurements from archived scores", () => {
    const panel = measuredPanel("Test", "v0.9.36", paired, { ...paired, candidate: 40 });
    const history = archivedPanels(archive());
    const { summary, svg } = render([panel], history, "v0.9.36", "0".repeat(40), "1".repeat(40));
    expect(summary).toContain("-4.00 pp · 2 gained · 4 lost");
    const [fresh, historical] = summary.split("## Archived peer results");
    expect(fresh).toContain("43 / 50");
    expect(fresh).not.toContain("Mem0");
    expect(historical).toContain(history.revision.slice(0, 8));
    expect(historical).not.toContain("Candidate");
    expect(svg).toContain("86.00%");
    expect(svg).toContain("Historical builds only");
    expect(svg).not.toMatch(/NaN|Infinity/);
  });

  it("does not rank systems with different sample sizes or baselines", () => {
    for (const change of [{ scored: 49 }, { baseline: 44 }]) {
      expect(() => measuredPanel("Test", "v1.0.0", paired, { ...paired, ...change })).toThrow("Mismatched");
    }
  });

  it("keeps LongMemEval-S categories and exclusions visible alongside the matched passages", () => {
    const overall = measuredPanel("LongMemEval-S", "PR base", paired, paired);
    const category = measuredPanel("multi-session", "PR base", paired, paired);
    const { svg, summary } = render([overall], archivedPanels(archive()), "PR base", "0".repeat(40), "1".repeat(40),
      false, [], { panels: [category], unscorable: 30 });
    for (const output of [svg, summary]) {
      expect(output).toContain("30 questions excluded");
      expect(output).toContain("multi-session");
      expect(output).toContain("43 / 50");
      expect(output).toContain("Matched passage coverage");
    }
  });

  it("plots the two search costs separately with units and visible regressions", () => {
    const { svg, summary } = renderPerformance({
      fixtures, node: "v24", platform: "linux-x64", rounds: 6, samples: { baseline: [], candidate: [] },
      regressions: ["vector retainedMiB"],
      rows: [
        { workload: "keyword", metric: "p95Ms", baseline: 2, candidate: 1, limit: 2.7, failed: false },
        { workload: "keyword", metric: "retainedMiB", baseline: 15, candidate: 14.999, limit: 16.2, failed: false },
        { workload: "vector", metric: "retainedMiB", baseline: 20, candidate: 24, limit: 21.6, failed: true },
      ],
    }, "test <revision>");
    for (const output of [svg, summary]) {
      expect(output).toContain("Search p95 (ms)");
      expect(output).toContain("-50.0%");
      expect(output).toContain("Retained memory (MiB)");
      expect(output).toContain("+20.0%");
      expect(output).toContain("Over limit");
      expect(output).not.toMatch(/NaN|Infinity|<revision>|[+-]0\.0%/);
    }
    expect(svg).toContain("&lt;revision&gt;");
    expect(svg).toContain('width="140"');
  });

  it("preserves sentence boundaries and surrogate pairs at the archived cutoff", () => {
    const long = "x".repeat(899);
    expect(passages(["Heading\n", long + "𠮷abc"])).toEqual(["Heading", long, "𠮷abc"]);
    expect(passages(["Title\n", "One.", " Two."])).toEqual(["Title\nOne. Two."]);
  });

  it("labels each archived peer and rejects an unmatched study", () => {
    const data = archive();
    const score = (five: boolean) => ({ five, compact: false, short: five, long: true });
    const cases = Array.from({ length: 200 }, (_, i) => ({ id: String(i), previous: score(i < 100), candidate: score(i >= 50) }));
    const [panel, compact, short, long] = matchedPanels("v1.2.3", "hotpot", cases, data);
    expect(compact.scores).toHaveLength(2);
    expect(short.scores).toContainEqual({ label: "Mem0 (archived)", hits: 145 });
    expect(long.scores).toContainEqual({ label: "Candidate", hits: 200 });
    expect(() => matchedPanels("v1.2.3", "hotpot", cases.map(r => ({ ...r, id: "dup" })), data)).toThrow("Incompatible");
    expect(panel.scores).toContainEqual({ label: "Candidate", hits: 150 });
    expect(panel.scores).toContainEqual({ label: "Mem0 (archived)", hits: 170 });
    expect(panel.delta).toBe("100 gained · 50 lost vs v1.2.3");
    expect(() => matchedPanels("v1.2.3", "hotpot", cases.slice(1), data)).toThrow("Incompatible");
    const changed = archive();
    changed.datasets.hotpot.views[0].original.short.mem0.hits++;
    expect(() => matchedPanels("v1.2.3", "hotpot", cases, changed)).toThrow("Incompatible");
    data.datasets.hotpot.scoresSha256 = "0".repeat(64);
    expect(() => matchedPanels("v1.2.3", "hotpot", cases, data)).toThrow("Incompatible");
  });

  it("reports every original cutoff and includes losses", () => {
    const data = archive();
    const { panels } = archivedPanels(data);
    const all = data.datasets.locomo.views.find((view: { id: string }) => view.id === "all");
    expect(panels).toHaveLength(6);
    expect(panels[0].n).toEqual(all.n);
    expect(panels[1].scores).toContainEqual({ label: "Mem0", hits: all.original.short.mem0.hits });
    expect(panels[2].scores).toContainEqual({ label: "Mem0", hits: all.original.long.mem0.hits });
    expect(panels[0].scores).toContainEqual({ label: "AgentMemory lexical", hits: all.original.five.lexical.hits });
    expect(panels[0].scores.map(s => s.hits)).toEqual(
      Object.values<{ hits: number }>(all.original.five).map(s => s.hits).sort((a, b) => b - a),
    );
    all.original.five.mem0.hits = all.n + 1;
    expect(() => archivedPanels(data)).toThrow("count");
    delete all.original.five.mem0;
    expect(() => archivedPanels(data)).toThrow("count");
  });
});
