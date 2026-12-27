import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { expect, it } from "vitest";
import { publishedCompatibilityErrors } from "../scripts/plugins/verify-published.mjs";

function npm(args: string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const options = { cwd, env, encoding: "utf8" as const, timeout: 20_000 };
  if (process.platform !== "win32") return execFileSync("npm", args, options);
  const running = process.env.npm_execpath ?? "";
  const cli = basename(running) === "npm-cli.js" && existsSync(running)
    ? running
    : join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(cli)) return execFileSync(process.execPath, [cli, ...args], options);
  const quoted = args.map((arg) => `"${arg.replace(/"/g, '\\"')}"`);
  return execFileSync("npm", quoted, { ...options, shell: true });
}

const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

it("pins the local MCP shim to the release it launches", () => {
  const runtime = json("package.json");
  const shim = json("packages/mcp/package.json");
  expect(runtime.name).toBe("@agentmemory/agentmemory");
  expect(shim.name).toBe("@agentmemory/mcp");
  expect(runtime.repository.url).toMatch(/^https:\/\/github\.com\/rohitg00\/agentmemory(?:\.git)?$/);
  expect(publishedCompatibilityErrors(runtime, runtime, shim)).toEqual([]);
});

it("ships the declared entry points and runtime assets in the npm packages", () => {
  const packed: { name: string; files: { path: string }[] }[] = JSON.parse(
    npm(["pack", "--dry-run", "--json", "--ignore-scripts", ".", "./packages/mcp"], process.cwd(), process.env),
  );
  for (const root of [".", "packages/mcp"]) {
    const pkg = json(join(root, "package.json"));
    const files = new Set(packed.find(p => p.name === pkg.name)?.files.map(file => file.path));
    const development = [...files].filter(path => /^(?:src|test|benchmark|eval|website|\.github)\//.test(path));
    expect(development, `${pkg.name} ships development files`).toEqual([]);
    function ships(path: string) {
      expect(files.has(path.replace(/^\.\//, "")), `${pkg.name} is missing ${path}`).toBe(true);
    }
    function entry(target: unknown) {
      if (typeof target === "string") ships(target);
      else if (target) Object.values(target).forEach(entry);
    }
    for (const path of Object.values<string>(pkg.bin)) {
      ships(path);
      expect(readFileSync(join(root, path), "utf8")).toMatch(/^#!\/usr\/bin\/env node\r?\n/);
    }
    if (root === ".") {
      ships(pkg.main);
      ships(pkg.types);
      entry(pkg.exports);
      for (const file of ["dist/memory-explorer.html", "dist/viewer/index.html", "dist/viewer/favicon.svg", ".env.example"]) ships(file);
      for (const [name, paths] of Object.entries<string[]>(json("src/mcp/skill-files.json"))) {
        for (const path of paths) {
          ships(`dist/skills/${name}/${path}`);
          ships(`plugin/skills/${name}/${path}`);
        }
      }
    }
  }
}, 30_000);

it("resolves the local programs launched by npm scripts after a clean build", () => {
  const { scripts, bin } = json("package.json");
  expect(scripts.start).toBe(`node ${bin.agentmemory}`);
  for (const [name, command] of Object.entries<string>(scripts)) {
    for (const step of command.split("&&")) {
      const match = /^(?:node(?: --import tsx)?|tsx)\s+([\w./-]+\.[cm]?[jt]s)(?:\s|$)/.exec(step.trim());
      if (match) expect(existsSync(match[1]), `npm run ${name} references missing ${match[1]}`).toBe(true);
    }
  }
});

it("starts npm publication only by hand", () => {
  const workflow = parse(readFileSync(resolve(".github/workflows/publish.yml"), "utf8"));
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
});

it("publication dependency installs cannot execute root or dependency lifecycle scripts", () => {
  const workflow = parse(readFileSync(resolve(".github/workflows/publish.yml"), "utf8"));
  const commands = workflow.jobs.publish.steps
    .map((step: { run?: string }) => step.run)
    .filter((command?: string) => command?.startsWith("npm install --package-lock-only") || command?.startsWith("npm ci "));
  expect(commands).toHaveLength(2);
  const root = mkdtempSync(join(tmpdir(), "release-install-policy-"));
  const dependency = join(root, "dependency");
  mkdirSync(dependency);
  const marker = join(root, "lifecycle-ran");
  const script = 'require("node:fs").writeFileSync(process.env.RELEASE_LIFECYCLE_MARKER, "executed")';
  const env = { PATH: process.env.PATH, HOME: root, npm_config_cache: join(root, "cache"), npm_config_offline: "true", RELEASE_LIFECYCLE_MARKER: marker };
  try {
    writeFileSync(join(dependency, "package.json"), JSON.stringify({ name: "release-install-fixture", version: "1.0.0", scripts: { postinstall: "node install.cjs" } }));
    writeFileSync(join(dependency, "install.cjs"), script);
    const packed = JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", root], dependency, env));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "release-policy-root", private: true, dependencies: { "release-install-fixture": `file:./${packed[0].filename}` }, scripts: { postinstall: "node install.cjs" } }));
    writeFileSync(join(root, "install.cjs"), script);
    for (const command of commands) {
      npm(command.split(" ").slice(1), root, env);
      expect(existsSync(marker), `${command} executed a lifecycle script`).toBe(false);
    }
    expect(existsSync(join(root, "node_modules/release-install-fixture/install.cjs"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
