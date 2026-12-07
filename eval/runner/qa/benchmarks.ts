import { porterStem } from "./porter.js";
import {
  LOCOMO_JUDGE, LONGMEMEVAL_CON, LONGMEMEVAL_JUDGE, LONGMEMEVAL_READER, LONGMEMEVAL_READER_COT, LONGMEMEVAL_SOURCE,
  MEM0_JUDGE_SOURCE,
} from "./templates.js";
import type { QaItem, RetrievedContext } from "./pipeline.js";

export interface BuiltPrompt {
  id: string;
  text: string;
  json?: boolean;
  system?: string;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  seed?: number;
}

interface ReaderBenchmark {
  readerPromptSource: string;
  defaultReaderModel: string;
  openReaderChoice?: boolean;
  readerMaxTokens: number;
  protocolBlockers?: string[];
  contextSource?: string;
  noteMaxTokens?: number;
  note?(item: QaItem, context: RetrievedContext): BuiltPrompt;
  reader(item: QaItem, contexts: RetrievedContext[]): BuiltPrompt;
}

export interface QaBenchmarkConfig extends ReaderBenchmark {
  judgePromptSource: string;
  defaultJudgeModel: string;
  comparableJudgeModels: string[];
  judgeMaxTokens: number;
}

export interface JudgedQaBenchmark extends QaBenchmarkConfig {
  name: "longmemeval-s" | "locomo";
  judge(item: QaItem, hypothesis: string): BuiltPrompt;
  parseJudge(text: string): boolean;
  scores?(item: QaItem, hypothesis: string): Record<string, number>;
}

export interface LocalScorerBenchmark extends ReaderBenchmark {
  name: "personamem";
  scorerSource: string;
  scoreAnswer(gold: string, rawAnswer: string): boolean;
}

export interface ScoredQaBenchmark extends QaBenchmarkConfig {
  name: "memoryagentbench";
  scope: string;
  retrievalUnit: string;
  contextSource: string;
  retrievalQuery(item: QaItem): string;
  assess(item: QaItem, hypothesis: string, judge: (prompt: BuiltPrompt, model: string) => Promise<string>):
    Promise<{ primaryMetric: string; scores: Record<string, number> }>;
  summarize(receipts: import("./pipeline.js").QaReceipt[]): Record<string, unknown>;
  comparableModel(promptId: string, requested: string, reported?: string | null): boolean;
}

export type QaBenchmark = JudgedQaBenchmark | ScoredQaBenchmark | (QaBenchmarkConfig & { name: "beam" }) | LocalScorerBenchmark;

export function fill(template: string, values: string[]): string {
  let index = 0;
  const text = template.replace(/\{\}/g, () => {
    if (index >= values.length) throw new Error("Template has more placeholders than values");
    return values[index++];
  });
  if (index !== values.length) throw new Error("Template has fewer placeholders than values");
  return text;
}

const LOCOMO_DATE = /^(\d{1,2}):(\d{2})\s*(am|pm) on (\d{1,2}) ([A-Za-z]+),? (\d{4})$/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function dateSortKey(timestamp: string | null | undefined): string {
  const text = timestamp?.trim() ?? "";
  const match = LOCOMO_DATE.exec(text);
  const month = match ? MONTHS.indexOf(match[5].slice(0, 3).toLowerCase()) : -1;
  if (!match || month < 0) return text;
  const hour = (Number(match[1]) % 12) + (match[3].toLowerCase() === "pm" ? 12 : 0);
  const pad = (n: number | string) => String(n).padStart(2, "0");
  return match[6] + "/" + pad(month + 1) + "/" + pad(match[4]) + " " + pad(hour) + ":" + match[2];
}

function byDate(contexts: RetrievedContext[]): RetrievedContext[] {
  return [...contexts].sort((a, b) => dateSortKey(a.timestamp).localeCompare(dateSortKey(b.timestamp)));
}

export type HistoryFormat = "nl" | "json";

function pythonJsonString(text: string): string {
  return JSON.stringify(text).replace(/[^\x20-\x7e]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function pythonJsonDumps(value: unknown): string {
  if (typeof value === "string") return pythonJsonString(value);
  if (Array.isArray(value)) return "[" + value.map(pythonJsonDumps).join(", ") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value).map(([key, v]) => pythonJsonString(key) + ": " + pythonJsonDumps(v)).join(", ") + "}";
  }
  return JSON.stringify(value);
}

function sessionTurns(context: RetrievedContext): Array<{ role: string; content: string }> {
  if (!context.turns) throw new Error("LongMemEval history needs the session's turns");
  return context.turns.map((t) => ({ role: t.role, content: t.content }));
}

function sessionString(context: RetrievedContext, format: HistoryFormat): string {
  if (context.note !== undefined) {
    if (format !== "json") throw new Error("LongMemEval reading notes use the json history format");
    return "\n" + pythonJsonDumps({ session_summary: context.note });
  }
  if (format === "json") return "\n" + pythonJsonDumps(sessionTurns(context));
  if (!context.turns) return context.content;
  return context.turns.map((t) => "\n\n" + t.role + ": " + t.content.trim()).join("");
}

function eachSourceDate(context: RetrievedContext): RetrievedContext[] {
  if (!context.additionalTimestamps || (!context.turns && context.note === undefined)) return [context];
  return [context, ...context.additionalTimestamps.map((timestamp) => ({ ...context, timestamp }))];
}

export function longMemEvalHistory(contexts: RetrievedContext[], format: HistoryFormat = "nl"): string {
  return byDate(contexts.flatMap(eachSourceDate)).map((c, i) =>
    "\n### Session " + (i + 1) + ":\nSession Date: " + (c.timestamp ?? "") + "\nSession Content:\n" + sessionString(c, format) + "\n").join("");
}

export function longMemEvalJudgeTemplate(item: QaItem): { id: string; template: string } {
  if (item.id.endsWith("_abs")) return { id: "abstention", template: LONGMEMEVAL_JUDGE.abstention };
  if (["single-session-user", "single-session-assistant", "multi-session"].includes(item.type)) {
    return { id: "standard", template: LONGMEMEVAL_JUDGE.standard };
  }
  if (item.type === "temporal-reasoning" || item.type === "knowledge-update" || item.type === "single-session-preference") {
    return { id: item.type, template: LONGMEMEVAL_JUDGE[item.type] };
  }
  throw new Error("No official LongMemEval judge prompt for question type " + item.type);
}

export interface LongMemEvalOptions {
  cot: boolean;
  historyFormat?: HistoryFormat;
  con?: boolean;
}

export function longMemEval(options: LongMemEvalOptions): JudgedQaBenchmark {
  const format = options.historyFormat ?? "nl";
  if (format !== "nl" && format !== "json") throw new Error("history format must be nl or json");
  if (options.con && format !== "json") throw new Error("LongMemEval chain-of-note needs the json history format");
  const variant = [options.cot ? "cot" : "non-cot", format + " history", ...(options.con ? ["chain-of-note"] : [])].join(", ");
  return {
    name: "longmemeval-s",
    protocolBlockers: [
      ...(options.cot ? ["chain-of-thought reader prompt instead of the standard prompt"] : []),
      ...(format === "json" ? ["json session history instead of the standard natural-language history"] : []),
      ...(options.con ? ["chain-of-note reading notes instead of the retrieved transcripts"] : []),
    ],
    readerPromptSource: LONGMEMEVAL_SOURCE + ":src/generation/run_generation.py (" + variant + ")",
    judgePromptSource: LONGMEMEVAL_SOURCE + ":src/evaluation/evaluate_qa.py",
    defaultReaderModel: "gpt-4o-2024-08-06",
    openReaderChoice: true,
    defaultJudgeModel: "gpt-4o-2024-08-06",
    comparableJudgeModels: ["gpt-4o-2024-08-06"],
    readerMaxTokens: options.cot ? 800 : 500,
    judgeMaxTokens: 10,
    ...(options.con ? {
      contextSource: "reader-model reading notes on each retrieved session, ordered by session date",
      noteMaxTokens: 500,
      note: (item: QaItem, context: RetrievedContext): BuiltPrompt => ({ id: "longmemeval-con-note",
        text: fill(LONGMEMEVAL_CON, [context.timestamp ?? "", pythonJsonDumps(sessionTurns(context)), item.timestamp ?? "", item.question]) }),
    } : {}),
    reader(item, contexts) {
      return { id: "longmemeval-reader-" + (options.cot ? "cot" : "direct") + "-" + format + (options.con ? "-con" : ""),
        text: fill(options.cot ? LONGMEMEVAL_READER_COT : LONGMEMEVAL_READER,
          [longMemEvalHistory(contexts, format), item.timestamp ?? "", item.question]) };
    },
    judge(item, hypothesis) {
      const { id, template } = longMemEvalJudgeTemplate(item);
      return { id: "longmemeval-judge-" + id, text: fill(template, [item.question, item.answer, hypothesis]) };
    },
    parseJudge: (text) => text.toLowerCase().includes("yes"),
  };
}

const LOCOMO_READER_V1 = `You are an intelligent memory assistant tasked with retrieving accurate information from conversation memories.

# CONTEXT:
You have access to dated excerpts from a long conversation between {speaker_a} and {speaker_b}. These excerpts contain timestamped information that may be relevant to answering the question.

# INSTRUCTIONS:
1. Carefully analyze all provided excerpts from both speakers
2. Pay special attention to the timestamps to determine the answer
3. If the question asks about a specific event or fact, look for direct evidence in the excerpts
4. If the excerpts contain contradictory information, prioritize the most recent excerpt
5. If there is a question about time references (like "last year", "two months ago", etc.), calculate the actual date based on the excerpt timestamp. For example, if an excerpt from 4 May 2022 mentions "went to India last year," then the trip occurred in 2021.
6. Always convert relative time references to specific dates, months, or years. For example, convert "last year" to "2022" or "two months ago" to "March 2023" based on the excerpt timestamp. Ignore the reference while answering the question.
7. Focus only on the content of the excerpts. Do not confuse character names mentioned in the excerpts with the two speakers.
8. The answer should be less than 5-6 words.

Conversation excerpts:
{history}

Question: {question}

Answer:`;

export const LOCOMO_READER = `You are an intelligent memory assistant tasked with retrieving accurate information from conversation memories.

# CONTEXT:
You have access to dated excerpts from a long conversation between {speaker_a} and {speaker_b}.

# INSTRUCTIONS:
1. Scan all provided sessions before answering. Combine relevant clues across sessions and keep each fact tied to the person it is about. Prefer direct evidence and distinguish a change over time from separate events.
2. For lists and counts, enumerate every distinct matching item or event across the sessions before answering. Do not count repeat mentions of the same event. Return the complete list or the requested count.
3. Resolve relative time expressions against the date of the session in which they were said. For example, "yesterday" in a session dated 20 October 2023 means 19 October 2023. Give the date at the precision the evidence supports.
4. If clues imply an answer without naming it, use well-supported inference and common knowledge to identify it (for example, identify a state or country from a city, or name a game from its rules). Answer at the level of specificity requested. Qualify uncertain inferences instead of inventing details. Say "not mentioned" only if there is no relevant evidence at all.
5. Give the shortest complete answer. Do not omit requested items or details to make it shorter.

Conversation excerpts:
{history}

Question: {question}

Answer:`;

export function locomoHistory(contexts: RetrievedContext[]): string {
  return byDate(contexts).map((c) => "\n[Session date: " + (c.timestamp ?? "unknown") + "]\n" + c.content + "\n").join("");
}

function namedFill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(speaker_a|speaker_b|history|question|gold_answer|generated_answer)\}/g, (_, key: string) => {
    if (values[key] === undefined) throw new Error("Missing template value " + key);
    return values[key];
  });
}

export function normalizeAnswer(text: string): string {
  return text.replace(/,/g, "").toLowerCase()
    .replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g, "")
    .replace(/\b(a|an|the|and)\b/g, " ")
    .split(/\s+/).filter(Boolean).join(" ");
}

export function tokenF1(prediction: string, truth: string): number {
  const p = normalizeAnswer(prediction).split(" ").filter(Boolean).map(porterStem);
  const t = normalizeAnswer(truth).split(" ").filter(Boolean).map(porterStem);
  const counts = new Map<string, number>();
  for (const token of t) counts.set(token, (counts.get(token) ?? 0) + 1);
  let same = 0;
  for (const token of p) {
    const left = counts.get(token) ?? 0;
    if (left > 0) { same++; counts.set(token, left - 1); }
  }
  if (!same) return 0;
  const precision = same / p.length;
  const recall = same / t.length;
  return (2 * precision * recall) / (precision + recall);
}

export function locomoF1(category: number, prediction: string, answer: string): number {
  if (category === 5) return /no information available|not mentioned/i.test(prediction) ? 1 : 0;
  const truth = category === 3 ? answer.split(";")[0].trim() : answer;
  if (category !== 1) return tokenF1(prediction, truth);
  const predictions = prediction.split(",").map((p) => p.trim());
  const truths = truth.split(",").map((t) => t.trim());
  return truths.reduce((sum, t) => sum + Math.max(...predictions.map((p) => tokenF1(p, t))), 0) / truths.length;
}

export function parseLabel(text: string): boolean {
  const match = /\{[\s\S]*\}/.exec(text);
  if (!match) throw new Error("Judge returned no JSON label");
  const label = (JSON.parse(match[0]) as { label?: unknown }).label;
  if (label !== "CORRECT" && label !== "WRONG") throw new Error("Judge returned an unknown label");
  return label === "CORRECT";
}

export function locomo(readerVersion: "v1" | "v2" = "v2"): JudgedQaBenchmark {
  const readerId = "locomo-reader-" + readerVersion;
  return {
    name: "locomo",
    readerPromptSource: "agentmemory " + readerId + ", adapted from mem0ai/mem0@d85fcda0378e3e2ba8772705b075049484bd8fa8:evaluation/prompts.py ANSWER_PROMPT",
    protocolBlockers: readerVersion === "v2" ? [readerId + " differs from the standard LoCoMo reader prompt"] : [],
    judgePromptSource: MEM0_JUDGE_SOURCE + " ACCURACY_PROMPT",
    defaultReaderModel: "gpt-4o-mini-2024-07-18",
    openReaderChoice: true,
    defaultJudgeModel: "gpt-4o-mini-2024-07-18",
    comparableJudgeModels: ["gpt-4o-mini-2024-07-18", "gpt-4o-mini"],
    readerMaxTokens: 200,
    judgeMaxTokens: 200,
    reader(item, contexts) {
      return { id: readerId, text: namedFill(readerVersion === "v1" ? LOCOMO_READER_V1 : LOCOMO_READER, {
        speaker_a: item.speakers?.[0] ?? "speaker A", speaker_b: item.speakers?.[1] ?? "speaker B",
        history: locomoHistory(contexts), question: item.question }) };
    },
    judge(item, hypothesis) {
      return { id: "locomo-judge-mem0", json: true, text: namedFill(LOCOMO_JUDGE, {
        question: item.question, gold_answer: item.answer, generated_answer: hypothesis }) };
    },
    parseJudge: parseLabel,
    scores: (item, hypothesis) => ({ f1: locomoF1(item.category ?? 0, hypothesis, item.answer) }),
  };
}
