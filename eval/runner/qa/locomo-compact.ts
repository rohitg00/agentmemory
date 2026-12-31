import { queryKeywords } from "../../../src/state/search-index.js";
import { similarity, speakerLine, type Vectors } from "./compact-vectors.js";
import type { Turn } from "../types.js";
import { dateSortKey, locomo, locomoHistory, type JudgedQaBenchmark } from "./benchmarks.js";
import { cachedInputCounter, matchScore, words } from "./compact-text.js";
import type { RetrievedContext } from "./pipeline.js";
import { datedReader } from "./locomo-calendar.js";
import { porterStem } from "./porter.js";

const base = locomo("v2");

interface Line {
  text: string;
  firstPerson: boolean;
  stems: Set<string>;
  cost: number;
}
interface Candidate {
  rank: number;
  index: number;
  role: string;
  line: Line;
  annotated?: string;
  score: number;
}

interface ReaderCache {
  groupKey: string;
  lines: WeakMap<Turn, Line>;
  tokens: ReturnType<typeof cachedInputCounter>;
}

function describe(turn: Turn, cache: ReaderCache) {
  const text = speakerLine(turn);
  const previous = cache.lines.get(turn);
  if (previous?.text === text) return previous;
  const line = {
    text, stems: new Set(words(text).map(porterStem)), cost: cache.tokens.count(text + "\n"),
    firstPerson: /\b(i|me|my|mine|myself|we|us|our|ours|ourselves)\b/i.test(turn.content),
  };
  cache.lines.set(turn, line);
  return line;
}

function prioritize(question: string, sessions: Candidate[][], vectors?: Vectors) {
  const names = new Set(sessions.flatMap(turns => turns.map(t => t.role)));
  const speakerWords = new Set([...names].flatMap(words));
  const query = words(question);
  const phrase = " " + query.join(" ") + " ";
  const terms = [...new Set(queryKeywords(query.join(" "), 1).filter(t => !speakerWords.has(t)).map(porterStem))];
  const named = [...names].filter(name => phrase.includes(" " + words(name).join(" ") + " "));
  const frequency = new Map<string, number>();
  const matches = sessions.map(turns => turns.map(turn => {
    const hits = terms.filter(term => turn.line.stems.has(term));
    for (const term of hits) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    return hits;
  }));
  const size = sessions.reduce((sum, turns) => sum + turns.length, 0);
  const score = vectors && similarity(vectors, question);
  sessions.forEach((turns, rank) => {
    const direct = matches[rank].map(hits => matchScore(hits, frequency, size));
    // Above the BGE background similarity, a 0.1 increase weighs about one rare term.
    const semantic = score && turns.map(({ line }) => 50 * Math.max(0, score(line.text) - 0.55));
    // A reply can give the answer without repeating the subject of the question.
    turns.forEach((turn, i) => {
      const adjacent = Math.max(direct[i - 1] ?? 0, direct[i + 1] ?? 0);
      const nearby = Math.max(direct[i - 2] ?? 0, direct[i + 2] ?? 0);
      const meaning = semantic ? semantic[i] + 0.25 * Math.max(semantic[i - 1] ?? 0, semantic[i + 1] ?? 0) : 0;
      const subject = named.length === 1 && turn.role === named[0];
      const overlap = (subject ? 2 : 1) * (direct[i] + 0.5 * adjacent + 0.25 * nearby + meaning);
      const prior = subject && turn.line.firstPerson ? 3 : 1;
      turn.score = prior * (1 + overlap) / (rank + 1) ** 0.75;
    });
  });
  return sessions.flat().sort((a, b) => b.score - a.score);
}

function expand(selected: Candidate[], candidates: Candidate[], calendar: ReturnType<typeof datedReader>,
  cache: ReaderCache, limit: number, relevance: boolean) {
  const headers = calendar.headers.map(header => cache.tokens.count(header + "\n\n"));
  let remaining = limit - cache.tokens.count(calendar.render(""));
  if (remaining < 0) throw new Error("No room for history within --context-tokens");
  const seen = new Set<number>();
  const admit = (turn: Candidate, required: boolean) => {
    const text = calendar.annotate(turn.rank, turn.line.text);
    const line = text === turn.line.text ? turn.line.cost : cache.tokens.count(text + "\n");
    const cost = line + (seen.has(turn.rank) ? 0 : headers[turn.rank]);
    if (!required && cost > remaining) return;
    seen.add(turn.rank);
    remaining -= cost;
    turn.annotated = text;
    if (!required) selected.push(turn);
  };
  for (const turn of selected) admit(turn, true);
  if (remaining < 5) return;
  const existing = new Set(selected);
  const rest = candidates.filter(t => !existing.has(t));
  // Spend the savings on a second pass with a shallower session-rank penalty.
  if (relevance) {
    for (const t of rest) t.score *= Math.sqrt(1 + t.rank);
    rest.sort((a, b) => b.score - a.score);
  }
  for (const turn of rest) {
    if (remaining < 5) break;
    admit(turn, false);
  }
}

function pack(question: string, contexts: RetrievedContext[], limit: number, relevance: boolean,
  render: (history: RetrievedContext[]) => string, cache: ReaderCache, vectors?: Vectors, calendar?: ReturnType<typeof datedReader>) {
  const start = performance.now();
  const cpu = process.cpuUsage();
  const sessions = contexts.map(({ turns }, rank) => {
    if (!turns?.length) throw new Error("Compact LoCoMo needs structured speaker turns");
    return turns.map((turn, index) => ({
      rank, index, role: turn.role, line: describe(turn, cache), score: 0,
    }));
  });
  const candidates = relevance ? prioritize(question, sessions, vectors) : sessions.flat();
  const dates = contexts.map(c => dateSortKey(c.timestamp));
  // The previous line already pays for the separator before a session header.
  const headers = contexts.map(c => cache.tokens.count(locomoHistory([{ ...c, content: "" }]).trimStart()));
  const empty = render([]);
  let remaining = limit - cache.tokens.count(empty);
  if (remaining < 0) throw new Error("No room for history within --context-tokens");
  const selected: Candidate[] = [];
  const seen = new Set<number>();
  for (const turn of candidates) {
    if (!remaining) break;
    const cost = turn.line.cost + (seen.has(turn.rank) ? 0 : headers[turn.rank]);
    if (cost > remaining) continue;
    selected.push(turn);
    seen.add(turn.rank);
    remaining -= cost;
  }

  if (calendar) expand(selected, candidates, calendar, cache, limit, relevance);

  // Token costs at joined lines can differ. Drop the weakest turn, never part of a caption.
  while (true) {
    const ordered = selected.slice().sort((a, b) => dates[a.rank].localeCompare(dates[b.rank]) || a.rank - b.rank || a.index - b.index);
    const grouped = new Map<number, string[]>();
    for (const { rank, line, annotated } of ordered) {
      if (!grouped.has(rank)) grouped.set(rank, []);
      grouped.get(rank)!.push(annotated ?? line.text);
    }
    const text = calendar
      ? calendar.render([...grouped].map(([rank, lines]) => calendar.headers[rank] + "\n" + lines.join("\n")).join("\n\n"))
      : render([...grouped].map(([rank, lines]) => ({ ...contexts[rank], content: lines.join("\n") })));
    const tokens = cache.tokens.recount(text);
    if (tokens <= limit) {
      const turns = ordered.map(t => contexts[t.rank].sessionId + ":" + t.index);
      const { user, system } = process.cpuUsage(cpu);
      return { text, stats: { tokens, turns, wholeTurns: turns, excerpts: turns.length,
        latencyMs: performance.now() - start, cpuMs: (user + system) / 1000 } };
    }
    selected.pop();
  }
}

export function compactLocomo(limit: number, vectors?: Vectors, dated = false): JudgedQaBenchmark {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Invalid --context-tokens");
  let cache: ReaderCache | undefined;
  if (dated && !vectors) throw new Error("Dated LoCoMo requires local embeddings");
  const readerMode = dated ? "locomo-compact-bge-dated-v1" : vectors ? "locomo-compact-bge-v1" : "locomo-compact-v1";
  return {
    ...base,
    readerMode,
    readerPromptSource: dated ? "agentmemory eval/runner/qa/locomo-calendar.ts" : "agentmemory eval/runner/qa/locomo-compact.ts with the LoCoMo v2 reader",
    protocolBlockers: ["custom compact LoCoMo reader with a " + limit + " token input cap"],
    contextSource: "dated whole speaker turns from retrieved sessions, including image captions",
    reader(item, contexts) {
      if (!cache || cache.groupKey !== item.groupKey) {
        cache = { groupKey: item.groupKey, lines: new WeakMap(), tokens: cachedInputCounter() };
      }
      const render = (history: RetrievedContext[]) => base.reader(item, history).text;
      const calendar = dated ? datedReader(item.question, contexts) : undefined;
      const compact = pack(item.question, contexts, limit, true, render, cache, vectors, calendar);
      const control = pack(item.question, contexts, limit, false, render, cache, undefined, calendar);
      return { id: readerMode, text: compact.text, packing: { compact: compact.stats, sessionOrder: control.stats } };
    },
  };
}
