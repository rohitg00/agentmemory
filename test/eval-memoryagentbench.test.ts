import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createChatClient } from "../eval/runner/qa/llm.js";
import { LONGMEM_JUDGE, SUMMARY_JUDGE, mabMockReply, memoryAgentBench, primaryMetric, summarizeLocalGrades } from "../eval/runner/qa/memoryagentbench/benchmark.js";
import { examplesFromHistory } from "../eval/runner/qa/memoryagentbench/classify.js";
import { HF_REVISION, SHARDS, itemsFromGroups, withPunktData } from "../eval/runner/qa/memoryagentbench/data.js";
import { EvidenceIndex } from "../src/state/evidence-index.js";
import { eventReader } from "../eval/runner/qa/memoryagentbench/events.js";
import { prepareMabEngine } from "../eval/runner/qa/memoryagentbench/engine.js";
import { startMockServer } from "../eval/runner/qa/mock-server.js";
import { pythonRows } from "../eval/runner/qa/python-json.js";
import { runQa } from "../eval/runner/qa/pipeline.js";
import type { Adapter } from "../eval/runner/types.js";
import { installIiiArchive } from "../src/cli/engine-install.js";
import { III_PINNED_VERSION } from "../src/version.js";

vi.mock("../src/cli/engine-install.js", () => ({ installIiiArchive: vi.fn() }));

const hasPython = spawnSync("python3", ["-I", "--version"], { timeout: 15_000 }).status === 0;

const group = (source: string, split: string, index = 0) => ({
  split, source, index, chunks: ["Smoke answer: France", "Another source"],
  questions: [
    { ordinal: 0, upstreamId: "shared-id", question: "Where?", query: "Now Answer the Question: Where?", answers: ["France", "French Republic"], maxTokens: 50 },
    { ordinal: 1, upstreamId: "other-id", question: "Which country?", query: "Now Answer the Question: Which country?", answers: ["France"], maxTokens: 50 },
  ],
});

describe("MemoryAgentBench", () => {
  it("keeps partial recall separate from exact matches and rejects missing or invalid grades", () => {
    const metric = primaryMetric("recsys_redial_full");
    expect(summarizeLocalGrades(metric, [0, 0.5, 1])).toEqual({ meanRecallAt5: 0.5 });
    expect(summarizeLocalGrades("exact_match", [1, 0])).toEqual({ correct: 1, accuracy: 0.5 });
    expect(() => summarizeLocalGrades("exact_match", [0.5])).toThrow("Invalid");
    for (const scores of [[], [NaN], [Infinity], [-0.1], [1.1]]) {
      expect(() => summarizeLocalGrades(metric, scores)).toThrow("Invalid");
    }
  });

  it.skipIf(!hasPython)("learns ReDial recommendations from history, excludes seen titles and resets per question", async () => {
    const catalog = ["It", "It Takes Two", "Twins", "Up", ...Array.from({ length: 22 }, (_, i) => "Movie " + i)];
    const history = [
      "Dialogue 1: User: It Takes Two (1995) System: Twins (1988)",
      "Dialogue 2: User: It (2017) System: Up (2009)",
      "Dialogue 3: System: Up (2009)",
      "Dialogue 4: User: Space travel System: Movie 21 (2000)",
      "Dialogue 5: User: Space opera System: Movie 21 (2000)",
      "Dialogue 6: System: Up (2009)",
      "Dialogue 7: System: Up (2009)",
      ...catalog.slice(4).map((title, i) => "Dialogue " + (i + 8) + ": System: " + title + " (2000)"),
    ].join("\n");
    const question = "User: I enjoyed It Takes Two (1995). System: ";
    const script = "eval/runner/qa/memoryagentbench/recommend.py";
    const split = history.indexOf("Two");
    const rows = await pythonRows([script], {
      catalog, chunks: [history.slice(0, split), history.slice(split)],
      questions: [question, "User: It (2017)", "User: Please cheer it up", question, "User: Space please", "User: Twins (1988)"],
    }, 6);
    const lists = rows.map(row => String(row).split("\n").map(line => line.replace(/^\d+\. /, "")));
    expect(lists[0][0]).toBe("Twins");
    expect(lists[0]).not.toContain("It Takes Two");
    expect(lists[1][0]).toBe("Up");
    expect(lists[1]).not.toContain("It");
    expect(lists[2][0]).toBe("Up");
    expect(lists[3]).toEqual(lists[0]);
    expect(lists[4][0]).toBe("Movie 21");
    expect(lists[5][0]).toBe("It Takes Two");
    expect(lists[5]).not.toContain("Twins");
    for (const list of lists) expect(new Set(list).size).toBe(20);
  });

  it.skipIf(!hasPython)("uses ReDial keywords below the document frequency cutoff and discards them at 20%", async () => {
    const chunks = Array.from({ length: 30 }, (_, i) => {
      const cue = i < 5 ? "silent comedy" : "comedy";
      const line = i < 6 ? "User: " + cue + " System: Metropolis (1927)" : "System: Up (2009)";
      return "Dialogue " + (i + 1) + ": " + line;
    });
    const rows = await pythonRows(["eval/runner/qa/memoryagentbench/recommend.py"], {
      chunks, catalog: ["Metropolis", "Up"], questions: ["User: silent", "User: comedy"],
    }, 2);
    expect(rows).toEqual(["1. Metropolis\n2. Up", "1. Up\n2. Metropolis"]);
  });

  it.skipIf(!hasPython)("uses a compound relation once and follows later updates on each hop", async () => {
    const questions = [
      "Who is the head coach of Harbor FC?",
      "What is the seat of government of the country of citizenship of the head coach of Harbor FC?",
      "Who is the head of government of the country of citizenship of the head coach of Harbor FC?",
      "What is the official language of Coastland?",
      "What is the original language of Drift?",
      "What language was Drift written in?",
      "In which city did the author of Drift breathe their last?",
      "Which languages does the author of Drift speak?",
      "Which city saw the demise of the author of Drift?",
      "Who is the head of state of the country of citizenship of the head coach of Harbor FC?",
    ];
    const rows = await pythonRows(["eval/runner/qa/memoryagentbench/structured.py"], {
      task: "facts",
      chunks: [
        "0. The head coach of Harbor FC is Blake.",
        "1. Blake is a citizen of Coastland.",
        "2. The capital of Coastland is Old Bay.",
        "3. The current head of the Coastland government is Morgan.",
        "4. The capital of Coastland is New Bay.",
        "5. The official language of Coastland is Luma.",
        "6. Luma was created by Drew.",
        "7. Drew speaks the language of Sol.",
        "8. The original language of Drift is Luma.",
        "9. Drift was written in the language of Sol.",
        "10. The author of Drift is Kelly.",
        "11. Kelly died in the city of Dawn.",
        "12. Kelly speaks the language of Sol.",
        "13. Blake is associated with the sport of Football.",
        "14. Football was created in the country of Coastland.",
        "15. The head of state in Coastland is Parker.",
      ],
      questions,
    }, questions.length);
    expect(rows).toEqual(["Blake", "New Bay", "Morgan", "Luma", "Luma", "Sol", "Dawn", "Sol", "Dawn", "Parker"]);
  });

  it("keeps offices and government language questions distinct from head of state", async () => {
    const questions = [
      "Who is the leader of the government of Coastland?",
      "In what language are official government records written in Coastland?",
      "Which city is the birthplace of the current holder of the Coastland Attorney General's office?",
      "Who is the head of state in Coastland?",
    ];
    const rows = await pythonRows(["eval/runner/qa/memoryagentbench/structured.py"], {
      task: "facts",
      chunks: [
        "0. The head of state in Coastland is Ellis.",
        "1. The current head of the Coastland government is Lee.",
        "2. The Coastland Attorney General is Riley.",
        "3. Riley was born in the city of Kelby.",
        "4. The Coastland Attorney General is Morgan.",
        "5. Morgan was born in the city of Dawn.",
        "6. The official language of Coastland is Miran.",
      ],
      questions,
    }, questions.length);
    expect(rows).toEqual(["Lee", "Miran", "Dawn", "Ellis"]);
  });

  it("combines evidence across the next passages when a different option matches an isolated sentence", () => {
    const before = "Mara checked the weather radio.";
    const start = "Mara unlocked the lighthouse door.";
    const after = "Mara repaired the brass lantern.";
    const background = "The wind blew through the coastal trees. ";
    const read = eventReader([
      before, background.repeat(60), start,
      "Mara inspected the lantern.", background.repeat(7),
      "The brass casing needed a new hinge.", background.repeat(7),
      "She repaired it before nightfall.", background.repeat(7),
    ]);
    for (const choices of [[before, after], [after, before]]) {
      expect(read({ previous: [start], choices })).toBe(after);
    }
  });

  it("reuses raw history matches without sharing answers or sequence weights", () => {
    const search = vi.spyOn(EvidenceIndex.prototype, "search");
    try {
      const start = "Rina opened the observatory.";
      const next = "Rina scanned the sky.";
      const choices = ["Rina aimed the telescope.", "Rina watered the garden."];
      const read = eventReader([start, next, choices[0]]);
      read({ previous: [start, next], choices });
      const question = { previous: [next, start], choices: [...choices].reverse() };
      const result = read(question);
      expect(search.mock.calls.filter(([text]) => text === next)).toHaveLength(1);
      expect(result).toBe(eventReader([start, next, choices[0]])(question));
      expect(eventReader([start, next, choices[1]])(question)).toBe(choices[1]);
    } finally {
      search.mockRestore();
    }
  });

  it("keeps the actor and action together in the scene after the last event", () => {
    const gap = "The forest grew quiet in the evening light. ";
    const arrival = "Cam arrived at the cabin.";
    const welcome = "Cam welcomed the lost hikers inside.";
    const radio = "Cam checked the radio and tested the batteries.";
    const read = eventReader([
      "Cam was nearby as Nora checked the radio and tested the batteries.",
      gap.repeat(74), arrival, gap.repeat(4),
      "Cam welcomed the hikers and offered them a warm place by the stove.", gap.repeat(15),
    ]);

    for (const choices of [[radio, welcome], [welcome, radio]]) {
      expect(read({ previous: [arrival], choices })).toBe(welcome);
    }
  });

  it("follows the supplied event history when both endings appear in the story", () => {
    const atSea = "Rowan climbed the lighthouse tower.";
    const onLand = "Rowan saddled the pony.";
    const light = "Rowan lit a brass lantern.";
    const gate = "Rowan opened the orchard gate.";
    const read = eventReader([atSea, light, "It rained in town. ".repeat(100), onLand, gate]);
    for (const choices of [[light, gate], [gate, light]]) {
      expect(read({ previous: [onLand], choices })).toBe(gate);
      expect(read({ previous: [atSea], choices })).toBe(light);
    }
    expect(() => read({ previous: [], choices: [gate, light] })).toThrow(/Incomplete/);
    expect(() => eventReader([" "])).toThrow(/Missing/);
  });

  it("reads numeric labels only from complete in-context examples across chunks", () => {
    expect(examplesFromHistory(["Card limit 12\nlabel:", "2\n\nWhere is", "Santiago? LABEL: 35"])).toEqual([
      { text: "Card limit 12", label: "2" }, { text: "Where is Santiago?", label: "35" },
    ]);
    expect(() => examplesFromHistory(["first label: 1\ntruncated"])).toThrow(/final example label/);
    expect(() => examplesFromHistory(["first label: 1 label: 2"])).toThrow(/example text/);
    expect(() => examplesFromHistory([])).toThrow(/No labeled/);
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "darwin")("installs and reuses the pinned engine without replacing a different local version", () => {
    const home = mkdtempSync(join(tmpdir(), "eval-mab-engine-"));
    const localDir = join(home, ".agentmemory", "bin");
    const local = join(localDir, "iii");
    const cached = join(localDir, "eval-iii-" + III_PINNED_VERSION, "iii");
    const binary = (version: string) => "#!/bin/sh\nprintf '%s\\n' " + version + "\n";
    const install = vi.mocked(installIiiArchive);
    vi.stubEnv("HOME", home);
    vi.stubEnv("AGENTMEMORY_EVAL_III", undefined);
    try {
      mkdirSync(localDir, { recursive: true });
      writeFileSync(local, binary("0.0.0"), { mode: 0o755 });
      install.mockImplementation(({ binDir, binPath }) => {
        mkdirSync(binDir, { recursive: true });
        writeFileSync(binPath, binary(III_PINNED_VERSION), { mode: 0o755 });
        return { ok: true };
      });
      expect(prepareMabEngine()).toBe(cached);
      expect(prepareMabEngine()).toBe(cached);
      expect(install).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ binPath: cached, version: III_PINNED_VERSION }));
      expect(readFileSync(local, "utf8")).toBe(binary("0.0.0"));
      vi.stubEnv("AGENTMEMORY_EVAL_III", local);
      expect(() => prepareMabEngine()).toThrow("AGENTMEMORY_EVAL_III must point to iii " + III_PINNED_VERSION + "; got 0.0.0");
    } finally {
      vi.unstubAllEnvs();
      install.mockReset();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasPython)("isolates tokenizer files and removes them after successful and failed loads", async () => {
    const root = mkdtempSync(join(tmpdir(), "eval-mab-archive-"));
    const archive = join(root, "punkt.zip");
    const file = join("punkt_tab", "english", "ortho_context.tab");
    try {
      mkdirSync(join(root, "punkt_tab", "english"), { recursive: true });
      writeFileSync(join(root, file), "pinned data");
      execFileSync("python3", ["-I", "-m", "zipfile", "-c", archive, "punkt_tab"], { cwd: root, timeout: 15_000 });
      const first = await withPunktData("python3", archive, async (dir) => {
        const model = join(dir, "tokenizers", file);
        expect(readFileSync(model, "utf8")).toBe("pinned data");
        if (process.platform !== "win32") {
          for (const path of [dir, join(dir, "tokenizers"), model]) {
            expect(statSync(path).mode & 0o077).toBe(0);
          }
        }
        return dir;
      });
      expect(existsSync(first)).toBe(false);
      let second = "";
      await expect(withPunktData("python3", archive, async (dir) => {
        second = dir;
        throw new Error("load failed");
      })).rejects.toThrow("load failed");
      expect(second).not.toBe(first);
      expect(existsSync(second)).toBe(false);
      expect(existsSync(archive)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);

  it("pins all four published shards and namespaces repeated upstream IDs without duplicating chunks", () => {
    expect(SHARDS).toHaveLength(4);
    expect(SHARDS.every((shard) => shard.revision === HF_REVISION && /^[a-f0-9]{64}$/.test(shard.sha256))).toBe(true);
    const items = itemsFromGroups([group("eventqa_full", "Accurate_Retrieval"), group("eventqa_65536", "Accurate_Retrieval")]);
    expect(new Set(items.map((item) => item.id)).size).toBe(4);
    expect(items[0].task?.answers).toEqual(["France", "French Republic"]);
    expect(items[0].task?.upstreamId).toBe(items[2].task?.upstreamId);
    expect(items[0].haystack).toBe(items[1].haystack);
    expect(items[0].haystack).not.toBe(items[2].haystack);
    expect(items[0].haystack.map((chunk) => chunk.content)).toEqual(["Smoke answer: France", "Another source"]);
  });

  it.each([
    ["ruler_qa1_197K", "substring_exact_match"], ["eventqa_131072", "substring_exact_match"],
    ["icl_nlu_8296shot_balance", "exact_match"], ["detective_qa", "exact_match"],
    ["factconsolidation_mh_262k", "substring_exact_match"], ["recsys_redial_full", "recsys_recall@5"],
    ["infbench_sum_eng_shots2", "gpt-4-f1"], ["longmemeval_s*", "llm_accuracy"],
  ])("selects the published primary metric for %s", (source, metric) => {
    expect(primaryMetric(source)).toBe(metric);
  });

  it("uses the official task query and ranks chunk text before the reader instructions", () => {
    const item = itemsFromGroups([group("ruler_qa1_197K", "Accurate_Retrieval")])[0];
    const benchmark = memoryAgentBench({ ask: vi.fn() });
    expect(benchmark.retrievalQuery(item)).toBe("Where?");
    const prompt = benchmark.reader(item, [
      { sessionId: "b", content: "second chunk" }, { sessionId: "a", content: "first chunk" },
    ]);
    expect(prompt).toMatchObject({
      text: "Memory 1:\nsecond chunk\n\nMemory 2:\nfirst chunk\n\nNow Answer the Question: Where?",
      system: "You are a helpful assistant that can read the context and memorize it for future retrieval.",
      temperature: 0.7, maxTokens: 50,
    });
  });

  it("records a truncated reasoning judge response without awarding credit for its partial verdict", async () => {
    const items = itemsFromGroups([group("longmemeval_s*", "Accurate_Retrieval")]).slice(0, 1);
    const judgeModel = "o3-mini";
    const ask = vi.fn(async ({ action }) => action === "longmem" ? "Judge the answer" : {});
    const benchmark = memoryAgentBench({ ask: ask as Parameters<typeof memoryAgentBench>[0]["ask"] }, judgeModel);
    const outDir = mkdtempSync(join(tmpdir(), "eval-mab-truncated-"));
    try {
      const [receipt] = await runQa({
        benchmark, items, adapter: { name: "fixture", init: async () => null, query: async () => [] },
        adapterKey: "fixture", k: 10, outDir, dataset: { name: "fixture", revision: HF_REVISION, pinned: true, files: [] },
        readerModel: benchmark.defaultReaderModel, judgeModel, client: {
          endpoint: "https://example.test/v1",
          async complete({ model }) {
            const isJudge = model === judgeModel;
            return { text: isJudge ? "yes" : "France", responseModel: model, requestId: null,
              usage: null, latencyMs: 0, attempts: 1, truncated: isJudge };
          },
        },
        command: { invocation: "fixture command", npmScript: null, runArgs: [] }, selection: { full: false }, mock: true,
        concurrency: 1,
      });
      expect(receipt).toMatchObject({ status: "error", phase: "judge", correct: false, scores: {},
        judgeCalls: [{ model: judgeModel, output: "yes", truncated: true }] });
      expect(receipt.error).toBe("Reasoning model used its whole completion budget before finishing");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("uses the shared mock HTTP, calls only the appropriate judges, and records question and dataset receipts", async () => {
    const items = itemsFromGroups([
      group("ruler_qa1_197K", "Accurate_Retrieval"),
      group("longmemeval_s*", "Accurate_Retrieval"),
      group("recsys_redial_full", "Test_Time_Learning"),
      group("infbench_sum_eng_shots2", "Long_Range_Understanding"),
      group("factconsolidation_sh_6k", "Conflict_Resolution"),
    ]);
    const benchmark = memoryAgentBench({ ask: vi.fn(async ({ action, task }) => {
      if (action === "longmem") return "I will give you a question";
      if (action === "summary-prompts") return [
        "Please act as an impartial judge and evaluate the fluency", "Please act as an impartial judge and evaluate the recall",
        'Please act as an impartial judge and return "sentence_count"',
      ];
      if (action === "summary-metrics") return { "gpt-4-f1": 0.5 };
      return { [primaryMetric(task.source)]: 1 };
    }) as Parameters<typeof memoryAgentBench>[0]["ask"] });
    const adapter: Adapter<{ id: string }> = {
      name: "fixture",
      init: vi.fn(async (chunks) => ({ id: chunks[0].id })),
      query: async (_query, state) => [{ sessionId: state.id, score: 1 }],
    };
    const dir = mkdtempSync(join(tmpdir(), "eval-mab-"));
    const server = await startMockServer(mabMockReply);
    const files = SHARDS.map((spec) => ({ ...spec, expectedSha256: spec.sha256, pinned: true, downloaded: false }));
    try {
      const receipts = await runQa({
        benchmark, items, adapter, adapterKey: adapter.name, k: 10, outDir: dir,
        dataset: { name: "MemoryAgentBench", revision: HF_REVISION, files, pinned: true }, readerModel: "fixture-reader",
        judgeModel: LONGMEM_JUDGE, client: createChatClient({ baseUrl: server.baseUrl, apiKey: "mock" }),
        command: { invocation: "fixture command", npmScript: null, runArgs: [] }, selection: { full: false }, mock: true,
        concurrency: 2,
      });
      expect(adapter.init).toHaveBeenCalledTimes(5);
      expect(server.requests).toBe(18);
      expect(receipts.map((r) => r.status)).toEqual(items.map(() => "ok"));
      expect(receipts[0].judgeCalls).toEqual([]);
      expect(receipts[2].judgeCalls?.map((judge) => judge.model)).toEqual([LONGMEM_JUDGE]);
      expect(receipts[6].judgeCalls?.map((judge) => judge.model)).toEqual([SUMMARY_JUDGE, SUMMARY_JUDGE, SUMMARY_JUDGE]);
      expect(receipts[6].scores["gpt-4-f1"]).toBe(0.5);
      expect(receipts[0].reader).toMatchObject({ model: "fixture-reader", responseModel: "mock:fixture-reader",
        promptSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf-8"))).toMatchObject({
        dataset: { revision: HF_REVISION, files }, command: { invocation: "fixture command" }, reader: { model: "fixture-reader" },
      });
      expect(readFileSync(join(dir, "receipts.ndjson"), "utf-8").trim().split("\n")).toHaveLength(items.length);
      expect(JSON.parse(readFileSync(join(dir, "summary.json"), "utf-8"))).toMatchObject({
        planned: 10, completed: 10, failed: 0, comparable: false,
        comparableBlockers: expect.arrayContaining(["reader model differs from the standard reader"]),
        usage: { judge: { promptTokens: expect.any(Number), completionTokens: expect.any(Number) } },
        byCompetency: { Long_Range_Understanding: { bySource: { infbench_sum_eng_shots2: { score: 0.5 } } } },
      });
      expect(JSON.parse(readFileSync(join(dir, "summary.json"), "utf-8")).usage.judge.promptTokens).toBeGreaterThan(0);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
