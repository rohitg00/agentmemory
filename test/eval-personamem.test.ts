import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { countInput } from "../eval/runner/qa/compact-text.js";
import { createChoiceReader } from "../eval/runner/qa/personamem/compact.js";
import { prepareChoices, replayChoices } from "../eval/runner/qa/personamem/replay.js";
import { createChatClient } from "../eval/runner/qa/llm.js";
import { startMockServer } from "../eval/runner/qa/mock-server.js";
import { fixtureReply, personamem } from "../eval/runner/qa/personamem/benchmark.js";
import { preparePersonaMem } from "../eval/runner/qa/personamem/data.js";
import { historyTurns, preferenceReader } from "../eval/runner/qa/personamem/evidence.js";
import { extractAnswer, UPSTREAM } from "../eval/runner/qa/personamem/scorer.js";
import { runQa } from "../eval/runner/qa/pipeline.js";
import type { Adapter, Session } from "../eval/runner/types.js";

describe("PersonaMem compact reader", () => {
  const choices = "(a) Aspen, (b) Larch, (c) Juniper, (d) Hemlock";
  const user = (content: string) => ({ role: "user", content });
  function compactReader(history: Session[]) {
    const reader = createChoiceReader();
    historyTurns(history).forEach(reader.append);
    return reader.read;
  }
  const earlier = { id: "one", content: "ignored", turns: [user("Larch is my favorite tree.")] };
  const later = { id: "two", content: "ignored", turns: [user("I now prefer Juniper.")] };

  it("uses earlier statements for suggestions and sends changes, negation and ties to the model", () => {
    const plan = compactReader([earlier]);
    expect(plan("Suggest a new tree", choices)).toEqual({ local: "<final_answer>(b)" });
    for (const q of ["What new tree should I avoid?", "What were my ideas before my preferences changed?"]) {
      expect(plan(q, choices).prompt).toContain(earlier.turns[0].content);
    }
    expect(compactReader([])("Suggest a new tree", choices).prompt).toContain(choices);
    expect(() => plan("New suggestion", "(a) Aspen")).toThrow(/four labeled/);
  });

  it("resolves a request for several options only with unambiguous supporting evidence", () => {
    const plan = compactReader([earlier]);
    const question = "What are some options for trees?";
    const alternative = choices.replace("Aspen", "Switch to Aspen instead of pine");
    const local = { local: "<final_answer>(b)" };
    expect(plan(question, choices)).toEqual(local);
    expect(plan(question, alternative)).toEqual(local);
    const transitions = alternative.replace("Hemlock", "I used to like Hemlock");
    expect(plan(question, transitions).prompt).toContain(transitions);
    expect(plan(question, choices.replace("Aspen", "Avoid Aspen")).prompt).toContain("Avoid Aspen");
    for (const q of ["What were some options for trees?", "What are some options to avoid?", "What are some options now?"]) {
      expect(plan(q, choices).prompt).toContain(earlier.turns[0].content);
    }
    expect(plan(question, "(a) Larch, (b) Larch, (c) Juniper, (d) Aspen").prompt).toContain(question);
    expect(() => plan(question, "(a) Aspen")).toThrow(/four labeled/);
  });

  it("requires separate affirmative user statements and a clear lead for direct questions", () => {
    const question = "Which route would suit me?";
    const options = "(a) Harbor ferry, (b) Alpine trail, (c) Desert drive, (d) City tram";
    const a = user("I enjoy the alpine trail.");
    const b = user("The alpine trail suits my hiking style.");
    const read = (...turns: ReturnType<typeof user>[]) =>
      compactReader([{ id: "trail", content: "ignored", turns }]);
    expect(read(a, b)(question, options)).toEqual({ local: "<final_answer>(b)" });
    const reordered = "(a) Desert drive, (b) City tram, (c) Harbor ferry, (d) Alpine trail";
    expect(read(b, a)(question, reordered)).toEqual({ local: "<final_answer>(d)" });
    for (const turns of [
      [a], [a, a], [a, { ...b, role: "assistant" }], [a, user("I dislike the alpine trail.")],
      [user("An alpine landscape"), user("I enjoy alpine air")],
      [a, b, user("I enjoy the harbor ferry."), user("The harbor ferry suits my style.")],
    ]) {
      expect(read(...turns)(question, options).prompt).toContain(question);
    }
    for (const q of ["Which route would not suit me?", "Which route did I mention before?", "Which route do I prefer now?"]) {
      expect(read(a, b)(q, options).prompt).toContain(q);
    }
  });

  it("keeps prompts chronological, private to a cutoff and independent of question metadata", async () => {
    const assistant = { id: "bot", content: "ignored", turns: [{ role: "assistant", content: "Do not include this Larch hint" }] };
    const question = "Did I change my favorite tree?";
    const full = compactReader([earlier, assistant, earlier, later])(question, choices);
    expect(full.prompt).toMatch(/Larch is my favorite tree\.[\s\S]+I now prefer Juniper\./);
    expect(full.prompt).not.toContain("Do not include");
    expect(full.prompt!.split("Larch is my favorite")).toHaveLength(2);
    expect(full.tokens).toBe(countInput(full.prompt!));
    expect(compactReader([earlier])(question, choices).prompt).not.toContain("now prefer");
    const { items } = await preparePersonaMem("fixture", true);
    const masked = items.map(q => ({ ...q, answer: "changed", type: "blind", goldSessionIds: ["unused"] }));
    expect(prepareChoices(items)).toEqual(prepareChoices(masked));
    expect(() => prepareChoices([items[0], items[0]])).toThrow(/Duplicate/);
  });

  it("produces the same decisions for isolated, reordered and diverging prefixes", () => {
    const topic = (id: string, history: Session[]) => ({
      id, groupKey: id, haystack: history, choices, question: "Which tree was I growing?",
    });
    const other = { ...earlier, turns: [user("Try Hemlock instead.")] };
    const questions = [
      topic("late", [earlier, later]), topic("early", [earlier]), topic("other", [earlier, other]),
      topic("empty", []), topic("third", [earlier, other, later]),
    ];
    for (const compact of [true, false]) {
      const isolated = questions.flatMap(q => prepareChoices([q], compact));
      expect(prepareChoices(questions, compact)).toEqual(isolated);
      expect(prepareChoices([...questions].reverse(), compact)).toEqual(isolated.reverse());
    }
    const mixed = [questions[0], { ...questions[1], groupKey: "late" }];
    expect(() => prepareChoices(mixed)).toThrow(/prefix/);
    expect(() => prepareChoices([topic("lost", [{ id: "empty", content: "" }])])).toThrow(/structured/);
  });

  it("preserves surrogate pairs around long excerpts and leaves enough space for the choices", () => {
    const text = "Larch " + "x".repeat(773) + "🌲" + "x".repeat(700) + "🌲" + "y".repeat(330);
    const plan = compactReader([{ ...earlier, turns: [user(text)] }])("Which tree?", choices);
    expect(plan.prompt).toContain(" […] ");
    expect(plan.prompt).toContain(choices);
    expect(plan.prompt).not.toMatch(/[\uD800-\uDFFF]/u);
  });

  it("replays every required model decision once, counts length failures and rejects mixed or stale responses", async () => {
    const { items } = await preparePersonaMem("fixture", true);
    const haystack = [earlier];
    const questions = ["Which tree?", "Which tree did I like?", "Suggest a new tree"].map((question, i) => ({
      ...items[0], id: String(i), question, choices, answer: "(b)", groupKey: "one", haystack,
    }));
    const plans = prepareChoices(questions);
    const calls = plans.filter(p => "prompt" in p).map(({ id, promptSha256 }) => ({
      id, promptSha256, model: "reader", modelSha256: "a".repeat(64), setupSha256: "b".repeat(64),
      inputTokens: 30, outputTokens: 10, finish: "stop", output: '{"choice":"b"}',
    }));
    expect(calls).toHaveLength(2);
    const [first, second] = calls;
    const score = (values: unknown[]) => replayChoices(questions, values).metrics;
    expect(score([second, first])).toMatchObject({ questions: 3, accuracy: 1, modelCalls: 2, meanInputTokens: 20 });
    expect(score([first, { ...second, finish: "length" }])).toMatchObject({ failed: 1, correct: 2 });
    expect(score([first, { ...second, output: "", outputTokens: 0 }])).toMatchObject({ failed: 1, correct: 2 });
    expect(() => score([first, { ...second, outputTokens: 0 }])).toThrow();
    expect(() => score([first])).toThrow(/Missing/);
    expect(() => score([first, first])).toThrow(/Duplicate/);
    expect(() => score([first, { ...second, promptSha256: first.promptSha256 }])).toThrow(/stale/);
    expect(() => score([...calls, { ...first, id: "2" }])).toThrow(/unexpected/);
    expect(() => score([first, { ...second, setupSha256: "c".repeat(64) }])).toThrow(/Mixed/);
    expect(() => score([first, { ...second, output: '{"choice":"a","score":1}' }])).toThrow();
    expect(() => score([first, { ...second, inputTokens: 0 }])).toThrow();
  });
});

describe("PersonaMem local preference reader", () => {
  const choices = "(a) Aspen, (b) Larch, (c) Juniper, (d) Hemlock";
  const session = (values: string[], role = "user"): Session => ({
    id: "one", content: values.join("\n"), turns: values.map(content => ({ role, content })),
  });

  it("uses just the permitted prefix for both positive and negative cutoffs", async () => {
    const { items } = await preparePersonaMem("fixture", true);
    for (const item of items) {
      const pick = preferenceReader(item.haystack)(item.question, item.choices!);
      expect(extractAnswer(pick ?? "", item.answer).correct).toBe(true);
    }
    const cache = new WeakMap();
    const early = session(["We chose Larch"]);
    const later = session(["Juniper was selected for the garden"]);
    expect(preferenceReader([early, later], cache)("garden", choices)).toBe("<final_answer>(c)");
    expect(preferenceReader([early], cache)("garden", choices)).toBe("<final_answer>(b)");
  });

  it("rejects broken choice sets and abstains when user evidence cannot distinguish answers", () => {
    const read = preferenceReader([session(["Aspen"], "assistant"), session(["Larch"], "system")]);
    expect(read("my tree", choices)).toBeNull();
    expect(() => read("tree", choices.replace("(d)", "(c)"))).toThrow(/four labeled/);
    expect(preferenceReader([session(["My trees are Aspen and Larch"])])("tree", choices)).toBeNull();
    expect(preferenceReader([])("tree", choices)).toBeNull();
  });

  it("does not use the option position or repeated boilerplate as evidence", () => {
    const read = preferenceReader([session(["I love hiking in the alpine forest"])]);
    const opts = ["dancing", "hiking", "yoga", "jazz"];
    for (let i = 0; i < 4; i++) {
      const raw = opts.map((v, n) => "(" + "abcd"[n] + ") In the alpine forest try " + v).join(", ");
      expect(read("what activities?", raw)).toBe("<final_answer>(" + "abcd"[opts.indexOf("hiking")] + ")");
      opts.push(opts.shift()!);
    }
  });
});

describe("PersonaMem official option scorer", () => {
  it.each([
    ["(c) or (d)? <final_answer>(B)</final_answer>", "(b)", true, "(B)"],
    ["<final_answer>(a) <final_answer> (b) ", "(b)", true, "(b)"],
    ["(b) <final_answer>unavailable</final_answer>", "(b)", true, "unavailable"],
    ["<final_answer>b (b) b</final_answer>", "(b)", true, "b (b) b"],
    ["a and b, but (b)", "(b)", true, "a and b, but (b)"],
    ["(b) or (c)", "(b)", false, "(b) or (c)"],
    ["b and c", "(b)", false, "b and c"],
    ["éB", "(b)", false, "éB"],
    ["<FINAL_ANSWER>no option</final_answer>", "(d)", false, "<FINAL_ANSWER>no option"],
  ] as const)("scores %s against %s", (raw, gold, correct, predictedAnswer) => {
    expect(extractAnswer(raw, gold)).toEqual({ correct, predictedAnswer });
  });
});

describe("PersonaMem dataset and QA runner", () => {
  it("preserves CSV options and applies both positive and negative prefix cutoffs before ingestion", async () => {
    const { items, dataset } = await preparePersonaMem("fixture", true);
    expect(dataset.revision).toBe("personamem-synthetic-v1");
    expect(dataset.files).toHaveLength(2);
    expect(dataset.files.every((f) => f.pinned && f.sha256 === f.expectedSha256)).toBe(true);
    expect(items.map((q) => q.id)).toEqual(["smoke-bike", "smoke-kayak"]);
    expect(items[1].question).toBe('What name did I give my kayak,\nand what is its "call sign"?');
    expect(items[1].choices).toBe("(a) Heron, (b) Loon, (c) Tern, (d) Osprey");
    expect(items[0].haystack.map((s) => s.id)).toEqual(["fixture-bike:000000-4", "fixture-bike:000004-5"]);
    expect(items[0].haystack.map((s) => s.content).join("\n")).not.toContain("Juniper");
    expect(items[0].haystack[1].turns).toEqual([{ role: "user", content: "My bike is named Aspen." }]);
    expect(items[1].haystack[0]).toEqual({
      turns: [{ role: "user", content: "My kayak is named Osprey." }, { role: "assistant", content: "A fitting name." }],
      id: "fixture-kayak:000000-2", content: "[user] My kayak is named Osprey.\n\n[assistant] A fitting name.",
    });
  });

  it("answers only from retrieved context and records the reader, official scorer and two data hashes without calling a judge", async () => {
    const { items, dataset } = await preparePersonaMem("fixture", true);
    const adapter: Adapter<Session[]> = {
      name: "test",
      async init(sessions) { return sessions; },
      async query(question, sessions) {
        const last = !question.includes("bike") ? sessions.at(-1)! : sessions[0];
        return [{ sessionId: last.id, score: 1 }];
      },
    };
    const local = await startMockServer(fixtureReply);
    const outDir = mkdtempSync(join(tmpdir(), "personamem-test-"));
    const command = { invocation: "npm run eval:personamem:smoke", npmScript: "eval:personamem:smoke", runArgs: [] };
    try {
      const receipts = await runQa({
        benchmark: personamem, items, dataset, k: 1, outDir, adapter, adapterKey: "test", command,
        readerModel: "test-reader", client: createChatClient({ baseUrl: local.baseUrl, apiKey: "mock" }),
        selection: { full: false }, mock: true, concurrency: 2,
      });
      expect(local.requests).toBe(2);
      expect(receipts).toMatchObject([
        { questionId: "smoke-bike", goldAnswer: "(b)", correct: false, judge: null,
          reader: { output: "No option found." }, retrieval: { sessions: [{ sessionId: "fixture-bike:000000-4" }] } },
        { questionId: "smoke-kayak", goldAnswer: "(d)", correct: true, judge: null,
          reader: { output: "<final_answer>(d)", responseModel: "mock:test-reader" },
          retrieval: { sessions: [{ sessionId: "fixture-kayak:000000-2" }] } },
      ]);
      const report = (name: string) => JSON.parse(readFileSync(join(outDir, name + ".json"), "utf8"));
      expect(report("manifest")).toMatchObject({
        command, dataset, source: { revision: expect.stringMatching(/^[0-9a-f]{40}$/) }, judge: null,
        scorer: { source: UPSTREAM + "#L48-L78" },
        adapter: { contextSource: "retrieved conversation chunks in source order" },
        reader: { model: "test-reader", request: { temperature: 0, max_tokens: personamem.readerMaxTokens } },
      });
      expect(report("summary")).toMatchObject({ accuracy: 0.5, comparable: false, correct: 1, failed: 0, planned: 2 });
      expect(report("summary").comparableBlockers).not.toContain("judge model differs from the standard judge");
      expect(readFileSync(join(outDir, "receipts.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual(receipts);
    } finally {
      await local.close();
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("flags a reader on a gateway even when the unused main client points at the same gateway", async () => {
    const { items, dataset } = await preparePersonaMem("fixture", true);
    const adapter: Adapter<Session[]> = {
      name: "test",
      async init(sessions) { return sessions; },
      async query(_question, sessions) { return [{ sessionId: sessions[0].id, score: 1 }]; },
    };
    const local = await startMockServer(fixtureReply);
    const outDir = mkdtempSync(join(tmpdir(), "personamem-test-"));
    const command = { invocation: "npm run eval:personamem", npmScript: "eval:personamem", runArgs: [] };
    try {
      const gateway = createChatClient({ baseUrl: local.baseUrl, apiKey: "k" });
      await runQa({
        benchmark: personamem, items, dataset, k: 1, outDir, adapter, adapterKey: "test", command,
        readerModel: personamem.defaultReaderModel, client: gateway, readerClient: gateway,
        selection: { full: true }, mock: false, concurrency: 1,
      });
      const blockers = JSON.parse(readFileSync(join(outDir, "summary.json"), "utf8")).comparableBlockers;
      expect(blockers).toContain("reader uses a non-standard model endpoint");
      expect(blockers).not.toContain("uses a non-standard model endpoint");
    } finally {
      await local.close();
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
