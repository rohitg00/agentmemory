import { queryKeywords } from "../../../src/state/search-index.js";
import type { RankedDoc } from "../types.js";

const wordEnd = /[\p{L}\p{M}\p{N}]$/u;
const wordStart = /^[\p{L}\p{M}\p{N}]/u;

// Reward a compact group of distinct query words and adjacent query pairs.
// Additional occurrences of the same word or pair cannot accumulate a bonus.
export function rankWindows(question: string, hits: RankedDoc[]): RankedDoc[] {
  const best = hits[0]?.score;
  if (!(best > 0) || hits.length < 2) return hits;
  const text = question.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ");
  const terms = [...new Set(queryKeywords(text, 1))];
  if (terms.length < 2 || terms.length > 32 || !terms.every(term => /^[\p{L}\p{M}\p{N}]{1,64}$/u.test(term))) {
    return hits;
  }
  const index = new Map(terms.map((term, i) => [term, i]));
  const positions = new Int32Array(terms.length);
  const pairs = new Uint8Array(terms.length);
  const ascii = terms.every(term => /^[a-z0-9]+$/.test(term));
  const alternatives = terms.join("|");
  const matcher = ascii ? new RegExp("\\b(?:" + alternatives + ")\\b", "gi")
    : new RegExp("(?<![\\p{L}\\p{M}\\p{N}])(?:" + alternatives + ")(?![\\p{L}\\p{M}\\p{N}])", "gu");
  function bonus(content: string) {
    const source = ascii ? content.replaceAll("_", " ") : content.normalize("NFC").toLowerCase();
    positions.fill(-1);
    pairs.fill(0);
    let previous = -1, end = -1, coverage = 0, adjacent = 0;
    for (let match; (match = matcher.exec(source)); ) {
      const start = match.index;
      // A JS word boundary can split a word beside a non-ASCII letter or combining mark.
      if (ascii && (source.charCodeAt(start - 1) > 127 || source.charCodeAt(matcher.lastIndex) > 127) &&
          (wordEnd.test(source.slice(Math.max(0, start - 2), start)) ||
           wordStart.test(source.slice(matcher.lastIndex, matcher.lastIndex + 2)))) continue;
      const current = index.get(match[0].toLowerCase());
      if (current === undefined) continue;
      if (previous >= 0 && current === previous + 1 && start - end <= 18 && !pairs[current]) {
        pairs[current] = 1;
        adjacent++;
      }
      positions[current] = start;
      let count = 0;
      for (const position of positions) if (position >= 0 && start - position <= 140) count++;
      coverage = Math.max(coverage, count);
      previous = current;
      end = matcher.lastIndex;
    }
    return 0.7 * (coverage + adjacent) / terms.length;
  }
  return hits.map(hit => ({ ...hit, score: hit.score / best + bonus(hit.content ?? "") }))
    .sort((a, b) => b.score - a.score);
}
