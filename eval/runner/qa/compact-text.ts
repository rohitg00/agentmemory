import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { sliceUtf16Safe } from "../../../src/utils/utf16.js";
import { porterStem } from "./porter.js";

// Treat strings that resemble tokenizer control sequences as ordinary conversation text.
const ordinary = { disallowedSpecial: new Set<string>() };
export const countInput = (text: string) => countTokens(text, ordinary);
export const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

// o200k pieces can span punctuation, newlines and following slashes. Only
// reuse counts across a newline when the next character starts a new piece.
export function cachedInputCounter() {
  const cache = new Map<string, number>();
  function measure(text: string, remember: boolean) {
    let total = 0;
    for (let start = 0; start < text.length;) {
      let end = text.indexOf("\n", start) + 1;
      while (end && end < text.length && /[\/\p{White_Space}]/u.test(text[end])) {
        end = text.indexOf("\n", end) + 1;
      }
      if (!end) end = text.length;
      const line = text.slice(start, end);
      let tokens = cache.get(line);
      if (tokens === undefined) {
        tokens = countInput(line);
        // Avoid retaining slices of the full joined context across questions.
        if (remember) {
          if (cache.size >= 16_384) cache.clear();
          cache.set(line, tokens);
        }
      }
      total += tokens;
      start = end;
    }
    return total;
  }
  return {
    count: (text: string) => measure(text, true),
    recount: (text: string) => measure(text, false),
  };
}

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
