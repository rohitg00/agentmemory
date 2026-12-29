import { queryKeywords } from "../../../../src/state/search-index.js";
import { stem } from "../../../../src/state/stemmer.js";
import type { Session, Turn } from "../../types.js";

export function terms(text: string) {
  const words = queryKeywords(text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " "), 1);
  return new Set(words.map(word => word.length > 64 ? word : stem(word)));
}

export function choiceTexts(text: string) {
  const pieces = text.split(/\(([a-d])\)\s+/);
  if (pieces.length !== 9 || [1, 3, 5, 7].map(i => pieces[i]).join("") !== "abcd") {
    throw new Error("Expected four labeled PersonaMem options");
  }
  return [2, 4, 6, 8].map(i => pieces[i]);
}

export function options(text: string, tokenize = terms) {
  return choiceTexts(text).map(part => tokenize(part));
}

export function historyTurns(history: Session[]) {
  return history.flatMap(chunk => {
    if (!chunk.turns) throw new Error("Missing structured PersonaMem history");
    return chunk.turns;
  });
}

export function preferenceIndex() {
  let turns = 0;
  const weights = new Map<string, { frequency: number; users: number[] }>();
  const length: number[] = [];

  function append(turn: Turn, tokens: Set<string>) {
    turns++;
    const user = turn.role === "user";
    for (const token of tokens) {
      const entry = weights.get(token) ?? { frequency: 0, users: [] };
      entry.frequency++;
      if (user) entry.users.push(length.length);
      weights.set(token, entry);
    }
    if (user) length.push(tokens.size);
  }

  function read(question: string, choices: string) {
    const query = terms(question);
    const match = new Float64Array(length.length);
    for (const token of query) {
      for (const i of weights.get(token)?.users ?? []) match[i] += 1 / query.size;
    }
    const answers = options(choices);
    // Ignore boilerplate shared by every answer. A corroborating turn should
    // help, but a repeated word in a long conversation should not dominate.
    const scores = answers.map(answer => {
      const overlap = new Float64Array(length.length);
      let mass = 0;
      for (const token of answer) {
        const count = answers.filter(other => other.has(token)).length;
        if (count === answers.length) continue;
        mass += 1 / count;
        const entry = weights.get(token);
        if (!entry?.users.length) continue;
        const contribution = Math.log1p((turns + 10) / (entry.frequency + 2)) / count;
        for (const i of entry.users) overlap[i] += contribution;
      }
      const support: number[] = [];
      for (let i = 0; i < length.length; i++) {
        if (overlap[i]) support.push(overlap[i] * (1 + 3 * match[i]) / (1 + length[i] / 22) ** 0.35);
      }
      const [first = 0, second = 0, third = 0] = support.sort((a, b) => b - a);
      return (first + 0.45 * (second + third / 2)) / Math.max(1, mass);
    });
    const top = Math.max(...scores);
    const index = scores.indexOf(top);
    if (!top || scores.lastIndexOf(top) !== index) return null;
    return "<final_answer>(" + "abcd"[index] + ")";
  }

  return { append, read, weights };
}

export function preferenceReader(history: Session[], cache = new WeakMap<Turn, Set<string>>()) {
  const index = preferenceIndex();
  for (const turn of historyTurns(history)) {
    const tokens = cache.get(turn) ?? terms(turn.content);
    cache.set(turn, tokens);
    index.append(turn, tokens);
  }
  return index.read;
}
