import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileDigest, fingerprint } from "./fingerprint.js";
import { preparePersonaMem, isSplit } from "./qa/personamem/data.js";
import { preferenceReader } from "./qa/personamem/evidence.js";
import { extractAnswer, UPSTREAM } from "./qa/personamem/scorer.js";
import type { Turn } from "./types.js";

const { values } = parseArgs({ options: {
  split: { type: "string", default: "32k" }, offline: { type: "boolean" }, out: { type: "string" },
} });
const split = values.split;
if (!isSplit(split)) throw new Error("--split must be 32k, 128k or 1M");
const out = resolve(values.out ?? "eval/reports/personamem-local-" + split + "-" + Date.now());
const run = fingerprint(false);
const { items, dataset } = await preparePersonaMem(split, !!values.offline);
if (!dataset.pinned || items.length !== { "32k": 589, "128k": 2727, "1M": 2674 }[split] ||
    new Set(items.map(q => q.id)).size !== items.length) throw new Error("Incomplete PersonaMem cohort");
mkdirSync(out, { recursive: true });
const groups = new Map<string, typeof items>();
for (const item of items) {
  const group = groups.get(item.groupKey);
  if (group) group.push(item);
  else groups.set(item.groupKey, [item]);
}
const rows = [];
let first: Turn | undefined;
let cache = new WeakMap<Turn, Set<string>>();
for (const group of groups.values()) {
  const history = group[0].haystack;
  const start = history[0]?.turns?.[0];
  if (first !== start) {
    first = start;
    cache = new WeakMap();
  }
  const choose = preferenceReader(history, cache);
  for (const q of group) {
    if (!q.choices || q.haystack !== history) throw new Error("Invalid PersonaMem prefix");
    const output = choose(q.question, q.choices);
    const { correct } = extractAnswer(output ?? "", q.answer);
    rows.push({ id: q.id, type: q.type, output, correct });
  }
}
const path = join(out, "receipts.ndjson");
writeFileSync(path, rows.map(row => JSON.stringify(row) + "\n").join(""), { flag: "wx" });
const correct = rows.filter(row => row.correct).length;
const summary = {
  split, scope: "Local option selection from user messages before the cutoff. Ties and abstentions count as misses.",
  comparable: false, reader: "persona-evidence-v1", questions: rows.length, abstentions: rows.filter(r => !r.output).length,
  correct, accuracy: correct / rows.length, metric: "answer accuracy", scorer: UPSTREAM, dataset,
  receiptsSha256: fileDigest(path), run,
};
writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2) + "\n", { flag: "wx" });
console.log("PersonaMem", split, correct, "of", rows.length, "with", summary.abstentions, "abstentions");
