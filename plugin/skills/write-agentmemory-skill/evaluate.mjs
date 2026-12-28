import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual, parseArgs } from "node:util";

const usage = "node evaluate.mjs <plan|score> --baseline OLD.md --candidate NEW.md --cases FILE.json [--split dev|holdout] (--out PLAN.jsonl | --traces RESULTS.jsonl)";
const digest = text => createHash("sha256").update(text).digest("hex");
const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const label = v => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(v);
function check(ok, message) {
  if (!ok) throw new Error(message);
}

function read(file, limit) {
  check(typeof file === "string" && file.length > 0, usage);
  const stat = statSync(file);
  check(stat.isFile() && stat.size > 0 && stat.size <= limit, "Input is empty, too large or not a regular file");
  return readFileSync(file, "utf8");
}

function validCalls(calls) {
  return Array.isArray(calls) && calls.length <= 100 && calls.every(call =>
    object(call) && label(call.name) && Object.keys(call).every(k => k === "name" || k === "arguments") &&
    (call.arguments === undefined || object(call.arguments)));
}

function casesFor(text, split) {
  const rows = JSON.parse(text);
  check(Array.isArray(rows) && rows.length <= 1000, "Expected up to 1,000 cases");
  const ids = new Set();
  const prompts = new Set();
  for (const row of rows) {
    check(object(row) && label(row.id) && ["dev", "holdout"].includes(row.split) &&
      typeof row.prompt === "string" && row.prompt.trim() && validCalls(row.calls) &&
      Object.keys(row).every(k => ["id", "split", "prompt", "calls"].includes(k)), "Invalid case");
    const prompt = row.prompt.trim().toLowerCase().replace(/\s+/g, " ");
    check(!ids.has(row.id) && !prompts.has(prompt), "Repeated case ID or prompt across the suite");
    prompts.add(prompt);
    ids.add(row.id);
  }
  const selected = rows.filter(row => row.split === split);
  check(selected.length, "No cases for this split");
  return selected;
}

function mismatch(expected, actual) {
  if (expected.length !== actual.length) return "call-count";
  for (const [i, call] of expected.entries()) {
    if (call.name !== actual[i].name) return "tool-or-order";
    for (const [key, value] of Object.entries(call.arguments ?? {})) {
      const args = actual[i].arguments ?? {};
      if (!Object.hasOwn(args, key) || !isDeepStrictEqual(value, args[key])) return "arguments";
    }
  }
  return null;
}

function score(trials, traces) {
  const pending = new Map(trials.map(t => [t.trial, t]));
  const results = new Map();
  let runner;
  for (const line of traces.trim().split("\n")) {
    const row = JSON.parse(line);
    check(object(row) && pending.has(row.trial), "Unknown, repeated or stale trial");
    check(row.completed === true && label(row.runner) && validCalls(row.calls) &&
      Object.keys(row).every(k => ["trial", "runner", "completed", "calls"].includes(k)), "Invalid or incomplete trace");
    runner ??= row.runner;
    check(runner === row.runner, "All trials must use the same runner");
    const { task, arm } = pending.get(row.trial);
    pending.delete(row.trial);
    if (!results.has(task.id)) results.set(task.id, { id: task.id });
    results.get(task.id)[arm] = mismatch(task.calls, row.calls);
  }
  check(pending.size === 0, "Missing trials");
  const rows = [...results.values()].sort((a, b) => a.id.localeCompare(b.id));
  return {
    runner, cases: rows.length,
    baselinePassed: rows.filter(r => !r.baseline).length,
    candidatePassed: rows.filter(r => !r.candidate).length,
    gains: rows.filter(r => r.baseline && !r.candidate).map(r => r.id),
    regressions: rows.filter(r => !r.baseline && r.candidate),
    misses: rows.filter(r => r.baseline && r.candidate),
  };
}

function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "--help") return console.log(usage);
  check(mode === "plan" || mode === "score", usage);
  const fields = ["baseline", "candidate", "cases", "split", mode === "plan" ? "out" : "traces"];
  const { values } = parseArgs({ args, options: Object.fromEntries(fields.map(k => [k, { type: "string" }])) });
  const split = values.split ?? "dev";
  const cases = read(values.cases, 1024 * 1024);
  const tasks = casesFor(cases, split);
  const baseline = read(values.baseline, 64 * 1024);
  const candidate = read(values.candidate, 64 * 1024);
  check(baseline.trim() && candidate.trim() && baseline !== candidate, "Provide two different, nonempty skill revisions");
  const hashes = { cases: digest(cases), baseline: digest(baseline), candidate: digest(candidate) };
  const trials = tasks.flatMap(task => ["baseline", "candidate"].map(arm => ({
    trial: digest(JSON.stringify([hashes, task.id, arm])), arm, task,
  })));
  if (mode === "plan") {
    check(values.out, usage);
    // Keep the rubric, case labels and revision labels out of agent inputs.
    const lines = trials.sort((a, b) => a.trial.localeCompare(b.trial)).map(({ trial, task, arm }) =>
      JSON.stringify({ trial, prompt: task.prompt, skill: arm === "baseline" ? baseline : candidate }));
    writeFileSync(values.out, lines.join("\n") + "\n", { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify({ split, trials: trials.length, hashes }));
  } else {
    const result = score(trials, read(values.traces, 16 * 1024 * 1024));
    console.log(JSON.stringify({ split, hashes, ...result }, null, 2));
    if (result.regressions.length) process.exitCode = 1;
  }
}

try {
  main();
} catch (error) {
  // Parser and filesystem errors can include prompt text or private paths.
  const safe = error instanceof Error && error.constructor === Error && !error.code;
  console.error(safe ? error.message : "Could not read or parse the skill evaluation. " + usage);
  process.exitCode = 2;
}
