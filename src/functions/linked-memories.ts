import type { SearchResult } from "../types.js";
import { foldArabicVowels, normalizeKeywordText, queryKeywords } from "../state/search-index.js";

export const LINK_WINDOW = 20;

export function memoryPhrase(value: string): string {
  return " " + foldArabicVowels(normalizeKeywordText(value)).toLowerCase().replaceAll("&amp;", "&").replace(/[^\p{L}\p{M}\p{N}_]+/gu, " ").trim() + " ";
}

export function memoryQuestion(query: string) {
  if (query.length > 1024 || !/[?？]$/.test(query)) return;
  const text = memoryPhrase(query);
  const terms = [...new Set(queryKeywords(text, 2))].slice(0, 32).map(term => " " + term + " ");
  if (terms.length >= 2) return { text, terms };
}

export function coverageWeights(terms: string[], rows: { name: string; body: string }[]) {
  return terms.flatMap(word => {
    const hits = rows.map(row => row.name.includes(word) || row.body.includes(word));
    const frequency = hits.filter(Boolean).length;
    return frequency ? [{ hits, word, weight: 1 / frequency }] : [];
  });
}

// Work only on records that passed the caller's project, layer and agent checks.
export function rankLinkedMemories(
  question: NonNullable<ReturnType<typeof memoryQuestion>>,
  results: SearchResult[],
): SearchResult[] {
  if (results.length < 3) return results;
  const rows = results.slice(0, LINK_WINDOW).map((result, rank) => {
    const { title, narrative } = result.observation;
    const subject = title.length <= 160 ? title.split(" (", 1)[0] : "";
    const name = memoryPhrase(subject);
    const body = memoryPhrase(narrative.slice(0, 4096));
    const named = name.length >= 6 && question.text.includes(name);
    const aliases = subject.split(/[^\p{L}\p{M}\p{N}_]+/u)
      .filter(term => /^\p{Lu}[\p{L}\p{M}]{5,}$/u.test(term)).map(memoryPhrase)
      .filter(term => term !== name && !question.text.includes(term));
    return { result, rank, name, body, named, aliases, score: 0 };
  });

  // A shortened project name or surname needs to identify exactly one title.
  for (const row of rows) {
    row.aliases = row.aliases.filter(term => !rows.some(other => other !== row && other.name.includes(term)));
  }

  const weights = coverageWeights(question.terms, rows);
  if (weights.length < 2) return results;
  const total = weights.reduce((sum, term) => sum + term.weight, 0);
  for (const a of rows) {
    if (a.name.length < 6) continue;
    for (let j = a.rank + 1; j < rows.length; j++) {
      const b = rows[j];
      if (b.name.length < 6 || a.name.includes(b.name) || b.name.includes(a.name)) continue;
      const forward = a.body.includes(b.name);
      const reverse = b.body.includes(a.name);
      const comparison = a.named && b.named;
      const exact = forward || reverse;
      if (!comparison && !exact &&
          !a.aliases.some(term => b.body.includes(term)) && !b.aliases.some(term => a.body.includes(term))) continue;
      // A link to an unnamed source is more informative than repeating a title in the question.
      const connects = (forward && !b.named) || (reverse && !a.named);

      // Count shared terms once. A note with many backlinks only gets its best pair.
      let coverage = 0;
      let addsTerm = false;
      for (const { hits, weight } of weights) {
        if (hits[a.rank] || hits[j]) coverage += weight;
        if (a.named ? hits[j] && !hits[a.rank] : hits[a.rank] && !hits[j]) addsTerm = true;
      }
      if (!coverage) continue;
      // A backlink that just repeats the named subject already earned its title match.
      const bonus = exact && (connects || comparison || addsTerm);
      const score = Number(a.named) + Number(b.named) + 2 * coverage / total - (a.rank + j) / (2 * LINK_WINDOW)
        + Number(connects || comparison) + 0.5 * Number(bonus);
      a.score = Math.max(a.score, score);
      b.score = Math.max(b.score, score);
    }
  }

  // Keep the leading direct match and the original retrieval scores.
  const tail = rows.slice(1).sort((a, b) => b.score - a.score);
  return [results[0], ...tail.map(row => row.result), ...results.slice(LINK_WINDOW)];
}
