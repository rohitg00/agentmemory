import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  dateSortKey, fill, locomo, locomoF1, locomoHistory, longMemEval, longMemEvalJudgeTemplate, normalizeAnswer, parseLabel,
  pythonJsonDumps, tokenF1,
} from "../eval/runner/qa/benchmarks.js";
import { ensureDataset, type DatasetSpec } from "../eval/runner/qa/datasets.js";
import { beam, eventOrderingTau, parseNugget, summarizeBeam } from "../eval/runner/qa/beam.js";
import { BEAM_CHUNK_CHARS, BEAM_TIERS, beamHaystack, beamQuestions, loadBeam } from "../eval/runner/qa/beam-data.js";
import { runQaCommand } from "../eval/runner/qa/command.js";
import { porterStem } from "../eval/runner/qa/porter.js";
import { DEFAULT_BASE_URL, chatClientFromEnv, createChatClient, readerClientFromEnv, requestSettings, type ChatClient } from "../eval/runner/qa/llm.js";
import { ADVERSARIAL_GOLD, loadLocomo } from "../eval/runner/qa/locomo.js";
import { mockReply, startMockServer } from "../eval/runner/qa/mock-server.js";
import { runQa, type QaItem, type QaRunOptions } from "../eval/runner/qa/pipeline.js";
import { LONGMEMEVAL_JUDGE } from "../eval/runner/qa/templates.js";
import type { Adapter } from "../eval/runner/types.js";

const dirs: string[] = [];
function temporary(): string {
  const dir = mkdtempSync(join(tmpdir(), "eval-qa-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const item = (overrides: Partial<QaItem> = {}): QaItem => ({
  id: "q1", groupKey: "q1", type: "single-session-user", question: "Where did I park?", answer: "Lot B",
  timestamp: "2023/05/30 (Tue) 10:00", answerability: "answerable", goldSessionIds: ["b"],
  haystack: [
    { id: "a", timestamp: "2023/05/02 (Tue) 09:00", content: "[user] I like tea" },
    { id: "b", timestamp: "2023/05/01 (Mon) 09:00", content: "[user] I parked in Lot B" },
  ],
  ...overrides,
});

const fixedAdapter = (order: string[]): Adapter => ({
  name: "fixed",
  init: async () => ({}),
  query: async () => order.map((sessionId, i) => ({ sessionId, score: 1 - i / 10 })),
});

function scripted(replies: Array<string | Error>): ChatClient & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    endpoint: "https://example.test/v1",
    prompts,
    async complete(request) {
      prompts.push(request.prompt);
      const reply = replies.shift();
      if (reply === undefined) throw new Error("unexpected call");
      if (reply instanceof Error) throw reply;
      return { text: reply, responseModel: request.model + "-snapshot", requestId: "req-" + prompts.length,
        usage: { promptTokens: 10, completionTokens: 2 }, latencyMs: 1, attempts: 1 };
    },
  };
}

const dataset = { name: "fixture", url: "https://example.test/data.json", revision: "r1", file: "data.json",
  expectedSha256: "x", sha256: "x", bytes: 1, pinned: true, downloaded: false };

function options(overrides: Partial<QaRunOptions>): QaRunOptions {
  return {
    benchmark: longMemEval({ cot: false }), items: [item()], adapter: fixedAdapter(["a", "b"]), adapterKey: "fixed", k: 2,
    outDir: join(temporary(), "out"), dataset, readerModel: "reader-1", judgeModel: "gpt-4o-2024-08-06",
    client: scripted(["Lot B", "yes"]), command: { invocation: "npm run eval:longmemeval:qa", npmScript: "eval:longmemeval:qa", runArgs: [] },
    selection: { full: true }, mock: false, concurrency: 2, ...overrides,
  };
}

describe("batched reader runs", () => {
  it("answers later questions while earlier ones wait on a batch", async () => {
    const waiting: Array<() => void> = [];
    let readerCalls = 0;
    const batched: ChatClient = {
      endpoint: "https://api.anthropic.com/v1",
      batchMode: "anthropic-message-batches",
      complete(request) {
        readerCalls++;
        return new Promise((resolve) => {
          waiting.push(() => resolve({ text: "Lot B", responseModel: request.model, requestId: null,
            usage: null, latencyMs: 1, attempts: 1 }));
          if (waiting.length === 3) waiting.splice(0).forEach((release) => release());
        });
      },
    };
    const items = ["q1", "q2", "q3"].map((id) => item({ id, groupKey: id }));
    const receipts = await runQa(options({ items, readerClient: batched, concurrency: 4,
      client: scripted(["yes", "yes", "yes"]) }));
    expect(readerCalls).toBe(3);
    expect(receipts.map((r) => r.status)).toEqual(["ok", "ok", "ok"]);
  });

  it("drains started batches and rejects if a receipt write fails during the next import", async () => {
    const waiting: Array<() => void> = [];
    const reader = scripted(["Lot B", "Lot B", "Lot B"]);
    let drained = false;
    const run = options({
      items: ["q1", "q2", "q3"].map(id => item({ id, groupKey: id })),
      concurrency: 4, client: scripted(["yes", "yes", "yes"]),
      readerClient: {
        ...reader, batchMode: "anthropic-message-batches",
        async complete(request) {
          const index = waiting.length;
          if (index < 2) await new Promise<void>(resolve => waiting.push(resolve));
          if (index === 1) drained = true;
          return reader.complete(request);
        },
      },
    });
    let imports = 0;
    run.adapter.init = async () => {
      if (++imports === 3) {
        const path = join(run.outDir, "receipts.ndjson");
        mkdirSync(path);
        waiting[0]();
        // Let the first write fail before the import returns. The second batch is still pending.
        await new Promise<void>(resolve => setImmediate(resolve));
        rmSync(path, { recursive: true });
        setImmediate(waiting[1]);
      }
      return {};
    };
    await expect(runQa(run)).rejects.toMatchObject({ code: "EISDIR" });
    expect(drained).toBe(true);
    expect(readdirSync(run.outDir)).not.toContain("summary.json");
  });
});

describe("BEAM loading and judging", () => {
  it("loads the pinned local fixture and separate production shard pins", async () => {
    const loaded = await loadBeam("100K", { download: false, smoke: true });
    expect(loaded.dataset).toMatchObject({ pinned: true, revision: "agentmemory/beam-fixture@v1",
      files: [{ file: "100k.json", sha256: expect.stringMatching(/^[a-f0-9]{64}$/), downloaded: false }] });
    expect(Object.values(BEAM_TIERS).map((shards) => shards.length)).toEqual([1, 1, 1, 2]);
    expect(BEAM_TIERS["10M"].every((shard) => shard.revision.startsWith("Mohammadta/BEAM-10M@"))).toBe(true);
    expect(loaded.items).toHaveLength(2);
    expect(loaded.items[0]).toMatchObject({ groupKey: "smoke", id: "smoke/information_extraction-1", rubric: ["turquoise", "observatory"] });
    const history = await loaded.loadHaystack("smoke");
    expect(history.map((s) => s.id)).toEqual(["smoke/chunk-1", "smoke/chunk-2"]);
    expect(history[0].content).toBe("user: The observatory access badge is turquoise.\nassistant: I have noted the observatory badge color.");
    expect(() => beamQuestions("c", { abstention: [{ question: "No evidence?", rubric: [] }] })).toThrow(/rubric/);
  });

  it("flattens 10M plans and turns chronologically and bounds chunks without losing text", () => {
    const msg = (role: string, content: string) => ({ role, content, time_anchor: "hidden date", id: 1 });
    const large = "a".repeat(BEAM_CHUNK_CHARS - 7) + "😀 at the end";
    const history = beamHaystack([
      { "plan-1": [{ turns: [[msg("user", large)], [msg("assistant", "first reply")]] }], "plan-2": null },
      { "plan-2": [{ turns: [[msg("user", "second plan")]] }], "plan-1": null },
    ], "chat", "10M");
    expect(history.every((s) => s.content.length <= BEAM_CHUNK_CHARS)).toBe(true);
    expect(history[0].content).toBe("user: " + "a".repeat(BEAM_CHUNK_CHARS - 7));
    expect(history[1].content).toBe("😀 at the end\nassistant: first reply");
    expect(history[2].content).toBe("user: second plan");
    expect(history.map(chunk => chunk.turns)).toEqual([
      [{ role: "user", content: "a".repeat(BEAM_CHUNK_CHARS - 7) }],
      [{ role: "user", content: "😀 at the end" }, { role: "assistant", content: "first reply" }],
      [{ role: "user", content: "second plan" }],
    ]);
  });

  it("keeps inline speaker labels in the original BEAM turn across chunk boundaries", () => {
    const content = "z".repeat(2 * BEAM_CHUNK_CHARS) + "\nuser: quoted text";
    const chunks = beamHaystack([[{ role: "assistant", content }]], "chat", "100K");
    expect(chunks).toHaveLength(3);
    expect(chunks.map(s => s.content).join("")).toBe("assistant: " + content);
    expect(chunks.map(s => s.turns?.[0].role)).toEqual(["assistant", "assistant", "assistant"]);
    expect(chunks.map(s => s.turns?.[0].content).join("")).toBe(content);
  });

  it("uses the official reference fields instead of substituting rubric text", () => {
    const probe = { question: "What was discussed?", rubric: ["Independent grading criterion"] };
    const items = beamQuestions("c", {
      information_extraction: [{ ...probe, answer: "My first sprint ends on March 29." }],
      summarization: [{ ...probe, ideal_summary: "The project progressed from setup to launch." }],
      instruction_following: [{ ...probe, expected_compliance: "Respond with syntax-highlighted examples." }],
    });
    expect(items.map(({ answer }) => answer)).toEqual([
      "My first sprint ends on March 29.", "The project progressed from setup to launch.", "Respond with syntax-highlighted examples.",
    ]);
    expect(items.every(({ rubric }) => rubric?.[0] === probe.rubric[0])).toBe(true);
    expect(() => beamQuestions("c", { information_extraction: [probe] })).toThrow(/reference answer/);
  });

  it("validates the official grade scale and computes tie-adjusted event ordering", () => {
    expect(parseNugget('```json\n{"score":0.5,"reason":"partial"}\n```')).toEqual({ score: 0.5, reason: "partial" });
    expect(() => parseNugget('{"score":0.25,"reason":"invalid"}')).toThrow(/score/);
    expect(() => parseNugget('{"score":1}')).toThrow(/reason/);
    expect(eventOrderingTau(["a", "b", "c"], ["a", "b", "c"])).toBe(1);
    expect(eventOrderingTau(["a", "b", "c"], ["c", "b", "a"])).toBe(0);
    expect(eventOrderingTau(["a", "b", "c"], ["a"])).toBeCloseTo((1 + 2 / Math.sqrt(6)) / 2);
  });

  it.each([
    ["information_extraction", { nuggets: [{ truncated: true, score: null, reason: null }], eventMatches: [] }],
    ["event_ordering", { nuggets: [], eventMatches: [{ truncated: true, equivalent: null }] }],
  ])("keeps a truncated BEAM %s judge call without scoring it", async (type, rubricJudge) => {
    const base = scripted(["Yes", type === "event_ordering" ? "yes" : '{"score":1,"reason":"present"}']);
    const complete: ChatClient["complete"] = async (request) => {
      const call = await base.complete(request);
      return request.model === "o3-mini" ? { ...call, truncated: true } : call;
    };
    const receipts = await runQa(options({ benchmark: beam, items: [item({ type, rubric: ["criterion"] })],
      judgeModel: "o3-mini", client: { ...base, complete } }));
    expect(receipts[0]).toMatchObject({ status: "error", phase: "judge", correct: false, rubricJudge,
      error: expect.stringContaining("whole completion budget") });
    expect(receipts[0].scores).toEqual({});
    expect(summarizeBeam(receipts).overall).toBeNull();
  });

  it("prints reproducible receipts for nugget calls and aggregates their fractional scores", async () => {
    const loaded = await loadBeam("100K", { download: false, smoke: true });
    const client = scripted(["Turquoise", '{"score":1,"reason":"color present"}', '{"score":0.5,"reason":"indirect"}']);
    const invocation = "npm run eval:beam -- --smoke";
    const runOptions = options({ ...loaded, items: loaded.items.slice(0, 1), benchmark: beam, client,
      adapter: fixedAdapter(["smoke/chunk-2", "smoke/chunk-1"]), readerModel: "beam-reader",
      judgeModel: beam.defaultJudgeModel, command: { invocation, npmScript: "eval:beam", runArgs: ["--smoke"] },
      mock: true, selection: { full: false }, concurrency: 1 });
    const [receipt] = await runQa(runOptions);
    expect(client.prompts[0].indexOf("observatory access badge")).toBeLessThan(client.prompts[0].indexOf("greenhouse entrance sign"));
    expect(client.prompts[1]).toContain("RUBRIC CRITERION (what to check): turquoise");
    const read = (name: string) => JSON.parse(readFileSync(join(runOptions.outDir, name), "utf8"));
    expect(read("manifest.json")).toMatchObject({ command: { invocation }, source: { revision: expect.stringMatching(/^[a-f0-9]{40}$/) },
      dataset: loaded.dataset, reader: { model: "beam-reader" }, judge: { model: beam.defaultJudgeModel } });
    expect(read("manifest.json")).toMatchObject({
      adapter: { contextSource: "retrieved role/content chunks in conversation order" },
      reader: { request: { temperature: 0, max_tokens: beam.readerMaxTokens } },
      judge: { request: { temperature: 0, max_tokens: beam.judgeMaxTokens } },
    });
    expect(read("receipts.ndjson")).toMatchObject({
      question: "What color is the observatory access badge?", goldAnswer: "Turquoise.", rubric: ["turquoise", "observatory"],
      retrieval: { sessions: [
        expect.objectContaining({ sessionId: "smoke/chunk-2" }), expect.objectContaining({ sessionId: "smoke/chunk-1" }),
      ] }, reader: { output: "Turquoise" },
      rubricJudge: { nuggets: [
        expect.objectContaining({ criterion: "turquoise", score: 1, reason: "color present", model: beam.defaultJudgeModel }),
        expect.objectContaining({ criterion: "observatory", score: 0.5, reason: "indirect" }),
      ] }, scores: { beam: 0.75 },
    });
    expect(read("summary.json")).toMatchObject({ comparable: false, beamScore: { overall: 0.75, byType: { information_extraction: 0.75 } },
      usage: { judge: { promptTokens: 20, completionTokens: 4 } },
      comparableBlockers: expect.arrayContaining(["endpoint answered with a judge model other than the standard judge"]) });
    expect(summarizeBeam([receipt, { ...receipt, scores: { beam: 0.25 } },
      { ...receipt, groupKey: "other", scores: { beam: 1 } },
      { ...receipt, questionType: "event_ordering", scores: { beam: 0.25 } },
    ])).toEqual({ overall: 0.5, byType: { information_extraction: 0.75, event_ordering: 0.25 } });
    expect(summarizeBeam([{ ...receipt, status: "error" }]).overall).toBeNull();
  });
});

describe("LongMemEval QA prompts", () => {
  it("fills positional templates exactly once without re-expanding values", () => {
    expect(fill("{} and {}", ["{}", "b"])).toBe("{} and b");
    expect(() => fill("{} {}", ["a"])).toThrow();
    expect(() => fill("{}", ["a", "b"])).toThrow();
  });

  it("selects the official judge prompt by task and abstention", () => {
    expect(longMemEvalJudgeTemplate(item()).template).toBe(LONGMEMEVAL_JUDGE.standard);
    expect(longMemEvalJudgeTemplate(item({ type: "temporal-reasoning" })).template).toContain("off-by-one");
    expect(longMemEvalJudgeTemplate(item({ type: "knowledge-update" })).id).toBe("knowledge-update");
    expect(longMemEvalJudgeTemplate(item({ type: "single-session-preference" })).template).toContain("Rubric:");
    expect(longMemEvalJudgeTemplate(item({ id: "q_abs", type: "multi-session" })).id).toBe("abstention");
    expect(() => longMemEvalJudgeTemplate(item({ type: "unknown" }))).toThrow(/No official/);
  });

  it("renders retrieved sessions by date with the question date", () => {
    const bench = longMemEval({ cot: false });
    const prompt = bench.reader(item(), [
      { sessionId: "a", timestamp: "2023/05/02", content: "later" },
      { sessionId: "b", timestamp: "2023/05/01", content: "earlier" },
    ]).text;
    expect(prompt.indexOf("earlier")).toBeLessThan(prompt.indexOf("later"));
    expect(prompt).toContain("### Session 1:\nSession Date: 2023/05/01\nSession Content:\nearlier");
    expect(prompt).toContain("Current Date: 2023/05/30 (Tue) 10:00\nQuestion: Where did I park?\nAnswer:");
    expect(longMemEval({ cot: true }).reader(item(), []).text).toContain("Answer (step by step):");
  });

  it("labels like the official scorer", () => {
    const bench = longMemEval({ cot: false });
    expect(bench.parseJudge("Yes.")).toBe(true);
    expect(bench.parseJudge("no")).toBe(false);
  });
});

describe("LoCoMo scoring", () => {
  it("orders retrieved sessions chronologically, not by clock text", () => {
    expect(dateSortKey("1:56 pm on 8 May, 2023")).toBe("2023/05/08 13:56");
    expect(dateSortKey("12:05 am on 1 January, 2024")).toBe("2024/01/01 00:05");
    expect(dateSortKey("2023/05/20 (Sat) 02:21")).toBe("2023/05/20 (Sat) 02:21");
    const history = locomoHistory([
      { sessionId: "late", timestamp: "1:14 pm on 25 May, 2023", content: "late" },
      { sessionId: "early", timestamp: "1:56 pm on 8 May, 2023", content: "early" },
    ]);
    expect(history.indexOf("early")).toBeLessThan(history.indexOf("late"));
  });

  it("asks the LoCoMo reader for complete answers grounded in the dated sessions", () => {
    const prompt = locomo().reader(item({ question: "Which sports did Ann play?", speakers: ["Ann", "Bo"] }), [
      { sessionId: "b", timestamp: "2:00 pm on 9 May, 2023", content: "Bo: We played tennis yesterday." },
      { sessionId: "a", timestamp: "1:56 pm on 8 May, 2023", content: "Ann: I played football." },
    ]);
    expect(prompt.id).toBe("locomo-reader-v2");
    expect(prompt.text).toContain("between Ann and Bo");
    expect(prompt.text).toContain("enumerate every distinct matching item or event across the sessions");
    expect(prompt.text).toContain("Resolve relative time expressions against the date of the session");
    expect(prompt.text).toContain("use well-supported inference and common knowledge");
    expect(prompt.text).toContain('Say "not mentioned" only if there is no relevant evidence at all.');
    expect(prompt.text).toContain("Give the shortest complete answer.");
    expect(prompt.text).not.toContain("5-6 words");
    expect(prompt.text).toContain("[Session date: 1:56 pm on 8 May, 2023]\nAnn: I played football.");
    expect(prompt.text).toContain("[Session date: 2:00 pm on 9 May, 2023]\nBo: We played tennis yesterday.");
    expect(prompt.text).toContain("Question: Which sports did Ann play?");
  });

  it("normalizes and scores F1 like the reference evaluator", () => {
    expect(normalizeAnswer("The cat, and a Dog!")).toBe("cat dog");
    expect(tokenF1("running dogs", "dog runs")).toBe(1);
    expect(tokenF1("blue", "red")).toBe(0);
    expect(locomoF1(1, "Paris, Rome", "Rome, Paris")).toBe(1);
    expect(locomoF1(1, "Paris", "Rome, Paris")).toBe(0.5);
    expect(locomoF1(3, "liberal", "liberal; because she said so")).toBe(1);
    expect(locomoF1(5, "That is not mentioned.", ADVERSARIAL_GOLD)).toBe(1);
    expect(locomoF1(5, "self-care", ADVERSARIAL_GOLD)).toBe(0);
  });

  it("parses the standard JSON judge and rejects malformed output", () => {
    expect(parseLabel('Reasoning first. {"label": "CORRECT"}')).toBe(true);
    expect(parseLabel('{"label":"WRONG"}')).toBe(false);
    expect(() => parseLabel("CORRECT")).toThrow(/no JSON/);
    expect(() => parseLabel('{"label":"MAYBE"}')).toThrow(/unknown label/);
  });

  it("fills the judge template with the gold and generated answers", () => {
    const prompt = locomo().judge(item({ answer: "7 May 2023" }), "May 7th").text;
    expect(prompt).toContain("Gold answer: 7 May 2023\nGenerated answer: May 7th");
    expect(prompt).not.toMatch(/\{(question|gold_answer|generated_answer)\}/);
  });

  function locomoFile(): string {
    const path = join(temporary(), "locomo.json");
    writeFileSync(path, JSON.stringify([{
      sample_id: "conv-1",
      conversation: {
        speaker_a: "Ann", speaker_b: "Bo",
        session_1_date_time: "1:56 pm on 8 May, 2023",
        session_1: [{ speaker: "Ann", dia_id: "D1:1", text: "I went to a support group." }],
        session_2_date_time: "2:00 pm on 9 May, 2023",
        session_2: [{ speaker: "Bo", dia_id: "D2:1", text: "Look", blip_caption: "a photo of a lake" }],
      },
      qa: [
        { question: "When did Ann go?", answer: "7 May 2023", evidence: ["D1:1"], category: 2 },
        { question: "How many?", answer: 2, evidence: ["D1:1; D2:1", "D9:9", "D"], category: 1 },
        { question: "What did Bo realize?", adversarial_answer: "x", evidence: ["D2:1"], category: 5 },
      ],
    }]));
    return path;
  }

  it("loads sessions, evidence and categories", () => {
    const items = loadLocomo(locomoFile(), { includeAdversarial: false });
    expect(items.map((i) => i.type)).toEqual(["temporal", "multi-hop"]);
    expect(items[1].answer).toBe("2");
    expect(items[1].goldSessionIds).toHaveLength(2);
    expect(items[1].unresolvedEvidence).toEqual(["D9:9", "D"]);
    expect(items[0].unresolvedEvidence).toBeUndefined();
    expect(items[0].haystack[1].content).toBe("Bo: Look [shares an image: a photo of a lake]");
    expect(items[0].haystack[0].timestamp).toBe("1:56 pm on 8 May, 2023");
    expect(items.every((i) => i.groupKey === "conv-1" && i.haystack === items[0].haystack)).toBe(true);
    const all = loadLocomo(locomoFile(), { includeAdversarial: true });
    expect(all[2]).toMatchObject({ type: "adversarial", answer: ADVERSARIAL_GOLD, answerability: "unanswerable", goldSessionIds: [] });
  });

  it("filters LoCoMo categories before stratifying and limiting the pinned selection shape", async () => {
    const data = locomoFile();
    const fixture = JSON.parse(readFileSync(data, "utf8"));
    fixture[0].qa.push(
      { category: 1, question: "What did Ann and Bo do?", answer: "A support group and a photo" },
      { category: 3, question: "Where might Bo have been?", answer: "A lake" },
    );
    writeFileSync(data, JSON.stringify(fixture));
    const out = join(temporary(), "out");
    await runQaCommand("locomo", [
      "--data", data, "--offline", "--allow-unpinned", "--mock", "--adapter", "bm25", "--out", out,
      "--include-adversarial", "--categories", "1,3", "--stratify", "1", "--limit", "2", "--locomo-reader", "v1",
    ]);
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    expect(manifest.selection).toEqual({
      categories: [1, 3], stratify: 1, limit: 2, full: false, questions: 2, selectedQuestionIds: ["conv-1:1", "conv-1:4"],
    });
    const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
    expect(summary.comparableBlockers).toContain("subset of the benchmark questions");
    expect(manifest.reader.promptSource).toContain("locomo-reader-v1");
    expect(summary.comparableBlockers).not.toContain("locomo-reader-v2 differs from the standard LoCoMo reader prompt");
  });

  it("rejects malformed, non-LoCoMo and non-opted-in adversarial category selections", async () => {
    await expect(runQaCommand("locomo", ["--categories", "1,"])).rejects.toThrow(/comma-separated list/);
    await expect(runQaCommand("longmemeval-s", ["--categories", "1"])).rejects.toThrow(/LoCoMo only/);
    await expect(runQaCommand("locomo", ["--categories", "5"])).rejects.toThrow(/requires --include-adversarial/);
  });

  it("treats an explicit selection of every default LoCoMo category as full", async () => {
    const data = locomoFile();
    const fixture = JSON.parse(readFileSync(data, "utf8"));
    fixture[0].qa.push(
      { category: 3, question: "Where might Bo have been?", answer: "A lake" },
      { category: 4, question: "What did Ann attend?", answer: "A support group" },
    );
    writeFileSync(data, JSON.stringify(fixture));
    const out = join(temporary(), "out");
    await runQaCommand("locomo", [
      "--data", data, "--offline", "--allow-unpinned", "--mock", "--adapter", "bm25", "--out", out,
      "--categories", "4,1,3,2,1",
    ]);
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    expect(manifest.selection).toEqual({
      categories: [4, 1, 3, 2], full: true, questions: 4, selectedQuestionIds: ["conv-1:0", "conv-1:1", "conv-1:3", "conv-1:4"],
    });
    const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
    expect(summary.comparableBlockers).not.toContain("subset of the benchmark questions");
  });

  it("records both category and type filters as a subset", async () => {
    const out = join(temporary(), "out");
    await runQaCommand("locomo", [
      "--data", locomoFile(), "--offline", "--allow-unpinned", "--mock", "--adapter", "bm25", "--out", out,
      "--categories", "1,2,3,4", "--types", "multi-hop", "--locomo-reader", "v1",
    ]);
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    expect(manifest.selection).toEqual({
      categories: [1, 2, 3, 4], types: ["multi-hop"], full: false, questions: 1, selectedQuestionIds: ["conv-1:1"],
    });
    expect(manifest.reader.promptSource).toContain("locomo-reader-v1");
    const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
    expect(summary.comparableBlockers).toContain("subset of the benchmark questions");
  });

  it("rejects unsupported reader versions or a LoCoMo reader option for another benchmark", async () => {
    await expect(runQaCommand("locomo", ["--locomo-reader", "v3"])).rejects.toThrow(/must be v1 or v2/);
    await expect(runQaCommand("longmemeval-s", ["--locomo-reader", "v1"])).rejects.toThrow(/LoCoMo only/);
  });
});

describe("QA pipeline receipts", () => {
  it.each([
    { name: "standard settings", reason: null },
    { name: "non-standard k", k: 1, reason: "retrieval k differs from the standard k=10" },
    { name: "reader of choice on a provider API", reader: "claude-opus-5-5", reported: "claude-opus-5-5", reason: null },
    { name: "substituted reader", reported: "other", reason: "endpoint answered with a reader model other than the requested reader" },
    { name: "alias answered by its dated snapshot", reader: "gpt-4o-mini", reported: "gpt-4o-mini-2024-07-18", reason: null },
    { name: "alias answered by another model", reader: "gpt-4o", reported: "gpt-4o-mini-2024-07-18",
      reason: "endpoint answered with a reader model other than the requested reader" },
    { name: "non-standard reader off the provider APIs", reader: "other", reported: "other", endpoint: "https://example.test/v1",
      reason: ["reader model differs from the standard reader",
        "endpoint answered with a reader model other than the standard reader", "uses a non-standard model endpoint"] },
    { name: "custom endpoint", endpoint: "https://example.test/v1", reason: "uses a non-standard model endpoint" },
    { name: "official chain-of-thought prompt", cot: true, reason: null },
    { name: "official reading notes", con: true, reason: null },
    { name: "notes answered by another model", con: true, noteReported: "other",
      reason: "endpoint answered with a note model other than the requested note model" },
    { name: "custom endpoint substituting the reader for notes", con: true, endpoint: "https://example.test/v1",
      noteModel: "claude-haiku-5-5", noteReported: "gpt-4o-2024-08-06",
      reason: ["endpoint answered with a note model other than the requested note model", "uses a non-standard model endpoint"] },
    { name: "revised LoCoMo reader", locomoRun: true, reason: null },
    { name: "adversarial LoCoMo", locomoRun: true, adversarial: true, reason: "includes LoCoMo adversarial questions" },
  ])("assesses comparability with $name", async ({ k, reader, reported, noteModel, noteReported, endpoint, cot, con, adversarial, locomoRun, reason }) => {
    const benchmark = locomoRun ? locomo() : longMemEval({ cot: cot ?? false, ...(con ? { historyFormat: "json", con } : {}) });
    const client: ChatClient = {
      endpoint: endpoint ?? DEFAULT_BASE_URL,
      async complete(request) {
        if (request.prompt.startsWith("I will give you a chat history")) {
          return { text: "note", responseModel: noteReported ?? benchmark.defaultReaderModel, usage: null, requestId: null, latencyMs: 1, attempts: 1 };
        }
        const isReader = request.maxTokens === benchmark.readerMaxTokens && (!locomoRun || !request.json);
        return {
          text: isReader ? "Lot B" : locomoRun ? '{"label":"CORRECT"}' : "yes",
          responseModel: isReader ? reported ?? benchmark.defaultReaderModel : benchmark.defaultJudgeModel,
          usage: null, requestId: null, latencyMs: 1, attempts: 1,
        };
      },
    };
    const run = options({
      benchmark, client, noteModel, k: k ?? 10, readerModel: reader ?? benchmark.defaultReaderModel,
      judgeModel: benchmark.defaultJudgeModel, items: [item(adversarial ? { category: 5 } : con ? { haystack: item().haystack.map((s) => ({ ...s,
        turns: [{ role: "user", content: s.content }] })) } : {})],
    });
    await runQa(run);
    const manifest = JSON.parse(readFileSync(join(run.outDir, "manifest.json"), "utf8"));
    const source = manifest.source;
    const summary = JSON.parse(readFileSync(join(run.outDir, "summary.json"), "utf8"));
    const blockers = [source.dirty && "uncommitted changes in the working tree",
      locomoRun && "locomo-reader-v2 differs from the standard LoCoMo reader prompt", ...[reason].flat()].filter(Boolean);
    expect(summary).toMatchObject({ completed: 1, failed: 0, comparable: blockers.length === 0, comparableBlockers: blockers });
    if (locomoRun) expect(manifest.reader.promptSource).toContain("agentmemory locomo-reader-v2");
  });

  it("writes manifest, per-question receipts, official hypotheses and summary", async () => {
    const client = scripted(["Lot B", "yes"]);
    const run = options({ client });
    const [receipt] = await runQa(run);
    expect(receipt).toMatchObject({ status: "ok", correct: true, goldAnswer: "Lot B" });
    expect(receipt.retrieval.sessions.map((s) => [s.rank, s.sessionId, s.gold])).toEqual([[1, "a", false], [2, "b", true]]);
    expect(receipt.retrieval).toMatchObject({ hit: true, recallAll: true });
    expect(receipt.reader).toMatchObject({ model: "reader-1", responseModel: "reader-1-snapshot", output: "Lot B" });
    expect(receipt.reader!.promptSha256).toBe(createHash("sha256").update(client.prompts[0]).digest("hex"));
    expect(receipt.judge).toMatchObject({ model: "gpt-4o-2024-08-06", output: "yes", correct: true, promptId: "longmemeval-judge-standard" });
    expect(client.prompts[1]).toContain("Model Response: Lot B");
    const manifest = JSON.parse(readFileSync(join(run.outDir, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ benchmark: "longmemeval-s", dataset, mock: false,
      command: { invocation: "npm run eval:longmemeval:qa" }, reader: { model: "reader-1" }, judge: { model: "gpt-4o-2024-08-06" } });
    expect(manifest.reader.request).toEqual({ temperature: 0, max_tokens: 500 });
    const reasoning = options({ readerModel: "o3-mini" });
    await runQa(reasoning);
    expect(JSON.parse(readFileSync(join(reasoning.outDir, "manifest.json"), "utf8")).reader.request)
      .toEqual({ max_completion_tokens: 500 + 4096 });
    expect(manifest.source).toHaveProperty("revision");
    expect(manifest.source).toHaveProperty("dirty");
    expect(readFileSync(join(run.outDir, "hypotheses.jsonl"), "utf8")).toBe('{"question_id":"q1","hypothesis":"Lot B"}\n');
    const summary = JSON.parse(readFileSync(join(run.outDir, "summary.json"), "utf8"));
    expect(summary).toMatchObject({ planned: 1, completed: 1, correct: 1, accuracy: 1 });
    expect(typeof summary.comparable).toBe("boolean");
    expect(summary.comparableBlockers).toContain("endpoint answered with a judge model other than the standard judge");
  });

  it("records the failing phase, counts errors as wrong and redacts secrets", async () => {
    const run = options({ client: scripted(["Lot B", new Error("boom Bearer sk-live-secret123")]) });
    const [receipt] = await runQa(run);
    expect(receipt).toMatchObject({ status: "error", phase: "judge", correct: false });
    expect(receipt.error).not.toContain("secret123");
    const raw = readFileSync(join(run.outDir, "receipts.ndjson"), "utf8");
    expect(raw).not.toContain("sk-live");
    const summary = JSON.parse(readFileSync(join(run.outDir, "summary.json"), "utf8"));
    expect(summary).toMatchObject({ failed: 1, accuracy: 0, comparable: false });
    expect(summary.comparableBlockers).toContain("failed questions");
  });

  it("rejects adapters that return sources outside the case", async () => {
    const [receipt] = await runQa(options({ adapter: fixedAdapter(["zzz"]) }));
    expect(receipt).toMatchObject({ status: "error", phase: "retrieve" });
  });

  it("ingests each LoCoMo conversation once and blocks comparability for mock or non-standard runs", async () => {
    const init = vi.fn(async () => ({}));
    const adapter: Adapter = { ...fixedAdapter(["b"]), init };
    const items = [item({ id: "c:0", groupKey: "c" }), item({ id: "c:1", groupKey: "c", category: 4, type: "single-hop" })];
    const run = options({ benchmark: locomo(), items, adapter, mock: true, judgeModel: "other",
      client: scripted(["Lot B", '{"label":"CORRECT"}', "Lot B", '{"label":"CORRECT"}']), concurrency: 1 });
    const receipts = await runQa(run);
    expect(init).toHaveBeenCalledTimes(1);
    expect(receipts.map((r) => r.scores.f1)).toEqual([1, 1]);
    const summary = JSON.parse(readFileSync(join(run.outDir, "summary.json"), "utf8"));
    expect(summary.comparableBlockers).toEqual(expect.arrayContaining(["mock reader and judge", "judge model differs from the standard judge"]));
  });

  it("refuses to reuse a non-empty output directory", async () => {
    const run = options({});
    await runQa(run);
    await expect(runQa({ ...run, client: scripted(["Lot B", "yes"]) })).rejects.toThrow(/not empty/);
  });
});

describe("chat client", () => {
  it("refuses to send the key over plaintext http except to loopback", () => {
    expect(() => createChatClient({ apiKey: "k", baseUrl: "http://gateway.example/v1" })).toThrow(/https/);
    expect(createChatClient({ apiKey: "k", baseUrl: "http://127.0.0.1:9/v1" }).endpoint).toBe("http://127.0.0.1:9/v1");
  });

  it("requires an API key for real runs", () => {
    expect(() => chatClientFromEnv({})).toThrow(/OPENAI_API_KEY is required/);
  });

  it("builds a separate reader client only from READER_BASE_URL and READER_API_KEY", () => {
    expect(readerClientFromEnv({})).toBeNull();
    expect(() => readerClientFromEnv({ READER_API_KEY: "k" })).toThrow(/READER_BASE_URL/);
    expect(() => readerClientFromEnv({ READER_BASE_URL: "https://api.anthropic.com/v1" })).toThrow(/READER_API_KEY/);
    expect(readerClientFromEnv({ READER_BASE_URL: "https://api.anthropic.com/v1/", READER_API_KEY: "k" })?.endpoint)
      .toBe("https://api.anthropic.com/v1");
  });

  it("gives thinking Claude models a thinking allowance and no temperature", () => {
    expect(requestSettings("claude-opus-5-5", 0, 500)).toEqual({ max_tokens: 500 + 4096 });
    expect(requestSettings("anthropic/claude-opus-4-8", 0, 500)).toEqual({ max_tokens: 500 });
    expect(requestSettings("claude-sonnet-5", 0, 500)).toEqual({ max_tokens: 500 + 4096 });
    expect(requestSettings("claude-haiku-4-5-20251001", 0, 500)).toEqual({ temperature: 0, max_tokens: 500 });
    expect(requestSettings("gpt-4o-mini-2024-07-18", 0, 500)).toEqual({ temperature: 0, max_tokens: 500 });
  });

  it("sends reader calls to the reader client and judge calls to the main client", async () => {
    const reader = scripted(["Lot B"]);
    const judge = scripted(["yes"]);
    const run = options({ client: judge, readerClient: { ...reader, endpoint: "https://reader.test/v1" } });
    const [receipt] = await runQa(run);
    expect(receipt).toMatchObject({ status: "ok", correct: true });
    expect(reader.prompts).toHaveLength(1);
    expect(judge.prompts).toHaveLength(1);
    expect(judge.prompts[0]).toContain("Model Response: Lot B");
    const manifest = JSON.parse(readFileSync(join(run.outDir, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ endpoint: judge.endpoint, readerEndpoint: "https://reader.test/v1" });
    const summary = JSON.parse(readFileSync(join(run.outDir, "summary.json"), "utf8"));
    expect(summary.comparableBlockers).toContain("reader uses a non-standard model endpoint");
  });

  it("counts a reader of choice on the Anthropic API and records its model", async () => {
    const reader = scripted(["Lot B"]);
    const run = options({ client: scripted(["yes"]), readerModel: "claude-opus-5-5",
      readerClient: { endpoint: "https://api.anthropic.com/v1", complete: async (request) => ({ ...(await reader.complete(request)), responseModel: "claude-opus-5-5" }) } });
    await runQa(run);
    const summary = JSON.parse(readFileSync(join(run.outDir, "summary.json"), "utf8"));
    expect(summary).toMatchObject({ readerModel: "claude-opus-5-5", readerResponseModels: ["claude-opus-5-5"] });
    expect(summary.comparableBlockers).not.toEqual(expect.arrayContaining([expect.stringMatching(/reader/)]));
  });

  it("retries rate limits and returns the response model and usage", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "retry-after": "0" } }))
      .mockResolvedValueOnce(Response.json({ id: "r1", model: "gpt-4o-2024-08-06",
        choices: [{ message: { content: "yes" } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }));
    const client = createChatClient({ apiKey: "k", baseUrl: "https://user:pw@api.test/v1/?x=1", fetchImpl, sleep: async () => {} });
    const result = await client.complete({ model: "gpt-4o", prompt: "p", temperature: 0, maxTokens: 10, json: true });
    expect(result).toMatchObject({ text: "yes", responseModel: "gpt-4o-2024-08-06", requestId: "r1", attempts: 2,
      usage: { promptTokens: 5, completionTokens: 1 } });
    expect(client.endpoint).toBe("https://api.test/v1");
    expect(fetchImpl.mock.calls[0][0]).toBe("https://api.test/v1/chat/completions?x=1");
    const body = JSON.parse(fetchImpl.mock.calls[1][1].body);
    expect(body).toMatchObject({ model: "gpt-4o", temperature: 0, max_tokens: 10, response_format: { type: "json_object" } });
  });

  it("fails fast on client errors and malformed bodies without leaking keys", async () => {
    const client = createChatClient({ apiKey: "k", baseUrl: "https://api.test/v1", sleep: async () => {},
      fetchImpl: vi.fn().mockResolvedValue(new Response("bad key sk-abcdef123", { status: 401 })) });
    await expect(client.complete({ model: "m", prompt: "p", temperature: 0, maxTokens: 1 })).rejects.toThrow(/HTTP 401: bad key \[redacted\]/);
    const malformed = createChatClient({ apiKey: "k", baseUrl: "https://api.test/v1",
      fetchImpl: vi.fn().mockResolvedValue(Response.json({ choices: [] })) });
    await expect(malformed.complete({ model: "m", prompt: "p", temperature: 0, maxTokens: 1 })).rejects.toThrow(/no message content/);
  });

  it("talks to the keyless mock server end to end", async () => {
    const server = await startMockServer();
    try {
      const client = createChatClient({ apiKey: "mock", baseUrl: server.baseUrl });
      const judge = await client.complete({ model: "j", prompt: fill(LONGMEMEVAL_JUDGE.standard, ["q", "Lot B", "It was lot b."]),
        temperature: 0, maxTokens: 10 });
      expect(judge).toMatchObject({ text: "yes", responseModel: "mock:j" });
      expect(server.requests).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("mock reader extracts the most relevant line", () => {
    const prompt = longMemEval({ cot: false }).reader(item(), [{ sessionId: "b", content: "[user] noise\n[user] Where to park: Lot B" }]).text;
    expect(mockReply(prompt)).toBe("[user] Where to park: Lot B");
  });
});

describe("dataset pinning", () => {
  const content = "[1]";
  const spec = (sha256: string, path: string): DatasetSpec => ({ name: "fixture", url: "https://example.test/d.json", revision: "r",
    file: "d.json", sha256, bytes: content.length, defaultPath: path });
  const digest = createHash("sha256").update(content).digest("hex");

  function interruptedResponse(error: Error): Response {
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from("partial data")); },
      pull(controller) { setImmediate(() => controller.error(error)); },
    }));
  }

  it("downloads, verifies and records the dataset", async () => {
    const path = join(temporary(), "nested", "d.json");
    const fetchImpl = vi.fn().mockResolvedValue(new Response(content));
    const receipt = await ensureDataset(spec(digest, path), path, { download: true, allowUnpinned: false, fetchImpl });
    expect(receipt).toMatchObject({ sha256: digest, pinned: true, downloaded: true, bytes: 3 });
    expect(readFileSync(path, "utf8")).toBe(content);
  });

  it("retries a temporary dataset outage without caching the error page", async () => {
    const path = join(temporary(), "d.json");
    const unavailable = new Response("Unavailable", { status: 503, headers: { "Retry-After": "0" } });
    const fetchImpl = vi.fn().mockResolvedValueOnce(unavailable).mockResolvedValueOnce(new Response(content));
    const options = { download: true, allowUnpinned: false, fetchImpl };
    await expect(ensureDataset(spec(digest, path), path, options)).resolves.toMatchObject({ pinned: true, downloaded: true });
    await expect(ensureDataset(spec(digest, path), path, options)).resolves.toMatchObject({ pinned: true, downloaded: false });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(unavailable.bodyUsed).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(content);
  });

  it("retries a Node fetch failure caused by EPIPE", async () => {
    const path = join(temporary(), "d.json");
    const cause = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const fetchImpl = vi.fn().mockRejectedValueOnce(new TypeError("fetch failed", { cause }))
      .mockResolvedValueOnce(new Response(content));
    const wait = vi.fn(async () => {});
    await expect(ensureDataset(spec(digest, path), path, { download: true, allowUnpinned: false, fetchImpl, wait }))
      .resolves.toMatchObject({ pinned: true, downloaded: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(wait.mock.calls).toEqual([[1000]]);
  });

  it("restarts a truncated response without retaining bytes from the failed attempt", async () => {
    const dir = temporary();
    const path = join(dir, "d.json");
    const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
    const fetchImpl = vi.fn().mockResolvedValueOnce(interruptedResponse(new TypeError("terminated", { cause })))
      .mockResolvedValueOnce(new Response(content));
    const options = { download: true, allowUnpinned: false, fetchImpl, wait: async () => {} };
    await expect(ensureDataset(spec(digest, path), path, options))
      .resolves.toMatchObject({ sha256: digest, bytes: content.length, pinned: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(readFileSync(path, "utf8")).toBe(content);
    expect(readdirSync(dir)).toEqual(["d.json"]);
  });

  it("shares three attempts across transport and HTTP failures and removes the last partial file", async () => {
    const dir = temporary();
    const path = join(dir, "d.json");
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const fetchImpl = vi.fn().mockRejectedValueOnce(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503, headers: { "Retry-After": "0" } }))
      .mockResolvedValueOnce(interruptedResponse(reset));
    const wait = vi.fn(async () => {});
    await expect(ensureDataset(spec(digest, path), path, { download: true, allowUnpinned: false, fetchImpl, wait }))
      .rejects.toMatchObject({ message: expect.stringMatching(/fixture.*d\.json.*ECONNRESET/), cause: reset });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls).toEqual([[1000], [0]]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("leaves no pending file creation when the body fails before its first chunk", async () => {
    const dir = temporary();
    const path = join(dir, "d.json");
    const failure = new Error("body unavailable");
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.error(failure); },
    })));
    await expect(ensureDataset(spec(digest, path), path, { download: true, allowUnpinned: false, fetchImpl }))
      .rejects.toBe(failure);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await readdir(dir)).toEqual([]);
  });

  it("surfaces a permanent fetch error without retrying", async () => {
    const dir = temporary();
    const path = join(dir, "d.json");
    const cause = Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" });
    const error = new TypeError("fetch failed", { cause });
    const fetchImpl = vi.fn().mockRejectedValue(error);
    const wait = vi.fn(async () => {});
    await expect(ensureDataset(spec(digest, path), path, { download: true, allowUnpinned: false, fetchImpl, wait }))
      .rejects.toBe(error);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([[404, 1], [429, 3], [503, 3]])("bounds HTTP %i failures and leaves no partial file", async (status, calls) => {
    const dir = temporary();
    const path = join(dir, "d.json");
    const fetchImpl = vi.fn(async () => new Response("failed", { status, headers: { "Retry-After": "0" } }));
    await expect(ensureDataset(spec(digest, path), path, { download: true, allowUnpinned: false, fetchImpl }))
      .rejects.toThrow("HTTP " + status);
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("rejects a mismatched download or local file unless explicitly allowed", async () => {
    const path = join(temporary(), "d.json");
    const fetchImpl = vi.fn().mockResolvedValue(new Response(content));
    await expect(ensureDataset(spec("0".repeat(64), path), path, { download: true, allowUnpinned: false, fetchImpl }))
      .rejects.toThrow(/download has SHA256/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    writeFileSync(path, content);
    await expect(ensureDataset(spec("0".repeat(64), path), path, { download: false, allowUnpinned: false })).rejects.toThrow(/--allow-unpinned/);
    const receipt = await ensureDataset(spec("0".repeat(64), path), path, { download: false, allowUnpinned: true });
    expect(receipt.pinned).toBe(false);
    await expect(ensureDataset(spec(digest, join(temporary(), "missing.json")), join(temporary(), "missing.json"),
      { download: false, allowUnpinned: false })).rejects.toThrow(/not found/);
  });
});

describe("review fixes", () => {
  it("stems LoCoMo tokens with NLTK's Porter stemmer", () => {
    expect(["adoption", "adopt", "skies", "dying", "generously", "hopping", "relational", "ponies"].map(porterStem))
      .toEqual(["adopt", "adopt", "sky", "die", "gener", "hop", "relat", "poni"]);
    expect(tokenF1("adoption", "adopt")).toBe(1);
    expect(porterStem("constructor")).toBe("constructor");
    expect(tokenF1("constructor", "constructors")).toBe(1);
  });

  it("preserves Porter suffix precedence and handles arbitrarily long runs of y", () => {
    expect(["conditional", "formalization", "analogy", "triplicate", "hopeful", "playing", "toys", "byyy"].map(porterStem))
      .toEqual(["condit", "formal", "analog", "triplic", "hope", "play", "toy", "byyi"]);
    const repeated = "y".repeat(32_768);
    expect(porterStem(repeated + "ness")).toBe(repeated);
  });

  it("scores F1 even when the judge call fails, and teardown failures count as wrong", async () => {
    const [failedJudge] = await runQa(options({ benchmark: locomo(), items: [item({ category: 2 })],
      client: scripted(["Lot B", new Error("judge down")]) }));
    expect(failedJudge).toMatchObject({ status: "error", phase: "judge", scores: { f1: 1 } });
    const adapter = { ...fixedAdapter(["a", "b"]), teardown: async () => { throw new Error("teardown failed"); } };
    const [tornDown] = await runQa(options({ adapter }));
    expect(tornDown).toMatchObject({ status: "error", phase: "teardown", correct: false });
    expect(tornDown.judge?.correct).toBe(true);
  });

  it("leaves retrieval metrics unscored when evidence could not be resolved", async () => {
    const [receipt] = await runQa(options({ items: [item({ unresolvedEvidence: ["D:11:26"] })] }));
    expect(receipt.retrieval).toMatchObject({ hit: null, recallAll: null, unresolvedEvidence: ["D:11:26"] });
  });

  it("scrubs the configured key from errors", async () => {
    const client = createChatClient({ apiKey: "vendor-token-123", baseUrl: "https://api.test/v1", sleep: async () => {},
      fetchImpl: vi.fn().mockResolvedValue(new Response("Invalid API key: vendor-token-123", { status: 401 })) });
    const error = await client.complete({ model: "m", prompt: "p", temperature: 0, maxTokens: 1 }).catch((e: Error) => e);
    expect(String(error)).not.toContain("vendor-token-123");
  });

  it("gives reasoning models a completion budget without temperature", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({ model: "x", choices: [{ message: { content: "ok" } }] });
    });
    const client = createChatClient({ apiKey: "k", baseUrl: "https://api.test/v1", fetchImpl: fetchImpl as unknown as typeof fetch });
    for (const model of ["o3-mini", "openai/o4-mini", "gpt-5", "gpt-4o-mini"]) await client.complete({ model, prompt: "p", temperature: 0, maxTokens: 10 });
    expect(bodies.slice(0, 3).every((b) => !("temperature" in b) && !("max_tokens" in b) && b.max_completion_tokens === 4106)).toBe(true);
    expect(bodies[3]).toMatchObject({ temperature: 0, max_tokens: 10 });
  });

  it("fails a reasoning answer cut off by the completion budget", async () => {
    const truncated = () => Response.json({ model: "o3-mini", choices: [{ message: { content: "" }, finish_reason: "length" }] });
    const client = createChatClient({ apiKey: "k", baseUrl: "https://api.test/v1", fetchImpl: vi.fn().mockImplementation(async () => truncated()) });
    await expect(client.complete({ model: "o3-mini", prompt: "p", temperature: 0, maxTokens: 10 })).resolves.toMatchObject({ truncated: true });
    await expect(client.complete({ model: "claude-opus-5-5", prompt: "p", temperature: 0, maxTokens: 10 })).resolves.toMatchObject({ truncated: true });
    await expect(client.complete({ model: "gpt-4o-mini", prompt: "p", temperature: 0, maxTokens: 10 })).resolves.not.toHaveProperty("truncated");
    const reasoningReader: ChatClient = { endpoint: "https://api.test/v1", complete: async (request) => ({ text: "partial",
      responseModel: request.model, requestId: "r-cut", usage: { promptTokens: 5, completionTokens: 4106 }, latencyMs: 1, attempts: 1, truncated: true }) };
    const cut = options({ readerModel: "o3-mini", client: reasoningReader });
    const [receipt] = await runQa(cut);
    expect(receipt).toMatchObject({ status: "error", phase: "answer", correct: false,
      reader: { output: "partial", requestId: "r-cut", truncated: true, usage: { completionTokens: 4106 } } });
    expect(readFileSync(join(cut.outDir, "hypotheses.jsonl"), "utf8")).toBe('{"question_id":"q1","hypothesis":""}\n');
    const standard = createChatClient({ apiKey: "k", baseUrl: "https://api.test/v1",
      fetchImpl: vi.fn().mockResolvedValue(Response.json({ model: "gpt-4o", choices: [{ message: { content: "ye" }, finish_reason: "length" }] })) });
    await expect(standard.complete({ model: "gpt-4o", prompt: "p", temperature: 0, maxTokens: 1 })).resolves.not.toHaveProperty("truncated");
  });

  it("keeps an unpinned download only when allowed and leaves no partial files", async () => {
    const dir = temporary();
    const path = join(dir, "d.json");
    const spec: DatasetSpec = { name: "fixture", url: "https://example.test/d.json", revision: "r", file: "d.json",
      sha256: "0".repeat(64), bytes: 3, defaultPath: path };
    await expect(ensureDataset(spec, path, { download: true, allowUnpinned: false,
      fetchImpl: vi.fn().mockResolvedValue(new Response("[1]")) })).rejects.toThrow(/download has SHA256/);
    expect(readdirSync(dir)).toEqual([]);
    const receipt = await ensureDataset(spec, path, { download: true, allowUnpinned: true,
      fetchImpl: vi.fn().mockResolvedValue(new Response("[1]")) });
    expect(receipt).toMatchObject({ pinned: false, downloaded: true });
    expect(readdirSync(dir)).toEqual(["d.json"]);
  });
});

describe("LongMemEval official reader variants", () => {
  const turns = (text: string) => [{ role: "user", content: " " + text + " " }, { role: "assistant", content: "Noted." }];
  const withTurns = (): QaItem => item({ haystack: [
    { id: "a", timestamp: "2023/05/02 (Tue) 09:00", content: "[user] I like tea", turns: turns("I like tea") },
    { id: "b", timestamp: "2023/05/01 (Mon) 09:00", content: "[user] I parked in Lot B", turns: turns("I parked in Lot B") },
  ] });

  it("serializes like Python's json.dumps", () => {
    expect(pythonJsonDumps([{ role: "user", content: "café \"x\"\n\u{1F600}\u007f" }]))
      .toBe('[{"role": "user", "content": "caf\\u00e9 \\"x\\"\\n\\ud83d\\ude00\\u007f"}]');
  });

  it("renders nl and json session history like run_generation.py", () => {
    const contexts = withTurns().haystack.map((s) => ({ sessionId: s.id, timestamp: s.timestamp, content: s.content, turns: s.turns }));
    const nl = longMemEval({ cot: false }).reader(item(), contexts).text;
    expect(nl).toContain("### Session 1:\nSession Date: 2023/05/01 (Mon) 09:00\nSession Content:\n\n\nuser: I parked in Lot B\n\nassistant: Noted.\n");
    expect(nl).not.toContain("[user]");
    const json = longMemEval({ cot: false, historyFormat: "json" }).reader(item(), contexts).text;
    expect(json).toContain('Session Content:\n\n[{"role": "user", "content": " I parked in Lot B "}, {"role": "assistant", "content": "Noted."}]\n');
    expect(longMemEval({ cot: false }).readerMaxTokens).toBe(500);
    expect(longMemEval({ cot: true }).readerMaxTokens).toBe(800);
    expect(() => longMemEval({ cot: false, con: true })).toThrow(/json/);
  });

  it("repeats a session recorded on several dates once per date, like the official haystack", () => {
    const [first] = withTurns().haystack;
    const repeated = { sessionId: first.id, timestamp: "2023/05/01 (Mon) 09:00", additionalTimestamps: ["2023/05/09 (Tue) 10:00"],
      content: first.content, turns: first.turns };
    const nl = longMemEval({ cot: false }).reader(item(), [repeated]).text;
    expect(nl).toContain("### Session 1:\nSession Date: 2023/05/01 (Mon) 09:00");
    expect(nl).toContain("### Session 2:\nSession Date: 2023/05/09 (Tue) 10:00\nSession Content:\n\n\nuser: " + first.turns![0].content.trim());
  });

  it("writes a reading note per retrieved session and answers from the notes", async () => {
    const client = scripted(["note on tea", "note on Lot B", "Lot B", "yes"]);
    const run = options({ benchmark: longMemEval({ cot: false, historyFormat: "json", con: true }), items: [withTurns()], client, concurrency: 1 });
    const [receipt] = await runQa(run);
    expect(receipt).toMatchObject({ status: "ok", correct: true });
    expect(receipt.notes?.map((n) => n.output)).toEqual(["note on tea", "note on Lot B"]);
    expect(client.prompts[0]).toMatch(/^I will give you a chat history between you and a user/);
    expect(client.prompts[0]).toContain('Session Date: 2023/05/02 (Tue) 09:00\nSession Content:\n[{"role": "user", "content": " I like tea "}');
    expect(client.prompts[0]).toContain("Question Date: 2023/05/30 (Tue) 10:00\nQuestion: Where did I park?\nExtracted note");
    const reader = client.prompts[2];
    expect(reader.indexOf('{"session_summary": "note on Lot B"}')).toBeLessThan(reader.indexOf('{"session_summary": "note on tea"}'));
    expect(reader).not.toContain("I parked in Lot B");
    const manifest = JSON.parse(readFileSync(join(run.outDir, "manifest.json"), "utf8"));
    expect(manifest.reader.notes).toEqual({ model: "reader-1", maxTokens: 500, request: { temperature: 0, max_tokens: 500 } });
    expect(manifest.reader).toMatchObject({ promptSource: expect.stringContaining("json history, chain-of-note"), mode: "non-cot, json history, chain-of-note" });
    const summary = JSON.parse(readFileSync(join(run.outDir, "summary.json"), "utf8"));
    expect(summary.usage.notes).toEqual({ promptTokens: 20, completionTokens: 4 });
    expect(summary.readerMode).toBe("non-cot, json history, chain-of-note");
    expect(summary.comparableBlockers).not.toEqual(expect.arrayContaining([expect.stringMatching(/chain-of|json|prompt/)]));
  });

  it("writes a separate reading note for each date a session was recorded on", async () => {
    const [first] = withTurns().haystack;
    const repeated = item({ haystack: [{ ...first, timestamp: "2023/05/01 (Mon) 09:00", additionalTimestamps: ["2023/05/09 (Tue) 10:00"] }] });
    const client = scripted(["note May 1", "note May 9", "tea", "yes"]);
    const [receipt] = await runQa(options({ benchmark: longMemEval({ cot: false, historyFormat: "json", con: true }), items: [repeated],
      adapter: fixedAdapter(["a"]), k: 1, client, concurrency: 1 }));
    expect(receipt).toMatchObject({ status: "ok" });
    expect(client.prompts[0]).toContain("Session Date: 2023/05/01 (Mon) 09:00\n");
    expect(client.prompts[1]).toContain("Session Date: 2023/05/09 (Tue) 10:00\n");
    expect(client.prompts[2]).toContain('Session Date: 2023/05/01 (Mon) 09:00\nSession Content:\n\n{"session_summary": "note May 1"}');
    expect(client.prompts[2]).toContain('Session Date: 2023/05/09 (Tue) 10:00\nSession Content:\n\n{"session_summary": "note May 9"}');
  });

  it("writes reading notes with a separate note model", async () => {
    const client = scripted(["note on tea", "note on Lot B", "Lot B", "yes"]);
    const models: string[] = [];
    const complete: ChatClient["complete"] = (request) => { models.push(request.model); return client.complete(request); };
    const run = options({ benchmark: longMemEval({ cot: false, historyFormat: "json", con: true }), items: [withTurns()],
      readerModel: "claude-opus-5-5", noteModel: "claude-haiku-5-5", client: { ...client, complete }, concurrency: 1 });
    await runQa(run);
    expect(models.slice(0, 3)).toEqual(["claude-haiku-5-5", "claude-haiku-5-5", "claude-opus-5-5"]);
    const manifest = JSON.parse(readFileSync(join(run.outDir, "manifest.json"), "utf8"));
    expect(manifest.adapter.contextSource).toBe("reading notes for retrieved sessions, ordered by session date");
    expect(manifest.reader.notes).toMatchObject({ model: "claude-haiku-5-5", request: { max_tokens: 500 + 4096 } });
    const summary = JSON.parse(readFileSync(join(run.outDir, "summary.json"), "utf8"));
    expect(summary).toMatchObject({ noteModel: "claude-haiku-5-5", noteResponseModels: ["claude-haiku-5-5-snapshot"] });
    await expect(runQa(options({ noteModel: "claude-haiku-5-5" }))).rejects.toThrow(/note model/);
    await expect(runQaCommand("longmemeval-s", ["--note-model", "claude-haiku-5-5"])).rejects.toThrow(/needs --con/);
    await expect(runQaCommand("longmemeval-s", ["--con", "--history-format", "json", "--note-model", " "])).rejects.toThrow(/model name/);
  });

  it("keeps finished notes in the receipt when another note call fails", async () => {
    const [receipt] = await runQa(options({ benchmark: longMemEval({ cot: false, historyFormat: "json", con: true }),
      items: [withTurns()], client: scripted([new Error("note failed"), "note on Lot B"]) }));
    expect(receipt).toMatchObject({ status: "error", phase: "answer", reader: null });
    expect(receipt.notes?.map((n) => n.output)).toEqual(["note on Lot B"]);
  });

  it("fails the question when a reasoning-model note is cut off", async () => {
    const base = scripted(["partial", "note"]);
    const complete: ChatClient["complete"] = async (request) => ({ ...(await base.complete(request)), truncated: true });
    const [receipt] = await runQa(options({ benchmark: longMemEval({ cot: false, historyFormat: "json", con: true }),
      items: [withTurns()], readerModel: "o3-mini", client: { ...base, complete } }));
    expect(receipt).toMatchObject({ status: "error", phase: "answer", reader: null });
    expect(receipt.notes).toHaveLength(2);
  });
});
