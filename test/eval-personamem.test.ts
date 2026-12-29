import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createChatClient } from "../eval/runner/qa/llm.js";
import { startMockServer } from "../eval/runner/qa/mock-server.js";
import { fixtureReply, personamem } from "../eval/runner/qa/personamem/benchmark.js";
import { preparePersonaMem } from "../eval/runner/qa/personamem/data.js";
import { preferenceReader } from "../eval/runner/qa/personamem/evidence.js";
import { extractAnswer, UPSTREAM } from "../eval/runner/qa/personamem/scorer.js";
import { runQa } from "../eval/runner/qa/pipeline.js";
import type { Adapter, Session } from "../eval/runner/types.js";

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
