import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { getAllTools } from "../src/mcp/tools-registry.js";
import { EXPORT_VERSIONS, VERSION } from "../src/version.js";
import { retainExportVersion } from "../scripts/docs-sync-versions.js";
import { renderReadmeCharts } from "../scripts/readme-charts.js";
import { renderReadmeDiagrams } from "../scripts/readme-diagrams.js";
import { carriesReleaseVersion, OWN_VERSION } from "../scripts/release/surfaces.mjs";
import { collectRestEndpointsInDirectory } from "../scripts/skills/rest-endpoints.js";

const ROOT = join(import.meta.dirname, "..");

function readText(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), "utf-8");
}

const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n");
const manifestVersion = (path: string): unknown => parse(readText(path)).version;

function countRestApiEndpoints(): number {
  return collectRestEndpointsInDirectory(join(ROOT, "src/triggers")).length;
}

describe("Consistency checks", () => {
  const toolCount = getAllTools().length;
  const restEndpointCount = countRestApiEndpoints();

  it("retains an export version exactly once across interrupted release retries", () => {
    const before = readText("src/version.ts");
    const once = retainExportVersion(before, "0.0.0-preview.1");
    expect(once).toContain('"0.0.0-preview.1"');
    expect(retainExportVersion(once, "0.0.0-preview.1")).toBe(once);
    expect(retainExportVersion(before, EXPORT_VERSIONS[0])).toBe(before);
    expect(() => retainExportVersion("", VERSION)).toThrow(/previous export version/);
  });

  const desktop = "assets/diagrams/architecture.svg";
  const phone = "assets/diagrams/architecture-mobile.svg";
  const facts = {
    restPort: 4002, viewerPort: 4001, mcpTools: 30, restEndpoints: 90,
    resources: 4, prompts: 5, hooks: 6, rrfK: 60, tokenBudget: 1000,
  };

  it("preserves both drawings while swapping ports and updating stale counts", () => {
    const svg = (id: string, rest: number, ui: number, tools: number, endpoints: number, k: number) =>
      `<svg><path id="${id}"/><text>:${rest}</text><text>Server :${rest}</text>` +
      `<text>:${ui}</text><text>Web UI :${ui}</text><text>${tools} registered MCP tools, ` +
      `${endpoints} REST endpoints (k = ${k}) today</text></svg>`;
    const once = renderReadmeDiagrams(facts, svg("wide", 4001, 4002, 20, 70, 40), svg("compact", 3001, 3003, 12, 42, 15));
    expect(once[desktop]).toBe(svg("wide", 4002, 4001, 30, 90, 60));
    expect(once[phone]).toBe(svg("compact", 4002, 4001, 30, 90, 60));
    expect(renderReadmeDiagrams(facts, once[desktop], once[phone])).toEqual(once);

    const updated = renderReadmeDiagrams(facts, readText(desktop), readText(phone));
    for (const path of [desktop, phone]) {
      expect(readText("README.md")).toContain(path);
      expect(updated[path]).toContain("Server :4002");
      expect(updated[path]).toContain("Web UI :4001");
      expect(updated[path]).toContain(Buffer.from(readText("assets/agents/claude-code.svg")).toString("base64"));
    }
    expect(updated[desktop]).toContain("30 registered MCP tools");
    expect(updated[desktop]).toContain("90 REST endpoints");
  });

  it("refreshes only tagged logos regardless of SVG attribute order and whitespace", () => {
    const logo = `data:image/svg+xml;base64,${Buffer.from(readText("assets/agents/claude-code.svg")).toString("base64")}`;
    const wide = (url: string) => `<svg><image href="${url}" width="32"\n data-agent="Claude Code"/><image href="other.svg"/></svg>`;
    const compact = (url: string) => `<svg><image data-agent='Claude Code'\n x="10" xlink:href = '${url}'/></svg>`;
    const updated = renderReadmeDiagrams(facts, wide("old.svg"), compact("stale.svg"));
    expect(updated[desktop]).toBe(wide(logo));
    expect(updated[phone]).toBe(compact(logo));
  });

  it("reports graded answers and top-five retrieval with their own denominators", () => {
    const answers = JSON.parse(readText("website/public/longmemeval-answers.json"));
    const { beam, locomo, longMemEvalRetrieval, memoryAgentBench } = JSON.parse(readText("website/public/benchmark-grades.json"));
    let eventHits = 0;
    let eventTotal = 0;
    for (const group of memoryAgentBench.groups.events) {
      if (group.source !== "eventqa_full") continue;
      eventHits += group.correct;
      eventTotal += group.questions;
    }
    const visible = readText("README.md").replace(/<details>[\s\S]*?<\/details>/g, "");
    const rows = visible.split("<!-- benchmark-results -->")[1]?.split("<!-- /benchmark-results -->")[0].split("\n");
    for (const [name, hits, total] of [
      ["LongMemEval-S", answers.correct, answers.questions],
      ["LoCoMo", locomo.correct, locomo.questionCount],
      ["MemoryAgentBench · EventQA", eventHits, eventTotal],
      ["LongMemEval-S retrieval", longMemEvalRetrieval.all, longMemEvalRetrieval.n],
    ] as const) {
      const row = rows?.find(line => line.startsWith(`| [${name}]`));
      expect(row, name).toContain(`${hits.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`);
      expect(row, name).toContain(`${(100 * hits / total).toFixed(1)}%`);
    }
    const coverage = rows?.filter(line => line.startsWith("| [BEAM "));
    expect(coverage).toHaveLength(beam.length);
    for (const run of beam) {
      const row = coverage?.find(line => line.startsWith(`| [BEAM ${run.tier}]`));
      expect(row).toContain(`| Rubric coverage | **${run.overall.toFixed(3)}** (${run.retained} of ${run.questionCount} questions scored)`);
    }
  });

  it("shows the viewer, benchmarks and research before the client directory", () => {
    const visible = readText("README.md").replace(/<details>[\s\S]*?<\/details>/g, "");
    const sections = ["assets/demo.gif", "## Benchmarks", "answer-accuracy.svg", "## Research", "evidence-budget.svg", "## Connect your agent"];
    let last = -1;
    for (const section of sections) {
      const index = visible.indexOf(section);
      expect(index, section).toBeGreaterThan(last);
      last = index;
    }
    for (const chart of ["answer-accuracy", "evidence-budget"]) {
      expect(visible).toContain(`srcset="assets/diagrams/${chart}-mobile.svg"`);
    }
  });

  it("uses graded answers and the short-prompt study in both chart layouts", () => {
    const answers = JSON.parse(readText("website/public/longmemeval-answers.json")) as typeof import("../website/public/longmemeval-answers.json");
    const { locomo } = JSON.parse(readText("website/public/benchmark-grades.json")) as typeof import("../website/public/benchmark-grades.json");
    const { primary } = JSON.parse(readText("website/public/multi-hop-evidence.json")) as typeof import("../website/public/multi-hop-evidence.json");
    const reader = primary.localReaders.find(r => r.name === "Qwen3 1.7B")!;
    for (const suffix of ["", "-mobile"]) {
      const scores = readText(`assets/diagrams/answer-accuracy${suffix}.svg`);
      for (const { correct, questions } of [...Object.values(answers.byType), ...Object.values(locomo.counts)]) {
        expect(scores).toContain(`>${correct}/${questions}</text>`);
        expect(scores).toContain(`>${(100 * correct / questions).toFixed(1)}%</text>`);
      }
      const study = readText(`assets/diagrams/evidence-budget${suffix}.svg`);
      for (const { tokens, after } of primary.budgets) {
        const answer = reader.compact.find(b => b.tokens === tokens)!;
        expect(study).toContain(`${tokens} tokens: ${after} with complete evidence, ${answer.correct} exact answers.`);
      }
    }
    expect(() => renderReadmeCharts({ ...answers, correct: answers.correct + 1 }, locomo, primary)).toThrow(/graded total/);
    expect(() => renderReadmeCharts(answers, locomo, { ...primary, budgets: [] })).toThrow(/Incomplete HotpotQA/);
  });

  it("version.ts matches package.json", () => {
    const pkg = JSON.parse(readText("package.json"));
    expect(VERSION).toBe(pkg.version);
    expect(EXPORT_VERSIONS.at(-1)).toBe(VERSION);
    expect(new Set(EXPORT_VERSIONS).size).toBe(EXPORT_VERSIONS.length);
  });

  it("gives every plugin and package manifest the release version", () => {
    const manifests = tracked.filter(carriesReleaseVersion);
    expect(manifests).toEqual(expect.arrayContaining([
      "gemini-extension.json",
      ".cursor-plugin/plugin.json",
      "plugin/.claude-plugin/plugin.json",
      "packages/mcp/package.json",
      "integrations/openclaw/openclaw.plugin.json",
      "integrations/openclaw/plugin.yaml",
      "integrations/pi/package.json",
      "integrations/filesystem-watcher/package.json",
    ]));
    expect(manifests.filter((path) => manifestVersion(path) !== VERSION)).toEqual([]);
  });

  it("lists only real manifests as having their own version", () => {
    for (const path of ["integrations/hermes/plugin.yaml", "integrations/orca/orca-plugin.json"]) {
      expect(carriesReleaseVersion(path), path).toBe(false);
    }
    for (const path of OWN_VERSION) {
      expect(tracked).toContain(path);
      expect(carriesReleaseVersion(path)).toBe(false);
      expect(manifestVersion(path)).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  it("keeps install commands in the guides free of a fixed version", () => {
    const dated = /^(CHANGELOG\.md$|benchmark\/|eval\/|docs\/(benchmarks|upgrades)\/)/;
    const guides = tracked.filter((path) => path.endsWith(".md") && !dated.test(path));
    expect(guides.filter((path) => /@agentmemory\/[\w-]+@\d/.test(readText(path)))).toEqual([]);
  });

  it("agrees with the generated test count in the guides and both badge themes", () => {
    const count = JSON.parse(readText("scripts/docs-sync.state.json")).facts.tests[0];
    const guide = readText("AGENTS.md").split("## Current Stats")[1];
    const readme = readText("README.md");
    const counts = [
      guide?.match(/^- ([\d,]+\+?) tests\b/m),
      readme.match(/alt="([\d,]+\+?) tests"/),
      readme.match(/^npm test\s+# ([\d,]+\+?) tests\b/m),
    ];
    for (const match of counts) expect(match?.[1].replaceAll(",", "")).toBe(count);
    for (const folder of ["assets/tags", "assets/tags/light"]) {
      const badge = readText(`${folder}/stat-tests.svg`);
      expect(badge).toContain(`>${count}</text>`);
      expect(badge).toContain(`aria-label="TESTS: ${count}"`);
      expect(badge).toContain(">TESTS</text>");
    }
  });

  it("README mentions correct MCP tool count", () => {
    const readme = readText("README.md");
    const toolCountPattern = new RegExp(`${toolCount}\\s+MCP tools`);
    expect(readme).toMatch(toolCountPattern);
    const toolResourcePattern = new RegExp(`${toolCount}\\s+tools,\\s+6\\s+resources`);
    expect(readme).toMatch(toolResourcePattern);
  });

  it("keeps motion and theme selection separate in every GitHub viewer preview", () => {
    const guides = readdirSync(join(ROOT, "READMEs")).filter((name) => /^README\..+\.md$/.test(name));
    for (const path of ["README.md", ...guides.map((name) => "READMEs/" + name)]) {
      const pictures = readText(path).match(/<picture>[\s\S]*?<\/picture>/g) ?? [];
      const tour = pictures.find((picture) => picture.includes("assets/demo.gif"));
      // GitHub rewrites the entire query on sources that specify a color scheme.
      const queries = Array.from(tour?.matchAll(/<source\b[^>]*\bmedia="([^"]+)"/g) ?? [], (m) => m[1]);
      expect(queries, path).toEqual(["(prefers-reduced-motion: reduce)", "(prefers-color-scheme: light)"]);
    }
  });

  it("keeps translated setup guides on authenticated health and the shared tool inventory", () => {
    const locales = readdirSync(join(ROOT, "READMEs")).filter((name) => /^README\..+\.md$/.test(name));
    expect(locales.length).toBeGreaterThan(0);
    for (const locale of locales) {
      const text = readText(`READMEs/${locale}`);
      expect(text, locale).toContain("<!-- mcp-visibility -->");
      expect(text, locale).toContain("../plugin/skills/agentmemory-workspaces/SKILL.md");
      expect(text, locale).toContain("curl -fsS http://localhost:3111/agentmemory/livez");
      const healthCalls = text.replace(/\\\r?\n/g, "").split(/\r?\n/)
        .filter((line) => /\bcurl\b.*\/agentmemory\/health\b/.test(line));
      expect(healthCalls.length, locale).toBeGreaterThan(0);
      for (const call of healthCalls) {
        expect(call, locale).toMatch(/(?:-H|--header)\s+"Authorization: Bearer \$\{AGENTMEMORY_SECRET\b/);
      }
    }
  });

  it("documented REST endpoint counts match registered API paths", () => {
    const readme = readText("README.md");
    const agents = readText("AGENTS.md");
    const index = readText("src/index.ts");

    expect(restEndpointCount).toBeGreaterThan(0);
    if (readme.includes("endpoints on port")) expect(readme).toContain(`${restEndpointCount} endpoints on port`);
    expect(agents).toContain(`${restEndpointCount} REST endpoints`);
    expect(index).toContain(`REST API: ${restEndpointCount} endpoints`);
  });

  it("all tool names are unique", () => {
    const tools = getAllTools();
    const names = new Set(tools.map((t) => t.name));
    expect(names.size).toBe(tools.length);
  });

  it("all tools have name, description, and inputSchema", () => {
    for (const tool of getAllTools()) {
      expect(tool.name).toBeTruthy();
      expect(tool.description).toBeTruthy();
      expect(tool.inputSchema).toBeDefined();
      expect(tool.inputSchema.type).toBe("object");
    }
  });

  it("keeps the repository self-host Docker Compose file out of the npm package", () => {
    const compose = readText("docker-compose.yml");
    const pkg = JSON.parse(readText("package.json"));
    const files: string[] = pkg.files ?? [];
    expect(compose).toContain("- ${AGENTMEMORY_DATA_DIR:-iii-data}:/data");
    expect(files).not.toContain("docker-compose.yml");
    // Neither removed legacy config template is part of the published package.
    expect(files).not.toContain("iii-config.yaml");
    expect(files).not.toContain("iii-config.docker.yaml");
  });
});
