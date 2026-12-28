import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { releaseAnchor } from "../website/scripts/source-meta.mjs";
import { EVALUATION, evaluationProse } from "../website/lib/bench.js";
import { releasesFrom } from "../website/lib/releases.js";
import { blockIds, postToc } from "../website/lib/research-headings.js";

describe("research article anchors", () => {
  it("keeps repeated and reserved headings distinct in the document and its table of contents", () => {
    const post = {
      body: [
        { kind: "h2", text: "Setup" },
        { kind: "h3", text: "Limits" },
        { kind: "p", text: "This paragraph has no anchor." },
        { kind: "h3", text: "Limits!" },
        { kind: "h2", text: "References" },
        { kind: "h3", text: "Limits" },
        { kind: "h2", text: "结论" },
        { kind: "h2", text: "結論" },
      ],
      references: [{ label: "Source", href: "/research" }],
    } satisfies Parameters<typeof postToc>[0];

    const ids = blockIds(post);
    const anchors = [...ids.values()];
    expect([...ids.keys()]).toEqual([0, 1, 3, 4, 5, 6, 7]);
    expect(anchors).not.toContain("");
    const links = postToc(post).flatMap(({ id, children }) => [id, ...children.map(child => child.id)]);
    expect(links).toEqual([...anchors, "references", "cite-this-article"]);
    expect(new Set(links).size).toBe(links.length);
  });
});

describe("website metadata", () => {
  it("holds back a changelog entry until npm serves that version", () => {
    const releases = ["0.9.38", "0.9.37", "0.9.36"].map((version) => ({ version, date: "", body: "" }));
    const shown = (published: string) => releasesFrom(published, releases).map((release) => release.version);
    expect(shown("0.9.37")).toEqual(["0.9.37", "0.9.36"]);
    expect(shown("0.9.38")).toEqual(["0.9.38", "0.9.37", "0.9.36"]);
    expect(shown("0.9.39")).toEqual(["0.9.38", "0.9.37", "0.9.36"]);
  });

  it("links to the actual changelog heading with either date separator", () => {
    const text = "## [Unreleased]\n\n## [0.9.31] — 2026-10-25\n\n## [0.9.30] - 2026-10-06";
    expect(releaseAnchor(text, "0.9.31")).toBe("0931--2026-10-25");
    expect(releaseAnchor(text, "0.9.30")).toBe("0930---2026-10-06");
    expect(releaseAnchor(text, "0.9.3")).toBeUndefined();
  });

  it("updates benchmark prose for changed coverage, failures and strict scores", () => {
    const data = structuredClone(EVALUATION);
    Object.assign(data.longmemeval.byAdapter["agentmemory-bm25-component"], {
      n: 10, completed: 9, failed: 1, scored: 7,
      answerable: { attempted: 8, completed: 7, failed: 1 }, unanswerable: 2,
    });
    Object.assign(data.longmemeval.byAdapter.grep, {
      n: 11, completed: 10, failed: 1, scored: 9,
      answerable: { attempted: 9, completed: 9, failed: 0 }, unanswerable: 2,
    });
    Object.assign(data.longmemeval.byType["multi-session"]["agentmemory-bm25-component"], {
      n: 5, scored: 3, recallAll: 2 / 3, hit: 3,
    });
    Object.assign(data.coding.byAdapter["agentmemory-bm25-component"], {
      n: 4, completed: 3, failed: 1, scored: 3, recallAll: 2 / 3,
    });
    Object.assign(data.coding.byAdapter.grep, {
      n: 4, completed: 4, failed: 0, scored: 4, recallAll: 1,
    });

    const summary = evaluationProse(data);
    expect(summary.longmemeval).toContain("19 of 21 adapter attempts completed, with 2 execution failures");
    expect(summary.longmemeval).toContain("BM25 component: 8 answerable and 2 unanswerable");
    expect(summary.longmemeval).toContain("grep baseline: 9 answerable and 2 unanswerable");
    expect(summary.multiSession).toContain("2/3 (66.7%)");
    expect(summary.coding).toContain("BM25 component 2/3; grep baseline 4/4");
    expect(summary.coding).toContain("7 of 8 adapter attempts completed, with 1 execution failure.");
  });

  it("uses synced source counts and refuses stale metadata or incomplete evaluation receipts", () => {
    const root = mkdtempSync(join(tmpdir(), "agentmemory-website-meta-"));
    try {
      const scripts = join(root, "website", "scripts");
      mkdirSync(scripts, { recursive: true });
      mkdirSync(join(root, "scripts"));
      const state = join(root, "scripts", "docs-sync.state.json");
      const facts = {
        mcpTools: ["10"], defaultTools: ["8"], workspaceTools: ["4"], coreTools: ["3"],
        hooks: ["2"], skills: ["5"], restEndpoints: ["6"], tests: ["4000+"],
      };
      writeFileSync(state, JSON.stringify({ version: "1.2.3", facts }));
      const receipts = "docs/benchmarks/receipts/2026-10-28";
      for (const suite of ["longmemeval", "coding"]) {
        const target = join(root, receipts, suite);
        mkdirSync(target, { recursive: true });
        for (const name of ["manifest.json", "summary.json"]) {
          copyFileSync(join(receipts, suite, name), join(target, name));
        }
      }
      writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
      for (const name of ["gen-meta.mjs", "source-meta.mjs"]) {
        copyFileSync(join("website/scripts", name), join(scripts, name));
      }
      const lib = join(root, "website", "lib");
      mkdirSync(lib);
      copyFileSync("website/lib/github-stats.mjs", join(lib, "github-stats.mjs"));
      const saved = {
        stars: 127, forks: 29, contributors: 24, releases: 13,
        npmWeekly: 300, npmMonthly: 1200, npmAllTime: 7500, published: "1.2.2",
      };
      writeFileSync(join(lib, "generated-meta.json"), JSON.stringify(saved));
      writeFileSync(join(root, "offline.mjs"), "globalThis.fetch = async () => { throw new Error('offline'); };\n");
      const run = () => execFileSync(process.execPath, ["--import", pathToFileURL(join(root, "offline.mjs")).href, join(scripts, "gen-meta.mjs")], { timeout: 10_000, stdio: "pipe" });
      run();

      const meta = JSON.parse(readFileSync(join(root, "website", "lib", "generated-meta.json"), "utf8"));
      expect(meta).toMatchObject(saved);
      expect(meta.version).toBe("1.2.3");
      expect(meta.published).toBe("1.2.2");
      expect(meta.restEndpoints).toBe(6);
      expect(meta.mcpTools).toBe(10);
      expect(meta.defaultTools).toBe(8);
      expect(meta.workspaceTools).toBe(4);
      expect(meta.coreTools).toBe(3);
      expect(meta.skills).toBe(5);
      expect(meta.hooks).toBe(2);
      expect(meta.testCases).toBe("4000+");
      expect(meta).not.toHaveProperty("testsPassing");
      const generated = JSON.parse(readFileSync(join(root, "website", "lib", "generated-evaluation.json"), "utf8"));
      expect(generated.longmemeval).toEqual(JSON.parse(readFileSync(join(receipts, "longmemeval", "summary.json"), "utf8")));

      writeFileSync(state, JSON.stringify({ version: "1.2.3", facts: { ...facts, workspaceTools: [] } }));
      expect(run).toThrow("Invalid workspaceTools");
      writeFileSync(state, JSON.stringify({ version: "1.2.3", facts }));
      writeFileSync(join(root, receipts, "longmemeval", "summary.json"), JSON.stringify({ planned: 1000, completed: 999, failed: 0 }));
      expect(run).toThrow("incomplete longmemeval evaluation receipts");
      writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.2.4" }));
      expect(run).toThrow("source metadata is missing or stale");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
