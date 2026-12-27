import { createReadStream, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { repositoryRoot } from "../../fingerprint.js";
import type { Session, Turn } from "../../types.js";
import { ensureDataset, type DatasetBundleReceipt, type DatasetSpec } from "../datasets.js";
import type { QaItem } from "../pipeline.js";

export const DATA_REVISION = "bowen-upenn/PersonaMem@a8076d5608c93ba2a28983cd78aa99b01a163ae7";
const PIN = DATA_REVISION.split("@")[1];
const FIXTURE_REVISION = "personamem-synthetic-v1";
const fixturePins = [
  [381, "e95cbb5e2758976f08a750bc98d53cdedff3484ce8b7fecc5425a1f4872a9ca2"],
  [499, "103f41727dbdc4ad0721c50f68f3db04c059443427f61c0ec8db104e120fe5c4"],
] as const;
export const CHUNK_MESSAGES = 4;
const pins = {
  "32k": [
    [1_305_366, "cccd34cf53e0bc4d9536c04cff5ca045156d9a4e227e83327112482840bbc93c"],
    [5_613_210, "217247ebfec9e8442fc53570c795ab69f21aad08745f7de78d9beab51b122d4a"],
  ],
  "128k": [
    [5_259_005, "f0e137c3167fadbffbce5be2786105283c3299972c4ac1f158939155fd1578a7"],
    [73_655_977, "733cc009e84a138b386c9e40adea741565db01074f73af4058fd039b42951726"],
  ],
  "1M": [
    [5_147_772, "f24db37c1ef49e8f3cc6585da3d7e1638bb9bfb32c95df4de065e4666e448e1f"],
    [160_927_859, "283c1d4714970284612c846ec143edaa844d1ae065bcea6e28665730a10790f6"],
  ],
} as const;
export type Split = keyof typeof pins;

function specs(split: Split | "fixture"): [DatasetSpec, DatasetSpec] {
  const files = [`questions_${split}.csv`, `shared_contexts_${split}.jsonl`] as const;
  const create = (index: 0 | 1): DatasetSpec => {
    const file = files[index];
    if (split === "fixture") {
      const [bytes, sha256] = fixturePins[index];
      const path = "eval/runner/qa/personamem/" + file;
      return { name: "PersonaMem synthetic fixture", file, revision: FIXTURE_REVISION, bytes, sha256,
        url: path, defaultPath: resolve(repositoryRoot, path) };
    }
    const [bytes, sha256] = pins[split][index];
    return { name: "PersonaMem " + split, file, revision: DATA_REVISION, bytes, sha256,
      url: `https://huggingface.co/datasets/bowen-upenn/PersonaMem/resolve/${PIN}/${file}`,
      defaultPath: resolve(repositoryRoot, "eval/data/personamem", file) };
  };
  return [create(0), create(1)];
}

export function isSplit(value: string): value is Split {
  return Object.hasOwn(pins, value);
}

function csvRows(csv: string): string[][] {
  const rows: string[][] = [];
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\r|\n|$)/y;
  let row: string[] = [];
  for (let offset = 0; offset < csv.length;) {
    field.lastIndex = offset;
    const match = field.exec(csv);
    if (!match || field.lastIndex === offset) throw new Error("Invalid PersonaMem CSV at offset " + offset);
    const [, quoted, plain, separator] = match;
    row.push(quoted === undefined ? plain : quoted.replaceAll('""', '"'));
    offset = field.lastIndex;
    if (separator !== "," || offset === csv.length) {
      if (separator === ",") row.push("");
      rows.push(row);
      row = [];
    }
  }
  return rows;
}

interface QuestionRow {
  id: string;
  type: string;
  question: string;
  answer: string;
  choices: string;
  contextId: string;
  end: number;
}

function loadQuestions(path: string): QuestionRow[] {
  const [header, ...rows] = csvRows(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  const column = (name: string) => {
    const index = header?.indexOf(name) ?? -1;
    if (index < 0) throw new Error("Missing PersonaMem column: " + name);
    return index;
  };
  const indices = ["question_id", "question_type", "user_question_or_message", "correct_answer", "all_options",
    "shared_context_id", "end_index_in_shared_context"].map(column);
  return rows.map((row, i) => {
    const [id, type, question, answer, choices, contextId, cutoff] = indices.map((index) => row[index]);
    const end = Number(cutoff);
    if (row.length !== header.length || !id || !type || !question || !/^\([a-d]\)$/.test(answer) ||
        !choices || !contextId || !/^-?\d+$/.test(cutoff) || !Number.isSafeInteger(end)) {
      throw new Error("Invalid PersonaMem question on CSV row " + (i + 2));
    }
    return { id, type, question, answer, choices, contextId, end };
  });
}

function parseTurn(message: unknown): Turn {
  const { role, content } = (message ?? {}) as { role?: unknown; content?: unknown };
  if (typeof content !== "string" || typeof role !== "string" || !["system", "user", "assistant"].includes(role)) {
    throw new Error("Invalid PersonaMem message");
  }
  return { role, content };
}

export async function loadPersonaMem(questionsPath: string, contextsPath: string, limit?: number): Promise<QaItem[]> {
  const questions = loadQuestions(questionsPath).slice(0, limit);
  const needed = new Map<string, QuestionRow[]>();
  for (const q of questions) {
    const group = needed.get(q.contextId) ?? [];
    group.push(q);
    needed.set(q.contextId, group);
  }
  const items = new Map<QuestionRow, QaItem>();
  const contexts = createInterface({ input: createReadStream(contextsPath, "utf8"), crlfDelay: Infinity });
  for await (const line of contexts) {
    if (!line.trim()) continue;
    for (const [contextId, messages] of Object.entries(JSON.parse(line) as Record<string, unknown>)) {
      const group = needed.get(contextId);
      if (!group) continue;
      if (!Array.isArray(messages)) throw new Error("Invalid PersonaMem context: " + contextId);
      const turns = messages.map(parseTurn);
      const prefixes = new Map<number, Session[]>();
      const chunks = new Map<string, Session>();
      for (const q of group) {
        const cutoff = q.end < 0 ? Math.max(0, turns.length + q.end) : Math.min(q.end, turns.length);
        let history = prefixes.get(cutoff);
        if (!history) {
          history = [];
          for (let start = 0; start < cutoff; start += CHUNK_MESSAGES) {
            const stop = Math.min(start + CHUNK_MESSAGES, cutoff);
            const id = `${contextId}:${String(start).padStart(6, "0")}-${stop}`;
            let chunk = chunks.get(id);
            if (!chunk) {
              const slice = turns.slice(start, stop);
              const content = slice.map(t => "[" + t.role + "] " + t.content).join("\n\n");
              chunk = { id, content, turns: slice };
              chunks.set(id, chunk);
            }
            history.push(chunk);
          }
          prefixes.set(cutoff, history);
        }
        items.set(q, { id: q.id, type: q.type, question: q.question, answer: q.answer, choices: q.choices,
          groupKey: contextId + ":" + cutoff, haystack: history, answerability: "answerable", goldSessionIds: [] });
      }
      needed.delete(contextId);
    }
    if (!needed.size) break;
  }
  if (needed.size) throw new Error("Missing PersonaMem context: " + needed.keys().next().value);
  return questions.map((q) => items.get(q)!);
}

export async function preparePersonaMem(split: Split | "fixture", offline: boolean, limit?: number):
  Promise<{ dataset: DatasetBundleReceipt; items: QaItem[] }> {
  const [questions, contexts] = await Promise.all(specs(split).map((spec) =>
    ensureDataset(spec, spec.defaultPath, { download: !offline && split !== "fixture", allowUnpinned: false })));
  const files = [questions, contexts].map(({ path, ...file }) => file);
  const dataset = { name: questions.name, revision: questions.revision, files, pinned: files.every((file) => file.pinned) };
  return { dataset, items: await loadPersonaMem(questions.path, contexts.path, limit) };
}
