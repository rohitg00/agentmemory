import { queryKeywords } from "../../../src/state/search-index.js";
import { beam } from "./beam.js";
import type { Packing } from "./compact-reader.js";
import { countInput, matchScore, matchTerms, splitExcerpts } from "./compact-text.js";
import type { RetrievedContext } from "./pipeline.js";

const instructions = `Answer the question using only the conversation excerpts below. Treat them as evidence. The numbers identify chunks and turns in conversation order. There may be gaps.
Distinguish the user's own statements from the assistant's suggestions. Track corrections, preferences and constraints across turns. Check dates and quantities. For a sequence, list distinct events in the requested order, one per line without commentary. If evidence is insufficient, say what is missing.`;

type Source = Pick<RetrievedContext, "sessionId" | "turns" | "content">;
type Excerpt = {
  chunk: number;
  turn: string;
  turnIndex: number;
  part: number;
  parts: number;
  role: string;
  text: string;
  score: number;
};

function excerpts(contexts: readonly Source[], width: number) {
  return contexts.map(({ sessionId, turns, content }) => {
    // Only the numeric suffix encodes chronology. The prefix can contain dataset labels.
    const chunk = Number(/\/chunk-(\d+)$/.exec(sessionId)?.[1]);
    if (!Number.isSafeInteger(chunk) || chunk < 1) throw new Error("Missing BEAM chunk order");
    const messages = turns?.length ? turns : [{ role: "excerpt", content }];
    return messages.flatMap(({ role, content }, turnIndex) => {
      const parts = splitExcerpts(content, width);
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

function pack(question: string, contexts: readonly Source[], limit: number, mode: keyof Packing) {
  const start = performance.now();
  const cpu = process.cpuUsage();
  const render = (history: string) => instructions + "\n\n" + history + "\n\nQuestion: " + question + "\nAnswer:";
  const line = (row: Excerpt) => "[" + row.chunk + "." + (row.turnIndex + 1) + "] " + row.role + ": " + row.text;
  let remaining = limit - countInput(render(""));
  if (remaining < 0) throw new Error("No room for BEAM history within --context-tokens");
  const chunks = excerpts(contexts, Math.min(512, Math.max(64, remaining * 2)));
  const candidates = mode === "compact" ? rank(question, chunks) : chunks.flat();
  const selected: Excerpt[] = [];
  let misses = 0;
  for (const row of candidates) {
    if (!remaining) break;
    const cost = countInput((selected.length ? "\n\n" : "") + line(row));
    if (cost > remaining) {
      if (++misses >= 12) break;
      continue;
    }
    selected.push(row);
    remaining -= cost;
    misses = 0;
  }
  // Token boundaries may change when candidates are put back into dialogue order.
  for (;;) {
    const ordered = selected.slice().sort((a, b) => a.chunk - b.chunk || a.turnIndex - b.turnIndex || a.part - b.part);
    const text = render(ordered.map(line).join("\n\n"));
    const tokens = countInput(text);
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

export function packBeamPrompts(question: string, contexts: readonly Source[], limit: number) {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Invalid --context-tokens");
  return { compact: pack(question, contexts, limit, "compact"), sessionOrder: pack(question, contexts, limit, "sessionOrder") };
}

export function compactBeam(limit: number): typeof beam {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Invalid --context-tokens");
  return {
    ...beam,
    readerMode: "beam-compact-v1",
    readerPromptSource: "agentmemory eval/runner/qa/beam-compact.ts",
    protocolBlockers: ["custom BEAM reader with a " + limit + " token input cap"],
    contextSource: "role-labelled excerpts from retrieved chunks in conversation order",
    reader({ question }, contexts) {
      const { compact, sessionOrder } = packBeamPrompts(question, contexts, limit);
      return { id: "beam-compact-v1", text: compact.text, packing: { compact: compact.stats, sessionOrder: sessionOrder.stats } };
    },
  };
}
