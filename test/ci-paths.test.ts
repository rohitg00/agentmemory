import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflows = ["ci", "release-gate", "retrieval-benchmarks", "website", "documentation", "memoryagentbench", "native-servers"];
const filters = workflows.map((name) => {
  const file = `.github/workflows/${name}.yml`;
  const { on } = parse(readFileSync(file, "utf8"));
  const paths: string[] = on.pull_request.paths;
  return { name, file, paths };
});

function selected(file: string): string[] {
  return filters.filter(({ paths }) => {
    let included = false;
    for (const pattern of paths) {
      const exclude = pattern.startsWith("!");
      if (posix.matchesGlob(file, exclude ? pattern.slice(1) : pattern)) included = !exclude;
    }
    return included;
  }).map(({ name }) => name);
}

// Node 20 predates path.matchesGlob. These fixtures use only *, ** and ordered exclusions.
describe.skipIf(!posix.matchesGlob)("pull request workflow paths", () => {
  it("checks edits to the workflows themselves", () => {
    for (const { file, name } of filters) {
      expect(selected(file)).toContain(name);
      expect(selected(file)).toContain("ci");
    }
  });

  it("keeps external inputs covered by the root suite", () => {
    for (const file of [
      "scripts/deploy/prune-onnx.mjs",
      "scripts/release-gate/openclaw.mjs",
      "benchmark/load-100k.ts",
      "benchmark/native/run.mjs",
      "benchmark/capture-costs-budgets.json",
      "examples/workers/go/go.mod",
      "examples/workers/python/record.py",
      "examples/workers/rust/Cargo.toml",
      "eval/data/beam-fixture/100k.json",
      "eval/runner/qa/enterpriseragbench/sample.py",
      "docs/benchmarks/receipts/2026-10-28/coding/manifest.json",
      "website/scripts/gen-meta.mjs",
      "website/lib/bench.ts",
      "website/lib/research-headings.ts",
    ]) expect(selected(file), file).toContain("ci");
  });

  it("runs offline MemoryAgentBench fixtures only for reader and scorer inputs", () => {
    for (const file of [
      "eval/runner/qa/memoryagentbench/classify.py",
      "eval/runner/qa/memoryagentbench/requirements.txt",
      "eval/runner/memoryagentbench-local.ts",
      "test/eval-memoryagentbench-official.py",
    ]) expect(selected(file), file).toContain("memoryagentbench");
    expect(selected("eval/runner/qa/beam.ts")).not.toContain("memoryagentbench");
  });

  it("checks shared inputs to the app bundle and the packed runtime", () => {
    for (const file of ["website/public/icon.svg", ".npmignore", "scripts/build-mcp-app.mjs", "native/vector/cuda.c", "examples/workers/python/embed_cuda.py"]) {
      expect(selected(file), file).toEqual(expect.arrayContaining(["ci", "release-gate"]));
    }
  });

  it("tests both servers when the implementations or their client contracts change", () => {
    for (const file of [
      "native/servers/rust/src/memory.rs", "native/servers/blood/src/main.blood",
      "native/servers/compose.mjs", "src/hooks/post-tool-use.ts", "src/cli.ts",
      "src/providers/embedding/cuda.ts", "examples/workers/python/embed_cuda.py",
    ]) expect(selected(file), file).toContain("native-servers");
  });

  it("keeps independent edits out of unrelated jobs", () => {
    for (const file of ["INSTALL_FOR_AGENTS.md", "CONTRIBUTING.md", "assets/diagrams/pipeline.svg", "docs/setup.md", "README.md", "READMEs/README.de-DE.md", "AGENTS.md", "assets/tags/stat-tests.svg"]) {
      expect(selected(file), file).toEqual(["documentation"]);
    }
    expect(selected(".github/FUNDING.yml")).toEqual([]);
    expect(selected("website/app/page.tsx")).toEqual(["website"]);
    expect(selected("test/recall.test.ts")).toEqual(["ci"]);
    expect(selected("scripts/release-gate/windows-smoke.mjs")).toEqual(["release-gate", "documentation"]);
    expect(selected("website/public/openapi.json")).toEqual(["ci", "website", "native-servers"]);
  });

  it("checks documentation when commands, diagram artwork or benchmark inputs change", () => {
    for (const file of [
      "examples/python/quickstart.py", "examples/workers/python/embed.py",
      "assets/agents/claude-code.svg", "assets/agents/copilot.png", "website/public/orca.png",
      "website/public/benchmark-grades.json", "website/public/longmemeval-answers.json",
      "website/public/multi-hop-evidence.json",
    ]) {
      expect(selected(file), file).toContain("documentation");
    }
    const workflow = parse(readFileSync(".github/workflows/documentation.yml", "utf8"));
    const steps: { run?: string }[] = workflow.jobs.consistency.steps;
    const suites = steps.flatMap(({ run }) => run?.split(/\s+/) ?? []);
    expect(suites).toEqual(expect.arrayContaining([
      "test/consistency.test.ts", "test/printed-commands.test.ts", "test/tool-count-consistency.test.ts",
    ]));
  });

  it("covers packaged skills, live fixtures and search changes", () => {
    expect(selected("plugin/skills/recall/SKILL.md")).toEqual(["ci", "release-gate", "documentation"]);
    expect(selected("test/codex-live-daemon.test.ts")).toEqual(["ci", "release-gate"]);
    expect(selected("src/mcp/plugin-bridge.ts")).toEqual(["ci", "release-gate", "native-servers"]);
    expect(selected("src/functions/search.ts")).toEqual(["ci", "release-gate", "retrieval-benchmarks"]);
    expect(selected("package.json")).toEqual(["ci", "release-gate", "retrieval-benchmarks", "website", "native-servers"]);
  });

  it("checks all LongMemEval-S questions on PRs and publishes the measurement files", () => {
    const workflow = parse(readFileSync(".github/workflows/retrieval-benchmarks.yml", "utf8"));
    const steps: { run?: string; if?: string; with?: { path?: string } }[] = workflow.jobs.compare.steps;
    const comparison = steps.find(step => step.if === "github.event_name == 'pull_request'" && step.run?.includes("benchmark-ci.ts"));
    expect(comparison?.run).toContain('--base "$BASE_SHA"');
    expect(comparison?.run).toMatch(/--full\b/);
    const files = steps.flatMap(step => step.with?.path?.trim().split("\n") ?? []);
    for (const file of ["benchmarks.svg", "performance.svg", "performance.json", "retrieval-report.json"]) {
      expect(files).toContain("eval/reports/ci/" + file);
    }
  });

  it("covers local imports as the retrieval benchmark evolves", async () => {
    const { preProcessFile } = await import("typescript");
    // The timing worker runs in its own Node process outside the import graph.
    const files = new Set(["scripts/benchmark-ci.ts", "scripts/benchmark-performance-worker.ts"]);
    for (const file of files) {
      const { importedFiles } = preProcessFile(readFileSync(file, "utf8"));
      for (const { fileName } of importedFiles) {
        if (!fileName.startsWith(".")) continue;
        const source = posix.join(posix.dirname(file), fileName);
        const resolved = existsSync(source) ? source : source.replace(/\.js$/, ".ts");
        if (existsSync(resolved)) files.add(resolved);
      }
    }
    const missed = [...files].filter((file) => !selected(file).includes("retrieval-benchmarks"));
    expect(missed).toEqual([]);
  });
});

describe("release gate machines", () => {
  const { jobs } = parse(readFileSync(".github/workflows/release-gate.yml", "utf8"));

  // Reads `pull_request && '<list>' || '<list>'` the way GitHub evaluates it for an event.
  function matrix(job: string, key: string, event: string): string[] {
    const expression: string = jobs[job].strategy.matrix[key];
    const lists = expression.match(/^\$\{\{ fromJSON\(github\.event_name == 'pull_request' && '(\[[^']+\])' \|\| '(\[[^']+\])'\) \}\}$/);
    expect(lists, expression).not.toBeNull();
    return JSON.parse(lists![event === "pull_request" ? 1 : 2]);
  }

  it("tests one machine per operating system on pull requests and both architectures before a release", () => {
    expect(matrix("packed-artifact", "os", "pull_request")).toEqual(["ubuntu-latest", "macos-latest"]);
    expect(matrix("windows-smoke", "os", "pull_request")).toEqual(["windows-latest"]);
    for (const event of ["push", "workflow_dispatch"]) {
      expect(matrix("packed-artifact", "os", event)).toEqual(["ubuntu-latest", "ubuntu-24.04-arm", "macos-latest", "macos-15-intel"]);
      expect(matrix("windows-smoke", "os", event)).toEqual(["windows-latest", "windows-11-arm"]);
    }
  });

  it("runs each gate in one of two pull request jobs and all of them in one job before a release", () => {
    const parts = [...matrix("packed-artifact", "part", "pull_request"), ...matrix("packed-artifact", "part", "push")];
    expect(parts).toEqual(["runtime", "recovery", "all"]);
    expect(matrix("packed-artifact", "part", "workflow_dispatch")).toEqual(["all"]);
    const steps: { run?: string; if?: string }[] = jobs["packed-artifact"].steps;
    const placement = steps.flatMap(({ run = "", if: condition = "" }) => {
      const gate = run.includes("--only install") ? "engine only" : run.match(/release:gate|vitest run|test:[\w-]+:packaged/)?.[0];
      if (!gate) return [];
      // Only `&&` of these clauses is understood. Anything else, such as `||`, fails here.
      const clauses = condition ? condition.split(" && ").filter((clause) => clause !== "runner.os == 'Linux'") : [];
      const rules = clauses.map((clause) => clause.match(/^matrix\.part (==|!=) '(\w+)'$/));
      expect(rules, condition).not.toContain(null);
      return [[gate, parts.filter((part) => rules.every((rule) => (rule![1] === "==") === (part === rule![2])))]];
    });
    expect(placement).toEqual([
      ["release:gate", ["runtime", "all"]],
      ["engine only", ["recovery"]],
      ["vitest run", ["runtime", "all"]],
      ["test:startup:packaged", ["runtime", "all"]],
      ["test:vector-recovery:packaged", ["recovery", "all"]],
      ["test:summary-recovery:packaged", ["recovery", "all"]],
      ["test:cli-diagnostics:packaged", ["runtime", "all"]],
      ["test:graph-index:packaged", ["runtime", "all"]],
    ]);
  });

  it("uploads gate evidence without the dependencies installed beside it", () => {
    const steps: { uses?: string; with?: { path?: string } }[] = jobs["packed-artifact"].steps;
    const upload = steps.find(({ uses }) => uses?.startsWith("actions/upload-artifact@"));
    const paths = upload?.with?.path?.trim().split("\n") ?? [];
    const gates = ["release-gate", "startup-gate", "vector-recovery-gate", "summary-recovery-gate", "cli-diagnostics-gate", "graph-index-gate"];
    expect(paths.filter((path) => !path.startsWith("!"))).toEqual(gates.map((gate) => "${{ runner.temp }}/" + gate));
    expect(paths.filter((path) => path.startsWith("!"))).toEqual([
      "!${{ runner.temp }}/vector-recovery-gate/run-*/prefix/**",
      "!${{ runner.temp }}/graph-index-gate/run-*/prefix/**",
      "!${{ runner.temp }}/graph-index-gate/run-*/npm-cache/**",
    ]);
  });
});
