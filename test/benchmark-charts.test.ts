import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as search from "../src/functions/search.js";
import { passages, savedMemory } from "../scripts/benchmark-hotpot.js";
import { archivedPanels, matchedPanel, measuredPanel, previousTag, render } from "../scripts/benchmark-charts.js";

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

  it("preserves sentence boundaries and surrogate pairs at the archived cutoff", () => {
    const long = "x".repeat(899);
    expect(passages(["Heading\n", long + "𠮷abc"])).toEqual(["Heading", long, "𠮷abc"]);
    expect(passages(["Title\n", "One.", " Two."])).toEqual(["Title\nOne. Two."]);
  });

  it("labels each archived peer and rejects an unmatched study", () => {
    const data = archive();
    const cases = Array.from({ length: 200 }, (_, i) => ({ previous: i < 100, candidate: i >= 50 }));
    const panel = matchedPanel("v1.2.3", cases, data);
    expect(panel.scores).toContainEqual({ label: "Candidate", hits: 150 });
    expect(panel.scores).toContainEqual({ label: "Mem0 (archived)", hits: 170 });
    expect(panel.delta).toBe("100 gained · 50 lost vs v1.2.3");
    expect(() => matchedPanel("v1.2.3", cases.slice(1), data)).toThrow("Incompatible");
    data.datasets.hotpot.scoresSha256 = "0".repeat(64);
    expect(() => matchedPanel("v1.2.3", cases, data)).toThrow("Incompatible");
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
