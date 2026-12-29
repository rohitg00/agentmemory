import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { beamNuggetPrompt } from "../eval/runner/qa/beam.js";
import { locomo, longMemEval } from "../eval/runner/qa/benchmarks.js";
import { countInput } from "../eval/runner/qa/compact-text.js";
import { auditLocal, auditPrompts, beamControlPrompts } from "../eval/runner/qa/local-audit.js";
import type { QaItem } from "../eval/runner/qa/pipeline.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function call(model: string, prompt: string, output: string, setupSha256?: string) {
  return { model, modelSha256: hash(model), promptSha256: hash(prompt), setupSha256,
    inputTokens: 55, outputTokens: 2, finish: "stop", output };
}

function beamJudge(input: string, score: number) {
  return call("judge", input, JSON.stringify({ score, reason: "Fixture" }), hash("setup"));
}

function fixture() {
  const items: QaItem[] = [0, 1, 2].map(i => ({
    id: "q" + i, groupKey: i < 2 ? "one" : "two", type: "event_ordering", question: "Which depot " + i + "?",
    answer: "North", answerability: "answerable", haystack: [], goldSessionIds: [], rubric: ["States the depot."],
  }));
  const inputs = items.map(({ id, question }) => {
    const prompt = "Records\n\nQuestion: " + question + "\nAnswer:";
    return { id, prompt, promptSha256: hash(prompt), tokens: countInput(prompt) };
  });
  const rows = inputs.map(({ id, prompt }, i) => {
    const prediction = i === 0 ? "North" : "East";
    return { id, reader: call("reader", prompt, prediction),
      judges: [beamJudge(beamNuggetPrompt(items[i].rubric![0], prediction), Number(!i))] };
  });
  const excluded = new Set<string>();
  const controls = beamControlPrompts().map(({ id, prompt }, i) => ({ id, judge: beamJudge(prompt, [1, 0, 0.5][i]) }));
  const run = () => auditLocal(items, inputs, rows, 128, { kind: "beam", excluded, controls });
  return { items, rows, inputs, excluded, controls, run };
}

describe("replaying local benchmark outputs", () => {
  it("validates a full prompt set before inference and identifies it in the scored replay", async () => {
    const { items, inputs, run } = fixture();
    const check = () => auditPrompts(items, inputs, 128, "beam").summary;
    const summary = check();
    expect(summary.questionCount).toBe(items.length);
    expect(summary).not.toHaveProperty("overall");
    expect(summary).not.toHaveProperty("requests");
    inputs.reverse();
    expect(check()).toEqual(summary);
    expect(await run()).toMatchObject(summary);

    const [saved] = inputs;
    inputs[0] = { ...saved, promptSha256: hash("another question") };
    expect(check).toThrow(/digest mismatch/);
    inputs[0] = { ...saved, tokens: saved.tokens + 1 };
    expect(check).toThrow(/token count/);
    inputs[0] = { ...saved, id: inputs[1].id };
    expect(check).toThrow(/Duplicate/);
    inputs.pop();
    inputs[0] = saved;
    expect(check).toThrow(/Incomplete/);
  });

  it("rejects a leaked annotation even when both model input hashes match", async () => {
    const { items, inputs, rows, run } = fixture();
    const prompt = inputs[0].prompt.replace("Records", "Records ->-> 4,(N/A, reference to earlier batch)");
    inputs[0] = { ...inputs[0], prompt, tokens: countInput(prompt), promptSha256: hash(prompt) };
    rows[0].reader.promptSha256 = hash(prompt);
    expect(() => auditPrompts(items, inputs, 128, "beam")).toThrow("BEAM annotation");
    await expect(run()).rejects.toThrow("BEAM annotation");
  });

  it("uses conversation weights, validates even excluded rows and keeps the full denominator", async () => {
    const { rows, run, excluded } = fixture();
    rows.reverse();
    const full = await run();
    expect(full).toMatchObject({ overall: 0.25, allQuestions: 0.25, judgeCalls: 3,
      questionCount: 3, retained: 3, comparable: false });
    expect(JSON.stringify(full)).not.toMatch(/Which depot|North|East/);
    excluded.add(JSON.stringify(["one", "event_ordering", "Which depot 1?"]));
    const report = await run();
    expect(report).toMatchObject({ overall: 0.5, allQuestions: 0.25, retained: 2, judgeCalls: 3 });
    expect(report.responsesSha256).toBe(full.responsesSha256);
    expect(excluded.size).toBe(1);
    rows[1].judges.pop();
    await expect(run()).rejects.toThrow(/Missing judge/);
  });

  it("rejects a collapsed score scale, missing explanations and different judge settings", async () => {
    const { rows, controls, run } = fixture();
    const report = await run();
    expect(report.calibration).toMatchObject({ controls: 3 });
    expect(report.judgeCalls).toBe(3);
    expect(report.gradeCounts).toEqual({ 0: 2, 0.5: 0, 1: 1 });
    for (const request of beamControlPrompts()) {
      expect(Object.keys(request).sort()).toEqual(["id", "prompt", "promptSha256"]);
      expect(hash(request.prompt)).toBe(request.promptSha256);
    }
    controls.reverse();
    expect((await run()).calibration).toEqual(report.calibration);
    for (const row of controls) {
      const original = row.judge.output;
      const score = JSON.parse(original).score;
      row.judge.output = JSON.stringify({ score: score === 0 ? 0.5 : 0, reason: "Bad scale" });
      await expect(run()).rejects.toThrow(/failed control/);
      row.judge.output = original;
    }
    const judged = rows[0].judges[0];
    const original = { ...judged };
    judged.output = '{"score":0.5}';
    await expect(run()).rejects.toThrow(/nonempty reason/);
    Object.assign(judged, original, { setupSha256: hash("other") });
    await expect(run()).rejects.toThrow(/Mixed decoding/);
    Object.assign(judged, original, { setupSha256: undefined });
    await expect(run()).rejects.toThrow(/Missing BEAM judge setup/);
    Object.assign(judged, original);
    const first = controls[0];
    const controlJudge = { ...first.judge };
    first.judge.promptSha256 = hash("replacement");
    await expect(run()).rejects.toThrow(/digest mismatch/);
    Object.assign(first.judge, controlJudge, { modelSha256: hash("different") });
    await expect(run()).rejects.toThrow(/Mixed model/);
    Object.assign(first.judge, controlJudge);
    controls.pop();
    await expect(run()).rejects.toThrow(/Incomplete/);
  });

  it("rejects missing, duplicate, substituted or extra questions", async () => {
    const { rows, inputs, run } = fixture();
    const saved = rows.pop()!;
    await expect(run()).rejects.toThrow(/Incomplete/);
    rows.push(rows[0]);
    await expect(run()).rejects.toThrow(/Duplicate/);
    rows[2] = { ...saved, id: "x" };
    await expect(run()).rejects.toThrow(/Unknown question/);
    rows[2] = saved;
    inputs.push({ ...inputs[0], id: "extra" });
    await expect(run()).rejects.toThrow(/Incomplete/);
  });

  it("requires matching prompt and answer hashes, input budgets, complete calls and one model per role", async () => {
    const { rows, inputs, excluded, run } = fixture();
    excluded.add("not a question");
    await expect(run()).rejects.toThrow(/Unmatched exclusion/);
    excluded.clear();
    inputs[0].tokens++;
    await expect(run()).rejects.toThrow(/token count/);
    inputs[0].tokens--;
    const reader = rows[0].reader;
    const original = { ...reader };
    reader.output = "The other depot";
    await expect(run()).rejects.toThrow(/digest mismatch/);
    Object.assign(reader, original, { promptSha256: hash("unrelated prompt") });
    await expect(run()).rejects.toThrow(/Reader request mismatch/);
    Object.assign(reader, original, { modelSha256: hash("other snapshot") });
    await expect(run()).rejects.toThrow(/Mixed model/);
    Object.assign(reader, original, { finish: "length" });
    await expect(run()).rejects.toThrow();
    Object.assign(reader, original);
    rows[0].judges[0].output = '{"score":0.9}';
    await expect(run()).rejects.toThrow(/BEAM judge must return/);
  });

  it("keeps capped reader outputs at zero credit only with an explicit, matching output limit", async () => {
    const { items, rows, inputs, controls, excluded, run } = fixture();
    const replay = (limit: number) => auditLocal(items, inputs, rows, 128, { kind: "beam", controls, excluded }, limit);
    const capped = rows[1];
    capped.reader.finish = "length";
    capped.reader.outputTokens = 48;
    await expect(replay(48)).rejects.toThrow(/Unexpected judge/);
    capped.judges = [];
    await expect(run()).rejects.toThrow(/output limit/);
    for (const invalid of [0, -1, 0.1, Infinity, 47, 49]) await expect(replay(invalid)).rejects.toThrow(/output limit/);
    expect(await replay(48)).toMatchObject({ overall: 0.25, readerMaxTokens: 48, truncated: 1, retainedTruncated: 1,
      questionCount: 3, retained: 3, judgeCalls: 2, gradeCounts: { 0: 1, 0.5: 0, 1: 1 } });
    excluded.add(JSON.stringify(["one", items[1].type, items[1].question]));
    expect(await replay(48)).toMatchObject({ overall: 0.5, allQuestions: 0.25, truncated: 1, retainedTruncated: 0 });
    rows[2].reader.outputTokens = 49;
    await expect(replay(48)).rejects.toThrow(/output limit/);
    rows[2].reader.outputTokens = 2;
    rows[2].judges[0].finish = "length";
    await expect(replay(48)).rejects.toThrow();
    rows[2].judges[0].finish = "stop";
    capped.reader.promptSha256 = hash("substitution");
    await expect(replay(48)).rejects.toThrow(/Reader request mismatch/);
  });

  it("counts a truncated answer as a miss even when its partial text is correct", async () => {
    const { items, rows, inputs } = fixture();
    const questions = items.slice(0, 2).map(item => ({ ...item, category: 1, type: "multi-hop" }));
    const valid = call("judge", locomo().judge(questions[1], "East").text, '{"label":"CORRECT"}');
    const outputs = [{ id: rows[0].id, reader: { ...rows[0].reader, finish: "length" }, judges: [] },
      { ...rows[1], judges: [valid] }];
    const report = await auditLocal(questions, inputs.slice(0, 2), outputs, 128, { kind: "locomo" }, 2);
    expect(report).toMatchObject({ overall: 0.5, truncated: 1, retained: 2, judgeCalls: 1 });
  });

  it("reconstructs the question-specific judge input for both short-answer benchmarks", async () => {
    for (const kind of ["locomo", "longmemeval-s"] as const) {
      const { items, rows, inputs } = fixture();
      const benchmark = kind === "locomo" ? locomo() : longMemEval({ cot: false });
      const item = { ...items[0], category: 1, type: "single-session-user" };
      const label = kind === "locomo" ? '{"label":"CORRECT"}' : "yes";
      const row = { ...rows[0], judges: [call("judge", benchmark.judge(item, "North").text, label)] };
      const go = () => auditLocal([item], [inputs[0]], [row], 128, { kind });
      expect((await go()).overall).toBe(1);
      row.judges[0].output = "unrecognized";
      await expect(go()).rejects.toThrow();
    }
  });

  it("sends only completed ATM-Bench answers to the scorer and preserves their alignment", async () => {
    const { items, rows, inputs } = fixture();
    rows[0].judges = [];
    rows[1].reader.finish = "length";
    rows[1].judges = [];
    rows[2].judges = [call("judge", "original prompt", '{"accuracy":true}')];
    const evaluate = async (batch: { question: string }[]) => {
      expect(batch.map(q => q.question)).toEqual([items[0].question, items[2].question]);
      return [0.5, "original prompt"];
    };
    const result = await auditLocal(items, inputs, rows, 128, { kind: "atmbench", evaluate }, 2);
    expect(result).toMatchObject({ overall: 0.5, truncated: 1, retained: 3, judgeCalls: 1 });
  });

  it("uses the ATM scorer for numeric and list answers and judges only open-ended answers", async () => {
    const { items, rows, inputs } = fixture();
    const evaluate = async () => [0.5, "custom prompt", 1];
    const go = () => auditLocal(items, inputs, rows, 128, { kind: "atmbench", evaluate });
    rows[0].judges = rows[2].judges = [];
    rows[1].judges = [call("judge", "custom prompt", '{"accuracy":true}')];
    const report = await go();
    expect(report.overall).toBeCloseTo(2.5 / 3);
    expect(report.judgeCalls).toBe(1);
    rows[0].judges.push(rows[1].judges[0]);
    await expect(go()).rejects.toThrow(/Unexpected judge/);
  });
});
