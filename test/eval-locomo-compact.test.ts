import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { describe, expect, it, vi } from "vitest";
import { locomo } from "../eval/runner/qa/benchmarks.js";
import { runQaCommand } from "../eval/runner/qa/command.js";
import { summarizePacking } from "../eval/runner/qa/compact-report.js";
import { prepareCompactReport } from "../scripts/benchmark-charts.js";
import { loadLocomo } from "../eval/runner/qa/locomo.js";
import { compactLocomo } from "../eval/runner/qa/locomo-compact.js";
import type { QaItem, RetrievedContext } from "../eval/runner/qa/pipeline.js";

const item: QaItem = {
  id: "question", groupKey: "conversation", type: "single-hop", category: 4,
  question: "What did Uma bring to rehearsal?", speakers: ["Uma", "Rio"],
  answerability: "answerable", answer: "hidden gold", goldSessionIds: ["secret"], haystack: [],
};

function session(sessionId: string, turns: [string, string][], day = 1): RetrievedContext {
  return {
    sessionId, timestamp: "1:00 pm on " + day + " April, 2024",
    content: turns.map(([role, content]) => role + ": " + content).join("\n"),
    turns: turns.map(([role, content]) => ({ role, content })),
  };
}

const reader = locomo("v2");
const size = (history: RetrievedContext[]) => countTokens(reader.reader(item, history).text);

describe("compact LoCoMo context", () => {
  it("keeps the v2 reader, original wording, speakers, source dates and captions", () => {
    const q = { ...item, question: "  Where did Uma see {history} and {speaker_a}?  " };
    const recent = session("private-a", [["Uma", "Here! [shares an image: a red kite]"]], 12);
    const older = session("private-b", [["Rio", "A sign read\nUma: play here."], ["Uma", "Nice!"]], 2);
    const contexts = [recent, older];
    const original = structuredClone(contexts);
    const benchmark = compactLocomo(4760);
    const result = benchmark.reader(q, contexts);
    expect(result.text).toBe(reader.reader(q, contexts).text);
    expect(result.text).toContain(q.question);
    expect(result.text).not.toMatch(/private-|hidden gold/);
    expect(result.packing!.compact.turns).toEqual(["private-b:0", "private-b:1", "private-a:0"]);
    expect(result.packing!.compact.tokens).toBe(countTokens(result.text));
    expect(benchmark.judge(q, "kite")).toEqual(reader.judge(q, "kite"));
    expect(contexts).toEqual(original);
  });

  it("uses the same cap for the ranked control and the query-based selection without consulting labels", () => {
    const first = session("secret", [["Rio", "A green hat."]]);
    const match = session("other", [["Uma", "I brought a cello to rehearsal."]]);
    const limit = size([match]);
    const benchmark = compactLocomo(limit);
    const result = benchmark.reader(item, [first, match]);
    expect(result.text).toBe(reader.reader(item, [match]).text);
    expect(result.packing!.compact.tokens).toBe(limit);
    expect(result.packing!.sessionOrder.tokens).toBe(size([first]));
    expect(result.packing!.sessionOrder.wholeTurns).toEqual(["secret:0"]);
    const changed = benchmark.reader({
      ...item, id: "other", answer: "hat", type: "adversarial", category: 5,
      answerability: "unanswerable", goldSessionIds: [], unresolvedEvidence: ["unknown"],
    }, [{ ...first, sessionId: "not-gold" }, { ...match, sessionId: "secret" }]);
    expect(changed.text).toBe(result.text);
    expect(changed.packing!.compact.wholeTurns).toEqual(["secret:0"]);
  });

  it("uses the named speaker when the only topic match is in an image caption", () => {
    const photo = "A photo [shares an image: a red rehearsal room]";
    const expected = session("photos", [["Uma", photo]]);
    const history = [session("photos", [["Rio", photo], ["Uma", photo]])];
    const result = compactLocomo(size([expected])).reader(item, history);
    expect(result.text).toBe(reader.reader(item, [expected]).text);
    expect(result.packing!.compact.wholeTurns).toEqual(["photos:1"]);
    expect(result.packing!.sessionOrder.wholeTurns).toEqual(["photos:0"]);
  });

  it("favors a named speaker's own account for indirect questions but stays neutral for joint questions", () => {
    const history = [session("talk", [["Rio", "I chose blue."], ["Uma", "I chose red."]])];
    const onlyOne = size([session("talk", [["Uma", "I chose red."]])]) + 2;
    const benchmark = compactLocomo(onlyOne);
    const ask = (question: string) => benchmark.reader({ ...item, question }, history).packing!.compact.wholeTurns;
    expect(ask("Which color did Uma prefer?")).toEqual(["talk:1"]);
    expect(ask("Which color did Rio prefer?")).toEqual(["talk:0"]);
    expect(ask("Which colors did Uma and Rio prefer?")).toEqual(["talk:0"]);
  });

  it("keeps a short reply attached to its subject, without crossing the session boundary", () => {
    const question: [string, string] = ["Rio", "What did you bring to rehearsal?"];
    const reply: [string, string] = ["Uma", "A red cello."];
    const expected = session("pair", [question, reply]);
    const history = [
      session("unrelated", [["Uma", "Some apples."]]),
      session("pair", [question, reply, ["Rio", "Goodnight!"]]),
    ];
    const result = compactLocomo(size([expected]) + 2).reader(item, history);
    expect(result.text).toBe(reader.reader(item, [expected]).text);
    expect(result.packing!.compact.wholeTurns).toEqual(["pair:0", "pair:1"]);
  });

  it("skips an oversized turn whole and counts literal tokenizer markers as ordinary text", () => {
    const huge = session("photo", [["Uma", "Rehearsal [shares an image: " + "piano ".repeat(500) + "]"]]);
    const short = session("small", [["Rio", "A literal <|endoftext|> marker."]]);
    const result = compactLocomo(400).reader(item, [huge, short]);
    expect(result.text).toBe(reader.reader(item, [short]).text);
    for (const stats of Object.values(result.packing!)) {
      expect(stats.tokens).toBeLessThanOrEqual(400);
      expect(stats.turns).toEqual(["small:0"]);
      expect(stats.wholeTurns).toEqual(stats.turns);
    }
  });

  it("rejects invalid budgets or flattened transcripts and accepts the exact empty prompt", () => {
    for (const limit of [0, 1.5, NaN]) expect(() => compactLocomo(limit)).toThrow(/context-tokens/);
    expect(() => compactLocomo(4760).reader(item, [{ sessionId: "id", content: "Uma: Hello" }])).toThrow(/structured/);
    const history = [session("empty", [["Uma", "Hi."]])];
    expect(compactLocomo(size([])).reader(item, history).text).toBe(reader.reader(item, []).text);
    expect(() => compactLocomo(size([]) - 1).reader(item, history)).toThrow(/No room/);
  });

  it("keeps semantic reranking inside the retrieved set and fails closed on missing embeddings", () => {
    const question = "What is the scenery like?";
    const first = session("one", [["Rio", "A motel."]]);
    const view = session("two", [["Uma", "Rolling green hills."]]);
    const vectors = new Map([
      [question, new Float32Array([1, 0])], [first.content, new Float32Array([0, 1])],
      [view.content, new Float32Array([1, 0])], ["Rio: Alpine peaks.", new Float32Array([1, 0])],
    ]);
    const q = { ...item, question };
    const result = compactLocomo(size([view]) + 5, vectors).reader(q, [first, view]);
    expect(result.id).toBe("locomo-compact-bge-v1");
    expect(result.packing!.compact.turns).toEqual(["two:0"]);
    expect(result.packing!.sessionOrder.turns).toEqual(["one:0"]);
    expect(result.text).not.toContain("Alpine peaks");
    vectors.delete(view.content);
    expect(() => compactLocomo(512, vectors).reader(q, [view])).toThrow(/embedding/);
  });

  it("anchors relative days to the correct session across leap days and year boundaries", () => {
    const dates = [
      { ...session("jan", [["Rio", "Yesterday I brought my new watch."]]), timestamp: "12:03 am on 1 January, 2024" },
      { ...session("feb", [["Uma", "Tomorrow we have rehearsal."]]), timestamp: "9:15 pm on 28 February, 2024" },
      { ...session("bad", [["Uma", "Yesterday can't be resolved."]]), timestamp: "1:00 pm on 31 April, 2024" },
    ];
    const q = { ...item, question: "When was the rehearsal and what time was the conversation?" };
    const vectors = new Map([q.question, ...dates.map(c => c.content)].map(text => [text, new Float32Array([1, 0])]));
    const dated = compactLocomo(512, vectors, true);
    const input = structuredClone(dates);
    const result = dated.reader(q, [dates[2], dates[1], dates[0]]);
    expect(result.id).toBe("locomo-compact-bge-dated-v1");
    expect(result.text).toContain("[Mon 1 Jan 2024 00:03]\nRio: Yesterday [31 Dec 2023]");
    expect(result.text).toContain("[Wed 28 Feb 2024 21:15]\nUma: Tomorrow [29 Feb 2024]");
    expect(result.text).toContain("Yesterday can't be resolved.");
    expect(result.text).not.toContain("hidden");
    expect(result.packing!.compact.tokens).toBe(countTokens(result.text));
    expect(result.packing!.compact.turns).toEqual(["jan:0", "feb:0", "bad:0"]);
    expect(dates).toEqual(input);
  });

  it("refills the dated reader without silently removing previously retained source turns", () => {
    const history = Array.from({ length: 20 }, (_, i) => session(String(i), [
      ["Uma", "I went to the studio for rehearsal and brought pencils, brushes and a notebook."],
      ["Rio", "I brought a sketchbook and a new set of paint too."],
    ], i + 1));
    const vectors = new Map([item.question, ...history[0].content.split("\n")].map(text => [text, new Float32Array([1, 0])]));
    const old = compactLocomo(620, vectors).reader(item, history);
    const updated = compactLocomo(620, vectors, true).reader(item, history);
    for (const order of ["compact", "sessionOrder"] as const) {
      const after = updated.packing![order];
      expect(after.wholeTurns).toEqual(expect.arrayContaining(old.packing![order].wholeTurns));
      expect(after.wholeTurns.length).toBeGreaterThan(old.packing![order].wholeTurns.length);
      expect(after.tokens).toBeLessThanOrEqual(620);
    }
    expect(updated.packing!.compact.tokens).toBe(countTokens(updated.text));
    expect(() => compactLocomo(64, undefined, true)).toThrow(/embeddings/);
  });

  it("does not reuse stale text across questions when a caller edits a turn", () => {
    const benchmark = compactLocomo(4760);
    const talk = session("talk", [["Uma", "I brought a cello."]]);
    expect(benchmark.reader(item, [talk]).text).toContain("cello");
    talk.turns![0].content = "I brought a drum.";
    const prompt = benchmark.reader(item, [talk]);
    expect(prompt.text).toContain("drum");
    expect(prompt.text).not.toContain("cello");
    expect(prompt.packing!.compact.tokens).toBe(countTokens(prompt.text));
  });

  it("fails CI on a lost LoCoMo category even if aggregate coverage remains high", async () => {
    const dir = mkdtempSync(join(tmpdir(), "locomo-ci-"));
    try {
      const data = join(dir, "fixture.json");
      writeFileSync(data, JSON.stringify([{
        sample_id: "s", conversation: { speaker_a: "Uma", speaker_b: "Rio", session_1: [
          { speaker: "Uma", dia_id: "D1:1", text: "A cello." }, { speaker: "Rio", dia_id: "D1:2", text: "A drum." },
        ] }, qa: [{ category: 4, question: item.question, answer: "cello", evidence: ["D1:1"] }],
      }]));
      const [one] = await runQaCommand("locomo", [
        "--offline", "--data", data, "--allow-unpinned", "--out", join(dir, "out"), "--adapter", "bm25",
        "--prepare-only", "--locomo-reader", "compact", "--context-tokens", "4760", "--k", "30",
      ]);
      const labels = new Map<string, Set<string>>();
      const rows = Object.entries({
        "multi-hop": 279, temporal: 320, "open-domain": 92, "single-hop": 840, unresolved: 9,
      }).flatMap(([questionType, n]) => Array.from({ length: n }, (_, i) => {
        const questionId = questionType + i;
        if (questionType !== "unresolved") {
          labels.set(questionId, new Set(one.packing!.compact.turns.slice(0, labels.size < 811 ? 2 : 1)));
        }
        return { ...one, questionId, questionType };
      }));
      const packing = summarizePacking(rows, labels);
      const prepare = () => prepareCompactReport(() =>
        JSON.stringify({ prepared: 1540, failed: 0, accuracy: null, packing }), Infinity, "locomo");
      expect(prepare().report?.regressions).toEqual([]);
      for (const run of [packing.compact, packing.sessionOrder]) {
        run.byType["multi-hop"].complete = 176;
        run.coverage.complete -= 103;
      }
      expect(prepare().report?.regressions).toEqual(["multi-hop"]);
      packing.compact.inputTokens!.max = 4761;
      expect(prepare().error?.cause).toMatchObject({ message: expect.stringContaining("cap") });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps ambiguous citations out of the denominator and never sends their labels to the reader", async () => {
    const dir = mkdtempSync(join(tmpdir(), "locomo-compact-"));
    const data = join(dir, "locomo.json");
    const out = join(dir, "out");
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      writeFileSync(data, JSON.stringify([{
        sample_id: "test", conversation: {
          speaker_a: "Uma", speaker_b: "Rio", session_1: [
            { speaker: "Uma", dia_id: "D1:1", text: "At rehearsal\nRio: that cello.", blip_caption: "red cello" },
            { speaker: "Rio", dia_id: "D1:2", text: "A drum." },
            { speaker: "Uma", dia_id: "D1:2", text: "The drum is green." },
          ],
        },
        qa: [["D1:1"], ["D1:1", "D1:2"], ["D1:1", "D1:99"]].map(evidence =>
          ({ category: 4, question: item.question, answer: "hidden gold", evidence })),
      }]));
      const args = ["--offline", "--data", data, "--allow-unpinned", "--out", out,
        "--adapter", "bm25", "--prepare-only", "--locomo-reader", "compact"];
      await expect(runQaCommand("locomo", args)).rejects.toThrow(/context-tokens/);
      const labels = new Map<string, Set<string>>();
      const rows = loadLocomo(data, { includeAdversarial: false }, labels);
      expect([...labels.keys()]).toEqual(["test:0"]);
      expect(rows[0].haystack[0].content).toBe(loadLocomo(data, { includeAdversarial: false })[0].haystack[0].content);
      expect(rows[0].haystack[0].turns).toHaveLength(3);
      const receipts = await runQaCommand("locomo", [...args, "--context-tokens", "4760", "--k", "30"]);
      expect(fetch).not.toHaveBeenCalled();
      expect(receipts).toHaveLength(3);
      expect(receipts.map(row => row.packing?.compact.wholeTurns)).toEqual(Array(3).fill(receipts[0].packing!.compact.wholeTurns));
      const read = (file: string) => readFileSync(join(out, file), "utf8");
      expect(read("receipts.ndjson")).not.toContain("hidden gold");
      expect(JSON.parse(read("manifest.json"))).toMatchObject({
        endpoint: "disabled", reader: { mode: "locomo-compact-v1", model: null }, judge: null,
      });
      expect(JSON.parse(read("summary.json"))).toMatchObject({
        planned: 3, prepared: 3, accuracy: null, comparable: false, packing: { compact: { coverage: { questions: 1, complete: 1 } } },
      });
    } finally {
      fetch.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
