import type { ScoredQaBenchmark } from "../benchmarks.js";
import type { QaItem, QaReceipt } from "../pipeline.js";
import { SPLITS, UPSTREAM, type evaluatorWorker } from "./data.js";

export const READER = "gpt-4o-mini-2024-07-18";
export const LONGMEM_JUDGE = "gpt-4o";
export const SUMMARY_JUDGE = "gpt-4o-2024-05-13";
const LONGMEM_SNAPSHOTS = [LONGMEM_JUDGE, "gpt-4o-2024-05-13", "gpt-4o-2024-08-06", "gpt-4o-2024-11-20"];
const SYSTEM = "You are a helpful assistant that can read the context and memorize it for future retrieval.";
const taskOf = (item: QaItem) => {
  if (!item.task) throw new Error("Missing MemoryAgentBench metadata for " + item.id);
  return item.task;
};

export function summarizeLocalGrades(metric: string, scores: number[]) {
  const recall = metric === "recsys_recall@5";
  if (!scores.length || scores.some(score =>
    !Number.isFinite(score) || score < 0 || score > 1 || (!recall && !Number.isInteger(score)))) {
    throw new Error("Invalid or missing grade for " + metric);
  }
  const total = scores.reduce((sum, score) => sum + score, 0);
  return recall ? { meanRecallAt5: total / scores.length } : { correct: total, accuracy: total / scores.length };
}

export function primaryMetric(source: string): string {
  if (source.startsWith("longmemeval_")) return "llm_accuracy";
  if (source.startsWith("infbench_")) return "gpt-4-f1";
  if (source.startsWith("recsys_")) return "recsys_recall@5";
  if (source.startsWith("icl_") || source.startsWith("detective_")) return "exact_match";
  return "substring_exact_match";
}

function breakdown(receipts: QaReceipt[]) {
  const byCompetency = Object.fromEntries(SPLITS.map(([split]) => {
    const questions = receipts.filter((r) => r.task?.split === split);
    const bySource = Object.fromEntries([...new Set(questions.map((r) => r.task!.source))].map((source) => {
      const subset = questions.filter((r) => r.task!.source === source);
      const totals = new Map<string, { total: number; count: number }>();
      for (const row of subset) {
        if (row.status !== "ok") continue;
        for (const [name, value] of Object.entries(row.scores)) {
          const metric = totals.get(name) ?? { total: 0, count: 0 };
          metric.total += value;
          metric.count++;
          totals.set(name, metric);
        }
      }
      const metrics = Object.fromEntries([...totals].map(([name, { total, count }]) => [name, total / count]));
      const metric = primaryMetric(source);
      return [source, { questions: subset.length, failed: subset.filter((r) => r.status === "error").length,
        primaryMetric: metric, score: metrics[metric] ?? null, metrics }];
    }));
    return [split, { questions: questions.length, bySource }];
  }));
  return { byCompetency };
}

export function memoryAgentBench(worker: Pick<ReturnType<typeof evaluatorWorker>, "ask">, judgeOverride?: string): ScoredQaBenchmark {
  return {
    name: "memoryagentbench",
    scope: "ingest the ordered context chunks once -> retrieve top-k chunks -> reader -> official task evaluator",
    retrievalUnit: "top k distinct context chunks",
    contextSource: "full text of retrieved chunks in retrieval rank order",
    readerPromptSource: UPSTREAM + ":utils/templates.py (rag_agent), agent.py (_handle_bm25_rag)",
    judgePromptSource: UPSTREAM + ":utils/eval_other_utils.py and llm_based_eval/{longmem_qa,summarization}_evaluate.py",
    defaultReaderModel: READER,
    defaultJudgeModel: LONGMEM_JUDGE,
    comparableJudgeModels: [...LONGMEM_SNAPSHOTS],
    readerMaxTokens: 2000,
    judgeMaxTokens: 4096,
    retrievalQuery(item) {
      const { query } = taskOf(item);
      return /Now Answer the Question:\s*([\s\S]*)/.exec(query)?.[1]
        ?? /Here is the conversation:\s*([\s\S]*)/.exec(query)?.[1] ?? query;
    },
    reader(item, contexts) {
      const { query, source, maxTokens } = taskOf(item);
      const history = contexts.map((c, i) => "Memory " + (i + 1) + ":\n" + c.content + "\n").join("\n");
      return { id: "mab-rag-" + source, text: history + "\n" + query, system: SYSTEM, temperature: 0.7, maxTokens };
    },
    async assess(item, hypothesis, judge) {
      const task = taskOf(item);
      const scores = await worker.ask<Record<string, number>>({ action: "metrics", task, output: hypothesis });
      if (task.source.startsWith("longmemeval_")) {
        const text = await worker.ask<string>({ action: "longmem", task, output: hypothesis, question: item.question });
        const reply = await judge({ id: "mab-longmemeval-" + task.questionType, text, maxTokens: 10 },
          judgeOverride ?? LONGMEM_JUDGE);
        scores.llm_accuracy = Number(reply.trim().toLowerCase().includes("yes"));
      } else if (task.source.startsWith("infbench_")) {
        const prompts = await worker.ask<string[]>({ action: "summary-prompts", task, output: hypothesis });
        const output = [];
        for (const [i, text] of prompts.entries()) {
          output.push(await judge({ id: "mab-infbench-" + ["fluency", "recall", "precision"][i], text,
            temperature: 0.1, topP: 0.9, seed: 42, maxTokens: 4096 }, judgeOverride ?? SUMMARY_JUDGE));
        }
        Object.assign(scores, await worker.ask({ action: "summary-metrics", task, output }));
      }
      const primary = primaryMetric(task.source);
      if (!Number.isFinite(scores[primary])) throw new Error("Evaluator did not return " + primary);
      return { primaryMetric: primary, scores };
    },
    summarize: breakdown,
    comparableModel(promptId, requested, reported) {
      if (promptId.startsWith("mab-infbench-")) return requested === SUMMARY_JUDGE && reported === SUMMARY_JUDGE;
      return requested === LONGMEM_JUDGE && !!reported && LONGMEM_SNAPSHOTS.includes(reported);
    },
  };
}

export function mabMockReply(prompt: string): string {
  if (prompt.startsWith("I will give you")) return "yes";
  if (prompt.startsWith("Please act as an impartial judge")) {
    if (prompt.startsWith("Please act as an impartial judge and evaluate the fluency")) return '{"fluency":1}';
    if (prompt.includes('"sentence_count"')) return '{"precision":1,"sentence_count":2}';
    return '{"recall":1}';
  }
  const text = /(?:^|\n)Smoke answer: ([^\n]+)/.exec(prompt)?.[1];
  return text?.replaceAll(" | ", "\n") ?? "Mock hypothesis";
}
