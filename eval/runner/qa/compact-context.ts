import { queryKeywords } from "../../../src/state/search-index.js";
import { sliceUtf16Safe } from "../../../src/utils/utf16.js";
import type { RetrievedContext } from "./pipeline.js";
import { porterStem } from "./porter.js";

interface Passage {
  sessionId: string;
  turnIndex: number;
  role: string;
  text: string;
  parts: number;
}

interface Candidate {
  passage: Passage;
  rank: number;
  offset: number;
  score: number;
  hits: Set<string>;
}

function excerpts(content: string) {
  const parts = [];
  let rest = content.trim();
  while (rest) {
    const head = sliceUtf16Safe(rest, 500);
    let end = head.length;
    if (head.length < rest.length) {
      const boundary = Math.max(head.lastIndexOf(". "), head.lastIndexOf("\n"), head.lastIndexOf("? "));
      end = boundary >= 250 ? boundary + 1 : Math.max(0, head.lastIndexOf(" ")) || end;
    }
    parts.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  return parts;
}

function matcher(question: string) {
  const terms = queryKeywords(question.replace(/[^\p{L}\p{M}\p{N}]+/gu, " "), 1)
    .filter(term => !/^(?:many|much|with|about|there|here|some|any)$/i.test(term)).map(porterStem);
  // Porter preserves the first letter, but can change the second (dying -> die).
  const initials = new Set(terms.map(term => term[0]));
  const unique = new Set(terms);
  const cache = new Map<string, string | null>();
  return (text: string) => {
    const hits = new Set<string>();
    for (const word of text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) {
      if (!initials.has(word[0])) continue;
      let hit = cache.get(word);
      if (hit === undefined) {
        const stem = porterStem(word);
        hit = unique.has(stem) ? stem : null;
        cache.set(word, hit);
      }
      if (hit !== null) hits.add(hit);
    }
    return hits;
  };
}

function rankPassages(question: string, contexts: readonly RetrievedContext[], inRankOrder: boolean) {
  // Follow-ups need the original exchange, including replies without literal query terms.
  const followUp = /\b(?:(?:did|have|had) you\b|you (?:recommended|suggested|gave|told|said|made)|your (?:recommendation|suggestion|answer)|(?:earlier|previous) (?:conversation|chat|reply|answer)|remind me|trying to recall)\b/i.test(question);
  const match = matcher(question);
  const frequency = new Map<string, number>();
  const sessions = contexts.map(({ sessionId, content, turns }, rank) => {
    const candidates: Candidate[] = [];
    const found = new Set<string>();
    const messages = turns?.length ? turns : [{ role: "excerpt", content }];
    messages.forEach((turn, turnIndex) => {
      const parts = excerpts(turn.content);
      for (const text of parts) {
        const hits = inRankOrder || followUp ? new Set<string>() : match(text);
        for (const term of hits) found.add(term);
        const passage = { sessionId, turnIndex, role: turn.role, text, parts: parts.length };
        candidates.push({ passage, rank, offset: candidates.length, hits, score: 0 });
      }
    });
    for (const term of found) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    return candidates;
  });

  if (inRankOrder || followUp) return sessions.flat();
  return sessions.flatMap((candidates, rank) => {
    const scores = candidates.map(({ hits }) => {
      let score = 0;
      for (const term of hits) score += 1 + Math.log((1 + sessions.length) / (1 + frequency.get(term)!));
      return score;
    });
    // The user can supply the subject and the reply the answer, or vice versa.
    for (const candidate of candidates) {
      const { offset, passage } = candidate;
      const neighbor = Math.max(scores[offset - 1] ?? 0, scores[offset + 1] ?? 0);
      // A complete opening message can supply the subject of a later reply in one slot.
      const wholeOpener = offset === 0 && passage.parts === 1;
      const role = passage.role === "user" ? (wholeOpener ? 3.6 : 3) : 1;
      const relevance = scores[offset] + 0.45 * neighbor;
      const prior = (offset === 0 ? 2 : 1) / (rank + 1);
      candidate.score = role * (relevance + prior) / (1 + rank / 30);
    }
    // Diminishing returns favor independent sessions without a hard one-per-session cap.
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0]?.hits;
    candidates.forEach((candidate, i) => {
      const repeated = i > 0 && candidate.hits.size === best.size && [...best].every(term => candidate.hits.has(term));
      candidate.score /= i + (repeated ? 2 : 1);
    });
    return candidates;
  }).sort((a, b) => b.score - a.score);
}

export function compactContext(
  question: string,
  contexts: readonly RetrievedContext[],
  count: (text: string) => number,
  budget = 4400,
  maxPassages = 30,
  order: "relevance" | "session" = "relevance",
  renderPrompt: (history: string) => string = history => history,
) {
  if (!Number.isSafeInteger(budget) || budget < 0 || !Number.isSafeInteger(maxPassages) || maxPassages < 0) {
    throw new Error("Invalid compact context limits");
  }
  function measured(text: string) {
    const tokens = count(text);
    if (!Number.isSafeInteger(tokens) || tokens < 1) throw new Error("Invalid token count");
    return tokens;
  }

  const emptyText = renderPrompt("");
  const empty = { text: emptyText, tokens: emptyText ? measured(emptyText) : 0, passages: [] };
  let remaining = budget - empty.tokens;
  if (remaining < 0) throw new Error("No room for history within --context-tokens");
  if (!remaining || !maxPassages) return empty;

  // Dataset IDs may contain labels. Only expose the local ordinal to the reader.
  const labels = contexts.map(({ timestamp, additionalTimestamps }, rank) => {
    const dates = [timestamp, ...(additionalTimestamps ?? [])].filter(Boolean);
    return "[S" + (rank + 1) + (dates.length ? " " + dates.join(", ") : "") + "]";
  });
  const render = ({ passage, rank }: Candidate) => labels[rank] + " " + passage.role + ": " + passage.text;
  const selected: Candidate[] = [];
  let misses = 0;
  // Bound tokenizer work even when a few tokens remain and most passages cannot fit.
  for (const candidate of rankPassages(question, contexts, order === "session").slice(0, maxPassages * 3)) {
    if (!remaining || selected.length >= maxPassages) break;
    const cost = measured((selected.length ? "\n\n" : "") + render(candidate));
    if (cost > remaining) {
      if (selected.length && ++misses >= 8) break;
      continue;
    }
    misses = 0;
    remaining -= cost;
    selected.push(candidate);
  }

  // Token costs across joined passages can differ from their sum. Recount the actual
  // chronological serialization and discard the weakest passage first if needed.
  while (selected.length) {
    const ordered = selected.slice().sort((a, b) => {
      const earlier = contexts[a.rank].timestamp ?? "";
      const later = contexts[b.rank].timestamp ?? "";
      return earlier < later ? -1 : earlier > later ? 1 : a.rank - b.rank || a.offset - b.offset;
    });
    const text = renderPrompt(ordered.map(render).join("\n\n"));
    const tokens = measured(text);
    if (tokens <= budget) return { text, tokens, passages: ordered.map(item => item.passage) };
    selected.pop();
  }
  return empty;
}
