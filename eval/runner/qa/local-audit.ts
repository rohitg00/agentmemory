import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { z } from "zod";
import { judgeScore } from "./atmbench/answers.js";
import type { Response } from "./atmbench/scorer.js";
import { beamNuggetPrompt, parseNugget, summarizeBeam } from "./beam.js";
import { beamConversationText } from "./beam-data.js";
import { locomo, longMemEval } from "./benchmarks.js";
import { countInput } from "./compact-text.js";
import type { QaItem } from "./pipeline.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const tokens = z.number().int().positive();
const text = z.string().refine(value => value.trim().length > 0);
const call = z.object({
  model: text, modelSha256: digest, promptSha256: digest, inputTokens: tokens, outputTokens: tokens,
  setupSha256: digest.optional(), finish: z.literal("stop"), output: text,
});
const readerCall = call.extend({ finish: z.enum(["stop", "length"]) });
const response = z.object({ id: text, reader: readerCall, judges: z.array(call) }).strict();
const prompt = z.object({ id: text, prompt: text, promptSha256: digest, tokens });
const control = z.object({ id: text, judge: call }).strict();
const route = "The response should state that departure is from Bristol and arrival is in Cardiff.";
const scaleChecks = [
  { id: "route-a", input: beamNuggetPrompt(route, "The trip starts in Bristol and ends in Cardiff."), expected: 1 },
  { id: "route-b", input: beamNuggetPrompt(route, "The trip starts in Oxford and ends in Exeter."), expected: 0 },
  { id: "errands", input: beamNuggetPrompt("The response should mention both collecting tickets and returning the keys.",
    "Remember to collect the tickets."), expected: 0.5 },
];

export function beamControlPrompts() {
  return scaleChecks.map(({ id, input }) => ({ id, prompt: input, promptSha256: hash(input) }));
}

type Call = z.infer<typeof readerCall>;
type Plan = { kind: "beam"; excluded: Set<string>; controls: unknown[] } | { kind: "locomo" | "longmemeval-s" }
  | { kind: "atmbench"; evaluate: (rows: Response[]) => Promise<(number | string)[]> };

function index<T extends { id: string }>(rows: T[], count: number) {
  const map = new Map(rows.map(r => [r.id, r]));
  assert(map.size === rows.length, "Duplicate question");
  assert(map.size === count, "Incomplete cohort");
  return map;
}

function identity(requireSetup = false) {
  let model: { name: string; sha256: string; setupSha256?: string } | undefined;
  return {
    check(c: Call, input: string) {
      if (requireSetup) assert(c.setupSha256, "Missing BEAM judge setup digest");
      model ??= { name: c.model, sha256: c.modelSha256, setupSha256: c.setupSha256 };
      assert(model.setupSha256 === c.setupSha256, "Mixed decoding setups");
      assert(model.name === c.model && model.sha256 === c.modelSha256, "Mixed model snapshots");
      assert(hash(input) === c.promptSha256, "Model input digest mismatch");
      return c.output.trim();
    },
    result() {
      assert(model, "Missing model calls");
      return model;
    },
  };
}

// Some constrained decoders allow 0 but block 0.0, turning failures into partial credit.
// Exercise the entire scale independently of how well the reader performs on this cohort.
function checkBeamJudge(rows: unknown[], judge: ReturnType<typeof identity>) {
  const calls = index(rows.map(row => control.parse(row)), scaleChecks.length);
  const ordered = scaleChecks.map(({ id, input, expected }) => {
    const record = calls.get(id);
    assert(record, "Unknown BEAM control");
    const { score } = parseNugget(judge.check(record.judge, input));
    assert(score === expected, "BEAM judge failed control " + id);
    return record;
  });
  return { controls: ordered.length, controlsSha256: hash(JSON.stringify(ordered)) };
}

const average = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const range = (values: number[]) => ({ mean: average(values), max: Math.max(...values) });

export function auditPrompts(items: QaItem[], inputs: unknown[], limit: number, kind: Plan["kind"]) {
  assert(items.length > 0 && Number.isSafeInteger(limit) && limit > 0, "Invalid cohort or prompt limit");
  index(items, items.length);
  const messages = index(inputs.map(r => prompt.parse(r)), items.length);
  const requests = items.map(item => {
    const request = messages.get(item.id);
    assert(request, "Unknown question ID");
    const question = "Question: " + item.question;
    assert(kind === "atmbench"
      ? request.prompt.includes("\n\n" + question) : request.prompt.endsWith(question + "\nAnswer:"), "Question mismatch");
    assert(request.tokens <= limit && countInput(request.prompt) === request.tokens, "Invalid reader token count");
    if (kind === "beam") assert(beamConversationText(request.prompt) === request.prompt, "BEAM annotation in reader input");
    assert(hash(request.prompt) === request.promptSha256, "Prompt digest mismatch");
    return { item, request };
  });
  const summary = {
    questionCount: items.length, tokenLimit: limit, tokenizer: "o200k_base",
    input: range(requests.map(r => r.request.tokens)),
    promptSetSha256: hash(JSON.stringify(requests.map(r => [r.item.id, r.request.promptSha256]))),
  };
  return { requests, summary };
}

// Replay recorded outputs against pinned references. The reader never receives the
// evaluator's task type, answer, exclusion list or per-question grading criteria.
export async function auditLocal(items: QaItem[], inputs: unknown[], outputs: unknown[], limit: number,
  plan: Plan, readerMaxTokens?: number) {
  if (readerMaxTokens !== undefined) {
    assert(Number.isSafeInteger(readerMaxTokens) && readerMaxTokens > 0, "Invalid reader output limit");
  }
  const { requests, summary } = auditPrompts(items, inputs, limit, plan.kind);
  const calls = index(outputs.map(r => response.parse(r)), items.length);
  const reader = identity(), judge = identity(plan.kind === "beam");
  const calibration = plan.kind === "beam" ? checkBeamJudge(plan.controls, judge) : null;
  const prepared = requests.map(({ item, request }) => {
    const row = calls.get(item.id);
    assert(row, "Unknown question ID");
    assert(request.promptSha256 === row.reader.promptSha256, "Reader request mismatch");
    const prediction = reader.check(row.reader, request.prompt);
    const truncated = row.reader.finish === "length";
    if (truncated) assert(readerMaxTokens === row.reader.outputTokens, "Truncation requires a matching reader output limit");
    if (readerMaxTokens !== undefined) assert(row.reader.outputTokens <= readerMaxTokens, "Reader exceeded output limit");
    return { item, prediction, request, row, truncated };
  });
  const completed = prepared.filter(r => !r.truncated);
  assert(completed.length, "No completed answers");
  const atm = new Map<string, number | string>();
  if (plan.kind === "atmbench") {
    const values = await plan.evaluate(completed.map(({ item, prediction }) =>
      ({ type: item.type, question: item.question, answer: item.answer, prediction })));
    assert(values.length === completed.length, "Missing ATM-Bench scores");
    completed.forEach(({ item }, i) => atm.set(item.id, values[i]));
  }
  const benchmark = plan.kind === "locomo" ? locomo() : longMemEval({ cot: false });
  const exclusions = new Set(plan.kind === "beam" ? plan.excluded : []);
  let judgeCalls = 0;
  const gradeCounts = { 0: 0, 0.5: 0, 1: 0 };
  const results = prepared.map(({ item, prediction, row, truncated }) => {
    let used = 0;
    function grade(input: string) {
      const c = row.judges[used++];
      assert(c, "Missing judge call");
      judgeCalls++;
      return judge.check(c, input);
    }
    let score: number;
    if (plan.kind === "beam") {
      assert(item.rubric?.length, "Empty BEAM rubric");
      score = truncated ? 0 : average(item.rubric.map(criterion => {
        const gradeValue = parseNugget(grade(beamNuggetPrompt(criterion, prediction))).score;
        gradeCounts[gradeValue]++;
        return gradeValue;
      }));
    } else if (truncated) {
      score = 0;
    } else if (plan.kind === "atmbench") {
      const value = atm.get(item.id);
      assert(value !== undefined, "Missing ATM-Bench score");
      score = typeof value === "number" ? value : judgeScore(grade(value));
    } else {
      const label = grade(benchmark.judge(item, prediction).text);
      if (plan.kind === "longmemeval-s") assert(/^(yes|no)\.?$/i.test(label), "Invalid answer label");
      score = Number(benchmark.parseJudge(label));
    }
    assert(used === row.judges.length, "Unexpected judge calls");
    assert(Number.isFinite(score) && score >= 0 && score <= 1, "Invalid score");
    const excluded = exclusions.delete(JSON.stringify([item.groupKey, item.type, item.question]));
    return { groupKey: item.groupKey, questionType: item.type, score, excluded, truncated };
  });
  assert(!exclusions.size, "Unmatched exclusion");
  const retained = results.filter(r => !r.excluded);
  assert(retained.length, "No retained questions");
  function summarize(rows: typeof results) {
    if (plan.kind === "beam") {
      const summary = summarizeBeam(rows.map(r => ({ ...r, status: "ok", scores: { beam: r.score } })));
      assert(summary.overall !== null);
      return { overall: summary.overall, byType: summary.byType };
    }
    const groups = new Map<string, number[]>();
    for (const row of rows) {
      const scores = groups.get(row.questionType) ?? [];
      scores.push(row.score);
      groups.set(row.questionType, scores);
    }
    return { overall: average(rows.map(r => r.score)),
      byType: Object.fromEntries([...groups].map(([type, values]) => [type, average(values)])) };
  }
  return {
    ...(calibration && { calibration, gradeCounts }),
    ...(readerMaxTokens !== undefined && { readerMaxTokens, truncated: items.length - completed.length,
      retainedTruncated: retained.filter(r => r.truncated).length }),
    comparable: false, reader: reader.result(), judge: judgeCalls || calibration ? judge.result() : null,
    ...summary, retained: retained.length, judgeCalls,
    nativeInput: range(prepared.map(r => r.row.reader.inputTokens)),
    output: range(prepared.map(r => r.row.reader.outputTokens)),
    responsesSha256: hash(JSON.stringify(prepared.map(r => r.row))),
    allQuestions: summarize(results).overall, ...summarize(retained),
  };
}
