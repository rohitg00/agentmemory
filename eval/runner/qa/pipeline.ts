import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { evidenceReceipt } from "../adapters/evidence-local.js";
import { WorkspaceAdapter, withWorkspaceRun, workspaceReceipt } from "../adapters/workspace.js";
import { fingerprint } from "../fingerprint.js";
import type { Adapter, RankedDoc, Session, Turn } from "../types.js";
import { judgeBeam, summarizeBeam, type BeamJudgeReceipt } from "./beam.js";
import type { BuiltPrompt, QaBenchmark } from "./benchmarks.js";
import type { Packing } from "./compact-reader.js";
import { summarizePacking } from "./compact-report.js";
import type { DatasetBundleReceipt, DatasetReceipt } from "./datasets.js";
import { BUDGET_EXHAUSTED, DEFAULT_BASE_URL, PROVIDER_API_ENDPOINTS, redact, requestSettings, type ChatClient, type ChatResult } from "./llm.js";

export const QA_DEFAULT_K = 10;

export interface QaItem {
  id: string;
  groupKey: string;
  type: string;
  category?: number;
  question: string;
  answer: string;
  choices?: string;
  timestamp?: string;
  answerability: "answerable" | "unanswerable";
  goldSessionIds: string[];
  unresolvedEvidence?: string[];
  haystack: Session[];
  rubric?: string[];
  speakers?: string[];
  task?: {
    split: string; source: string; upstreamId: string; answers: string[];
    query: string; maxTokens: number; questionType?: string; questionId?: string; keypoints?: string[];
  };
}

export interface RetrievedContext {
  sessionId: string;
  timestamp?: string;
  content: string;
  additionalTimestamps?: string[];
  turns?: Turn[];
  note?: string;
}

export interface QaRunOptions {
  benchmark: QaBenchmark;
  items: QaItem[];
  loadHaystack?: (groupKey: string) => Promise<Session[]>;
  adapter: Adapter;
  adapterKey: string;
  k: number;
  outDir: string;
  dataset: DatasetReceipt | DatasetBundleReceipt;
  readerModel: string;
  noteModel?: string;
  judgeModel?: string;
  client: ChatClient;
  readerClient?: ChatClient;
  command: { invocation: string; npmScript: string | null; runArgs: string[] };
  selection: { limit?: number; stratify?: number; categories?: number[]; types?: string[]; full: boolean };
  mock: boolean;
  prepareOnly?: boolean;
  savePrompts?: boolean;
  markedTurns?: Map<string, Set<string>>;
  concurrency: number;
  config?: Record<string, unknown>;
}

type Phase = "init" | "retrieve" | "answer" | "judge" | "score" | "teardown";

export interface ModelCall {
  promptId: string;
  promptSha256: string;
  model: string;
  responseModel: string | null;
  requestId: string | null;
  usage: ChatResult["usage"];
  latencyMs: number;
  attempts: number;
  temperature: number | null;
  maxTokens: number;
  topP?: number;
  seed?: number;
  output: string;
  truncated?: boolean;
}

export interface QaReceipt {
  questionId: string;
  groupKey: string;
  questionType: string;
  category: number | null;
  answerability: "answerable" | "unanswerable";
  status: "ok" | "error";
  phase?: Phase;
  error?: string;
  question: string;
  goldAnswer: string;
  rubric?: string[];
  packing?: Packing;
  retrieval: {
    adapter: string;
    k: number;
    ingestionMs: number;
    latencyMs: number;
    cpuMs?: number;
    hit: boolean | null;
    recallAll: boolean | null;
    unresolvedEvidence?: string[];
    contextChars: number;
    sessions: Array<{ rank: number; sessionId: string; score: number; timestamp: string | null; gold: boolean; contentSha256: string }>;
  };
  notes?: ModelCall[];
  reader: ModelCall | null;
  judge: (ModelCall & { correct: boolean }) | null;
  rubricJudge?: BeamJudgeReceipt;
  correct: boolean;
  scores: Record<string, number>;
  task?: { split: string; source: string; upstreamId: string; answers: string[]; primaryMetric?: string };
  judgeCalls?: ModelCall[];
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

function distinctTopK(ranked: RankedDoc[], sessions: Map<string, Session>, k: number): RankedDoc[] {
  if (!Array.isArray(ranked) || ranked.some((r) => !r || typeof r.sessionId !== "string" || typeof r.score !== "number" ||
      !Number.isFinite(r.score))) {
    throw new Error("Adapter returned malformed results");
  }
  if (ranked.some((r) => !sessions.has(r.sessionId))) throw new Error("Adapter returned an unknown source");
  const seen = new Set<string>();
  return ranked.filter((r) => !seen.has(r.sessionId) && seen.add(r.sessionId)).slice(0, k);
}

function generationSettings(model: string, maxTokens: number) {
  const request = requestSettings(model, 0, maxTokens);
  return { temperature: request.temperature ?? null, maxTokens, request };
}

async function call(client: ChatClient, model: string, prompt: BuiltPrompt,
  maxTokens: number): Promise<ModelCall> {
  const temperature = prompt.temperature ?? 0;
  maxTokens = prompt.maxTokens ?? maxTokens;
  const result = await client.complete({ model, prompt: prompt.text, temperature, maxTokens, json: prompt.json,
    system: prompt.system, topP: prompt.topP, seed: prompt.seed });
  const input = prompt.system === undefined ? prompt.text : JSON.stringify([prompt.system, prompt.text]);
  return { promptId: prompt.id, promptSha256: sha256(input), model, responseModel: result.responseModel,
    requestId: result.requestId, usage: result.usage, latencyMs: result.latencyMs, attempts: result.attempts,
    temperature: requestSettings(model, temperature, maxTokens).temperature ?? null,
    maxTokens, topP: prompt.topP, seed: prompt.seed, output: result.text,
    ...(result.truncated ? { truncated: true } : {}) };
}

function emptyReceipt(item: QaItem, adapter: string, k: number, ingestionMs: number): QaReceipt {
  return {
    questionId: item.id, groupKey: item.groupKey, questionType: item.type, category: item.category ?? null,
    answerability: item.answerability, status: "ok", question: item.question, goldAnswer: item.answer,
    ...(item.rubric ? { rubric: item.rubric } : {}),
    retrieval: { adapter, k, ingestionMs, latencyMs: 0, hit: null, recallAll: null, contextChars: 0, sessions: [] },
    reader: null, judge: null, correct: false, scores: {},
    ...(item.task && { task: { split: item.task.split, source: item.task.source, upstreamId: item.task.upstreamId,
      answers: item.task.answers }, judgeCalls: [] }),
  };
}

async function evaluate(options: QaRunOptions, item: QaItem, sessions: Map<string, Session>, state: unknown,
  ingestionMs: number): Promise<() => Promise<QaReceipt>> {
  const { benchmark, adapter, k } = options;
  const receipt = emptyReceipt(item, adapter.name, k, ingestionMs);
  try {
    const start = performance.now();
    const query = "assess" in benchmark ? benchmark.retrievalQuery(item) : item.question;
    const cpu = options.markedTurns && process.cpuUsage();
    const top = distinctTopK(await adapter.query(query, state, k, item.timestamp), sessions, k);
    receipt.retrieval.latencyMs = performance.now() - start;
    if (cpu) {
      const { user, system } = process.cpuUsage(cpu);
      receipt.retrieval.cpuMs = (user + system) / 1000;
    }
    const gold = new Set(item.goldSessionIds);
    const contexts = top.map((r): RetrievedContext => {
      const session = sessions.get(r.sessionId)!;
      return { sessionId: r.sessionId, timestamp: session.timestamp, content: session.content,
        ...(session.additionalTimestamps ? { additionalTimestamps: session.additionalTimestamps } : {}),
        ...(session.turns ? { turns: session.turns } : {}) };
    });
    receipt.retrieval.sessions = top.map((r, i) => ({ rank: i + 1, sessionId: r.sessionId, score: r.score,
      timestamp: contexts[i].timestamp ?? null, gold: gold.has(r.sessionId), contentSha256: sha256(contexts[i].content) }));
    if (item.unresolvedEvidence?.length) receipt.retrieval.unresolvedEvidence = item.unresolvedEvidence;
    else if (gold.size) {
      const found = receipt.retrieval.sessions.filter((s) => s.gold).length;
      receipt.retrieval.hit = found > 0;
      receipt.retrieval.recallAll = found === gold.size;
    }
    receipt.retrieval.contextChars = contexts.reduce((sum, c) => sum + c.content.length, 0);
    return () => answer(options, item, receipt, contexts);
  } catch (error) {
    receipt.status = "error";
    receipt.phase = "retrieve";
    receipt.error = errorText(error);
    return async () => receipt;
  }
}

async function answer(options: QaRunOptions, item: QaItem, receipt: QaReceipt, contexts: RetrievedContext[]): Promise<QaReceipt> {
  const { benchmark } = options;
  let phase: Phase = "answer";
  try {
    const readerClient = options.readerClient ?? options.client;
    let readerContexts = contexts;
    if (benchmark.note) {
      const note = benchmark.note;
      const noteModel = options.noteModel ?? options.readerModel;
      readerContexts = contexts.flatMap(({ additionalTimestamps, ...c }) =>
        [c, ...(additionalTimestamps ?? []).map((timestamp) => ({ ...c, timestamp }))]);
      const settled = await Promise.allSettled(readerContexts.map((c) =>
        call(readerClient, noteModel, note(item, c), benchmark.noteMaxTokens!)));
      receipt.notes = settled.flatMap((s) => s.status === "fulfilled" ? [s.value] : []);
      const rejected = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
      if (rejected) throw rejected.reason;
      if (receipt.notes.some((n) => n.truncated)) throw new Error(BUDGET_EXHAUSTED);
      receipt.notes.forEach((n, i) => { readerContexts[i].note = n.output.trim(); });
    }
    const prompt = benchmark.reader(item, readerContexts);
    if (prompt.packing) receipt.packing = prompt.packing;
    if (options.prepareOnly) {
      if (!prompt.packing) throw new Error("Expected a compact reader prompt");
      if (options.savePrompts) {
        if (prompt.system !== undefined) throw new Error("Expected a single reader message");
        // Reader input only. Reference answers and grading rubrics stay in the evaluator.
        const row = { id: item.id, prompt: prompt.text, promptSha256: sha256(prompt.text), tokens: prompt.packing.compact.tokens };
        appendFileSync(join(options.outDir, "prompts.ndjson"), JSON.stringify(row) + "\n", { mode: 0o600 });
      }
      return receipt;
    }
    receipt.reader = await call(readerClient, options.readerModel, prompt, benchmark.readerMaxTokens);
    if (receipt.reader.truncated) throw new Error(BUDGET_EXHAUSTED);
    if (benchmark.name === "personamem") {
      phase = "score";
      receipt.correct = benchmark.scoreAnswer(item.answer, receipt.reader.output);
    } else if ("assess" in benchmark) {
      phase = "judge";
      const { primaryMetric, scores } = await benchmark.assess(item, receipt.reader.output, async (prompt, model) => {
        const judged = await call(options.client, model, prompt, benchmark.judgeMaxTokens);
        receipt.judgeCalls!.push(judged);
        if (judged.truncated) throw new Error(BUDGET_EXHAUSTED);
        return judged.output;
      });
      receipt.task!.primaryMetric = primaryMetric;
      receipt.scores = scores;
      receipt.correct = scores[primaryMetric] === 1;
    } else if (benchmark.name === "beam") {
      phase = "judge";
      receipt.rubricJudge = { nuggets: [], eventMatches: [] };
      receipt.scores = await judgeBeam(item, receipt.reader.output.trim(), receipt.rubricJudge,
        (prompt) => call(options.client, options.judgeModel ?? benchmark.defaultJudgeModel, prompt, benchmark.judgeMaxTokens));
      receipt.correct = receipt.scores.beam === 1;
    } else {
      const hypothesis = receipt.reader.output.trim();
      receipt.scores = benchmark.scores?.(item, hypothesis) ?? {};
      phase = "judge";
      const judged = await call(options.client, options.judgeModel ?? benchmark.defaultJudgeModel, benchmark.judge(item, hypothesis), benchmark.judgeMaxTokens);
      receipt.judge = { ...judged, correct: false };
      if (judged.truncated) throw new Error(BUDGET_EXHAUSTED);
      receipt.judge.correct = benchmark.parseJudge(judged.output);
      receipt.correct = receipt.judge.correct;
    }
  } catch (error) {
    receipt.status = "error";
    receipt.phase = phase;
    receipt.error = errorText(error);
  }
  return receipt;
}

async function pool<T, R>(values: T[], limit: number, worker: (value: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await worker(values[index]);
    }
  }));
  return results;
}

function rate(values: boolean[]): number | null {
  return values.length ? values.filter(Boolean).length / values.length : null;
}

function judgeCalls(receipt: QaReceipt): ModelCall[] {
  return receipt.judgeCalls ?? (receipt.rubricJudge ? [...receipt.rubricJudge.nuggets, ...receipt.rubricJudge.eventMatches]
    : receipt.judge ? [receipt.judge] : []);
}

export function summarize(receipts: QaReceipt[], planned: number) {
  const byType: Record<string, { questions: number; correct: number; failed: number; accuracy: number }> = {};
  for (const r of receipts) {
    const bucket = byType[r.questionType] ??= { questions: 0, correct: 0, failed: 0, accuracy: 0 };
    bucket.questions++;
    if (r.correct) bucket.correct++;
    if (r.status === "error") bucket.failed++;
  }
  for (const bucket of Object.values(byType)) bucket.accuracy = bucket.correct / bucket.questions;
  const types = Object.values(byType);
  const f1 = receipts.map((r) => r.scores.f1).filter((v): v is number => typeof v === "number");
  const usage = (calls: ModelCall[]) => calls.reduce((total, modelCall) => {
    const u = modelCall.usage;
    return u ? { promptTokens: total.promptTokens + u.promptTokens, completionTokens: total.completionTokens + u.completionTokens } : total;
  }, { promptTokens: 0, completionTokens: 0 });
  return {
    planned, completed: receipts.filter((r) => r.status === "ok").length, failed: receipts.filter((r) => r.status === "error").length,
    correct: receipts.filter((r) => r.correct).length,
    accuracy: planned ? receipts.filter((r) => r.correct).length / planned : null,
    taskAveragedAccuracy: types.length ? types.reduce((sum, t) => sum + t.accuracy, 0) / types.length : null,
    byType,
    f1: f1.length ? f1.reduce((a, b) => a + b, 0) / f1.length : null,
    retrieval: {
      hitRate: rate(receipts.flatMap((r) => r.retrieval.hit === null ? [] : [r.retrieval.hit])),
      recallAllRate: rate(receipts.flatMap((r) => r.retrieval.recallAll === null ? [] : [r.retrieval.recallAll])),
    },
    usage: { ...(receipts.some((r) => r.notes) ? { notes: usage(receipts.flatMap((r) => r.notes ?? [])) } : {}),
      reader: usage(receipts.flatMap((r) => r.reader ? [r.reader] : [])), judge: usage(receipts.flatMap(judgeCalls)) },
  };
}

export function isSnapshotOf(requested: string, answered: string): boolean {
  return answered === requested || (answered.startsWith(requested + "-") && /^(?:\d{4}-\d{2}-\d{2}|\d{8})$/.test(answered.slice(requested.length + 1)));
}

export async function runQa(options: QaRunOptions): Promise<QaReceipt[]> {
  return withWorkspaceRun([options.adapter], ([adapter]) => evaluateGroups({ ...options, adapter }));
}

async function evaluateGroups(options: QaRunOptions): Promise<QaReceipt[]> {
  const { benchmark, adapter, k, items } = options;
  if (!items.length) throw new Error("A run needs questions");
  if (options.savePrompts && !options.prepareOnly) throw new Error("Saving prompts requires preparation mode");
  if (options.prepareOnly && (!options.markedTurns || benchmark.note ||
      !["longmemeval-s", "locomo", "beam"].includes(benchmark.name))) {
    throw new Error("Preparation requires a compact reader without notes");
  }
  if (options.noteModel && !benchmark.note) throw new Error("A note model needs a benchmark that writes reading notes");
  const noteModel = options.noteModel ?? options.readerModel;
  if (!Number.isInteger(k) || k <= 0 || k > 100) throw new Error("k must be between 1 and 100");
  if (!Number.isInteger(options.concurrency) || options.concurrency <= 0 || options.concurrency > 32) {
    throw new Error("concurrency must be between 1 and 32");
  }
  if (new Set(items.map((q) => q.id)).size !== items.length) throw new Error("Duplicate question");
  const outDir = resolve(options.outDir);
  if (existsSync(outDir) && readdirSync(outDir).length) throw new Error("Output directory is not empty: " + outDir);
  mkdirSync(outDir, { recursive: true });
  const source = fingerprint(adapter instanceof WorkspaceAdapter || adapter.name === "agentmemory-http-bm25");
  const localScoring = benchmark.name === "personamem";
  const mainClientUsed = !(localScoring && options.readerClient);
  const scored = "assess" in benchmark ? benchmark : null;
  const judgeModel = options.judgeModel ?? (localScoring ? undefined : benchmark.defaultJudgeModel);
  const judge = localScoring ? null : {
    ...(scored || !judgeModel ? {} : { model: judgeModel, ...generationSettings(judgeModel, benchmark.judgeMaxTokens) }),
    promptSource: benchmark.judgePromptSource, comparableModels: benchmark.comparableJudgeModels,
  };
  const manifest = {
    schemaVersion: 1,
    metricVersion: benchmark.name + "-qa-v1",
    benchmark: benchmark.name,
    scope: options.prepareOnly ? "retrieve sessions and pack prompts without model calls" : scored?.scope ?? ("retrieve top-k sessions -> " +
      (benchmark.note ? "write session notes -> reader model answers from notes -> " :
        "reader model answers from retrieved transcripts -> ") +
      (localScoring ? "official local scorer labels the answer" : "LLM judge labels the answer")),
    startedAt: new Date().toISOString(),
    command: options.command,
    source,
    dataset: options.dataset,
    selection: { ...options.selection, questions: items.length, selectedQuestionIds: items.map((q) => q.id) },
    adapter: { key: options.adapterKey, name: adapter.name, k, ...workspaceReceipt(adapter), ...evidenceReceipt(adapter),
      retrievalUnit: scored?.retrievalUnit ?? "top k distinct source sessions",
      contextSource: scored?.contextSource ?? benchmark.contextSource ?? (benchmark.name === "beam" ? "retrieved role/content chunks in conversation order" :
        localScoring ? "retrieved conversation chunks in source order" :
        "full transcripts of the retrieved sessions, ordered by session date") },
    reader: { model: options.prepareOnly ? null : options.readerModel, ...(scored || options.prepareOnly ? {} : generationSettings(options.readerModel, benchmark.readerMaxTokens)),
      promptSource: benchmark.readerPromptSource, ...(options.readerClient?.batchMode ? { batch: options.readerClient.batchMode } : {}),
      ...(benchmark.readerMode ? { mode: benchmark.readerMode } : {}),
      ...(benchmark.noteMaxTokens ? { notes: { model: noteModel, maxTokens: benchmark.noteMaxTokens,
        request: requestSettings(noteModel, 0, benchmark.noteMaxTokens) } } : {}) },
    judge: options.prepareOnly ? null : judge,
    ...(localScoring ? { scorer: { source: benchmark.scorerSource, metric: "multiple-choice accuracy" } } : {}),
    endpoint: options.client.endpoint,
    ...(options.readerClient ? { readerEndpoint: options.readerClient.endpoint } : {}),
    mock: options.mock,
    concurrency: options.concurrency,
    config: options.config ?? {},
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
  };
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  const groups = new Map<string, QaItem[]>();
  for (const item of items) groups.set(item.groupKey, [...(groups.get(item.groupKey) ?? []), item]);
  const receipts: QaReceipt[] = [];
  const record = (receipt: QaReceipt) => {
    receipts.push(receipt);
    if (options.prepareOnly) {
      const { questionId, questionType, status, error, retrieval, packing } = receipt;
      appendFileSync(join(outDir, "receipts.ndjson"), JSON.stringify({ questionId, questionType, status, error, retrieval, packing }) + "\n");
      console.log(benchmark.name + " " + questionId + " " + (error ?? "prepared"));
      return;
    }
    appendFileSync(join(outDir, "receipts.ndjson"), JSON.stringify(receipt) + "\n");
    const reader = receipt.reader;
    appendFileSync(join(outDir, "hypotheses.jsonl"), JSON.stringify({ question_id: receipt.questionId,
      hypothesis: reader && !reader.truncated ? (scored ? reader.output : reader.output.trim()) : "" }) + "\n");
    const metric = receipt.task?.primaryMetric;
    console.log(benchmark.name + " " + receipt.questionId + " " + receipt.status +
      (receipt.status !== "ok" ? " " + receipt.phase + ": " + receipt.error :
        metric ? " " + metric + "=" + receipt.scores[metric] : benchmark.name === "beam" ? "" : " correct=" + receipt.correct));
  };
  const inflight = new Set<Promise<void>>();
  const completionErrors: unknown[] = [];
  const runGroup = async (group: QaItem[]) => {
    const start = performance.now();
    let state: unknown;
    let sessions: Map<string, Session>;
    try {
      const haystack = options.loadHaystack ? await options.loadHaystack(group[0].groupKey) : group[0].haystack;
      sessions = new Map(haystack.map((s) => [s.id, s]));
      state = await adapter.init(haystack, options.config);
    } catch (error) {
      const ingestionMs = performance.now() - start;
      for (const item of group) {
        record({ ...emptyReceipt(item, adapter.name, k, ingestionMs), status: "error", phase: "init", error: errorText(error) });
      }
      return;
    }
    const ingestionMs = performance.now() - start;
    const answers = await pool(group, options.concurrency, (item) => evaluate(options, item, sessions, state, ingestionMs));
    let teardownError: string | null = null;
    if (adapter.teardown) {
      try {
        await adapter.teardown(state);
      } catch (error) {
        teardownError = errorText(error);
      }
    }
    const finish = async () => {
      let results = await pool(answers, options.concurrency, (answerItem) => answerItem());
      if (teardownError !== null) {
        results = results.map((r) => ({ ...r, status: "error" as const, phase: "teardown" as const, correct: false,
          error: [r.error, teardownError].filter(Boolean).join("; ").slice(0, 500) }));
      }
      results.forEach(record);
    };
    // Only single-question histories need inter-group overlap. Larger groups
    // already use the full concurrency allowance inside the answer pool.
    if (!options.readerClient?.batchMode && (!options.markedTurns || options.prepareOnly || benchmark.name !== "longmemeval-s")) return finish();
    if (completionErrors.length) return;
    const pending: Promise<void> = finish()
      .catch((error: unknown) => { completionErrors.push(error); })
      .finally(() => inflight.delete(pending));
    inflight.add(pending);
    if (inflight.size >= options.concurrency) await Promise.race(inflight);
  };
  try {
    for (const group of groups.values()) {
      if (completionErrors.length) break;
      await runGroup(group);
    }
  } finally {
    await Promise.all(inflight);
  }
  if (completionErrors.length) throw completionErrors[0];
  const summary = summarize(receipts, items.length);
  const packing = options.markedTurns ? summarizePacking(receipts, options.markedTurns) : undefined;
  if (options.prepareOnly) {
    writeFileSync(join(outDir, "summary.json"), JSON.stringify({
      planned: items.length, prepared: summary.completed, failed: summary.failed, retrieval: summary.retrieval, packing,
      accuracy: null, comparable: false, claim: "Prompt preparation only. No answer generation or judging.",
    }, null, 2) + "\n", { flag: "wx" });
    return receipts;
  }
  const readerEndpoint = (options.readerClient ?? options.client).endpoint;
  const readerOfChoice = !!benchmark.openReaderChoice && PROVIDER_API_ENDPOINTS.includes(readerEndpoint);
  const standardReader = readerOfChoice ? options.readerModel : benchmark.defaultReaderModel;
  const readerResponseModels = [...new Set(receipts.flatMap((r) => r.reader?.responseModel ? [r.reader.responseModel] : []))];
  const noteResponseModels = [...new Set(receipts.flatMap((r) => (r.notes ?? []).flatMap((n) => n.responseModel ? [n.responseModel] : [])))];
  const blockers = [
    options.mock && (localScoring ? "mock reader" : "mock reader and judge"),
    source.dirty && "uncommitted changes in the working tree",
    !source.revision && "no git revision",
    !options.dataset.pinned && "dataset does not match the pinned SHA256",
    !options.selection.full && "subset of the benchmark questions",
    ...(benchmark.protocolBlockers ?? []),
    benchmark.name === "locomo" && items.some((item) => item.category === 5) && "includes LoCoMo adversarial questions",
    k !== QA_DEFAULT_K && "retrieval k differs from the standard k=" + QA_DEFAULT_K,
    options.readerModel !== standardReader && "reader model differs from the standard reader",
    receipts.some((r) => r.reader?.responseModel && !(readerOfChoice ? isSnapshotOf(options.readerModel, r.reader.responseModel) :
      r.reader.responseModel === standardReader)) &&
      (readerOfChoice ? "endpoint answered with a reader model other than the requested reader" :
        "endpoint answered with a reader model other than the standard reader"),
    noteResponseModels.some((m) => !isSnapshotOf(noteModel, m)) &&
      "endpoint answered with a note model other than the requested note model",
    !options.mock && mainClientUsed && options.client.endpoint !== DEFAULT_BASE_URL && "uses a non-standard model endpoint",
    !options.mock && !PROVIDER_API_ENDPOINTS.includes(readerEndpoint) && (!mainClientUsed || readerEndpoint !== options.client.endpoint) &&
      "reader uses a non-standard model endpoint",
    !localScoring && !scored && !benchmark.comparableJudgeModels.includes(options.judgeModel ?? benchmark.defaultJudgeModel) && "judge model differs from the standard judge",
    !localScoring && receipts.some((r) => scored ? r.judgeCalls?.some((j) => !scored.comparableModel(j.promptId, j.model, j.responseModel)) :
      judgeCalls(r).some((j) => j.responseModel && !benchmark.comparableJudgeModels.includes(j.responseModel))) &&
      (scored ? "a judge call did not use the standard judge model" : "endpoint answered with a judge model other than the standard judge"),
    summary.failed > 0 && "failed questions",
  ].filter((b): b is string => typeof b === "string");
  writeFileSync(join(outDir, "summary.json"), JSON.stringify({
    ...(scored ? { planned: summary.planned, completed: summary.completed, failed: summary.failed, usage: summary.usage,
      ...scored.summarize(receipts) } : summary),
    ...(benchmark.name === "beam" ? { beamScore: summarizeBeam(receipts) } : {}),
    packing,
    readerModel: options.readerModel, ...(benchmark.readerMode ? { readerMode: benchmark.readerMode } : {}), readerResponseModels,
    ...(benchmark.note ? { noteModel, noteResponseModels } : {}),
    comparable: blockers.length === 0, comparableBlockers: blockers, finishedAt: new Date().toISOString(),
    claim: blockers.length ? "Not leaderboard-comparable: " + blockers.join("; ") + "." :
      "Full pinned benchmark run with standard retrieval and model settings; cite with manifest.json and receipts.ndjson.",
  }, null, 2) + "\n", { flag: "wx" });
  return receipts;
}
