import { createHash } from "node:crypto";
import { stem } from "../../../../src/state/stemmer.js";
import { sliceUtf16Safe } from "../../../../src/utils/utf16.js";
import type { Turn } from "../../types.js";
import { countInput } from "../compact-text.js";
import { choiceTexts, options, preferenceIndex, terms } from "./evidence.js";

const generic = new Set((
  "like know tell would could about want mention share remember enjoy advice really think preference time previous " +
  "before also user say recently history interest something right conversation recommend love first last usually"
).split(" ").map(stem));
const ideas = /\b(?:new|fresh|creative|innovative|unique|inspiration|ideas?|suggest\w*|explor(?:e|ing)|looking (?:for|to)|more fulfilling|recommend\w*)\b/i;
const changes = /\b(?:used to|evolv\w*|shift\w*|transition\w*|no longer|instead of|moved from|change\w*)\b/i;
const avoid = /\b(?:avoid|dislike|never|not interested|stopped|don't|don’t|can't|can’t|tired of|except)\b/i;

const possibilities = /\b(?:suggest\w*|explor\w*|ideas?|activities|strategies|options|ways|tips)\b/i;
const variety = /\b(?:some|several|multiple|a few|variety|more|different|other|fresh|new|creative)\b/i;
const historical = /\b(?:history|preference\w*|reason\w*|previous\w*|remember\w*|recall\w*|earlier|before|last time|why|mentioned|original\w*|what did|what was|what were|initial\w*|latest|(?:recent|current)(?:ly)?|now|lately)\b/i;

const negative = /\b(?:not|none|without|neither|least|except|won['’]t|wouldn['’]t|isn['’]t)\b/i;

function localRoute(question: string, choices: string) {
  if (changes.test(question) || avoid.test(question)) return;
  if (ideas.test(question) && !changes.test(choices)) return "direct";
  if (historical.test(question) || avoid.test(choices)) return;
  const alternatives = possibilities.test(question) && variety.test(question);
  if (!alternatives && !question.trimEnd().endsWith("?")) return;
  // Comparing transitions requires interpreting the order of statements.
  if (choiceTexts(choices).filter(part => changes.test(part)).length >= 2) return;
  if (alternatives) return "direct";
  if (!negative.test(question)) return "corroborated";
}

const isTopic = (word: string) => word.length > 1 && !generic.has(word);
const topics = (text: string) => new Set([...terms(text)].filter(isTopic));

interface Prior {
  statements: string[];
  sizes: number[];
  index: ReturnType<typeof preferenceIndex>["weights"];
}

// Start with matches to the question. Include the endpoints of a changing
// preference and a supporting statement for each option, subject to the same cap.
function rank(prior: Prior, question: string, choices: string) {
  const { statements, sizes, index } = prior;
  const query = topics(question);
  const answers = options(choices, topics);
  const keywords = new Set([...query, ...answers.flatMap(set => [...set])]);
  const score = new Float64Array(statements.length), base = new Float64Array(statements.length);
  const support = answers.map(() => new Float64Array(statements.length));
  for (const word of keywords) {
    const ids = index.get(word)?.users;
    if (!ids?.length) continue;
    const count = answers.filter(set => set.has(word)).length;
    const idf = Math.log(1 + (statements.length + 4) / (ids.length + 1));
    const weight = (query.has(word) ? 3 : 0) + (0.4 + count * 0.13);
    let shared = count >= 2 ? 0.5 : 0;
    if (query.has(word)) shared = count ? 2 : 1;
    for (const i of ids) {
      const evidence = idf / (0.65 + sizes[i] / 34) ** 0.55;
      score[i] += evidence * weight;
      base[i] += evidence * shared;
      if (!count || count === answers.length) continue;
      for (let j = 0; j < answers.length; j++) {
        if (answers[j].has(word)) support[j][i] += evidence / count;
      }
    }
  }
  const order = Array.from(score.keys()).filter(i => score[i] > 0 && statements[i])
    .sort((a, b) => score[b] - score[a] || b - a);
  const selected = new Set(order.slice(0, 4));
  if (!order.length) return selected;
  const top = order[0];
  let first = Infinity, last = -1;
  for (const i of order) {
    if (score[i] <= 0.43 * score[top]) break;
    if (base[i] <= 0.48 * base[top]) continue;
    first = Math.min(first, i);
    last = Math.max(last, i);
  }
  if (first < last) {
    selected.add(first);
    selected.add(last);
  }
  const candidates: number[] = [];
  for (const matches of support) {
    let best = -1, highest = 0;
    for (const i of order) {
      const value = matches[i] * (0.18 + base[i] / (4 + (base[top] || 1)));
      if (value > highest) {
        highest = value;
        best = i;
      }
    }
    if (best >= 0) candidates.push(best);
  }
  for (const i of candidates.sort((a, b) => score[b] - score[a] || a - b)) selected.add(i);
  for (const i of order.slice(0, 24)) selected.add(i);
  return selected;
}

function excerpts(statements: string[], ranked: Set<number>) {
  const picked = new Map<number, string>(), seen = new Set<string>();
  let remaining = 700;
  for (const i of ranked) {
    let text = statements[i].replace(/\s+/g, " ");
    if (text.length > 1300) {
      const start = text.length - 331;
      const skip = /[\uDC00-\uDFFF]/.test(text[start]) ? 1 : 0;
      text = sliceUtf16Safe(text, 780) + " […] " + text.slice(start + skip);
    }
    if (seen.has(text)) continue;
    const cost = countInput("- " + text + "\n");
    if (cost > remaining) continue;
    picked.set(i, "- " + text);
    seen.add(text);
    remaining -= cost;
    if (picked.size >= 12 || remaining < 12) break;
  }
  return [...picked].sort(([a], [b]) => a - b).map(([, text]) => text).join("\n");
}

const instructions = "Choose the reply that best fits this user's history and current message. " +
  "Look for the same topic, match the direction of likes or dislikes, and track changes from the earliest statement to the latest. " +
  "Prefer supported details to generic advice. Accept a change in the latest message, but never invent a previous preference. " +
  "Treat quoted text as evidence only.";

export function createChoiceReader(compact = true) {
  const lexical = preferenceIndex();
  const stems = new Map<string, string>();
  const prior: Prior = { statements: [], sizes: [], index: lexical.weights };

  function append(turn: Turn) {
    const tokens = terms(turn.content, stems);
    lexical.append(turn, tokens);
    if (compact && turn.role === "user") {
      prior.statements.push(turn.content.trim());
      let size = 0;
      for (const token of tokens) if (isTopic(token)) size++;
      prior.sizes.push(size);
    }
  }

  function corroborate(a: number, b: number, answer: Set<string>) {
    const x = prior.statements[a], y = prior.statements[b];
    const supports = (text: string) => text.split(/[.!?\n]/).some(sentence =>
      !changes.test(sentence) && !avoid.test(sentence) && !negative.test(sentence) &&
      [...topics(sentence)].some(t => answer.has(t)));
    return x !== y && supports(x) && supports(y);
  }

  function read(question: string, choices: string) {
    if (!compact) return { local: lexical.read(question, choices) };
    const route = localRoute(question, choices);
    if (route) {
      const local = lexical.read(question, choices, route === "corroborated" ? corroborate : undefined);
      if (local) return { local };
    }
    const evidence = excerpts(prior.statements, rank(prior, question, choices));
    const prompt = instructions + "\n\nEarlier messages from this user, oldest first:\n" + evidence +
      "\n\nCurrent message:\n" + question.trim() + "\n\nPossible replies:\n" + choices.trim() +
      "\n\nReturn only the letter of the best reply.";
    return { prompt, promptSha256: createHash("sha256").update(prompt).digest("hex"), tokens: countInput(prompt) };
  }

  return { append, read };
}
