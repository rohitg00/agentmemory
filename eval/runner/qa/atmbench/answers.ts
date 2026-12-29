import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Adapter, Session } from "../../types.js";
import type { ChatClient, ChatResult } from "../llm.js";
import { DEFAULT_BASE_URL, requestSettings } from "../llm.js";
import { isSnapshotOf } from "../pipeline.js";
import { ATM_PROMPT_LIMIT, createAtmPacker, type AtmPacking } from "./compact.js";
import type { AtmQuestion } from "./data.js";
import { retrieveAtmBench } from "./retrieval.js";
import type { prepareScorer } from "./scorer.js";

const readerModel = "claude-sonnet-5-5";
const judgeModel = "gpt-5-mini";
export const answerProtocol = {
  k: 30, readerModel, judgeModel, readerPrompt: "atm-reader-v3", tokenizer: "o200k_base",
  promptTokenLimit: ATM_PROMPT_LIMIT, selection: "Rank-weighted original records and excerpts with location and query matches",
  requestSettings: requestSettings(readerModel, 0, 1024),
  number: "exact match", list_recall: "Jaccard", open_end: "LLM judge",
};
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

type Call = ChatResult & { promptSha256: string };
type Receipt = {
  questionId: string; retrievedIds: string[]; reader: Call; judge?: Call;
  tokens: number; packing: AtmPacking; readerRequestSha256: string;
};
type Clients = { reader: ChatClient; judge: ChatClient };
type Options = {
  sessions: Session[];
  questions: AtmQuestion[];
  answers: Map<string, string>;
  adapter: Adapter;
  concise?: boolean;
  out: string;
  evaluate: Awaited<ReturnType<typeof prepareScorer>>["evaluate"];
  concurrency: number;
  mode: { kind: "prepare" } | { kind: "replay"; path: string } | { kind: "live"; clients: Clients };
};

function replay(path: string, count: number) {
  const rows: Receipt[] = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const byId = new Map(rows.map(row => [row.questionId, row]));
  if (rows.length !== count || byId.size !== count) throw new Error("Expected one ATM-Bench receipt per question");
  return byId;
}

async function complete(prompt: string, model: string, client: ChatClient | undefined, saved?: Call): Promise<Call> {
  const promptSha256 = digest(prompt);
  const call = client ? { ...await client.complete({ model, prompt, temperature: 0, maxTokens: 1024 }), promptSha256 } : saved;
  if (!call || call.promptSha256 !== promptSha256 || typeof call.text !== "string" || !call.text.trim() || call.truncated) {
    throw new Error("Missing, mismatched or incomplete ATM-Bench completion");
  }
  return call;
}

export function judgeScore(text: string) {
  const accuracy = JSON.parse(text).accuracy;
  if (accuracy === true || accuracy === "true") return 1;
  if (accuracy === false || accuracy === "false") return 0;
  throw new Error("Invalid ATM-Bench judge accuracy");
}

async function batch<T>(count: number, size: number, work: (i: number) => Promise<T>) {
  const result: T[] = [];
  for (let start = 0; start < count; start += size) {
    result.push(...await Promise.all(Array.from({ length: Math.min(size, count - start) }, (_, i) => work(start + i))));
  }
  return result;
}

export async function runAtmAnswers({ sessions, questions, answers, adapter, concise, out, evaluate, concurrency, mode }: Options) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) throw new Error("--concurrency must be between 1 and 32");
  const corpus = new Map(sessions.map(s => [s.id, s.content]));
  const pack = createAtmPacker(corpus, undefined, concise);
  const clients = mode.kind === "live" ? mode.clients : undefined;
  const saved = mode.kind === "replay" ? replay(mode.path, questions.length) : undefined;
  const rankings = saved ? undefined : await retrieveAtmBench(sessions, questions, adapter, answerProtocol.k);
  const append = (file: string, row: unknown) => appendFileSync(join(out, file), JSON.stringify(row) + "\n");
  const prepared = questions.map(({ id, question }, i) => {
    const retrievedIds = saved ? saved.get(id)?.retrievedIds : rankings![i].retrieval_ids;
    if (!retrievedIds) throw new Error("Missing ATM-Bench question " + id);
    if (retrievedIds.length > answerProtocol.k) throw new Error("Invalid ATM-Bench retrieval depth");
    const { prompt, tokens, packing } = pack(question, retrievedIds);
    const readerRequestSha256 = digest(JSON.stringify({
      model: readerModel, messages: [{ role: "user", content: prompt }], n: 1, ...answerProtocol.requestSettings,
    }));
    const previous = saved?.get(id);
    if (previous && (!isDeepStrictEqual(previous.packing, packing) || previous.tokens !== tokens ||
        previous.readerRequestSha256 !== readerRequestSha256)) {
      throw new Error("Mismatched ATM-Bench reader context or request");
    }
    const row = { questionId: id, retrievedIds, tokens, packing, prompt, readerRequestSha256 };
    if (mode.kind === "prepare") append("prompts.ndjson", { ...row, promptSha256: digest(prompt) });
    return row;
  });
  const count = questions.length;
  const recall = (ids: (row: typeof prepared[number]) => string[]) => prepared.reduce((sum, row, i) => {
    const gold = questions[i].evidenceIds;
    const selected = ids(row);
    return sum + gold.filter(id => selected.includes(id)).length / gold.length;
  }, 0) / count;
  const preparation = {
    planned: count, promptTokenLimit: ATM_PROMPT_LIMIT,
    readerRequestsSha256: digest(JSON.stringify(prepared.map(row => [row.questionId, row.readerRequestSha256]))),
    sourcesSha256: digest(JSON.stringify(prepared.map(row => [row.questionId, row.retrievedIds, row.packing]))),
    meanPromptTokens: prepared.reduce((sum, row) => sum + row.tokens, 0) / count,
    maxPromptTokens: Math.max(...prepared.map(row => row.tokens)),
    records: {
      retrieved: prepared.reduce((sum, row) => sum + row.retrievedIds.length, 0),
      full: prepared.reduce((sum, row) => sum + row.packing.fullIds.length, 0),
      excerpted: prepared.reduce((sum, row) => sum + row.packing.excerptedIds.length, 0),
      dropped: prepared.reduce((sum, row) => sum + row.packing.droppedIds.length, 0),
    },
    recallAt30: recall(row => row.retrievedIds),
    packedSourceRecall: recall(row => row.packing.packedIds),
    fullRecordRecall: recall(row => row.packing.fullIds),
  };
  if (mode.kind === "prepare") return { ...preparation, score: null, standardModels: false };

  const readers = await batch(count, concurrency, async i => {
    const { prompt, questionId, ...context } = prepared[i];
    const reader = await complete(prompt, readerModel, clients?.reader, saved?.get(questionId)?.reader);
    const row = { questionId, ...context, reader };
    if (clients) append("readers.ndjson", row);
    return row;
  });
  const grades = await evaluate(questions.map(({ id, type, question }, i) => {
    const answer = answers.get(id);
    if (!answer) throw new Error("Missing ATM-Bench answer key");
    return { type, question, answer, prediction: readers[i].reader.text.trim() };
  }));
  if (grades.length !== count) throw new Error("Incomplete ATM-Bench scoring");
  const scores = await batch(count, concurrency, async i => {
    const { id, type } = questions[i];
    const grade = grades[i];
    const judge = typeof grade === "string" ? await complete(grade, judgeModel, clients?.judge, saved?.get(id)?.judge) : undefined;
    const score = typeof grade === "number" ? grade : judgeScore(judge!.text);
    append("receipts.ndjson", { ...readers[i], judge, type, score });
    return { type, score, judge };
  });
  const aggregate = (rows: typeof scores) => ({
    questions: rows.length, score: rows.reduce((sum, row) => sum + row.score, 0) / rows.length,
  });
  const byType = Object.fromEntries([...new Set(scores.map(row => row.type))].map(type => [type, aggregate(scores.filter(r => r.type === type))]));
  const standardModels = clients?.reader.endpoint === "https://api.anthropic.com/v1" && clients.judge.endpoint === DEFAULT_BASE_URL &&
    readers.every(r => isSnapshotOf(readerModel, r.reader.responseModel ?? "")) &&
    scores.every(r => !r.judge || isSnapshotOf(judgeModel, r.judge.responseModel ?? ""));
  return { ...preparation, ...aggregate(scores), byType, standardModels };
}
