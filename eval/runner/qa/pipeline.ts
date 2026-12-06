import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fingerprint } from "../fingerprint.js";
import type { Adapter, RankedDoc, Session } from "../types.js";
import { judgeBeam, summarizeBeam, type BeamJudgeReceipt } from "./beam.js";
import type { BuiltPrompt, QaBenchmark } from "./benchmarks.js";
import type { DatasetBundleReceipt, DatasetReceipt } from "./datasets.js";
import { BUDGET_EXHAUSTED, redact, requestSettings, type ChatClient, type ChatResult } from "./llm.js";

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
}

export interface RetrievedContext {
  sessionId: string;
  timestamp?: string;
  content: string;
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
  judgeModel?: string;
  client: ChatClient;
  command: { invocation: string; npmScript: string | null; runArgs: string[] };
  selection: { limit?: number; stratify?: number; full: boolean };
  mock: boolean;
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
  retrieval: {
    adapter: string;
    k: number;
    ingestionMs: number;
    latencyMs: number;
    hit: boolean | null;
    recallAll: boolean | null;
    unresolvedEvidence?: string[];
    contextChars: number;
    sessions: Array<{ rank: number; sessionId: string; score: number; timestamp: string | null; gold: boolean; contentSha256: string }>;
  };
  reader: ModelCall | null;
  judge: (ModelCall & { correct: boolean }) | null;
  rubricJudge?: BeamJudgeReceipt;
  correct: boolean;
  scores: Record<string, number>;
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

async function call(client: ChatClient, model: string, prompt: BuiltPrompt,
  maxTokens: number): Promise<ModelCall> {
  const result = await client.complete({ model, prompt: prompt.text, system: prompt.system, temperature: 0, maxTokens, json: prompt.json });
  const promptSha256 = sha256(prompt.system ? JSON.stringify([prompt.system, prompt.text]) : prompt.text);
  return { promptId: prompt.id, promptSha256, model, responseModel: result.responseModel,
    requestId: result.requestId, usage: result.usage, latencyMs: result.latencyMs, attempts: result.attempts, output: result.text,
    ...(result.truncated ? { truncated: true } : {}) };
}

function emptyReceipt(item: QaItem, adapter: string, k: number, ingestionMs: number): QaReceipt {
  return {
    questionId: item.id, groupKey: item.groupKey, questionType: item.type, category: item.category ?? null,
    answerability: item.answerability, status: "ok", question: item.question, goldAnswer: item.answer,
    ...(item.rubric ? { rubric: item.rubric } : {}),
    retrieval: { adapter, k, ingestionMs, latencyMs: 0, hit: null, recallAll: null, contextChars: 0, sessions: [] },
    reader: null, judge: null, correct: false, scores: {},
  };
}

async function evaluate(options: QaRunOptions, item: QaItem, sessions: Map<string, Session>, state: unknown, ingestionMs: number): Promise<QaReceipt> {
  const { benchmark, adapter, k } = options;
  const receipt = emptyReceipt(item, adapter.name, k, ingestionMs);
  let phase: Phase = "retrieve";
  try {
    const start = performance.now();
    const top = distinctTopK(await adapter.query(item.question, state, k, item.timestamp), sessions, k);
    receipt.retrieval.latencyMs = performance.now() - start;
    const gold = new Set(item.goldSessionIds);
    const contexts = top.map((r): RetrievedContext => {
      const session = sessions.get(r.sessionId)!;
      return { sessionId: r.sessionId, timestamp: session.timestamp, content: session.content };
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
    phase = "answer";
    receipt.reader = await call(options.client, options.readerModel, benchmark.reader(item, contexts), benchmark.readerMaxTokens);
    if (receipt.reader.truncated) throw new Error(BUDGET_EXHAUSTED);
    const hypothesis = receipt.reader.output.trim();
    if (benchmark.name === "personamem") {
      phase = "score";
      receipt.correct = benchmark.scoreAnswer(item.answer, receipt.reader.output);
      return receipt;
    }
    if (benchmark.name !== "beam") receipt.scores = benchmark.scores?.(item, hypothesis) ?? {};
    phase = "judge";
    const judgeModel = options.judgeModel ?? benchmark.defaultJudgeModel;
    const requestJudge = (prompt: BuiltPrompt) => call(options.client, judgeModel, prompt, benchmark.judgeMaxTokens);
    if (benchmark.name === "beam") {
      receipt.rubricJudge = { nuggets: [], eventMatches: [] };
      receipt.scores = await judgeBeam(item, hypothesis, receipt.rubricJudge, requestJudge);
      receipt.correct = receipt.scores.beam === 1;
    } else {
      const judged = await requestJudge(benchmark.judge(item, hypothesis));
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
  return receipt.rubricJudge ? [...receipt.rubricJudge.nuggets, ...receipt.rubricJudge.eventMatches]
    : receipt.judge ? [receipt.judge] : [];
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
    usage: { reader: usage(receipts.flatMap((r) => r.reader ? [r.reader] : [])), judge: usage(receipts.flatMap(judgeCalls)) },
  };
}

export async function runQa(options: QaRunOptions): Promise<QaReceipt[]> {
  const { benchmark, adapter, k, items } = options;
  if (!items.length) throw new Error("A run needs questions");
  if (!Number.isInteger(k) || k <= 0 || k > 100) throw new Error("k must be between 1 and 100");
  if (!Number.isInteger(options.concurrency) || options.concurrency <= 0 || options.concurrency > 32) {
    throw new Error("concurrency must be between 1 and 32");
  }
  if (new Set(items.map((q) => q.id)).size !== items.length) throw new Error("Duplicate question");
  const outDir = resolve(options.outDir);
  if (existsSync(outDir) && readdirSync(outDir).length) throw new Error("Output directory is not empty: " + outDir);
  mkdirSync(outDir, { recursive: true });
  const source = fingerprint(adapter.name === "agentmemory-http-bm25");
  const localScoring = benchmark.name === "personamem";
  const judge = localScoring ? null : {
    model: options.judgeModel ?? benchmark.defaultJudgeModel, temperature: 0, maxTokens: benchmark.judgeMaxTokens,
    request: requestSettings(options.judgeModel ?? benchmark.defaultJudgeModel, 0, benchmark.judgeMaxTokens),
    promptSource: benchmark.judgePromptSource, comparableModels: benchmark.comparableJudgeModels,
  };
  const manifest = {
    schemaVersion: 1,
    metricVersion: benchmark.name + "-qa-v1",
    benchmark: benchmark.name,
    scope: "retrieve top-k sessions -> reader model answers from retrieved transcripts -> " +
      (localScoring ? "official local scorer labels the answer" : "LLM judge grades the answer"),
    startedAt: new Date().toISOString(),
    command: options.command,
    source,
    dataset: options.dataset,
    selection: { ...options.selection, questions: items.length, selectedQuestionIds: items.map((q) => q.id) },
    adapter: { key: options.adapterKey, name: adapter.name, k, retrievalUnit: "top k distinct source sessions",
      contextSource: benchmark.name === "beam" ? "retrieved role/content chunks in conversation order" :
        localScoring ? "retrieved conversation chunks in source order" :
        "full transcripts of the retrieved sessions, ordered by session date" },
    reader: { model: options.readerModel, temperature: 0, maxTokens: benchmark.readerMaxTokens,
      request: requestSettings(options.readerModel, 0, benchmark.readerMaxTokens), promptSource: benchmark.readerPromptSource },
    judge,
    ...(localScoring ? { scorer: { source: benchmark.scorerSource, metric: "multiple-choice accuracy" } } : {}),
    endpoint: options.client.endpoint,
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
    appendFileSync(join(outDir, "receipts.ndjson"), JSON.stringify(receipt) + "\n");
    appendFileSync(join(outDir, "hypotheses.jsonl"), JSON.stringify({ question_id: receipt.questionId,
      hypothesis: receipt.reader && !receipt.reader.truncated ? receipt.reader.output.trim() : "" }) + "\n");
    console.log(benchmark.name + " " + receipt.questionId + " " + receipt.status +
      (receipt.status === "ok" ? (benchmark.name === "beam" ? "" : " correct=" + receipt.correct) : " " + receipt.phase + ": " + receipt.error));
  };
  for (const group of groups.values()) {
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
      continue;
    }
    const ingestionMs = performance.now() - start;
    let results = await pool(group, options.concurrency, (item) => evaluate(options, item, sessions, state, ingestionMs));
    if (adapter.teardown) {
      try {
        await adapter.teardown(state);
      } catch (error) {
        results = results.map((r) => ({ ...r, status: "error" as const, phase: "teardown" as const, correct: false,
          error: [r.error, errorText(error)].filter(Boolean).join("; ").slice(0, 500) }));
      }
    }
    results.forEach(record);
  }
  const summary = summarize(receipts, items.length);
  const blockers = [
    options.mock && (localScoring ? "mock reader" : "mock reader and judge"),
    source.dirty && "uncommitted changes in the working tree",
    !source.revision && "no git revision",
    !options.dataset.pinned && "dataset does not match the pinned SHA256",
    !options.selection.full && "subset of the benchmark questions",
    judge && !judge.comparableModels.includes(judge.model) && "judge model differs from the standard judge",
    judge && receipts.flatMap(judgeCalls).some((call) => call.responseModel && !judge.comparableModels.includes(call.responseModel)) &&
      "endpoint answered with a judge model other than the standard judge",
    summary.failed > 0 && "failed questions",
  ].filter((b): b is string => typeof b === "string");
  writeFileSync(join(outDir, "summary.json"), JSON.stringify({
    ...summary, ...(benchmark.name === "beam" ? { beamScore: summarizeBeam(receipts) } : {}),
    comparable: blockers.length === 0, comparableBlockers: blockers, finishedAt: new Date().toISOString(),
    claim: blockers.length ? "Not leaderboard-comparable: " + blockers.join("; ") + "." :
      "Full pinned benchmark run with the " + (localScoring ? "official scorer" : "standard judge") +
        "; cite with manifest.json and receipts.ndjson.",
  }, null, 2) + "\n", { flag: "wx" });
  return receipts;
}
