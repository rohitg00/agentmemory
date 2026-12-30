import type { QaReceipt } from "./pipeline.js";
import type { Packing } from "./compact-reader.js";

export function distribution(values: number[]) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const at = (fraction: number) => values[Math.ceil(fraction * values.length) - 1];
  return { n: values.length, mean: values.reduce((a, b) => a + b, 0) / values.length, p50: at(0.5), p95: at(0.95), max: at(1) };
}

export function summarizePacking(receipts: QaReceipt[], markedTurns: Map<string, Set<string>>) {
  function coverage(rows: QaReceipt[], mode: keyof Packing) {
    let questions = 0, any = 0, all = 0, complete = 0, touched = 0, marked = 0;
    for (const row of rows) {
      const labels = markedTurns.get(row.questionId);
      if (!labels?.size) continue;
      questions++;
      const hits = row.packing?.[mode].turns.filter(id => labels.has(id)).length ?? 0;
      if (hits) any++;
      if (hits === labels.size) all++;
      if (row.packing?.[mode].wholeTurns.filter(id => labels.has(id)).length === labels.size) complete++;
      touched += hits;
      marked += labels.size;
    }
    return { questions, any, all, complete, touched, marked };
  }
  function describe(mode: keyof Packing) {
    const packed = receipts.flatMap(r => r.packing ? [r.packing[mode]] : []);
    const types = [...new Set(receipts.map(r => r.questionType))].sort();
    return {
      inputTokens: distribution(packed.map(p => p.tokens)),
      latencyMs: distribution(packed.map(p => p.latencyMs)),
      cpuMs: distribution(packed.map(p => p.cpuMs)),
      coverage: coverage(receipts, mode),
      byType: Object.fromEntries(types.map(type => [type, coverage(receipts.filter(r => r.questionType === type), mode)])),
    };
  }
  return {
    unit: "Any/all count questions with excerpts from marked turns. Complete requires every part of every marked turn.",
    tokenizer: "o200k_base, complete user message",
    sessionOrder: describe("sessionOrder"), compact: describe("compact"),
    retrievalMs: distribution(receipts.filter(r => r.retrieval.cpuMs !== undefined).map(r => r.retrieval.latencyMs)),
    retrievalCpuMs: distribution(receipts.flatMap(r => r.retrieval.cpuMs === undefined ? [] : [r.retrieval.cpuMs])),
    readerMs: distribution(receipts.flatMap(r => r.reader ? [r.reader.latencyMs] : [])),
    judgeMs: distribution(receipts.flatMap(r => r.judge ? [r.judge.latencyMs] : [])),
    processPeakRssMiB: process.resourceUsage().maxRSS / 1024,
  };
}
