import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { z } from "zod";

const id = z.string().trim().min(1);
const unique = z.array(id).refine(ids => new Set(ids).size === ids.length);
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const manifest = z.object({
  schemaVersion: z.literal(1), metricVersion: z.literal("distinct-session-retrieval-v2"),
  benchmark: id, inputTransform: id, retrievalUnit: id, k: z.number().int().min(1).max(100),
  datasetSha256: sha, datasetFiles: z.array(z.object({ sha256: sha })).min(1),
  selectedQuestionIds: unique, adapters: unique, planned: z.number().int().positive(),
});
const key = z.object({ questionId: id, adapter: id });
const score = key.extend({
  status: z.literal("ok"), k: z.number(), questionType: id, answerability: z.enum(["answerable", "unanswerable"]),
  hit: z.boolean().nullable(), recallAllAtK: z.union([z.literal(0), z.literal(1)]).nullable(),
});
const evidence = key.extend({
  goldSessionIds: unique,
  returned: z.array(z.object({ sessionId: id, score: z.number() })),
});

function read<T>(dir: string, name: string, schema: z.ZodType<T>): T {
  const path = join(dir, name);
  try {
    const raw = existsSync(path) ? readFileSync(path) : gunzipSync(readFileSync(path + ".gz"), { maxOutputLength: 128 * 1024 * 1024 });
    const text = raw.toString("utf8").trim();
    return schema.parse(name.endsWith(".ndjson") ? text.split("\n").map(row => JSON.parse(row)) : JSON.parse(text));
  } catch {
    // Parser errors can include private excerpts from malformed receipts.
    throw new Error("Missing or invalid " + name);
  }
}

function loadRun(dir: string, adapter: string, at?: number) {
  const m = read(dir, "manifest.json", manifest);
  if (at !== undefined && (!Number.isInteger(at) || at < 1 || at > m.k)) {
    throw new Error("--at must be a positive integer no greater than the recorded k");
  }
  if (!m.adapters.includes(adapter)) throw new Error("Adapter not present in manifest");
  const hash = createHash("sha256").update(JSON.stringify(m.datasetFiles.map(f => f.sha256))).digest("hex");
  if (hash !== m.datasetSha256) throw new Error("Dataset fingerprint mismatch");
  const summary = read(dir, "summary.json", z.object({ planned: z.number(), completed: z.number(), failed: z.number() }));
  const selected = new Set(m.selectedQuestionIds);
  if (m.planned !== selected.size * m.adapters.length || summary.planned !== m.planned ||
      summary.completed !== m.planned || summary.failed !== 0) throw new Error("Incomplete or failed evaluation");

  function index<T extends z.infer<typeof key>>(name: string, schema: z.ZodType<T>) {
    const rows = read(dir, name, z.array(schema));
    const seen = new Set<string>();
    const cases = new Map<string, T>();
    for (const row of rows) {
      const pair = JSON.stringify([row.adapter, row.questionId]);
      if (seen.has(pair) || !selected.has(row.questionId) || !m.adapters.includes(row.adapter)) {
        throw new Error("Duplicate or unexpected row in " + name);
      }
      seen.add(pair);
      if (row.adapter === adapter) cases.set(row.questionId, row);
    }
    if (seen.size !== m.planned) throw new Error("Incomplete " + name);
    return cases;
  }

  const scores = index("scores.ndjson", score);
  const receipts = index("evidence.ndjson", evidence);
  const cases = new Map<string, { type: string; gold: string[]; found: string[]; hit: boolean | null; "recall-all": boolean | null }>();
  for (const [questionId, row] of scores) {
    const { goldSessionIds: gold, returned } = receipts.get(questionId)!;
    const ranked = [...new Set(returned.map(doc => doc.sessionId))].slice(0, m.k);
    function measure(k: number) {
      const top = new Set(ranked.slice(0, k));
      return {
        found: gold.filter(item => top.has(item)),
        hit: gold.length ? gold.some(item => top.has(item)) : null,
        "recall-all": gold.length ? gold.every(item => top.has(item)) : null,
      };
    }
    // Always verify the original score, even when reporting a smaller prefix.
    const { hit, "recall-all": all } = measure(m.k);
    if (row.k !== m.k || (row.answerability === "answerable") !== Boolean(gold.length) ||
        row.hit !== hit || row.recallAllAtK !== (all === null ? null : Number(all))) {
      throw new Error("Scores disagree with evidence or manifest");
    }
    cases.set(questionId, { type: row.questionType, gold: gold.sort(), ...measure(at ?? m.k) });
  }
  return { m, cases };
}

export type Metric = "recall-all" | "hit";
type Case = { id: string; type: string };
function counts() {
  return { scored: 0, unscorable: 0, baseline: 0, candidate: 0, both: 0, neither: 0, gains: 0, regressions: 0 };
}

export function compareRuns(baseline: string, baselineAdapter: string, candidate: string, candidateAdapter: string,
  metric: Metric = "recall-all", at?: number) {
  const a = loadRun(baseline, baselineAdapter, at);
  const b = loadRun(candidate, candidateAdapter, at);
  for (const field of ["benchmark", "datasetSha256", "inputTransform", "retrievalUnit", "k"] as const) {
    if (a.m[field] !== b.m[field]) throw new Error("Incompatible " + field);
  }
  if (!isDeepStrictEqual(new Set(a.cases.keys()), new Set(b.cases.keys()))) throw new Error("Different question selections");

  const totals = counts();
  const groups = new Map<string, ReturnType<typeof counts>>();
  const lostSources: Case[] = [];
  const gains: Case[] = [], regressions: Case[] = [], misses: Case[] = [];
  for (const id of [...a.cases.keys()].sort()) {
    const left = a.cases.get(id)!;
    const right = b.cases.get(id)!;
    const type = left.type;
    if (type !== right.type || !isDeepStrictEqual(left.gold, right.gold)) throw new Error("Question type or gold evidence changed");
    if (left.found.some(item => !right.found.includes(item))) lostSources.push({ id, type });
    const group = groups.get(type) ?? counts();
    groups.set(type, group);
    const before = left[metric], after = right[metric];
    if (before === null || after === null) {
      group.unscorable++;
      totals.unscorable++;
      continue;
    }
    const result = before ? (after ? "both" : "regressions") : (after ? "gains" : "neither");
    for (const stat of [totals, group]) {
      stat.scored++;
      stat.baseline += Number(before);
      stat.candidate += Number(after);
      stat[result]++;
    }
    if (result === "gains") gains.push({ id, type });
    if (result === "regressions") regressions.push({ id, type });
    if (result === "neither") misses.push({ id, type });
  }
  if (!totals.scored) throw new Error("No scorable pairs");
  const { benchmark, datasetSha256 } = a.m;
  const k = at ?? a.m.k;
  const overBudget = [...a.cases.values()].filter(row => row.gold.length > k).length;
  return { benchmark, datasetSha256, k, recordedK: a.m.k, metric, baselineAdapter, candidateAdapter,
    ...(metric === "recall-all" ? { maxPossible: totals.scored - overBudget } : {}),
    totals, byType: Object.fromEntries(groups), gains, regressions, misses, lostSources };
}
