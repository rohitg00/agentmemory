import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { auditRows } from "../eval/runner/beam-audit.js";
import { beam, judgeBeam, summarizeBeam, type BeamJudgeReceipt } from "../eval/runner/qa/beam.js";
import { beamBrief } from "../eval/runner/qa/beam-calendar.js";
import { BEAM_INPUT, beamQuestions } from "../eval/runner/qa/beam-data.js";
import { beamHybrid, beamHybridConfig, beamProfile } from "../eval/runner/qa/beam-hybrid.js";
import { compactBeam } from "../eval/runner/qa/beam-compact.js";
import type { BuiltPrompt } from "../eval/runner/qa/benchmarks.js";
import type { ModelCall, QaReceipt } from "../eval/runner/qa/pipeline.js";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function recorded(prompt: BuiltPrompt, output: string): ModelCall {
  return {
    promptId: prompt.id, promptSha256: hash(prompt.system ? JSON.stringify([prompt.system, prompt.text]) : prompt.text),
    output, model: "fixture", responseModel: "fixture", requestId: null, usage: null,
    latencyMs: 1, attempts: 1, temperature: 0, maxTokens: 100,
  };
}

async function fixture() {
  const items = beamQuestions("chat", {
    information_extraction: [
      { question: "Which color?", answer: "red", rubric: ["mentions red"] },
      { question: "Which fruit?", answer: "apple", rubric: ["mentions apple"] },
    ],
    event_ordering: [{ question: "Order?", answer: ["first", "second"], rubric: ["first", "second"] }],
  });
  const session = { id: "chat/chunk-1", turns: [{ role: "user", content: "first then second" }], content: "user: first then second" };
  const history = [{ ...session, sessionId: session.id }];
  const dataset = { name: "BEAM 100K", revision: "fixture", pinned: true, files: [] };
  const data = { items, dataset, loadHaystack: async () => [session] };
  const manifest: Parameters<typeof auditRows>[0] = {
    benchmark: "beam", mock: false, metricVersion: "beam-qa-v1", schemaVersion: 1, config: { tier: "100K" },
    selection: { full: true, questions: items.length, selectedQuestionIds: items.map(i => i.id) },
    reader: { model: "fixture" }, judge: { model: "fixture" }, adapter: { name: "bm25", k: 1 }, dataset: structuredClone(dataset),
  };
  const excluded = new Set([JSON.stringify(["chat", "information_extraction", "Which color?"])]);
  const rows: QaReceipt[] = [];
  for (const [i, item] of items.entries()) {
    const reader = recorded(beam.reader(item, history), ["blue", "fruit", "second\nfirst"][i]);
    const rubricJudge: BeamJudgeReceipt = { eventMatches: [], nuggets: [] };
    const equivalence = ["no", "yes", "yes"];
    const scores = await judgeBeam(item, reader.output, rubricJudge, async p => recorded(p,
      p.id === "beam-event-equivalence" ? equivalence.shift()! : JSON.stringify({ score: i / 2, reason: "fixture" })));
    rows.push({
      questionId: item.id, groupKey: item.groupKey, questionType: item.type, question: item.question, goldAnswer: item.answer,
      category: null, answerability: item.answerability, rubric: [...item.rubric!], reader, rubricJudge, judge: null,
      scores, status: "ok", correct: scores.beam === 1, retrieval: {
        adapter: "bm25", k: 1, latencyMs: 0, ingestionMs: 0, hit: null, recallAll: null, contextChars: session.content.length,
        sessions: [{ sessionId: session.id, rank: 1, score: 1, timestamp: null, gold: false, contentSha256: hash(session.content) }],
      },
    });
  }
  return { manifest, data, rows, excluded, history };
}

describe("offline BEAM audit", () => {
  it("keeps all questions and normalized tau in the original macro, using only rubric coverage in the audit", async () => {
    const { manifest, data, rows, excluded } = await fixture();
    const original = structuredClone(rows);
    const result = await auditRows(manifest, data, rows.reverse(), excluded);
    expect(result).toMatchObject({
      comparable: false, retained: 2, questions: 3, excludedIds: [original[0].questionId],
      officialAllQuestions: { overall: 0.125, byType: { event_ordering: 0 } },
      auditedRubricCoverage: { overall: 0.75, byType: { event_ordering: 1 } },
    });
    expect(result.officialAllQuestions).toEqual(summarizeBeam(original));
    expect(rows).toEqual(original.reverse());
  });

  it("allows only preparation records for a prepared run and never assigns scores", async () => {
    const { manifest, data, rows, excluded, history } = await fixture();
    const reader = compactBeam(500);
    manifest.config = { ...manifest.config, contextTokens: 500, prepareOnly: true };
    manifest.reader = { model: null, mode: reader.readerMode };
    manifest.judge = null;
    const prepared = rows.map(({ questionId, questionType, status, retrieval }, i) => ({
      questionId, questionType, status, retrieval, packing: reader.reader(data.items[i], history).packing,
    })) as QaReceipt[];
    expect(await auditRows(manifest, data, prepared, excluded)).toMatchObject({
      retained: 2, excludedIds: [rows[0].questionId], officialAllQuestions: null, auditedRubricCoverage: null,
    });
    await expect(auditRows(manifest, data, rows, excluded)).rejects.toThrow(/preparation/);
    const saved = prepared[0].packing!.compact.tokens;
    prepared[0].packing!.compact.tokens = saved - 1;
    await expect(auditRows(manifest, data, prepared, excluded)).rejects.toThrow(/packing/);
    prepared[0].packing!.compact.tokens = 501;
    await expect(auditRows(manifest, data, prepared, excluded)).rejects.toThrow(/preparation/);
  });

  it.each(["beam-compact-v1", "beam-compact-v2"] as const)("reconstructs %s and checks its selected turns", async mode => {
    const { manifest, data, rows, excluded, history } = await fixture();
    const compact = compactBeam(500, mode);
    manifest.config.contextTokens = 500;
    manifest.reader.mode = compact.readerMode;
    for (const [i, row] of rows.entries()) {
      const prompt = compact.reader(data.items[i], history);
      row.reader = recorded(prompt, row.reader!.output);
      row.packing = prompt.packing;
    }
    expect((await auditRows(manifest, data, rows, excluded)).auditedRubricCoverage?.overall).toBe(0.75);
    rows[0].packing!.compact.turns = [];
    await expect(auditRows(manifest, data, rows, excluded)).rejects.toThrow(/packing/);
  });

  it("rebuilds the hybrid profile from the entire conversation and rejects mismatched metadata", async () => {
    const { manifest, data, rows, excluded, history } = await fixture();
    const note = "From now on, always give distances in miles.";
    const instruction = { id: "chat/chunk-2", content: "user: " + note, turns: [{ role: "user", content: note }] };
    data.loadHaystack = async () => [...history, instruction];
    const profile = beamProfile(await data.loadHaystack(), 800);
    expect(profile).toContain(note);
    const reader = compactBeam(800, "beam-hybrid-v1", new Map([["chat", profile]]));
    manifest.config = { tier: "100K", contextTokens: 800, prepareOnly: true, beamHybrid: beamHybridConfig };
    manifest.adapter.name = beamHybrid().name;
    manifest.reader = { model: null, mode: reader.readerMode };
    manifest.judge = null;
    const prepared = rows.map(({ questionId, questionType, status, retrieval }, i) => ({
      questionId, questionType, status, retrieval: { ...retrieval, adapter: manifest.adapter.name },
      packing: reader.reader(data.items[i], history).packing,
    })) as QaReceipt[];
    expect(await auditRows(manifest, data, prepared, excluded)).toMatchObject({ retained: 2, prepareOnly: true });
    data.loadHaystack = async () => history;
    await expect(auditRows(manifest, data, prepared, excluded)).rejects.toThrow(/packing/i);
    delete manifest.config.beamHybrid;
    await expect(auditRows(manifest, data, prepared, excluded)).rejects.toThrow(/configuration/);
  });

  it("replays the dated hybrid reader and rejects changed session dates or input versions", async () => {
    const { manifest, data, rows, history, excluded } = await fixture();
    const timestamp = "2024-03-05";
    const sessions = history.map(s => ({ ...s, timestamp, opening: s.turns[0].content }));
    data.loadHaystack = async () => sessions;
    const brief = beamBrief(sessions, 1000, true);
    const reader = compactBeam(1000, "beam-hybrid-dated-v1", new Map([["chat", brief]]));
    manifest.config = { tier: "100K", contextTokens: 1000, beamHybrid: beamHybridConfig, beamInput: BEAM_INPUT };
    manifest.adapter.name = beamHybrid().name;
    manifest.reader.mode = reader.readerMode;
    for (const [i, row] of rows.entries()) {
      row.retrieval.adapter = manifest.adapter.name;
      row.retrieval.sessions[0].timestamp = timestamp;
      const prompt = reader.reader(data.items[i], sessions);
      row.reader = recorded(prompt, row.reader!.output);
      row.packing = prompt.packing;
    }
    expect((await auditRows(manifest, data, rows, excluded)).retained).toBe(2);
    delete manifest.config.beamInput;
    await expect(auditRows(manifest, data, rows, excluded)).rejects.toThrow("input version");
    manifest.config.beamInput = BEAM_INPUT;
    rows[0].retrieval.sessions[0].timestamp = "2024-03-04";
    await expect(auditRows(manifest, data, rows, excluded)).rejects.toThrow("date mismatch");
  });

  it("refuses unmatched and ambiguous exclusions", async () => {
    const { manifest, data, rows, excluded } = await fixture();
    await expect(auditRows(manifest, data, rows, new Set(['["chat","information_extraction","Which color? "]']))).rejects.toThrow(/Unmatched/);
    data.items[1].question = data.items[0].question;
    await expect(auditRows(manifest, data, rows, excluded)).rejects.toThrow(/Ambiguous/);
  });

  it("validates even excluded questions and rejects incomplete, inconsistent or simulated runs", async () => {
    const changes: Array<(f: Awaited<ReturnType<typeof fixture>>) => void> = [
      f => { f.manifest.mock = true; },
      f => { f.manifest.dataset.revision = "stale"; },
      f => { f.manifest.selection.full = false; },
      f => { f.rows.pop(); },
      f => { f.rows[1] = f.rows[0]; },
      f => { f.rows[0].status = "error"; },
      f => { f.rows[0].groupKey = "other"; },
      f => { f.rows[0].rubric![0] = "changed"; },
      f => { f.rows[0].reader!.responseModel = "mock:fixture"; },
      f => { f.rows[0].reader!.output = "altered"; },
      f => { f.rows[0].rubricJudge!.nuggets[0].score = 1; },
      f => { f.rows[0].rubricJudge!.nuggets[0].truncated = true; },
      f => { f.rows[2].rubricJudge!.eventMatches.pop(); },
      f => { f.rows[2].scores.beam = 1; },
      f => { f.rows[2].retrieval.sessions[0].contentSha256 = hash("different"); },
    ];
    for (const change of changes) {
      const f = await fixture();
      change(f);
      await expect(auditRows(f.manifest, f.data, f.rows, f.excluded)).rejects.toThrow();
    }
  });
});
