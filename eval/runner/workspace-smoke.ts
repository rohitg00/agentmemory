import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { workspaceMode } from "./adapters/workspace.js";
import { repositoryRoot } from "./fingerprint.js";
import { prepareMabEngine } from "./qa/memoryagentbench/engine.js";

const { values } = parseArgs({ options: {
  adapter: { type: "string", default: "workspace-session" },
  out: { type: "string" },
} });
const adapter = workspaceMode(values.adapter);
if (!adapter) throw new Error("Choose a workspace adapter");
const engine = prepareMabEngine();
const out = resolve(values.out ?? "eval/reports/workspace-" + new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(dirname(out), { recursive: true });
mkdirSync(out);
const keep = ["PATH", "HOME", "USER", "TMPDIR", "LANG", "LONGMEMEVAL_PATH", "LOCOMO_PATH"];
const env = { ...Object.fromEntries(keep.map(key => [key, process.env[key]])), AGENTMEMORY_EVAL_III: engine };
const commands = [
  ["qa:smoke", "qa"],
  ["beam", "beam", "--smoke"],
  ["memoryagentbench:smoke", "memoryagentbench"],
  ["personamem:smoke", "personamem"],
  ["dolphinbench:smoke", "dolphinbench"],
  ["atmbench:smoke", "atmbench"],
  ["enterpriseragbench:smoke", "enterpriseragbench"],
];
const checks: Record<string, boolean> = {};
for (const [script, name, ...args] of commands) {
  const child = spawnSync("npm", ["run", "eval:" + script, "--", ...args, "--adapter", adapter, "--out", join(out, name)],
    { cwd: repositoryRoot, env, stdio: "inherit" });
  if (child.error) throw child.error;
  if (child.signal) throw new Error(script + " interrupted by " + child.signal);
  checks[name] = child.status === 0;
  writeFileSync(join(out, "checks.json"), JSON.stringify({ adapter, smoke: true, checks }, null, 2) + "\n");
}
if (Object.values(checks).some(ok => !ok)) process.exitCode = 1;
