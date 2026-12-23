import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { workspaceModes } from "./adapters/workspace.js";
import { runQaCommand } from "./qa/command.js";

const { values } = parseArgs({ options: {
  adapter: { type: "string", default: "bm25" },
  out: { type: "string", default: "eval/reports/qa-smoke-" + new Date().toISOString().replace(/[:.]/g, "-") },
} });
const keyless = ["bm25", "grep", "agentmemory", ...workspaceModes];
if (!keyless.includes(values.adapter)) throw new Error("qa-smoke spends nothing, so --adapter must be one of " + keyless.join(", "));
const out = resolve(values.out);
const runs = [
  await runQaCommand("longmemeval-s", ["--mock", "--adapter", values.adapter, "--stratify", "1", "--out", join(out, "longmemeval-s")]),
  await runQaCommand("locomo", ["--mock", "--adapter", values.adapter, "--stratify", "2", "--include-adversarial", "--out", join(out, "locomo")]),
];
const failed = runs.flat().filter((r) => r.status !== "ok" || !r.reader || !r.judge);
console.log("smoke " + (failed.length ? "failed" : "passed") + ": " + runs.flat().length + " questions, receipts in " + out);
if (failed.length) process.exitCode = 1;
