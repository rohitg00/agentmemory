import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual as equal, parseArgs } from "node:util";
import { beam, judgeBeam, summarizeBeam, type BeamJudgeReceipt } from "./qa/beam.js";
import { beamBrief, type BeamBrief } from "./qa/beam-calendar.js";
import { beamHybrid, beamHybridConfig } from "./qa/beam-hybrid.js";
import { compactBeam } from "./qa/beam-compact.js";
import { BEAM_INPUT, BEAM_TIERS, loadBeam, type BeamTier } from "./qa/beam-data.js";
import type { BuiltPrompt } from "./qa/benchmarks.js";
import type { ModelCall, QaItem, QaReceipt } from "./qa/pipeline.js";
import type { Session } from "./types.js";

type Data = Awaited<ReturnType<typeof loadBeam>>;
interface Manifest {
  schemaVersion: number; metricVersion: string; benchmark: string; mock: boolean;
  config: { tier: BeamTier; beamInput?: string; prepareOnly?: boolean; contextTokens?: number; beamHybrid?: typeof beamHybridConfig };
  selection: { full: boolean; questions: number; selectedQuestionIds: string[] };
  reader: { model: string | null; mode?: string }; judge: { model: string } | null;
  adapter: { name: string; k: number }; dataset: Data["dataset"];
}

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const csvSha256 = "73d53527d4f73235566ff908ba17df782189d9de3ee5e8efcb468c0ef52efebf";
export function exclusions(path: string, tier: BeamTier) {
  const csv = readFileSync(path);
  assert(digest(csv) === csvSha256, "Unexpected BEAM exclusions CSV digest");
  const script = "import csv,io,json,sys\nrows=csv.DictReader(io.StringIO(sys.stdin.buffer.read().decode(),newline=''))\n" +
    "print(json.dumps([[r['conv_id'],r['ability'],r['question']] for r in rows if r['tier']==sys.argv[1]]))";
  const keys: string[][] = JSON.parse(execFileSync("python3", ["-I", "-c", script, tier], { input: csv, encoding: "utf8" }));
  const excluded = new Set(keys.map(key => JSON.stringify(key)));
  assert(excluded.size === keys.length && keys.length === { "100K": 9, "500K": 20, "1M": 22, "10M": 7 }[tier], "Invalid exclusion count");
  return excluded;
}

function checkCall(call: ModelCall | undefined, prompt: BuiltPrompt, model: string | null) {
  const input = prompt.system === undefined ? prompt.text : JSON.stringify([prompt.system, prompt.text]);
  assert(model && call?.model === model && !call.truncated && call.output.trim() &&
    ![model, call.responseModel, call.requestId].some(s => /^mock\b/i.test(s ?? "")) &&
    call.promptId === prompt.id && call.promptSha256 === digest(input), "Invalid or missing BEAM call");
  return call;
}

function checkPacking(row: QaReceipt, prompt: BuiltPrompt) {
  for (const mode of ["compact", "sessionOrder"] as const) {
    const packed = row.packing?.[mode], expected = prompt.packing?.[mode];
    assert(packed?.tokens === expected?.tokens && packed?.excerpts === expected?.excerpts &&
      equal(packed?.turns, expected?.turns) && equal(packed?.wholeTurns, expected?.wholeTurns), "BEAM prompt packing mismatch");
  }
}

async function replay(item: QaItem, row: QaReceipt, manifest: Manifest, prompt: BuiltPrompt) {
  assert(row.groupKey === item.groupKey && row.question === item.question && row.goldAnswer === item.answer &&
    row.answerability === item.answerability && equal(row.rubric, item.rubric) && row.rubricJudge && row.judge === null && manifest.judge,
    "BEAM question, group or rubric mismatch");
  const answer = checkCall(row.reader ?? undefined, prompt, manifest.reader.model).output.trim();
  const calls = [...row.rubricJudge.eventMatches, ...row.rubricJudge.nuggets];
  const audit: BeamJudgeReceipt = { nuggets: [], eventMatches: [] };
  const scores = await judgeBeam(item, answer, audit, async p => checkCall(calls.shift(), p, manifest.judge!.model));
  assert(!calls.length && equal(audit, row.rubricJudge) && equal(scores, row.scores) && row.correct === (scores.beam === 1),
    "Inconsistent BEAM judge receipts or scores");
}

export async function auditRows(m: Manifest, data: Data, rows: QaReceipt[], excluded: Set<string>) {
  const { items, dataset } = data;
  const { tier, contextTokens, prepareOnly = false } = m.config;
  assert(m.schemaVersion === 1 && m.metricVersion === "beam-qa-v1" && m.benchmark === "beam" && m.mock === false &&
    m.selection.full === true && m.selection.questions === items.length && equal(m.selection.selectedQuestionIds, items.map(i => i.id)),
    "Expected a full, non-mock BEAM run");
  assert(dataset.pinned && dataset.name === "BEAM " + tier &&
    equal(dataset, { ...m.dataset, files: m.dataset.files.map(f => ({ ...f, downloaded: false })) }), "BEAM dataset mismatch");
  assert(typeof prepareOnly === "boolean" && (!prepareOnly || (contextTokens && m.reader.model === null && m.judge === null)),
    "Invalid preparation manifest");
  const byId = new Map(rows.map(r => [r.questionId, r]));
  assert(rows.length === items.length && byId.size === rows.length, "Duplicate or missing BEAM receipts");
  const dated = m.reader.mode === "beam-hybrid-dated-v1";
  assert(m.config.beamInput === BEAM_INPUT || (!dated && m.config.beamInput === undefined), "Invalid BEAM input version");
  const hybrid = dated || m.reader.mode === "beam-hybrid-v1";
  assert(hybrid === (m.adapter.name === beamHybrid().name) &&
    equal(m.config.beamHybrid, hybrid ? beamHybridConfig : undefined), "Inconsistent BEAM hybrid configuration");
  const mode = m.reader.mode === "beam-hybrid-dated-v1" || m.reader.mode === "beam-hybrid-v1" ||
    m.reader.mode === "beam-compact-v1" ? m.reader.mode : undefined;
  const profiles = hybrid ? new Map<string, BeamBrief>() : undefined;
  const benchmark = contextTokens === undefined ? beam : compactBeam(contextTokens, mode, profiles);
  assert(m.reader.mode === benchmark.readerMode && Number.isSafeInteger(m.adapter.k) && m.adapter.k > 0, "Invalid BEAM reader or k");
  const unmatched = new Set(excluded);
  const excludedIds: string[] = [];
  const coverage: QaReceipt[] = [];
  let group: string | undefined;
  let sources = new Map<string, Session>();
  for (const item of items) {
    const row = byId.get(item.id);
    assert(row?.status === "ok" && !row.error && row.questionType === item.type, "Missing or failed BEAM question");
    const { sessions, adapter, k } = row.retrieval;
    const ids = new Set(sessions.map(s => s.sessionId));
    const prefix = item.groupKey + "/chunk-";
    assert(adapter === m.adapter.name && k === m.adapter.k && ids.size === sessions.length && sessions.length <= k &&
      sessions.every((s, i) => s.rank === i + 1 && s.sessionId.startsWith(prefix) && /^[1-9]\d*$/.test(s.sessionId.slice(prefix.length)) &&
        Number.isFinite(s.score) && /^[a-f0-9]{64}$/.test(s.contentSha256)), "Invalid BEAM retrieval group");
    const key = JSON.stringify([item.groupKey, item.type, item.question]);
    const omit = excluded.has(key);
    if (omit) {
      assert(unmatched.delete(key), "Ambiguous BEAM exclusion");
      excludedIds.push(item.id);
    }
    if (prepareOnly) {
      assert(Object.keys(row).every(key => ["questionId", "questionType", "status", "retrieval", "packing"].includes(key)) &&
        [row.packing?.compact, row.packing?.sessionOrder].every(p => p && Number.isInteger(p.tokens) &&
          p.tokens > 0 && p.tokens <= contextTokens! && p.wholeTurns.every(t => p.turns.includes(t)) &&
          p.turns.every(t => /:\d+$/.test(t) && ids.has(t.slice(0, t.lastIndexOf(":"))))),
        "Invalid preparation receipt");
    }
    if (group !== item.groupKey) {
      group = item.groupKey;
      const history = await data.loadHaystack(group);
      sources = new Map(history.map(s => [s.id, s]));
      profiles?.set(group, beamBrief(history, contextTokens!, dated));
    }
    const contexts = sessions.map(({ sessionId, timestamp, contentSha256 }) => {
      const source = sources.get(sessionId);
      assert(source && digest(source.content) === contentSha256, "BEAM transcript mismatch");
      if (dated) assert(timestamp === (source.timestamp ?? null), "BEAM date mismatch");
      return { ...source, sessionId };
    });
    const prompt = benchmark.reader(item, contexts);
    checkPacking(row, prompt);
    if (prepareOnly) continue;
    await replay(item, row, m, prompt);
    if (!omit) coverage.push({ ...row, scores: { ...row.scores, beam: row.scores.nuggetMean } });
  }
  assert(!unmatched.size, "Unmatched BEAM exclusion");
  return {
    tier, prepareOnly, comparable: false, questions: rows.length, excluded: excludedIds.length, excludedIds,
    retained: rows.length - excludedIds.length,
    officialAllQuestions: prepareOnly ? null : summarizeBeam(rows),
    auditedRubricCoverage: prepareOnly ? null : summarizeBeam(coverage),
    aggregation: "Mean within each conversation and ability, then across conversations per ability, then across abilities.",
    note: "The audit excludes matched questions and replaces event-ordering tau with rubric coverage. Supermemory aggregation is unverified.",
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values } = parseArgs({ options: { run: { type: "string" }, data: { type: "string" }, exclusions: { type: "string" } } });
  assert(values.run && values.data && values.exclusions, "Supply --run <directory> --data <directory> --exclusions <csv>");
  const m: Manifest = JSON.parse(readFileSync(join(values.run, "manifest.json"), "utf8"));
  const { tier } = m.config;
  assert(Object.hasOwn(BEAM_TIERS, tier), "Unknown BEAM tier");
  const removed = exclusions(values.exclusions, tier);
  const data = await loadBeam(tier, { data: values.data, download: false, smoke: false,
    dated: m.reader.mode === "beam-hybrid-dated-v1", legacyAnnotations: m.config.beamInput === undefined });
  const rows = readFileSync(join(values.run, "receipts.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  console.log(JSON.stringify({ csvSha256, ...await auditRows(m, data, rows, removed) }, null, 2));
}
