import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) throw new Error("Pass the scored LoCoMo JSON used by compare-runs.mjs");
const data = JSON.parse(readFileSync(file, "utf8"));
const runs = JSON.parse(readFileSync(new URL("../public/comparison-runs.json", import.meta.url), "utf8"));
const { locomo } = runs.datasets;
assert.equal(createHash("sha256").update(JSON.stringify(data)).digest("hex"), locomo.scoresSha256);

const systems = { hybrid: "AgentMemory", mem: "Mem0", langgraph: "LangGraph", sm: "Supermemory", h: "Hindsight" };
const patterns = new Map();
for (const question of Object.values(data)) {
  for (const [cutoff, limit] of [["long", "1200"], ["short", "400"], ["five", "5"]]) {
    const covered = [];
    for (const [key, name] of Object.entries(systems)) {
      const hit = question[key].raw[limit];
      assert.ok(hit === 0 || hit === 1);
      if (hit) covered.push(name);
    }
    const key = covered.join(",");
    if (!patterns.has(key)) patterns.set(key, { covered, long: 0, short: 0, five: 0 });
    patterns.get(key)[cutoff]++;
  }
}

const report = {
  date: runs.date,
  revision: runs.revision,
  scoresSha256: locomo.scoresSha256,
  questions: locomo.views[0].n,
  description: "For each cutoff, the count is the number of LoCoMo questions where exactly the listed systems retrieved all annotated turns. An empty list means no system did. Original order, AgentMemory hybrid, local configurations only.",
  cutoffs: runs.cutoffs,
  systems: Object.values(systems),
  patterns: [...patterns.values()].sort((a, b) => b.long - a.long),
};
console.log(JSON.stringify(report, null, 2));
