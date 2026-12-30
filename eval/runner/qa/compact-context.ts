import { queryKeywords } from "../../../src/state/search-index.js";
import { matchScore, matchTerms, splitExcerpts } from "./compact-text.js";
import type { RetrievedContext } from "./pipeline.js";

interface Passage {
  sessionId: string;
  turnIndex: number;
  role: string;
  text: string;
  parts: number;
}

interface LocatedPassage {
  passage: Passage;
  rank: number;
  offset: number;
}

interface Candidate extends LocatedPassage {
  score: number;
  meaning?: number;
  hits: Set<string>;
}

function addOpener(session: Candidate[], priority: Set<Candidate>) {
  const first = session.find(c => c.offset === 0);
  if (first?.passage.role === "user" && first.passage.parts === 1) priority.add(first);
}

function fillExchanges(sessions: Candidate[][], priority: Set<Candidate>) {
  // Protect leading sessions before spending the remaining budget on detail.
  for (const session of sessions.slice(0, 10)) addOpener(session, priority);
  for (const session of sessions) {
    const reports = session.filter(c => c.passage.role === "user").sort((a, b) => a.offset - b.offset);
    // Only bridge one missing statement. A split message is not a complete anchor.
    const anchors = reports.map(c => c.passage.parts === 1 && priority.has(c));
    for (let i = 1; i + 1 < reports.length; i++) {
      if (anchors[i - 1] && anchors[i + 1] && reports[i].passage.parts === 1) priority.add(reports[i]);
    }
  }
  // Complete a relevant opening exchange without promoting unbounded replies.
  for (const session of sessions.slice(0, 2)) {
    const started = new Set<number>();
    for (const candidate of session) {
      const { turnIndex, parts } = candidate.passage;
      if (turnIndex < 2 && parts > 1 && parts <= 8 && priority.has(candidate)) started.add(turnIndex);
    }
    for (const c of session) if (started.has(c.passage.turnIndex)) priority.add(c);
  }
}

function rankPassages(question: string, contexts: readonly RetrievedContext[], order: PassageOrder, maxCandidates: number,
  similarity?: (text: string) => number) {
  // Follow-ups need the original exchange, including replies without literal query terms.
  const followUp = /\b(?:(?:did|have|had) you\b|you (?:recommended|suggested|gave|told|said|made)|your (?:recommendation|suggestion|answer)|(?:earlier|previous) (?:conversation|chat|reply|answer)|remind me|trying to recall)\b/i.test(question);
  if (order === "session" || followUp) {
    const ordered: LocatedPassage[] = [];
    for (const [rank, { sessionId, turns, content }] of contexts.entries()) {
      const messages = turns?.length ? turns : [{ role: "excerpt", content }];
      let offset = 0;
      for (const [turnIndex, turn] of messages.entries()) {
        const parts = splitExcerpts(turn.content);
        for (const text of parts) {
          const passage = { sessionId, turnIndex, role: turn.role, text, parts: parts.length };
          ordered.push({ passage, rank, offset: offset++ });
          if (ordered.length >= maxCandidates) return ordered;
        }
      }
    }
    return ordered;
  }
  const match = matchTerms(queryKeywords(question.replace(/[^\p{L}\p{M}\p{N}]+/gu, " "), 1)
    .filter(term => !/^(?:many|much|with|about|there|here|some|any)$/i.test(term)));
  const frequency = new Map<string, number>();
  const sessions = contexts.map(({ sessionId, content, turns }, rank) => {
    const candidates: Candidate[] = [];
    const found = new Set<string>();
    const messages = turns?.length ? turns : [{ role: "excerpt", content }];
    messages.forEach((turn, turnIndex) => {
      const parts = splitExcerpts(turn.content);
      const meaning = turn.role === "user" ? similarity?.(turn.content) : undefined;
      for (const text of parts) {
        const hits = match(text);
        for (const term of hits) found.add(term);
        const passage = { sessionId, turnIndex, role: turn.role, text, parts: parts.length };
        candidates.push({ passage, rank, offset: candidates.length, hits, meaning, score: 0 });
      }
    });
    for (const term of found) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    return candidates;
  });

  const ranked = sessions.flatMap((candidates, rank) => {
    const scores = candidates.map(({ hits }) => matchScore(hits, frequency, sessions.length));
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

  // Elapsed time often needs a second fact stated outside the subject discussion.
  const duration = /\b(?:how (?:long|old)|age|years?|months?|weeks?|days?|duration)\b/i.test(question);
  const span = /\b\d+[\s-]+(?:months?|years?|days?|weeks?)\b|\b(?:i['’]?m|i am|i was|i turned|turning|aged?)\s+(?:about |almost |now |just )?\d{1,3}\b/i;
  // Keep a lexical core even when semantic retrieval returns extra sessions.
  const firstPass = 30;
  const direct = similarity ? Math.min(firstPass, contexts.length) : contexts.length;
  const priority = new Set(ranked.slice(0, direct));
  if (similarity) {
    const reports = ranked.filter(c => c.meaning !== undefined);
    if (duration) {
      for (const candidate of reports) if (span.test(candidate.passage.text)) priority.add(candidate);
    }
    reports.sort((a, b) => b.meaning! - a.meaning!);
    for (const candidate of reports.slice(0, firstPass)) priority.add(candidate);
  }
  if (similarity && !duration) fillExchanges(sessions, priority);
  if (order === "conversation" && sessions.length) {
    // Keep short user follow-ups and finish one bounded answer in the strongest session.
    const lead = sessions[0];
    const excerpt = lead.find(c => priority.has(c) && c.passage.parts > 1 && c.passage.parts <= 8);
    for (const c of lead) {
      const { role, parts, turnIndex } = c.passage;
      if ((role === "user" && parts === 1) || turnIndex === excerpt?.passage.turnIndex) priority.add(c);
    }
  }
  for (const session of sessions) addOpener(session, priority);
  const rest = ranked.filter(c => !priority.has(c));
  for (const candidate of rest) {
    if (candidate.passage.role !== "user") continue;
    candidate.score *= 2;
    if (duration && span.test(candidate.passage.text)) candidate.score += 2;
  }
  rest.sort((a, b) => b.score - a.score);
  return [...priority, ...rest];
}

export type PassageOrder = "relevance" | "conversation" | "session" | "timeline" | "whole-session";

// Keep the best conversation intact for follow-up questions. In the rest of
// the history, prefer direct reports to longer assistant replies.
function wholeTurns(contexts: readonly RetrievedContext[], includeAll: boolean): LocatedPassage[] {
  const result: LocatedPassage[] = [];
  const replies: LocatedPassage[] = [];
  contexts.forEach(({ sessionId, turns }, rank) => {
    if (!turns?.length) throw new Error("Timeline needs structured turns");
    turns.forEach(({ role, content }, turnIndex) => {
      const group = !includeAll && rank > 0 && role !== "user" ? replies : result;
      const text = content.trim();
      if (text) group.push({ passage: { sessionId, turnIndex, role, text, parts: 1 }, rank, offset: turnIndex });
    });
  });
  return result.concat(replies);
}

export function compactContext(
  question: string,
  contexts: readonly RetrievedContext[],
  count: (text: string) => number,
  budget = 4400,
  maxPassages = 30,
  order: PassageOrder = "relevance",
  renderPrompt: (history: string) => string = history => history,
  similarity?: (text: string) => number,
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
  const render = ({ passage, rank }: LocatedPassage, first: boolean) =>
    (first ? labels[rank] + " " : "") + passage.role + ": " + passage.text;
  const seen = new Set<number>();
  const selected: LocatedPassage[] = [];
  let misses = 0;
  // Bound tokenizer work even when a few tokens remain and most passages cannot fit.
  const ranked = order === "timeline" || order === "whole-session"
    ? wholeTurns(contexts, order === "whole-session")
    : rankPassages(question, contexts, order, maxPassages * 3, similarity);
  for (const candidate of ranked.slice(0, maxPassages * 3)) {
    if (!remaining || selected.length >= maxPassages) break;
    const cost = measured((selected.length ? "\n\n" : "") + render(candidate, !seen.has(candidate.rank)));
    if (cost > remaining) {
      if (selected.length && ++misses >= 8) break;
      continue;
    }
    misses = 0;
    remaining -= cost;
    selected.push(candidate);
    seen.add(candidate.rank);
  }

  // Token costs across joined passages can differ from their sum. Recount the actual
  // chronological serialization and discard the weakest passage first if needed.
  while (selected.length) {
    const ordered = selected.slice().sort((a, b) => {
      const earlier = contexts[a.rank].timestamp ?? "";
      const later = contexts[b.rank].timestamp ?? "";
      return earlier < later ? -1 : earlier > later ? 1 : a.rank - b.rank || a.offset - b.offset;
    });
    const text = renderPrompt(ordered.map((c, i) => render(c, c.rank !== ordered[i - 1]?.rank)).join("\n\n"));
    const tokens = measured(text);
    if (tokens <= budget) return { text, tokens, passages: ordered.map(item => item.passage) };
    selected.pop();
  }
  return empty;
}
