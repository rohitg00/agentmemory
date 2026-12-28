import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLongMemEval } from "../eval/runner/load.js";
import { runQaCommand } from "../eval/runner/qa/command.js";
import { compactLongMemEval } from "../eval/runner/qa/compact-reader.js";
import { summarizePacking } from "../eval/runner/qa/compact-report.js";
import type { QaItem } from "../eval/runner/qa/pipeline.js";
import { compactPanels, prepareCompactReport } from "../scripts/benchmark-charts.js";

const roots: string[] = [];

function fixture(hasAnswer: unknown = true) {
  const dir = mkdtempSync(join(tmpdir(), "compact-reader-"));
  roots.push(dir);
  const data = join(dir, "test.json");
  const out = join(dir, "run");
  const row = {
    question_id: "q", question_type: "multi-session", question: "How much rent do I pay?",
    question_date: "2025/03/01", answer: "secret answer", answer_session_ids: ["answer_new", "answer_old"],
    haystack_session_ids: ["answer_new", "answer_old"], haystack_dates: ["2025/02/10", "2025/01/10"],
    haystack_sessions: [
      [{ role: "user", content: "My rent went up to $950.", has_answer: hasAnswer },
        { role: "assistant", content: "Thanks for the update." }],
      [{ role: "user", content: "I pay $900 in rent.", has_answer: true }],
    ],
  };
  writeFileSync(data, JSON.stringify([row, { ...row, question_id: "q_abs", answer_session_ids: [], answer: "unknown" }]));
  const baseArgs = ["--adapter", "bm25", "--k", "30", "--allow-unpinned", "--data", data, "--out", out, "--offline"];
  const args = [...baseArgs, "--context-tokens", "5012"];
  return { data, out, args, baseArgs, read: (name: string) => JSON.parse(readFileSync(join(out, name + ".json"), "utf8")) };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("LongMemEval compact reader", () => {
  const rentQuestion: QaItem = {
    id: "q", groupKey: "q", type: "multi-session", question: "How much rent do I pay?", timestamp: "2025/03/01",
    answer: "950", answerability: "answerable", goldSessionIds: ["new"], haystack: [],
  };
  const rent = {
    sessionId: "new", timestamp: "2025/02/10", content: "", turns: [{ role: "user", content: "My monthly rent is 950" }],
  };
  const fullReader = compactLongMemEval(4096);

  it("allows the empty prompt at its exact size and rejects a smaller budget", () => {
    const empty = fullReader.reader(rentQuestion, []).text;
    const limit = countTokens(empty);
    expect(compactLongMemEval(limit).reader(rentQuestion, [rent]).text).toBe(empty);
    expect(() => compactLongMemEval(limit - 1).reader(rentQuestion, [rent])).toThrow(/No room/);
  });

  it("distinguishes equal-cost excerpts that render one token over the cap or exactly at it", () => {
    const empty = fullReader.reader(rentQuestion, []).text;
    const limit = countTokens(empty) + countTokens("[S1 2025/02/10] user: My monthly rent is 950");
    expect(countTokens(fullReader.reader(rentQuestion, [rent]).text)).toBe(limit + 1);
    const reader = compactLongMemEval(limit);
    const dropped = reader.reader(rentQuestion, [rent]);
    expect(dropped.text).toBe(empty);
    const exact = reader.reader(rentQuestion, [{ ...rent, turns: [{ role: "user", content: "My rent is $950." }] }]);
    expect(countTokens(exact.text)).toBe(limit);
    for (const mode of ["compact", "sessionOrder"] as const) {
      expect(dropped.packing![mode]).toMatchObject({ tokens: countTokens(dropped.text), excerpts: 0, turns: [], wholeTurns: [] });
      expect(exact.packing![mode]).toMatchObject({ tokens: limit, excerpts: 1, turns: ["new:0"], wholeTurns: ["new:0"] });
    }
  });

  it("evicts the lowest priority excerpt for each selector before recording coverage", () => {
    const old = {
      sessionId: "old", timestamp: "2025/01/10", content: "", turns: [{ role: "assistant", content: "Thank you for the information" }],
    };
    const full = fullReader.reader(rentQuestion, [old, rent]);
    const reader = compactLongMemEval(countTokens(full.text) - 1);
    const { text, packing } = reader.reader(rentQuestion, [old, rent]);
    expect(text).toContain("[S2 2025/02/10] user: My monthly rent is 950");
    expect(text).not.toContain("[S1");
    expect(packing!.compact).toMatchObject({
      tokens: countTokens(text), excerpts: 1, turns: ["new:0"], wholeTurns: ["new:0"],
    });
    expect(packing!.sessionOrder).toMatchObject({
      tokens: countTokens(reader.reader(rentQuestion, [old]).text), excerpts: 1, turns: ["old:0"], wholeTurns: ["old:0"],
    });
  });

  it("validates turn labels only when collecting compact coverage", () => {
    const { data } = fixture(null);
    expect(loadLongMemEval(data)).toEqual(loadLongMemEval(fixture().data));
    expect(() => loadLongMemEval(data, undefined, new Map())).toThrow(/has_answer/);
  });

  it("meters the complete reader message and keeps labels separate from both ranking and prompt text", () => {
    const { data } = fixture();
    const labels = new Map<string, Set<string>>();
    const [q] = loadLongMemEval(data, undefined, labels);
    expect(labels.get("q")?.size).toBe(2);
    expect(labels.has("q_abs")).toBe(false);
    expect(q).toEqual(loadLongMemEval(data)[0]);
    expect(JSON.stringify(q.haystack)).not.toMatch(/has_answer|answer_new/);
    const contexts = q.haystack.map(s => ({ sessionId: s.id, ...s }));
    const item: QaItem = { ...q, groupKey: q.id, answer: q.answer!, answerability: "answerable" };
    const reader = compactLongMemEval(512);
    const { text, packing } = reader.reader(item, contexts);
    expect(text).not.toMatch(/secret answer|answer_new|session_|has_answer|multi-session/);
    expect(text.indexOf("$900")).toBeLessThan(text.indexOf("$950"));
    expect(text).toContain("Current Date: 2025/03/01");
    expect(packing!.compact.tokens).toEqual(countTokens(text));
    expect(packing!.compact.tokens).toBeLessThanOrEqual(512);
    expect(reader.reader({ ...item, answer: "changed", type: "other", goldSessionIds: [] }, contexts).text).toBe(text);
    expect(() => compactLongMemEval(10).reader(item, contexts)).toThrow(/No room/);
    const long = reader.reader(item, [{ sessionId: "x", content: "rent <|endoftext|> ".repeat(500) }]);
    expect(long.packing!.compact.tokens).toBeLessThanOrEqual(512);
    expect(long.packing!.sessionOrder.tokens).toBeLessThanOrEqual(512);
    expect(new Set(long.packing!.compact.turns).size).toBe(1);
    expect(long.packing!.compact.wholeTurns).toEqual([]);
  });

  it("prepares offline, excludes abstentions from coverage and cannot claim an answer score", async () => {
    const { args, read, out } = fixture();
    vi.stubEnv("READER_BASE_URL", "invalid");
    const fetch = vi.spyOn(globalThis, "fetch");
    const results = await runQaCommand("longmemeval-s", [...args, "--prepare-only"]);
    expect(fetch).not.toHaveBeenCalled();
    expect(results.every(r => !r.reader && !r.judge)).toBe(true);
    expect(read("manifest")).toMatchObject({ reader: { model: null }, judge: null, endpoint: "disabled" });
    const summary = read("summary");
    expect(summary).toMatchObject({ prepared: 2, failed: 0, accuracy: null, comparable: false });
    expect(summary.packing.compact.coverage).toEqual({ questions: 1, any: 1, all: 1, complete: 1, marked: 2, touched: 2 });
    expect(summary.packing.compact.inputTokens.n).toBe(2);
    expect(summary.packing.readerMs).toBeNull();
    expect(summary.packing.retrievalCpuMs.n).toBe(2);
    expect(summary.packing.processPeakRssMiB).toBeGreaterThan(0);
    expect(existsSync(join(out, "hypotheses.jsonl"))).toBe(false);
    expect(readFileSync(join(out, "receipts.ndjson"), "utf8")).not.toMatch(/secret answer|correct/);
  });

  it("uses the compact prompt for the reader and the official per-question judge for scoring", async () => {
    const { args, read } = fixture();
    const receipts = await runQaCommand("longmemeval-s", [...args, "--mock", "--reader-model", "claude-sonnet-5-5"]);
    expect(receipts.every(r => r.reader?.promptId === "longmemeval-compact-v2")).toBe(true);
    expect(receipts.find(r => r.questionId === "q_abs")?.judge?.promptId).toBe("longmemeval-judge-abstention");
    expect(read("manifest").reader.request).toEqual({ max_tokens: 4596 });
    expect(read("summary")).toMatchObject({ completed: 2, failed: 0, comparable: false,
      packing: { readerMs: { n: 2 }, judgeMs: { n: 2 } } });
  });

  it("finishes one compact question before starting the next by default", async () => {
    const request = globalThis.fetch;
    let active = 0;
    let peak = 0;
    const calls = vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
      peak = Math.max(peak, ++active);
      try { return await request(...args); } finally { active--; }
    });
    const { args, read } = fixture();
    await runQaCommand("longmemeval-s", [...args, "--mock"]);
    expect(calls).toHaveBeenCalledTimes(4);
    expect(peak).toBe(1);
    expect(read("manifest").concurrency).toBe(1);
  });

  it("honors explicit compact concurrency and keeps the ordinary QA default", async () => {
    const compact = fixture();
    await runQaCommand("longmemeval-s", [...compact.args, "--mock", "--concurrency", "2"]);
    expect(compact.read("manifest").concurrency).toBe(2);
    const ordinary = fixture();
    await runQaCommand("longmemeval-s", [...ordinary.baseArgs, "--mock"]);
    expect(ordinary.read("manifest").concurrency).toBe(4);
  });

  it("caps preparation at ten minutes and never starts a worker past the reporting deadline", () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const prepare = vi.fn((_timeout: number) => "{}");
    prepareCompactReport(prepare);
    prepareCompactReport(prepare, now + 20 * 60_000);
    prepareCompactReport(prepare, now + 2500);
    for (const deadline of [now, now - 1, NaN]) {
      expect(prepareCompactReport(prepare, deadline).error?.cause).toMatchObject({
        message: expect.stringContaining("deadline"),
      });
    }
    expect(prepare.mock.calls).toEqual([[600_000], [600_000], [2500]]);
  });

  it("rejects conflicting options before contacting any provider", async () => {
    const args = ["--context-tokens", "5012"];
    await expect(runQaCommand("locomo", args)).rejects.toThrow(/LongMemEval/);
    await expect(runQaCommand("longmemeval-s", ["--prepare-only"])).rejects.toThrow(/--context-tokens/);
    for (const flag of ["--cot", "--con", "--history-format=nl", "--prepare-only"]) {
      await expect(runQaCommand("longmemeval-s", [...args, flag])).rejects.toThrow(/--context-tokens/);
    }
  });

  it("defers worker and summary failures without supplying partial prompt evidence", () => {
    const failure = new Error("Preparation exited early");
    const result = prepareCompactReport(() => { throw failure; });
    expect(result.report).toBeUndefined();
    expect(result.error?.cause).toBe(failure);
    for (const raw of ["", "{", "null", '{"prepared":499,"failed":1,"accuracy":null,"packing":{}}']) {
      const { report, error } = prepareCompactReport(() => raw);
      expect(report).toBeUndefined();
      expect(error?.message).toContain("prompt preparation failed");
    }
  });

  it("blocks a lost category, a budget overrun and missing measurements in full CI", async () => {
    const [one] = await runQaCommand("longmemeval-s", [...fixture().args, "--prepare-only"]);
    const labels = new Map<string, Set<string>>();
    const rows = Object.entries({
      "multi-session": 121, "temporal-reasoning": 127, "single-session-assistant": 56,
      "single-session-user": 64, "knowledge-update": 72, "single-session-preference": 30, abstention: 30,
    }).flatMap(([questionType, n]) => Array.from({ length: n }, (_, i) => {
      const questionId = questionType + i;
      if (questionType !== "abstention") {
        labels.set(questionId, new Set(one.packing!.compact.turns.slice(0, labels.size < 416 ? 2 : 1)));
      }
      return { ...one, questionId, questionType };
    }));
    const summary = summarizePacking(rows, labels);
    const prepare = (packing: typeof summary) => prepareCompactReport(() =>
      JSON.stringify({ prepared: 500, failed: 0, accuracy: null, packing }));
    expect(prepare(summary).report?.regressions).toEqual([]);
    expect(prepare({ ...summary, compact: { ...summary.compact, latencyMs: null } }).error).toBeDefined();
    summary.compact.coverage.complete = 439;
    summary.sessionOrder.coverage.complete = 438;
    expect(prepare(summary).report?.regressions).toContain("All answerable questions");
    summary.sessionOrder.byType["multi-session"].complete = 100;
    summary.compact.byType["multi-session"].complete = 101;
    expect(prepare(summary).report?.regressions).toContain("multi-session");
    delete summary.compact.byType["multi-session"];
    expect(prepare(summary).error?.cause).toMatchObject({ message: expect.stringContaining("multi-session") });
    for (const max of [5013, NaN, 0]) {
      summary.compact.inputTokens!.max = max;
      expect(() => compactPanels(summary)).toThrow(/cap/);
    }
  });
});
