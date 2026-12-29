import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { describe, expect, it } from "vitest";
import { beam } from "../eval/runner/qa/beam.js";
import { compactBeam, packBeamPrompts } from "../eval/runner/qa/beam-compact.js";
import { beamBrief } from "../eval/runner/qa/beam-calendar.js";
import { beamHaystack, interpretProbes } from "../eval/runner/qa/beam-data.js";
import { beamHybrid, beamProfile } from "../eval/runner/qa/beam-hybrid.js";
import { runQaCommand } from "../eval/runner/qa/command.js";
import type { QaItem } from "../eval/runner/qa/pipeline.js";

const hasPython = spawnSync("python3", ["--version"]).status === 0;

it.runIf(hasPython)("parses BEAM probes larger than a pipe without losing order or non-ASCII text", async () => {
  const value = "São Paulo 東京 ".repeat(512);
  const rows = Array.from({ length: 48 }, (_, i) => ({
    probing_questions: "{'index': " + i + ", 'text': '" + value + "', 'answer': None}",
  }));
  expect(await interpretProbes(rows)).toEqual(rows.map((_, index) => ({ index, text: value, answer: null })));
});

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

  it("removes BEAM references from both speakers before splitting and retains code and ordinary arrows", () => {
    const samples = [
      { role: "user", content: "s".repeat(7992) + " ->-> 4,N/A" },
      { role: "assistant", content: "Example ->-> 3,17\n```js\nconst value = 1;\n```" },
      { role: "user", content: "Notes ->-> 5,(N/A, reference to an earlier batch)" },
      { role: "user", content: "Run this ->-> 9,```sh\npwd\n```" },
      { role: "user", content: "A pointer ->-> here\nFinish ->->" },
    ];
    const history = beamHaystack([samples], item.groupKey, "1M");
    expect(history.flatMap(s => s.turns?.map(t => t.content))).toEqual([
      "s".repeat(7992), "Example\n```js\nconst value = 1;\n```", "Notes", "Run this\n```sh\npwd\n```", "A pointer ->-> here\nFinish",
    ]);
    expect(beamHaystack([samples], item.groupKey, "1M", { legacyAnnotations: true })
      .map(s => s.content).join("")).toContain("4,N/A");
  });

  it.each(["500K", "10M"] as const)("keeps one dated opening per %s batch, including repeated dates", tier => {
    const message = (content: string, time_anchor?: string) => ({ role: "user", content, time_anchor });
    const batches = [
      [message("Started irrigation ->-> 1,(N/A)", "February-28-2024"), { role: "assistant", content: "x".repeat(8300) }],
      [message("Added a sensor", "February-28-2024")],
      [message("Ran a test", "March-01-2024")],
      [message("Recorded earlier", "February-27-2024")],
      [message("Invalid date", "February-30-2024")],
      [message("Missing date")],
      [message("Ambiguous", "June-01-2024"), message("Another date", "June-02-2024")],
      [message("Untrusted", "June-01-2024\nhidden answer")],
    ];
    const chat = tier === "10M" ? [{ "plan-1": batches.map(turns => ({ turns: [turns] })) }] : batches;
    const history = beamHaystack(chat, item.groupKey, tier, { dated: true });
    const plain = beamHaystack(chat, item.groupKey, tier);
    expect(history.map(({ timestamp, opening, ...s }) => s)).toEqual(plain);
    expect(history.slice(0, 3).every(s => s.timestamp === "2024-02-28")).toBe(true);
    expect(history.slice(-4).every(s => !s.timestamp && !s.opening)).toBe(true);
    const brief = beamBrief(history, 1400, true);
    const reader = compactBeam(1400, "beam-hybrid-dated-v1", new Map([[item.groupKey, brief]]));
    const context = history.find(s => s.opening === "Ran a test")!;
    const selected = [{ ...context, sessionId: context.id }];
    const q = { ...item, question: "How many days passed between starting irrigation and testing?" };
    const packet = reader.reader(q, selected);
    expect(packet.text).toContain("February 28, 2024 [day 0] Started irrigation");
    expect(packet.text).toContain("February 28, 2024 [day 0] Added a sensor");
    expect(packet.text).toContain("March 1, 2024 [day 2] Ran a test");
    expect(packet.text).toContain("February 27, 2024 [day -1] Recorded earlier");
    expect(packet.text).toContain("U: [March 1, 2024] Ran a test");
    expect(packet.text).not.toMatch(/hidden|Ambiguous|->->|Invalid date|Missing date|Untrusted/i);
    expect(packet.packing!.compact.tokens).toBe(count(packet.text));
    expect(packet.packing!.compact.tokens).toBeLessThanOrEqual(1400);
    expect(reader.reader({ ...q, type: "other", answer: "leak", rubric: ["leak"] }, selected).text).toBe(packet.text);
    const neutral = { ...item, question: "Who installed the sensor?" };
    expect(reader.reader(neutral, selected).text).toBe(compactBeam(1400, "beam-hybrid-v1").reader(neutral, selected).text);
    const ordered = reader.reader({ ...item, question: "List the sequence from 2024-02-28 to 2024-02-29." }, []).text;
    expect(ordered).toContain("Added a sensor");
    expect(ordered).not.toMatch(/Recorded earlier|Ran a test/);
  });

  it("bounds long timelines, preserves complete characters, and skips them at tight caps", () => {
    const history = Array.from({ length: 100 }, (_, i) => ({
      id: "chat/chunk-" + (i + 1), timestamp: "2024-07-01", content: "no facts", opening: "Plant " + i + " 𐐀".repeat(500),
    }));
    for (const limit of [180, 900, 1500]) {
      const profile = beamBrief(history, limit, true);
      const reader = compactBeam(limit, "beam-hybrid-dated-v1", new Map([[item.groupKey, profile]]));
      const packet = reader.reader(item, [source(2, "A short note")]);
      expect(packet.text).not.toMatch(/[\uD800-\uDFFF]/u);
      expect(packet.text.includes("Session openings")).toBe(limit > 180);
      expect(packet.packing!.compact.tokens).toBe(count(packet.text));
      expect(count(packet.text)).toBeLessThanOrEqual(limit);
    }
  });

  it("ranks user evidence once per chunk and strips trailing references without dropping the reply", async () => {
    const embedded: string[] = [];
    const adapter = beamHybrid(async texts => texts.map(text => {
      embedded.push(text);
      return new Float32Array(384).fill(1, /rain|irrigation/.test(text) ? 0 : 1, 2);
    }));
    const sessions = beamHaystack([
      [{ role: "user", content: "A little rain ->-> 12, 13" }, { role: "user", content: "A little rain" }],
      [{ role: "assistant", content: question }],
      [{ role: "user", content: "My orchard irrigation is at noon. ->-> 29" }, { role: "assistant", content: "Confirmed" }],
      [{ role: "user", content: "I drew an arrow ->-> here" }],
    ], item.groupKey, "1M");
    const state = await adapter.init(sessions);
    const hits = await adapter.query(question, state, 2);
    expect(embedded.filter(text => text === "A little rain")).toHaveLength(1);
    expect(embedded).toContain("I drew an arrow ->-> here");
    expect(embedded.filter(text => text === question)).toHaveLength(1);
    expect(embedded.join(" ")).not.toMatch(/Confirmed|->-> \d/);
    expect(hits.map(hit => hit.sessionId)).toEqual([sessions[2].id, sessions[0].id]);
    const contexts = hits.map(hit => ({ ...sessions.find(s => s.id === hit.sessionId)!, sessionId: hit.sessionId }));
    const { compact, sessionOrder } = packBeamPrompts(question, contexts, 256, "beam-hybrid-v1");
    for (const { text, stats } of [compact, sessionOrder]) {
      expect(text).toContain("U: A little rain\nU: A little rain\nU: My orchard irrigation is at noon.\nA: Confirmed");
      expect(text).not.toMatch(/hidden|->->/);
      expect(stats.tokens).toBe(count(text));
      expect(stats.tokens).toBeLessThanOrEqual(256);
      expect(stats.wholeTurns).toHaveLength(4);
    }
  });

  it("rejects the hybrid adapter outside compact BEAM runs before any download", async () => {
    const args = ["--offline", "--adapter", "beam-hybrid", "--prepare-only"];
    await expect(runQaCommand("beam", ["--beam-reader", "dated", "--adapter", "bm25"])).rejects.toThrow("--beam-reader dated");
    await expect(runQaCommand("beam", [...args, "--beam-reader", "unknown"])).rejects.toThrow("--beam-reader dated");
    await expect(runQaCommand("locomo", args)).rejects.toThrow("applies to BEAM only");
    await expect(runQaCommand("beam", args)).rejects.toThrow("needs --context-tokens");
    await expect(beamHybrid().init([{ id: "unstructured", content: question }])).rejects.toThrow("structured turns");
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
    for (const mode of ["beam-compact-v1", "beam-compact-v2", "beam-hybrid-v1"] as const) {
      const { compact, sessionOrder } = packBeamPrompts(question, [context], budget, mode);
      expect(compact.text).toContain("changes every month");
      expect(sessionOrder.text).toContain("ferry");
      expect(sessionOrder.text).not.toContain("changes every month");
    }
  });

  it("bounds a static profile of user instructions to its conversation and charges both prompt orders", () => {
    const rule = "Always include calendar dates when I ask for schedules.";
    const profile = beamProfile([{ id: "one", content: "", turns: [
      { role: "user", content: [rule + " ->-> 14, 5", rule, "What about always watering?", "Always on call."].join("\n") },
      { role: "assistant", content: "Always mention bicycles when I ask for schedules." },
    ] }], 2048);
    expect(profile.split(rule)).toHaveLength(2);
    expect(profile).not.toMatch(/bicycles|14|watering|on call/);
    const profiles = new Map([[item.groupKey, profile], ["other", ""]]);
    const reader = compactBeam(2048, "beam-hybrid-v1", profiles);
    const prompt = reader.reader(item, [source(1, "My orchard is watered weekly.".repeat(300))]);
    expect(prompt.text).toContain(rule);
    expect(prompt.packing!.compact.tokens).toBe(count(prompt.text));
    expect(prompt.packing!.sessionOrder.tokens).toBeLessThanOrEqual(2048);
    expect(reader.reader({ ...item, groupKey: "other" }, []).text).not.toContain(rule);
    expect(() => reader.reader({ ...item, groupKey: "unknown" }, [])).toThrow(/profile/);
    const turns = Array.from({ length: 200 }, (_, i) => ({ role: "user", content: rule.replace("dates", "dates " + i) }));
    for (const budget of [128, 2048, 14000]) {
      expect(count(beamProfile([{ id: "many", content: "", turns }], budget))).toBeLessThanOrEqual(Math.min(1700, budget / 8));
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

  it("only exports reader inputs on request, never references, rubrics or judge metadata", async () => {
    await expect(runQaCommand("beam", ["--save-prompts"])).rejects.toThrow("--save-prompts requires --prepare-only");
    mkdirSync("eval/reports", { recursive: true });
    const dir = mkdtempSync("eval/reports/beam-prompts-test-");
    try {
      const rows = await runQaCommand("beam", ["--offline", "--smoke", "--adapter", "bm25",
        "--context-tokens", "256", "--prepare-only", "--save-prompts", "--out", dir]);
      const prompts = readFileSync(join(dir, "prompts.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(prompts).toHaveLength(2);
      for (const p of prompts) {
        const row = rows.find(r => r.questionId === p.id)!;
        expect(p).toEqual({ id: row.questionId, prompt: expect.any(String), tokens: row.packing!.compact.tokens,
          promptSha256: createHash("sha256").update(p.prompt).digest("hex") });
        expect(countTokens(p.prompt)).toBe(p.tokens);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
      expect(existsSync(join(dir, "prompts.ndjson"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
