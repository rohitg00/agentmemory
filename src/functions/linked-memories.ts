import type { SearchResult } from "../types.js";
import { queryKeywords } from "../state/search-index.js";

export const LINK_WINDOW = 20;

function phrase(value: string): string {
  return " " + value.toLowerCase().replace(/[^\p{L}\p{M}\p{N}_]+/gu, " ").trim() + " ";
}

export function memoryQuestion(query: string) {
  if (query.length > 1024 || !/[?？]$/.test(query)) return;
  const text = phrase(query);
  const terms = [...new Set(queryKeywords(text, 2))].slice(0, 32).map(term => " " + term + " ");
  if (terms.length >= 2) return { text, terms };
}

// Work only on records that passed the caller's project, layer and agent checks.
export function rankLinkedMemories(
  question: NonNullable<ReturnType<typeof memoryQuestion>>,
  results: SearchResult[],
): SearchResult[] {
  if (results.length < 3) return results;
  const rows = results.slice(0, LINK_WINDOW).map((result, rank) => {
    const { title, narrative } = result.observation;
    const name = title.length <= 160 ? phrase(title.split(" (", 1)[0]) : "";
    const body = phrase(narrative.slice(0, 4096));
    const named = name.length >= 6 && question.text.includes(name);
    return { result, rank, name, body, named, score: 0 };
  });

  const weights = question.terms.flatMap(term => {
    const hits = rows.map(row => row.name.includes(term) || row.body.includes(term));
    const frequency = hits.filter(Boolean).length;
    return frequency ? [{ hits, weight: 1 / frequency }] : [];
  });
  if (weights.length < 2) return results;
  const total = weights.reduce((sum, term) => sum + term.weight, 0);
  for (const a of rows) {
    if (a.name.length < 6) continue;
    for (let j = a.rank + 1; j < rows.length; j++) {
      const b = rows[j];
      if (b.name.length < 6 || a.name.includes(b.name) || b.name.includes(a.name)) continue;
      if (!(a.named && b.named) && !a.body.includes(b.name) && !b.body.includes(a.name)) continue;

      // Count shared terms once. A note with many backlinks only gets its best pair.
      let coverage = 0;
      for (const { hits, weight } of weights) {
        if (hits[a.rank] || hits[j]) coverage += weight;
      }
      if (!coverage) continue;
      const score = Number(a.named) + Number(b.named) + 2 * coverage / total - (a.rank + j) / (2 * LINK_WINDOW);
      a.score = Math.max(a.score, score);
      b.score = Math.max(b.score, score);
    }
  }

  // Keep the leading direct match and the original retrieval scores.
  const tail = rows.slice(1).sort((a, b) => b.score - a.score);
  return [results[0], ...tail.map(row => row.result), ...results.slice(LINK_WINDOW)];
}
