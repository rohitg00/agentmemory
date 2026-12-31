import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as model from "../eval/runner/adapters/evidence-model.js";
import { contextAdapter } from "../eval/runner/qa/session-context.js";
import { prepareReaderVectors, semanticAdapter } from "../eval/runner/qa/compact-vectors.js";
import { loadLongMemEval } from "../eval/runner/load.js";
import { runQaCommand } from "../eval/runner/qa/command.js";
import { compactLongMemEval, timelineAdapter } from "../eval/runner/qa/compact-reader.js";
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

  it("counts both passage orders exactly around newlines and slashes", () => {
    for (const body of ["Rent amount?\n///see lease\n\n 950", "Rent..\r\n2025\n月額\n950"]) {
      const contexts = [{ ...rent, turns: [{ role: "user", content: body }] }];
      const result = fullReader.reader(rentQuestion, contexts);
      expect(result.text).toContain(body);
      for (const mode of ["compact", "sessionOrder"] as const) {
        expect(result.packing![mode].tokens).toBe(countTokens(result.text));
      }
    }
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

  it("adds independent semantic matches without duplicating primary hits or crossing histories", async () => {
    const vector = (a: number, b: number) => Float32Array.of(a, b);
    const vectors = new Map([
      ["bike", vector(1, 0)], ["my bike", vector(0.8, 0.6)], ["bicycle", vector(1, 0)],
      ["books", vector(0, 1)], ["library", vector(0, 1)],
    ]);
    const adapter = semanticAdapter(vectors);
    const state = await adapter.init(["my bike", "bicycle", "books"].map(content => ({
      id: content, content, turns: [{ role: "user", content }],
    })));
    expect((await adapter.query("bike", state, 3)).map(r => r.sessionId)).toEqual(["my bike", "bicycle"]);
    expect((await adapter.query("library", state, 1)).map(r => r.sessionId)).toEqual(["books"]);
    expect((await adapter.query("books", state, 6)).map(r => r.sessionId)).toEqual(["books"]);
    const empty = await adapter.init([]);
    expect(await adapter.query("bike", empty, 6)).toEqual([]);
    await expect(adapter.query("missing", state, 3)).rejects.toThrow(/question embedding/);
    vectors.delete("books");
    await expect(adapter.query("bike", state, 3)).rejects.toThrow(/turn embedding/);
  });

  it("uses opening statements to rank related conversations without adding embedding calls", async () => {
    const vectors = new Map<string, Float32Array>();
    const question = "What happened on the bicycle trip?";
    vectors.set(question, Float32Array.of(1, 0, 0));
    const sessions = ["bicycle trip", "touring", "stationery", "rain", "pen", "ink", "books", "tea"].map((content, i) => {
      const followUp = "I travelled " + (10 + i) + " miles";
      const relevance = [1, 0.68, 0.8, 0.63, 0.5, 0.4, 0.3, 0.2][i];
      vectors.set(content, i < 2 ? Float32Array.of(0, 1, 0) : Float32Array.of(0, 0, 1));
      vectors.set(followUp, Float32Array.of(relevance, Math.sqrt(1 - relevance ** 2), 0));
      return { id: String(i), content, turns: [content, followUp].map(text => ({ role: "user", content: text })) };
    });
    const adapter = contextAdapter(vectors);
    const state = await adapter.init(sessions);
    const rows = await adapter.query(question, state, 30);
    expect(rows.slice(0, 2).map(r => r.sessionId)).toEqual(["0", "1"]);
    expect(await adapter.query(question, state, 5)).toEqual(rows.slice(0, 5));
    expect(new Set(rows.map(r => r.sessionId)).size).toBe(sessions.length);
    expect(rows.every((r, i) => Number.isFinite(r.score) && (!i || rows[i - 1].score >= r.score))).toBe(true);
    expect(await adapter.query(question, await adapter.init([]), 5)).toEqual([]);
    vectors.delete("touring");
    await expect(adapter.query(question, state, 5)).rejects.toThrow(/turn embedding/);
  });

  async function datedRanking(question: string, dates: string[], k = dates.length) {
    const vectors = new Map([[question, Float32Array.of(1, 0)], ["opening", Float32Array.of(0, 1)]]);
    const sessions = dates.map((timestamp, i) => {
      const content = "note" + i;
      const x = 1 - i / dates.length;
      vectors.set(content, Float32Array.of(x, Math.sqrt(1 - x * x)));
      const turns = ["opening", content].map(text => ({ role: "user", content: text }));
      return { id: content, content, turns, timestamp };
    });
    const adapter = contextAdapter(vectors);
    const rows = await adapter.query(question, await adapter.init(sessions), k);
    expect(rows.every((r, i) => Number.isFinite(r.score) && (!i || rows[i - 1].score >= r.score))).toBe(true);
    return rows.map(r => r.sessionId);
  }

  it("keeps the first two messages on a busy day and makes room for the rest of a sequence", async () => {
    const dates = [
      "2025-04-01", "2025/04/02", "2025-04-02T23:00-05:00", "2025-04-02",
      "2025-04-02", "2025-04-03", "2025-04-04", "2025-04-05",
    ];
    const order = "What happened first on the hike?";
    const original = await datedRanking("What happened on the hike?", dates);
    const ranked = await datedRanking(order, dates);
    expect(original.slice(0, 5)).not.toContain("note5");
    expect(ranked.slice(0, 3)).toEqual(original.slice(0, 3));
    expect(ranked.indexOf("note5")).toBeLessThan(ranked.indexOf("note3"));
    expect(await datedRanking(order, dates, 5)).toEqual(ranked.slice(0, 5));
    expect(await datedRanking(order, dates.map(() => dates[0]))).toEqual(original);
  });

  it("requires independent dates before promoting a named weekday within the top ten", async () => {
    const dates = [
      "2024/01/01 (Mon) 09:00", "2024-01-08", "2024-01-15", "2024-01-16", "2024-01-17", "2024-01-22",
      "2024-01-18", "2024-01-19", "2024-01-20", "2024-01-21", "2024-01-29",
    ];
    const q = "Who visited last Monday?";
    const original = await datedRanking("Who visited?", dates);
    const ranked = await datedRanking(q, dates);
    expect(ranked[0]).toBe(original[0]);
    expect(ranked.slice(0, 5)).toContain("note5");
    expect(ranked.slice(10)).toEqual(original.slice(10));
    expect(await datedRanking("Who visited on Monday or Tuesday?", dates)).toEqual(original);
    for (const date of [dates[1], "", "2024-02-30", "2024-01-09"]) {
      expect(await datedRanking(q, [date, ...dates.slice(1)])).toEqual(original);
    }
  });

  it("links related sessions across days only when the question supplies one clear date", async () => {
    const vectors = new Map<string, Float32Array>();
    const sessions = Array.from({ length: 12 }, (_, i) => {
      const content = "topic" + i;
      const reply = "detail" + i;
      const relevance = 1 - i / 14;
      vectors.set(content, i < 5 ? Float32Array.of(0, 1, 0, 0)
        : i < 7 ? Float32Array.of(0, 0, 1, 0) : Float32Array.of(0, 0, 0, 1));
      vectors.set(reply, Float32Array.of(relevance, 0, 0, Math.sqrt(1 - relevance ** 2)));
      const timestamp = i === 5 ? "2024/02/29 16:00" : "2024-02-27";
      return { id: content, content, timestamp,
        turns: [content, reply].map(text => ({ role: "user", content: text })) };
    });
    const adapter = contextAdapter(vectors);
    const state = await adapter.init(sessions);
    async function ranked(question: string, asOf?: string, index = state) {
      vectors.set(question, Float32Array.of(1, 0, 0, 0));
      const rows = await adapter.query(question, index, sessions.length, asOf);
      expect(rows.every((r, i) => !i || rows[i - 1].score >= r.score)).toBe(true);
      expect(await adapter.query(question, index, 5, asOf)).toEqual(rows.slice(0, 5));
      return rows.slice(0, 5).map(r => r.sessionId);
    }
    const question = "Which occasion was a week ago?";
    const original = await ranked(question);
    expect(original).toEqual(["topic0", "topic1", "topic2", "topic3", "topic4"]);
    const related = await ranked(question, "2024-03-07T23:30-05:00");
    expect(related[0]).toBe(original[0]);
    expect(related).toEqual(expect.arrayContaining(["topic5", "topic6"]));
    expect(await ranked("Which occasion was yesterday?", "2024/03/01")).toEqual(related);
    expect(await ranked("What did I agree to a week ago?", "2024-03-07")).toEqual(related);
    expect(await ranked("Which occasion was 7 days ago?", "2024/03/07")).toEqual(related);
    expect(await ranked("Which occasion was two weeks ago?", "2024/03/14")).toEqual(related);
    for (const date of ["2024-02-30", "2024-03-09", "invalid"]) {
      expect(await ranked(question, date)).toEqual(original);
    }
    expect(await ranked("Which occasion was one or two weeks ago?", "2024-03-14")).toEqual(original);
    expect(await ranked("What happened the day before yesterday?", "2024-03-01")).toEqual(original);
    for (const when of [
      "how many days ago", "1.5 weeks ago", "a week ago or yesterday", "twenty one weeks ago",
      "one hundred and seven days ago", "2 - 7 days ago", "at least a week ago", "about a week ago",
      "more than a week ago", "6 to 7 days ago", "nearly seven days ago",
      "a week ago or so", "seven days ago or earlier", "a week ago or on 2024-02-27",
    ]) {
      expect(await ranked("Which occasion was " + when + "?", "2024-03-07")).toEqual(original);
    }
    for (const when of [
      "yesterday or last week", "yesterday or the day before", "the day before or yesterday",
      "yesterday, and the following day", "yesterday and the following day", "yesterday or earlier",
      "yesterday and the day after", "yesterday or next weekend", "no later than yesterday", "by yesterday", "yesterday at the latest",
      "since yesterday", "by one day ago", "one day ago or the day before",
      "yesterday or this morning", "yesterday or two days earlier", "yesterday or on March 1",
      "yesterday or 1st March", "yesterday or on Feb. 26", "yesterday or 2/26",
      "yesterday or 2/26 in Paris", "yesterday or 2/26 18:00", "yesterday or 2/26 at noon",
      "yesterday or on 2/26 instead", "yesterday or 2/26 in the morning",
      "yesterday or on 2/26 after lunch", "yesterday or 2/26 before dawn", "yesterday or on 2/26 downtown",
      "yesterday or on 2/26 because of the rain", "yesterday or on 2/26 instead of the day we planned",
      "yesterday or the previous evening", "yesterday or perhaps tonight",
    ]) {
      const query = "Did I submit the form " + when + "?";
      // The time itself can match a stored timestamp through BM25.
      expect.soft(await ranked(query, "2024-03-01"), when).toEqual(await ranked(query));
    }
    for (const deadline of [
      "Had the rain stopped by yesterday?", "Did the prices drop by yesterday?",
      "Was the work done by one day ago?", "Had I stopped by yesterday?",
      "Who said the rain had stopped by yesterday?", "Do you remember who told me the rain had stopped by yesterday?",
      "Do you remember which analyst said prices would drop by yesterday?",
      "Who told us the machine stopped by yesterday?", "Had you already stopped by yesterday?",
      "Which city did we hear the rain stopped by yesterday?", "Where did I say the rain stopped by yesterday?",
      "Did my heart rate drop by yesterday?", "Did our orders stop by yesterday?",
      "Did your blood pressure drop by yesterday?", "Did the water level drop by yesterday?",
      "Did my brother say the rain stopped by yesterday?",
      "Where did the rain stop by yesterday?", "Did My Heart Rate Drop By Yesterday?",
      "Did I mention the appointments on 2/25 and 2/26 when we spoke yesterday?",
      "Did I mention the appointments on 2/25 or 2/26 in Paris when we spoke yesterday?",
      "Did I mention the appointment on 2/26 downtown when we spoke yesterday?",
    ]) {
      expect.soft(await ranked(deadline, "2024-03-01"), deadline).toEqual(original);
    }
    expect(await ranked("Was it seven days ago?", "2024-03-07")).toEqual(related);
    expect(await ranked("Did I choose tea or coffee a week ago?", "2024-03-07")).toEqual(related);
    expect(await ranked("What book or article did I recommend yesterday?", "2024-03-01")).toEqual(related);
    for (const singleDay of [
      "What did I worry about yesterday?",
      "What book did I buy yesterday and how much did it cost?",
      "What did I buy one day ago, and who was there?",
      "Which store did I stop by yesterday?",
      "Where did I drop by one day ago?",
      "Which recipe needed 1/2 cup of oats yesterday?",
      "Which recipe needed milk and 1/2 cup of oats yesterday?",
      "Yesterday did we use one or 3/4 cups of broth?",
      "Who did I meet yesterday and 3-4 hours into the trip?",
      "Whose house did I stop by yesterday?",
      "Can you remind me which store I stopped by yesterday?",
      "Do you know where Morgan dropped by yesterday?",
      "Did I stop by yesterday?", "Who came by yesterday?",
      "Did you also stop by yesterday?", "Did they finally drop by yesterday?",
      "Did she also briefly swing by one day ago?", "Where did your brother stop by yesterday?",
      "Who else came by yesterday?", "Who else also dropped by yesterday?",
      "Which coffee shop did my older brother stop by yesterday?",
      "Where did Jordan Lee come by yesterday?", "Did I decide on 1/2 cup of sugar yesterday?",
      "Did I use 1/2 or 3/4 in the recipe yesterday?", "Did I settle on 1/2 or 3/4 in the recipe yesterday?",
      "Did my brother drop by yesterday?", "Did your older sister stop by yesterday?",
      "Did I settle on 1/2 stick of butter yesterday?", "Did I decide on 1/2 or 3/4 cup yesterday?",
      "Did I decide on 1/2 liter yesterday?", "Did I settle on 1/2-inch screws yesterday?",
      "Did I decide on 3-4 hours yesterday?", "Did I settle on 1/2 a loaf yesterday?",
      "Which coffee shop did Morgan stop by yesterday?", "Where did Morgan and Alex stop by yesterday?",
      "Where did sam stop by yesterday?", "Which shop did the guide stop by yesterday?",
      "Did my family also stop by yesterday?", "Did Jane Doe drop by yesterday?",
      "Did I submit the form yesterday or just save a draft?",
      "What happened yesterday and how many days did the trip take?",
    ]) {
      expect.soft(await ranked(singleDay, "2024-03-01"), singleDay).toEqual(related);
    }

    const coalesced = sessions.map((s, i) => ({
      ...s, timestamp: "2024-02-27", additionalTimestamps: i === 5 ? ["invalid", s.timestamp, "2024-02-28"] : [],
    }));
    expect(await ranked(question, "2024-03-07", await adapter.init(coalesced))).toEqual(related);
    coalesced[6].additionalTimestamps.push("2024-02-29");
    expect(await ranked(question, "2024-03-07", await adapter.init(coalesced))).toEqual(original);
  });

  it("keeps ties stable and falls back to keyword search for assistant-only histories", async () => {
    const texts = ["rent", "valley", "canal"];
    const adapter = contextAdapter(new Map(texts.map(s => [s, Float32Array.of(1, 0)])));
    const tied = await adapter.init(texts.slice(1).map(content => ({
      id: content, content, turns: [{ role: "user", content }],
    })));
    expect(await adapter.query("rent", tied, 5)).toEqual([
      { sessionId: "valley", score: 0 }, { sessionId: "canal", score: 0 },
    ]);
    const reply = "No price was available. ".repeat(20) + "The rent increased yesterday.";
    const state = await adapter.init([{ id: "a", content: reply, turns: [{ role: "assistant", content: reply }] }]);
    expect(await adapter.query("rent", state, 1)).toMatchObject([{ sessionId: "a" }]);
    expect(await adapter.query("canal", state, 1)).toEqual([]);
  });

  it("packs the original reply past the search preview, inside the requested token limit", () => {
    const question = rentQuestion.question;
    const content = "My rent recently increased.";
    const reply = "The rent calculation includes utilities. ".repeat(28) + "The lease also covers heat.";
    const contexts = [{ sessionId: "a", content, turns: [{ role: "user", content },
      { role: "assistant", content: reply }] }];
    const contextual = new Map([question, content].map(text => [text, Float32Array.of(1, 0)]));
    const packed = compactLongMemEval(800, { contextual }).reader(rentQuestion, contexts);
    expect(packed.text).toContain("The lease also covers heat.");
    expect(countTokens(packed.text)).toBeLessThanOrEqual(800);
    expect(packed.packing).toMatchObject({ compact: { wholeTurns: expect.arrayContaining(["a:0", "a:1"]) } });
  });

  it.each([
    ["compact-bge", "agentmemory-bm25-bge", "compact-bge-v2"],
    ["compact-bge-context", "agentmemory-session-bge", "compact-bge-context-v1"],
  ])("encodes only questions and user statements offline with %s", async (reader, adapter, mode) => {
    const { args, read } = fixture();
    const prepare = vi.spyOn(model, "prepareEvidenceModel").mockResolvedValue("");
    const size = vi.fn((text: string) => text.startsWith("My rent") ? 3 : text.startsWith("I pay") ? 440 : 15);
    vi.spyOn(model, "evidenceTokenCounter").mockResolvedValue(size);
    const encode = vi.spyOn(model, "encodeEvidence").mockImplementation(async texts =>
      texts.map(() => new Float32Array(384).fill(0.05)));
    const network = vi.spyOn(globalThis, "fetch");
    const result = await runQaCommand("longmemeval-s", [...args, "--prepare-only", "--longmemeval-reader", reader]);
    expect(prepare).toHaveBeenCalledWith(false);
    expect(size).toHaveBeenCalledTimes(3);
    expect(encode.mock.calls.flatMap(([texts]) => texts)).toEqual([
      "My rent went up to $950.", "How much rent do I pay?", "I pay $900 in rent.",
    ]);
    expect(network).not.toHaveBeenCalled();
    expect(read("manifest")).toMatchObject({ adapter: { name: adapter },
      reader: { mode }, config: { embeddingPreparation: { texts: 3 } } });
    expect(result.every(r => r.status === "ok" && !r.reader && !r.judge)).toBe(true);
    expect(read("summary")).toMatchObject({ prepared: 2, accuracy: null });
  });

  it.each([0, 32, 64, 74])("encodes wide batches first without regrouping %i unique inputs", async count => {
    vi.spyOn(model, "prepareEvidenceModel").mockResolvedValue("");
    vi.spyOn(model, "evidenceTokenCounter").mockResolvedValue(Number);
    const encode = vi.spyOn(model, "encodeEvidence").mockImplementation(async texts =>
      texts.map(text => new Float32Array(384).fill(Number(text))));
    const sorted = Array.from({ length: count }, (_, i) => String(i + 1));
    const items = [...sorted, ...sorted].reverse().map(question => ({ question, haystack: [] }));
    const { vectors, receipt } = await prepareReaderVectors(items, false, "longmemeval-s");
    const groups = [sorted.slice(64), sorted.slice(32, 64), sorted.slice(0, 32)];
    expect(encode.mock.calls.map(([texts]) => texts)).toEqual(groups.filter(batch => batch.length));
    expect(receipt.texts).toBe(count);
    for (const text of sorted) expect(vectors.get(text)?.[0]).toBe(Number(text));
  });

  it("keeps timeline backfill distinct from keyword hits and respects the session limit", async () => {
    const sessions = [
      { id: "a", content: "The lease begins Monday." },
      { id: "b", content: "My rent is 950." },
      { id: "c", content: "Heating is included." },
    ];
    const state = await timelineAdapter.init(sessions);
    const rows = await timelineAdapter.query("rent", state, 2);
    expect(rows.map(r => r.sessionId)).toEqual(["b", "a"]);
    expect(rows[0].score).toBeGreaterThan(0);
    expect(rows[1].score).toBe(0);
    expect((await timelineAdapter.query("unrelated", state, 5)).map(r => r.sessionId)).toEqual(["a", "b", "c"]);
    const { args, read } = fixture();
    await runQaCommand("longmemeval-s", [...args, "--longmemeval-reader", "timeline", "--prepare-only"]);
    expect(read("manifest")).toMatchObject({
      adapter: { name: "agentmemory-bm25-timeline" }, reader: { mode: "timeline-v1" }, judge: null,
    });
    expect(read("summary")).toMatchObject({ prepared: 2, failed: 0, accuracy: null });
    await expect(runQaCommand("locomo", ["--longmemeval-reader", "timeline"])).rejects.toThrow(/LongMemEval/);
    await expect(runQaCommand("longmemeval-s", ["--longmemeval-reader", "timeline", "--context-tokens", "20000"]))
      .rejects.toThrow(/--adapter bm25/);
  });

  it("packs whole reports ahead of secondary replies, filling spare space without exposing labels", () => {
    const first = { ...rent, turns: [...rent.turns, { role: "assistant", content: "Confirmed." }] };
    const second = { ...rent, sessionId: "second", turns: [
      { role: "user", content: "I moved." }, { role: "assistant", content: "A long reply. ".repeat(100) },
    ] };
    const last = { ...rent, sessionId: "last", turns: [{ role: "user", content: "My old price was 900." }] };
    const item = { ...rentQuestion, answer: "secret answer", goldSessionIds: ["last"] };
    const small = compactLongMemEval(360, "timeline").reader(item, [first, second, last]);
    expect(small.packing!.compact.wholeTurns).toEqual(["new:0", "new:1", "second:0", "last:0"]);
    expect(small.text).not.toMatch(/secret answer|long reply|last:0/);
    expect(small.packing!.compact.tokens).toBe(countTokens(small.text));
    const large = compactLongMemEval(20000, "timeline").reader(item, [first, second, last]);
    expect(large.packing!.compact.wholeTurns).toContain("second:1");
    expect(large.text).toContain(second.turns[1].content.trim());
    expect(large.text.indexOf("A long reply")).toBeLessThan(large.text.indexOf("My old price"));
    expect(() => compactLongMemEval(5012, "timeline").reader(item, [{ ...rent, turns: [] }])).toThrow(/structured/);
  });

  it("uses the compact prompt for the reader and the official per-question judge for scoring", async () => {
    const { args, read } = fixture();
    const receipts = await runQaCommand("longmemeval-s", [...args, "--mock", "--reader-model", "claude-sonnet-5-5"]);
    expect(receipts.every(r => r.reader?.promptId === "longmemeval-compact-v3")).toBe(true);
    expect(receipts.find(r => r.questionId === "q_abs")?.judge?.promptId).toBe("longmemeval-judge-abstention");
    expect(read("manifest").reader).toMatchObject({ temperature: null, request: { max_tokens: 4596 } });
    expect(receipts.every(r => r.reader?.temperature === null)).toBe(true);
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
    for (const run of [summary.compact, summary.sessionOrder]) {
      run.coverage.complete = 459;
      run.byType["multi-session"].complete = 114;
      run.byType["temporal-reasoning"].complete = 125;
      run.byType["single-session-preference"].complete = 28;
    }
    expect(prepare(summary).report?.regressions).toEqual([]);
    summary.compact.coverage.complete--;
    expect(prepare(summary).error?.cause).toMatchObject({ message: expect.stringContaining("category totals") });
    summary.compact.byType["multi-session"].complete--;
    summary.sessionOrder.byType["multi-session"].complete -= 2;
    summary.sessionOrder.coverage.complete -= 2;
    expect(prepare(summary).report?.regressions).toEqual(["All answerable questions", "multi-session"]);
    delete summary.compact.byType["multi-session"];
    expect(prepare(summary).error?.cause).toMatchObject({ message: expect.stringContaining("multi-session") });
    for (const max of [5013, NaN, 0]) {
      summary.compact.inputTokens!.max = max;
      expect(() => compactPanels(summary)).toThrow(/cap/);
    }
  });
});
