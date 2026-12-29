import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileDigest, fingerprint } from "./fingerprint.js";
import { preparePersonaMem, isSplit } from "./qa/personamem/data.js";
import { prepareChoices, replayChoices } from "./qa/personamem/replay.js";
import { UPSTREAM } from "./qa/personamem/scorer.js";

const { values } = parseArgs({ options: {
  split: { type: "string", default: "32k" }, offline: { type: "boolean" }, out: { type: "string" },
  "prepare-only": { type: "boolean" }, score: { type: "string" },
} });
if (values.score === "" || (values["prepare-only"] && values.score)) {
  throw new Error("Choose --prepare-only or --score FILE");
}
const split = values.split;
if (!isSplit(split)) throw new Error("--split must be 32k, 128k or 1M");
const out = resolve(values.out ?? "eval/reports/personamem-local-" + split + "-" + Date.now());
const run = fingerprint(false);
const { items, dataset } = await preparePersonaMem(split, !!values.offline);
if (!dataset.pinned || items.length !== { "32k": 589, "128k": 2727, "1M": 2674 }[split] ||
    new Set(items.map(q => q.id)).size !== items.length) throw new Error("Incomplete PersonaMem cohort");

const compact = !!(values["prepare-only"] || values.score);
const common = {
  split, comparable: false, questions: items.length, scorer: UPSTREAM, dataset, run,
  reader: compact ? "persona-compact-v2" : "persona-evidence-v1",
};
function write(name: string, rows: unknown[]) {
  const path = join(out, name);
  writeFileSync(path, rows.map(row => JSON.stringify(row) + "\n").join(""), { flag: "wx", mode: 0o600 });
  return fileDigest(path);
}
function report(value: object) {
  writeFileSync(join(out, "summary.json"), JSON.stringify({ ...common, ...value }, null, 2) + "\n", { flag: "wx" });
}

if (values["prepare-only"]) {
  const requests = prepareChoices(items).filter(row => "prompt" in row);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  report({
    scope: "Reader requests only. Earlier user messages decide the remaining questions locally.",
    requests: requests.length, accuracy: null, promptsSha256: write("prompts.ndjson", requests),
  });
  console.log("PersonaMem", split, requests.length, "reader requests for", items.length, "questions");
} else {
  const calls = values.score
    ? readFileSync(values.score, "utf8").split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line))
    : [];
  const { rows, metrics } = replayChoices(items, calls, compact);
  const { reader, ...scores } = metrics;
  const abstentions = rows.filter(row => !row.output).length;
  mkdirSync(out, { recursive: true, mode: 0o700 });
  report({
    scope: compact ? "Local decisions and model replies from user statements before the cutoff. Truncations earn zero."
      : "Local option selection from user messages before the cutoff. Ties and abstentions count as misses.",
    ...scores, abstentions, model: reader, metric: "answer accuracy",
    receiptsSha256: write("receipts.ndjson", rows),
  });
  console.log("PersonaMem", split, metrics.correct, "of", rows.length, "with", abstentions, "abstentions");
}
