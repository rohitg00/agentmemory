import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { describe, expect, it } from "vitest";
import { beam } from "../eval/runner/qa/beam.js";
import { compactBeam, packBeamPrompts } from "../eval/runner/qa/beam-compact.js";
import { beamHaystack } from "../eval/runner/qa/beam-data.js";
import { runQaCommand } from "../eval/runner/qa/command.js";
import type { QaItem } from "../eval/runner/qa/pipeline.js";

const question = "What was the order of changes to my orchard irrigation schedule?";
const item: QaItem = {
  question, type: "event_ordering", id: "hidden-question", groupKey: "hidden-group", answer: "hidden-answer",
  rubric: ["hidden-rubric"], answerability: "answerable", goldSessionIds: ["hidden-gold"], haystack: [],
};
const count = (text: string) => countTokens(text, { disallowedSpecial: new Set<string>() });
const source = (id: number, content: string) => ({
  sessionId: "hidden-group/chunk-" + id, content, turns: [{ role: "user", content }],
});

describe("BEAM compact evidence", () => {
  it.each(["100K", "500K", "1M", "10M"] as const)("keeps chronological evidence across %s boundaries", tier => {
    const batches = Array.from({ length: 10 }, (_, i) => [
      { role: "user", content: "Orchard update " + (i + 1), time_anchor: "hidden-time" },
      { role: "assistant", content: "Schedule suggestion " + (i + 1) },
    ]);
    const chat = tier === "10M" ? batches.map((turns, i) => ({ ["plan-" + (i + 1)]: [{ turns: [turns] }] })) : batches;
    const history = beamHaystack(chat, item.groupKey, tier);
    const contexts = [history[9], history[1]].map(s => ({ ...s, sessionId: s.id }));
    const reader = compactBeam(512);
    const prompt = reader.reader(item, contexts);
    expect(prompt.id).toBe("beam-compact-v2");
    expect(prompt.text).toMatch(/user: Orchard update 2.*assistant: Schedule suggestion 2.*user: Orchard update 10/s);
    expect(prompt.text).not.toContain("hidden");
    expect(prompt.packing!.compact.tokens).toBe(count(prompt.text));
    expect(prompt.packing!.compact.wholeTurns).toHaveLength(4);
    expect(beam.reader(item, contexts).id).toBe("beam-reader-v1");
    expect(reader.protocolBlockers).toHaveLength(1);
  });

  it("reuses label space for more complete turns while retaining the original selection", () => {
    const contexts = Array.from({ length: 40 }, (_, i) => source(i + 1, "I water the orchard at dawn by the old pump."));
    const original = packBeamPrompts(question, contexts, 512, "beam-compact-v1");
    const updated = packBeamPrompts(question, contexts, 512);
    for (const order of ["compact", "sessionOrder"] as const) {
      const { stats, text } = updated[order];
      const before = original[order];
      expect(before.text).toContain("[1.1] user:");
      expect(text).toContain("\n\n1.1 user:");
      expect(stats.wholeTurns).toEqual(expect.arrayContaining(before.stats.wholeTurns));
      expect(stats.wholeTurns.length).toBeGreaterThan(before.stats.wholeTurns.length);
      expect(stats.tokens).toBe(count(text));
      expect(stats.tokens).toBeLessThanOrEqual(512);
    }
  });

  it("keeps the control in retrieval order when relevance favors a later turn", () => {
    const context = {
      ...source(1, ""),
      turns: [
        { role: "assistant", content: "The ferry leaves at eight. ".repeat(3) },
        { role: "user", content: "My orchard irrigation schedule changes every month. ".repeat(2) },
      ],
    };
    const budget = count(packBeamPrompts(question, [], 512).compact.text) + 35;
    for (const mode of ["beam-compact-v1", "beam-compact-v2"] as const) {
      const { compact, sessionOrder } = packBeamPrompts(question, [context], budget, mode);
      expect(compact.text).toContain("changes every month");
      expect(sessionOrder.text).toContain("ferry");
      expect(sessionOrder.text).not.toContain("changes every month");
    }
  });

  it("reads only the question and retrieved conversation when choosing evidence", () => {
    const guarded = new Proxy(item, { get(target, key) {
      if (key !== "question") throw new Error("Selector accessed " + String(key));
      return target.question;
    } });
    const context = { ...source(2, "I water the orchard at dawn."), note: "hidden-note", timestamp: "hidden-date" };
    const reader = compactBeam(256);
    const prompt = reader.reader(guarded, [context]);
    expect(prompt.text).toContain("at dawn");
    expect(prompt.text).not.toContain("hidden");
    expect(reader.reader({ ...item, type: "abstention", answerability: "unanswerable" }, [context]).text).toBe(prompt.text);
  });

  it("uses the same budget for relevance and retrieval order and counts only complete turns as whole", () => {
    const filler = source(1, "The benches near the waterfront are being repainted. ".repeat(80));
    const update = source(2, "My orchard irrigation schedule changed to the morning.");
    const { compact, sessionOrder } = packBeamPrompts(question, [filler, update], 220);
    expect(compact.text).toContain("changed to the morning");
    expect(sessionOrder.text).toContain("benches");
    expect(compact.stats.wholeTurns).toEqual([update.sessionId + ":0"]);
    expect(sessionOrder.stats.wholeTurns).not.toContain(filler.sessionId + ":0");
    for (const result of [compact, sessionOrder]) {
      expect(count(result.text)).toBeLessThanOrEqual(220);
      expect(result.stats.tokens).toBe(count(result.text));
    }
  });

  it("meters the full message, preserves Unicode and treats special tokens in data literally", () => {
    const contexts = [source(7, "a".repeat(511) + "𐐀 <|endoftext|> text")];
    const prompt = compactBeam(1024).reader(item, contexts);
    expect(prompt.text).toContain("𐐀 <|endoftext|>");
    expect(prompt.text).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(prompt.packing!.compact.tokens).toBe(count(prompt.text));
    const empty = compactBeam(1024).reader(item, []).text;
    expect(compactBeam(count(empty)).reader(item, contexts).text).toBe(empty);
    expect(() => compactBeam(count(empty) - 1).reader(item, contexts)).toThrow(/No room/);
    expect(() => compactBeam(2.5)).toThrow(/context-tokens/);
    expect(() => compactBeam(300).reader(item, [{ sessionId: "bad", content: "text" }])).toThrow(/chunk order/);
  });

  it("prepares offline BM25 prompts without reader calls, judge calls or an accuracy claim", async () => {
    mkdirSync("eval/reports", { recursive: true });
    const dir = mkdtempSync("eval/reports/beam-compact-test-");
    try {
      const rows = await runQaCommand("beam", ["--offline", "--smoke", "--adapter", "bm25",
        "--context-tokens", "256", "--prepare-only", "--out", dir]);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toMatchObject({ status: "ok", reader: null, judge: null, scores: {} });
        expect(row.rubricJudge).toBeUndefined();
        expect(row.packing!.compact.tokens).toBeLessThanOrEqual(256);
      }
      const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
      expect(summary).toMatchObject({ planned: 2, prepared: 2, failed: 0, accuracy: null, comparable: false });
      expect(summary.beamScore).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
