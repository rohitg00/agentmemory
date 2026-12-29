import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { beamNuggetPrompt } from "../eval/runner/qa/beam.js";
import { locomo, longMemEval } from "../eval/runner/qa/benchmarks.js";
import { countInput } from "../eval/runner/qa/compact-text.js";
import { auditLocal } from "../eval/runner/qa/local-audit.js";
import type { QaItem } from "../eval/runner/qa/pipeline.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function call(model: string, prompt: string, output: string) {
  return { model, modelSha256: hash(model), promptSha256: hash(prompt),
    inputTokens: 55, outputTokens: 2, finish: "stop", output };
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
      judges: [call("judge", beamNuggetPrompt(items[i].rubric![0], prediction), JSON.stringify({ score: Number(!i) }))] };
  });
  const excluded = new Set<string>();
  const run = () => auditLocal(items, inputs, rows, 128, { kind: "beam", excluded });
  return { items, rows, inputs, excluded, run };
}

describe("replaying local benchmark outputs", () => {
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
    await expect(run()).rejects.toThrow(/Invalid BEAM/);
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
