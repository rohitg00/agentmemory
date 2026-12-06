import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fingerprint } from "../fingerprint.js";
import type { Adapter, RankedDoc, Session } from "../types.js";
import type { BuiltPrompt, QaBenchmark } from "./benchmarks.js";
import type { DatasetReceipt } from "./datasets.js";
import { DEFAULT_BASE_URL, redact, requestSettings, type ChatClient, type ChatResult } from "./llm.js";

export const QA_DEFAULT_K = 10;

export interface QaItem {
  id: string;
  groupKey: string;
  type: string;
  category?: number;
  question: string;
  answer: string;
  timestamp?: string;
  answerability: "answerable" | "unanswerable";
  goldSessionIds: string[];
  unresolvedEvidence?: string[];
  haystack: Session[];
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
}

export interface QaRunOptions {
  benchmark: QaBenchmark;
  items: QaItem[];
  adapter: Adapter;
  adapterKey: string;
  k: number;
  outDir: string;
  dataset: DatasetReceipt | { name: string; revision: string; pinned: boolean; files: DatasetReceipt[] };
  readerModel: string;
  judgeModel: string;
  client: ChatClient;
  command: { invocation: string; npmScript: string | null; runArgs: string[] };
  selection: { limit?: number; stratify?: number; full: boolean };
  mock: boolean;
  concurrency: number;
  config?: Record<string, unknown>;
}

type Phase = "init" | "retrieve" | "answer" | "judge" | "teardown";

interface ModelCall {
  promptId: string;
  promptSha256: string;
  model: string;
  responseModel: string | null;
  requestId: string | null;
  usage: ChatResult["usage"];
  latencyMs: number;
  attempts: number;
  temperature: number;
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
  correct: boolean;
  scores: Record<string, number>;
  task?: { split: string; source: string; upstreamId: string; answers: string[]; primaryMetric?: string };
  judgeCalls?: ModelCall[];
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

function distinctTopK(ranked: RankedDoc[], item: QaItem, k: number): RankedDoc[] {
  if (!Array.isArray(ranked) || ranked.some((r) => !r || typeof r.sessionId !== "string" || typeof r.score !== "number" ||
      !Number.isFinite(r.score))) {
    throw new Error("Adapter returned malformed results");
  }
  const corpus = new Set(item.haystack.map((s) => s.id));
  if (ranked.some((r) => !corpus.has(r.sessionId))) throw new Error("Adapter returned an unknown source");
  const seen = new Set<string>();
  return ranked.filter((r) => !seen.has(r.sessionId) && seen.add(r.sessionId)).slice(0, k);
}

const BUDGET_EXHAUSTED = "Reasoning model used its whole completion budget before finishing";

async function call(client: ChatClient, model: string, prompt: BuiltPrompt,
  maxTokens: number): Promise<ModelCall> {
  const temperature = prompt.temperature ?? 0;
  maxTokens = prompt.maxTokens ?? maxTokens;
  const result = await client.complete({ model, prompt: prompt.text, temperature, maxTokens, json: prompt.json,
    system: prompt.system, topP: prompt.topP, seed: prompt.seed });
  const input = prompt.system === undefined ? prompt.text : JSON.stringify([prompt.system, prompt.text]);
  return { promptId: prompt.id, promptSha256: sha256(input), model, responseModel: result.responseModel,
    requestId: result.requestId, usage: result.usage, latencyMs: result.latencyMs, attempts: result.attempts,
    temperature, maxTokens, topP: prompt.topP, seed: prompt.seed, output: result.text,
    ...(result.truncated ? { truncated: true } : {}) };
}

function emptyReceipt(item: QaItem, adapter: string, k: number, ingestionMs: number): QaReceipt {
  return {
    questionId: item.id, groupKey: item.groupKey, questionType: item.type, category: item.category ?? null,
    answerability: item.answerability, status: "ok", question: item.question, goldAnswer: item.answer,
    retrieval: { adapter, k, ingestionMs, latencyMs: 0, hit: null, recallAll: null, contextChars: 0, sessions: [] },
    reader: null, judge: null, correct: false, scores: {},
    ...(item.task && { task: { split: item.task.split, source: item.task.source, upstreamId: item.task.upstreamId,
      answers: item.task.answers }, judgeCalls: [] }),
  };
}

async function evaluate(options: QaRunOptions, item: QaItem, state: unknown, ingestionMs: number): Promise<QaReceipt> {
  const { benchmark, adapter, k } = options;
  const receipt = emptyReceipt(item, adapter.name, k, ingestionMs);
  let phase: Phase = "retrieve";
  try {
    const start = performance.now();
    const query = "assess" in benchmark ? benchmark.retrievalQuery(item) : item.question;
    const top = distinctTopK(await adapter.query(query, state, k, item.timestamp), item, k);
    receipt.retrieval.latencyMs = performance.now() - start;
    const sessions = new Map(item.haystack.map((s) => [s.id, s]));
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
    if ("assess" in benchmark) {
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
    } else {
      const hypothesis = receipt.reader.output.trim();
      receipt.scores = benchmark.scores?.(item, hypothesis) ?? {};
      phase = "judge";
      const judged = await call(options.client, options.judgeModel, benchmark.judge(item, hypothesis), benchmark.judgeMaxTokens);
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
  const usage = (pick: (r: QaReceipt) => ModelCall[]) => receipts.flatMap(pick).reduce((total, call) => {
    const u = call.usage;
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
    usage: { reader: usage((r) => r.reader ? [r.reader] : []), judge: usage((r) => r.judgeCalls ?? (r.judge ? [r.judge] : [])) },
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
  const scored = "assess" in benchmark ? benchmark : null;
  const manifest = {
    schemaVersion: 1,
    metricVersion: benchmark.name + "-qa-v1",
    benchmark: benchmark.name,
    scope: scored?.scope ?? "retrieve top-k sessions -> reader model answers from retrieved transcripts -> LLM judge labels the answer",
    startedAt: new Date().toISOString(),
    command: options.command,
    source,
    dataset: options.dataset,
    selection: { ...options.selection, questions: items.length, selectedQuestionIds: items.map((q) => q.id) },
    adapter: { key: options.adapterKey, name: adapter.name, k, retrievalUnit: scored?.retrievalUnit ?? "top k distinct source sessions",
      contextSource: scored?.contextSource ?? "full transcripts of the retrieved sessions, ordered by session date" },
    reader: { model: options.readerModel, ...(scored ? {} : { temperature: 0, maxTokens: benchmark.readerMaxTokens,
      request: requestSettings(options.readerModel, 0, benchmark.readerMaxTokens) }),
      promptSource: benchmark.readerPromptSource },
    judge: { ...(scored ? {} : { model: options.judgeModel, temperature: 0, maxTokens: benchmark.judgeMaxTokens,
      request: requestSettings(options.judgeModel, 0, benchmark.judgeMaxTokens) }),
      promptSource: benchmark.judgePromptSource, comparableModels: benchmark.comparableJudgeModels },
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
    const reader = receipt.reader;
    appendFileSync(join(outDir, "hypotheses.jsonl"), JSON.stringify({ question_id: receipt.questionId,
      hypothesis: reader && !reader.truncated ? (scored ? reader.output : reader.output.trim()) : "" }) + "\n");
    const metric = receipt.task?.primaryMetric;
    console.log(benchmark.name + " " + receipt.questionId + " " + receipt.status +
      (receipt.status !== "ok" ? " " + receipt.phase + ": " + receipt.error :
        metric ? " " + metric + "=" + receipt.scores[metric] : " correct=" + receipt.correct));
  };
  for (const group of groups.values()) {
    const start = performance.now();
    let state: unknown;
    try {
      state = await adapter.init(group[0].haystack, options.config);
    } catch (error) {
      const ingestionMs = performance.now() - start;
      for (const item of group) {
        record({ ...emptyReceipt(item, adapter.name, k, ingestionMs), status: "error", phase: "init", error: errorText(error) });
      }
      continue;
    }
    const ingestionMs = performance.now() - start;
    let results = await pool(group, options.concurrency, (item) => evaluate(options, item, state, ingestionMs));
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
  const standardReader = benchmark.defaultReaderModel;
  const blockers = [
    options.mock && "mock reader and judge",
    source.dirty && "uncommitted changes in the working tree",
    !source.revision && "no git revision",
    !options.dataset.pinned && "dataset does not match the pinned SHA256",
    !options.selection.full && "subset of the benchmark questions",
    ...(benchmark.protocolBlockers ?? []),
    benchmark.name === "locomo" && items.some((item) => item.category === 5) && "includes LoCoMo adversarial questions",
    k !== QA_DEFAULT_K && "retrieval k differs from the standard k=" + QA_DEFAULT_K,
    options.readerModel !== standardReader && "reader model differs from the standard reader",
    receipts.some((r) => r.reader?.responseModel && r.reader.responseModel !== standardReader) &&
      "endpoint answered with a reader model other than the standard reader",
    !options.mock && options.client.endpoint !== DEFAULT_BASE_URL && "uses a non-standard model endpoint",
    !scored && !benchmark.comparableJudgeModels.includes(options.judgeModel) && "judge model differs from the standard judge",
    receipts.some((r) => scored ? r.judgeCalls?.some((j) => !scored.comparableModel(j.promptId, j.model, j.responseModel)) :
      r.judge?.responseModel && !benchmark.comparableJudgeModels.includes(r.judge.responseModel)) &&
      (scored ? "a judge call did not use the standard judge model" : "endpoint answered with a judge model other than the standard judge"),
    summary.failed > 0 && "failed questions",
  ].filter((b): b is string => typeof b === "string");
  writeFileSync(join(outDir, "summary.json"), JSON.stringify({
    ...(scored ? { planned: summary.planned, completed: summary.completed, failed: summary.failed, usage: summary.usage,
      ...scored.summarize(receipts) } : summary),
    comparable: blockers.length === 0, comparableBlockers: blockers, finishedAt: new Date().toISOString(),
    claim: blockers.length ? "Not leaderboard-comparable: " + blockers.join("; ") + "." :
      "Full pinned benchmark run with standard retrieval and model settings; cite with manifest.json and receipts.ndjson.",
  }, null, 2) + "\n", { flag: "wx" });
  return receipts;
}
