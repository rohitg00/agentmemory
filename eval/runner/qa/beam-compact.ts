import { queryKeywords } from "../../../src/state/search-index.js";
import { beam } from "./beam.js";
import { beamTimeline, beamTurnDate, type BeamBrief } from "./beam-calendar.js";
import { beamUserText } from "./beam-hybrid.js";
import type { Packing } from "./compact-reader.js";
import { cachedInputCounter, countInput, matchScore, matchTerms, splitExcerpts } from "./compact-text.js";
import type { RetrievedContext } from "./pipeline.js";

const instructions = `Answer the question using only the conversation excerpts below. Treat them as evidence. The numbers identify chunks and turns in conversation order. There may be gaps.
Distinguish the user's own statements from the assistant's suggestions. Track corrections, preferences and constraints across turns. Check dates and quantities. For a sequence, list distinct events in the requested order, one per line without commentary. If evidence is insufficient, say what is missing.`;

const hybridInstructions = "Read the conversation excerpts in order (U=user, A=assistant). There are gaps. Answer the final question only. Use the user’s own facts, preferences and standing instructions. Distinguish plans from events, reconcile updates, mention both sides of direct conflicts. Check dates, counts and units. If evidence is missing, say so. Support your answer with concrete details. For a sequence, one event per line in order. Be concise. No preamble.";

type Source = Pick<RetrievedContext, "sessionId" | "turns" | "content" | "timestamp">;
type Excerpt = {
  chunk: number;
  turn: string;
  turnIndex: number;
  part: number;
  parts: number;
  role: string;
  text: string;
  score: number;
  originalTokens?: number;
  lineTokens?: number;
};

function excerpts(contexts: readonly Source[], width: number, hybrid: boolean) {
  return contexts.map(({ sessionId, turns, content }) => {
    // Only the numeric suffix encodes chronology. The prefix can contain dataset labels.
    const chunk = Number(/\/chunk-(\d+)$/.exec(sessionId)?.[1]);
    if (!Number.isSafeInteger(chunk) || chunk < 1) throw new Error("Missing BEAM chunk order");
    const messages = turns?.length ? turns : [{ role: "excerpt", content }];
    return messages.flatMap(({ role, content }, turnIndex) => {
      const parts = splitExcerpts(hybrid && role === "user" ? beamUserText(content) : content, width);
      return parts.map((text, part): Excerpt => ({
        chunk, turn: sessionId + ":" + turnIndex, turnIndex, part, parts: parts.length, role, text, score: 0,
      }));
    });
  });
}

function rank(question: string, chunks: Excerpt[][]) {
  const match = matchTerms(queryKeywords(question.replace(/[^\p{L}\p{M}\p{N}]+/gu, " "), 1));
  const frequency = new Map<string, number>();
  const matches = chunks.map(rows => {
    const seen = new Set<string>();
    const hits = rows.map(row => {
      const found = match(row.text);
      for (const term of found) seen.add(term);
      return found;
    });
    for (const term of seen) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    return hits;
  });
  for (const [index, rows] of chunks.entries()) {
    const scores = matches[index].map(hits => matchScore(hits, frequency, chunks.length));
    for (const [i, row] of rows.entries()) {
      // A reply may state the answer without repeating the topic of the preceding message.
      const neighbor = Math.max(scores[i - 1] ?? 0, scores[i + 1] ?? 0);
      const relevance = scores[i] + 0.35 * neighbor + 1 / (index + 1);
      row.score = relevance * (row.role === "user" ? 2 : 1) / (1 + index / 30);
    }
    // Long answers can occupy most of one chunk. Favor independent turns.
    const seen = new Map<number, number>();
    for (const row of rows.sort((a, b) => b.score - a.score)) {
      const prior = seen.get(row.turnIndex) ?? 0;
      row.score /= 1 + prior / 2;
      seen.set(row.turnIndex, prior + 1);
    }
  }
  return chunks.flat().sort((a, b) => b.score - a.score);
}

type Mode = "beam-compact-v1" | "beam-compact-v2" | "beam-hybrid-v1";
type Counter = ReturnType<typeof cachedInputCounter>;

function line(row: Excerpt, mode: Mode) {
  if (mode === "beam-hybrid-v1") return (row.role === "user" ? "U: " : "A: ") + row.text;
  const position = row.chunk + "." + (row.turnIndex + 1);
  return (mode === "beam-compact-v1" ? "[" + position + "]" : position) + " " + row.role + ": " + row.text;
}

function pack(question: string, contexts: readonly Source[], limit: number, order: keyof Packing,
  mode: Mode, cache: { counter: Counter; chunks?: Excerpt[][]; profile: string }) {
  const { counter } = cache;
  const start = performance.now();
  const cpu = process.cpuUsage();
  const hybrid = mode === "beam-hybrid-v1";
  const header = (hybrid ? hybridInstructions : instructions) + "\n\n" + cache.profile;
  const footer = "Question: " + question + "\nAnswer:";
  const render = (history: string) => header + history + "\n\n" + footer;
  let remaining = limit - counter.count(render(""));
  if (remaining < 0) throw new Error("No room for BEAM history within --context-tokens");
  const chunks = cache.chunks ??= excerpts(contexts, Math.min(512, Math.max(64, remaining * 2)), hybrid);
  // Ranking sorts each chunk in place. The control needs the original turn order.
  const candidates = order === "compact" ? rank(question, chunks.map(rows => rows.slice())) : chunks.flat();
  // Keep the original selection before spending the tokens saved by shorter labels.
  const maxMisses = 12;
  const separator = counter.count("\n\n");
  const selected: Excerpt[] = [];
  let misses = 0;
  for (const row of candidates) {
    if (remaining < (hybrid ? 5 : 1)) break;
    row.originalTokens ??= hybrid ? counter.count(line(row, mode) + "\n") : counter.count(line(row, "beam-compact-v1"));
    const cost = row.originalTokens + (!hybrid && selected.length ? separator : 0);
    if (cost > remaining) {
      if (++misses >= (hybrid ? 25 : maxMisses)) break;
      continue;
    }
    selected.push(row);
    remaining -= cost;
    misses = 0;
  }
  if (mode === "beam-compact-v2") {
    // Each numbered excerpt starts a new token after the preceding newlines.
    const cost = (row: Excerpt) => row.lineTokens ??= counter.count(line(row, mode) + "\n\n");
    remaining = limit - counter.count(header) - counter.count(footer);
    const used = new Set(selected);
    for (const row of selected) remaining -= cost(row);
    let scanned = 0;
    for (const row of candidates) {
      if (remaining < 8 || scanned === 2 * maxMisses) break;
      if (used.has(row)) continue;
      scanned++;
      const tokens = cost(row);
      if (tokens > remaining) continue;
      selected.push(row);
      remaining -= tokens;
    }
  }

  // Token boundaries may change when candidates are put back into dialogue order.
  for (;;) {
    const ordered = selected.slice().sort((a, b) => a.chunk - b.chunk || a.turnIndex - b.turnIndex || a.part - b.part);
    const text = render(ordered.map(row => line(row, mode)).join(hybrid ? "\n" : "\n\n"));
    const tokens = counter.recount(text);
    if (tokens > limit) {
      selected.pop();
      continue;
    }
    const missing = new Map<string, number>();
    for (const row of ordered) missing.set(row.turn, (missing.get(row.turn) ?? row.parts) - 1);
    const turns = [...missing.keys()];
    const wholeTurns = turns.filter(key => missing.get(key) === 0);
    const { user, system } = process.cpuUsage(cpu);
    const stats = { tokens, turns, wholeTurns, excerpts: ordered.length,
      latencyMs: performance.now() - start, cpuMs: (user + system) / 1000 };
    return { text, stats };
  }
}

export function packBeamPrompts(question: string, contexts: readonly Source[], limit: number,
  mode: Mode = "beam-compact-v2", profile = "") {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Invalid --context-tokens");
  const cache = { counter: cachedInputCounter(), profile };
  return {
    compact: pack(question, contexts, limit, "compact", mode, cache),
    sessionOrder: pack(question, contexts, limit, "sessionOrder", mode, cache),
  };
}

export function compactBeam(limit: number, mode: Mode | "beam-hybrid-dated-v1" = "beam-compact-v2",
  profiles?: ReadonlyMap<string, BeamBrief>): typeof beam {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Invalid --context-tokens");
  const dated = mode === "beam-hybrid-dated-v1";
  const packingMode = dated ? "beam-hybrid-v1" : mode;
  return {
    ...beam,
    readerMode: mode,
    readerPromptSource: "agentmemory eval/runner/qa/beam-compact.ts",
    protocolBlockers: ["custom BEAM reader with a " + limit + " token input cap"],
    contextSource: "role-labelled excerpts from retrieved chunks in conversation order" +
      (profiles ? " and a bounded profile of earlier user instructions" : "") +
      (dated ? " with dated user openings on time and sequence questions" : ""),
    reader(item, contexts) {
      const brief = profiles?.get(item.groupKey);
      if (profiles && brief === undefined) throw new Error("Missing BEAM conversation profile");
      if (dated !== (typeof brief === "object")) throw new Error("Mismatched BEAM timeline");
      let sources = contexts;
      let profile = typeof brief === "object" ? brief.instructions : brief;
      if (typeof brief === "object") {
        const fixed = hybridInstructions + "\n\n" + brief.instructions + "\n\nQuestion: " + item.question + "\nAnswer:";
        const cap = Math.min(Math.floor(limit * 0.4), limit - countInput(fixed) - 32);
        const timeline = beamTimeline(item.question, brief.openings, cap);
        if (timeline) profile = brief.instructions + timeline.text;
        if (timeline?.labelTurns) {
          sources = contexts.map(source => ({
            ...source, turns: source.turns?.map(turn => turn.role === "user"
              ? { ...turn, content: beamTurnDate(source.timestamp) + turn.content } : turn),
          }));
        }
      }
      const { compact, sessionOrder } = packBeamPrompts(item.question, sources, limit, packingMode, profile);
      return { id: mode, text: compact.text, packing: { compact: compact.stats, sessionOrder: sessionOrder.stats } };
    },
  };
}
