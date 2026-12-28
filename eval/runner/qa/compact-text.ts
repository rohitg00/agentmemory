import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { sliceUtf16Safe } from "../../../src/utils/utf16.js";
import { porterStem } from "./porter.js";

// Treat strings that resemble tokenizer control sequences as ordinary conversation text.
const ordinary = { disallowedSpecial: new Set<string>() };
export const countInput = (text: string) => countTokens(text, ordinary);
export const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

export function splitExcerpts(content: string, width = 500) {
  if (!Number.isSafeInteger(width) || width < 2) throw new Error("Invalid excerpt width");
  const parts: string[] = [];
  let rest = content.trim();
  while (rest) {
    const head = sliceUtf16Safe(rest, width);
    let end = head.length;
    if (end < rest.length) {
      const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("\n"));
      end = sentence >= width / 2 ? sentence + 1 : Math.max(0, head.lastIndexOf(" ")) || end;
    }
    parts.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  return parts;
}

export function matchTerms(keywords: string[]) {
  const terms = keywords.map(porterStem);
  // Porter preserves the first letter, but can change the second (dying -> die).
  const initials = new Set(terms.map(term => term[0]));
  const unique = new Set(terms);
  const cache = new Map<string, string | null>();
  return (text: string) => {
    const hits = new Set<string>();
    for (const word of words(text)) {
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

export function matchScore(hits: Iterable<string>, frequency: Map<string, number>, count: number) {
  let score = 0;
  for (const term of hits) score += 1 + Math.log((count + 1) / (frequency.get(term)! + 1));
  return score;
}
