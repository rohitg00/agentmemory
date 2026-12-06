import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fingerprint } from "../fingerprint.js";
import type { Adapter, RankedDoc, Session } from "../types.js";
import type { QaBenchmark } from "./benchmarks.js";
import type { DatasetBundleReceipt, DatasetReceipt } from "./datasets.js";
import { redact, type ChatClient, type ChatResult } from "./llm.js";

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
  haystack: Session[];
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

interface ModelCall {
  promptId: string;
  promptSha256: string;
  model: string;
  responseModel: string | null;
  requestId: string | null;
  usage: ChatResult["usage"];
  latencyMs: number;
  attempts: number;
  output: string;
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
    contextChars: number;
    sessions: Array<{ rank: number; sessionId: string; score: number; timestamp: string | null; gold: boolean; contentSha256: string }>;
  };
  reader: ModelCall | null;
  judge: (ModelCall & { correct: boolean }) | null;
  correct: boolean;
  scores: Record<string, number>;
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

async function call(client: ChatClient, model: string, prompt: { id: string; text: string; json?: boolean },
  maxTokens: number): Promise<ModelCall> {
  const result = await client.complete({ model, prompt: prompt.text, temperature: 0, maxTokens, json: prompt.json });
  return { promptId: prompt.id, promptSha256: sha256(prompt.text), model, responseModel: result.responseModel,
    requestId: result.requestId, usage: result.usage, latencyMs: result.latencyMs, attempts: result.attempts, output: result.text };
}

function emptyReceipt(item: QaItem, adapter: string, k: number, ingestionMs: number): QaReceipt {
  return {
    questionId: item.id, groupKey: item.groupKey, questionType: item.type, category: item.category ?? null,
    answerability: item.answerability, status: "ok", question: item.question, goldAnswer: item.answer,
    retrieval: { adapter, k, ingestionMs, latencyMs: 0, hit: null, recallAll: null, contextChars: 0, sessions: [] },
    reader: null, judge: null, correct: false, scores: {},
  };
}

async function evaluate(options: QaRunOptions, item: QaItem, state: unknown, ingestionMs: number): Promise<QaReceipt> {
  const { benchmark, adapter, k } = options;
  const receipt = emptyReceipt(item, adapter.name, k, ingestionMs);
  let phase: Phase = "retrieve";
  try {
    const start = performance.now();
    const top = distinctTopK(await adapter.query(item.question, state, k, item.timestamp), item, k);
    receipt.retrieval.latencyMs = performance.now() - start;
    const sessions = new Map(item.haystack.map((s) => [s.id, s]));
    const gold = new Set(item.goldSessionIds);
    const contexts = top.map((r): RetrievedContext => {
      const session = sessions.get(r.sessionId)!;
      return { sessionId: r.sessionId, timestamp: session.timestamp, content: session.content };
    });
    receipt.retrieval.sessions = top.map((r, i) => ({ rank: i + 1, sessionId: r.sessionId, score: r.score,
      timestamp: contexts[i].timestamp ?? null, gold: gold.has(r.sessionId), contentSha256: sha256(contexts[i].content) }));
    if (gold.size) {
      const found = receipt.retrieval.sessions.filter((s) => s.gold).length;
      receipt.retrieval.hit = found > 0;
      receipt.retrieval.recallAll = found === gold.size;
    }
    receipt.retrieval.contextChars = contexts.reduce((sum, c) => sum + c.content.length, 0);
    phase = "answer";
    receipt.reader = await call(options.client, options.readerModel, benchmark.reader(item, contexts), benchmark.readerMaxTokens);
    const hypothesis = receipt.reader.output.trim();
    if ("scoreAnswer" in benchmark) {
      phase = "score";
      receipt.correct = benchmark.scoreAnswer(item.answer, receipt.reader.output);
    } else {
      phase = "judge";
      const judged = await call(options.client, options.judgeModel ?? benchmark.defaultJudgeModel,
        benchmark.judge(item, hypothesis), benchmark.judgeMaxTokens);
      receipt.judge = { ...judged, correct: false };
      receipt.judge.correct = benchmark.parseJudge(judged.output);
      receipt.correct = receipt.judge.correct;
    }
    receipt.scores = benchmark.scores?.(item, hypothesis) ?? {};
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
  const usage = (pick: (r: QaReceipt) => ModelCall | null) => receipts.reduce((total, r) => {
    const u = pick(r)?.usage;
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
    usage: { reader: usage((r) => r.reader), judge: usage((r) => r.judge) },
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
  const localScoring = "scoreAnswer" in benchmark;
  const judgeModel = localScoring ? null : options.judgeModel ?? benchmark.defaultJudgeModel;
  const manifest = {
    schemaVersion: 1,
    metricVersion: benchmark.name + "-qa-v1",
    benchmark: benchmark.name,
    scope: "retrieve top-k sessions -> reader model answers from retrieved transcripts -> " +
      (localScoring ? "official local scorer labels the answer" : "LLM judge labels the answer"),
    startedAt: new Date().toISOString(),
    command: options.command,
    source,
    dataset: options.dataset,
    selection: { ...options.selection, questions: items.length, selectedQuestionIds: items.map((q) => q.id) },
    adapter: { key: options.adapterKey, name: adapter.name, k, retrievalUnit: "top k distinct source sessions",
      contextSource: localScoring ? "retrieved conversation chunks in source order"
        : "full transcripts of the retrieved sessions, ordered by session date" },
    reader: { model: options.readerModel, temperature: 0, maxTokens: benchmark.readerMaxTokens, promptSource: benchmark.readerPromptSource },
    judge: localScoring ? null : { model: judgeModel, temperature: 0, maxTokens: benchmark.judgeMaxTokens,
      promptSource: benchmark.judgePromptSource, comparableModels: benchmark.comparableJudgeModels },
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
      hypothesis: receipt.reader?.output.trim() ?? "" }) + "\n");
    console.log(benchmark.name + " " + receipt.questionId + " " + receipt.status +
      (receipt.status === "ok" ? " correct=" + receipt.correct : " " + receipt.phase + ": " + receipt.error));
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
        results = results.map((r) => ({ ...r, status: "error" as const, phase: "teardown" as const,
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
    !localScoring && !benchmark.comparableJudgeModels.includes(judgeModel!) && "judge model differs from the standard judge",
    !localScoring && receipts.some((r) => r.judge?.responseModel && !benchmark.comparableJudgeModels.includes(r.judge.responseModel)) &&
      "endpoint answered with a judge model other than the standard judge",
    summary.failed > 0 && "failed questions",
  ].filter((b): b is string => typeof b === "string");
  writeFileSync(join(outDir, "summary.json"), JSON.stringify({
    ...summary, comparable: blockers.length === 0, comparableBlockers: blockers, finishedAt: new Date().toISOString(),
    claim: blockers.length ? "Not leaderboard-comparable: " + blockers.join("; ") + "." :
      "Full pinned benchmark run with the " + (localScoring ? "official scorer" : "standard judge") +
        "; cite with manifest.json and receipts.ndjson.",
  }, null, 2) + "\n", { flag: "wx" });
  return receipts;
}
