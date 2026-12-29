import { hasCjk } from "../state/cjk-segmenter.js";
import { sliceUtf16Safe } from "../utils/utf16.js";
import { foldArabicVowels, queryKeywords } from "../state/search-index.js";
import { stem } from "../state/stemmer.js";
import type { CompactSearchResult, SearchResult } from "../types.js";

export type RecallFormat = "full" | "compact" | "narrative";

export const MAX_RECALL_LIMIT = 100;

export function recallLimitMetadata(requested?: number) {
  return requested !== undefined && requested > MAX_RECALL_LIMIT ? { applied_limit: MAX_RECALL_LIMIT } : {};
}

type ClippedResult = { content_truncated?: true };
type FullResult = SearchResult & ClippedResult;
type CompactResult = CompactSearchResult & ClippedResult;
type NarrativeResult = Omit<CompactResult, "type"> & { narrative: string };
type RecallResult = FullResult | CompactResult | NarrativeResult;

interface RecallMetadata {
  applied_limit?: number;
  tokens_used: number;
  tokens_budget?: number;
  truncated: boolean;
  matched_count: number;
  excluded_by_budget: number;
  excluded_results: Array<{ obsId: string; sessionId: string; title: string }>;
  excluded_results_truncated: boolean;
  minimum_budget?: number;
  graph_skipped?: boolean;
}

export type RecallResponse = RecallMetadata & (
  | { format: "full"; results: FullResult[] }
  | { format: "compact"; results: CompactResult[] }
  | { format: "narrative"; results: NarrativeResult[]; text: string }
);

function estimateTokens(value: unknown): number {
  return Math.max(1, Math.ceil(JSON.stringify(value).length / 3));
}

function prefix(text: string, length: number): string {
  let end = Math.min(length, text.length);
  if (end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return text.slice(0, end);
}

function fitText<T>(text: string, budget: number, makeResult: (text: string) => T, center = 0): T {
  const excerpt = (length: number) => {
    const start = Math.max(0, Math.min(text.length - length, center - Math.floor(length / 2)));
    const skip = start > 0 && /[\uDC00-\uDFFF]/.test(text[start]) ? 1 : 0;
    return prefix(text.slice(start + skip), Math.max(0, length - skip));
  };
  let low = 0;
  let high = Math.min(text.length, budget * 3);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateTokens(makeResult(excerpt(middle))) <= budget) low = middle;
    else high = middle - 1;
  }
  return makeResult(excerpt(low));
}

function compactResult(result: SearchResult): CompactResult {
  const observation = result.observation;
  return {
    obsId: observation.id,
    sessionId: result.sessionId,
    title: observation.title,
    type: observation.type,
    ...(observation.agentId !== undefined && { agentId: observation.agentId }),
    ...(observation.memoryType !== undefined && { memoryType: observation.memoryType }),
    score: result.score,
    timestamp: observation.timestamp,
    ...(result.layer !== undefined && { layer: result.layer }),
  };
}

function formatResult(result: SearchResult, format: RecallFormat): RecallResult {
  if (format === "full") return result;
  const compact = compactResult(result);
  if (format === "compact") return compact;
  const { type: _type, ...narrative } = compact;
  return { ...narrative, narrative: result.observation.narrative };
}

// Normalize only the matched tokens. Window offsets refer to the original UTF-16 text.
function wordForm(value: string): string {
  return foldArabicVowels(value.normalize("NFKC")).toLowerCase();
}

function passageFrequencies(text: string, words: Set<string>): Map<string, number> | undefined {
  if (words.size < 2 || !/[:：]/.test(text)) return;
  const labels = new Set<string>();
  for (const match of text.matchAll(/^([\p{L}\p{M}\p{N}]+)[:：](?=\s)/gmu)) {
    const label = stem(wordForm(match[1]));
    if (!words.has(label)) continue;
    if (!labels.has(label)) {
      labels.add(label);
      continue;
    }

    // Repeated speaker or log labels can outweigh the actual decision. Count
    // only query terms and leave ordinary notes on the single-pass path.
    const counts = new Map<string, number>();
    for (const token of text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
      const word = stem(wordForm(token[0]));
      if (words.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    }
    return counts;
  }
}

function literalPattern(phrase: string): string {
  const literal = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (phrase.startsWith("/")) {
    // Inspect the authority only at a slash and leave the hostname available as a separate quote.
    const authority = "(?<=[a-z][a-z0-9+.-]{0,63}://[^\\s/?#]{1,1024})";
    return "(?=/)(?:(?<![\\p{L}\\p{N}_./~-])|" + authority + ")(" + literal + ")(?![\\p{L}\\p{N}_/~-]|\\.[\\p{L}\\p{N}])";
  }
  const segmented = !hasCjk(phrase);
  const left = segmented && /^[\p{L}\p{N}_]/u.test(phrase) ? "(?<![\\p{L}\\p{N}_])" : "";
  const right = segmented && /[\p{L}\p{N}_]$/u.test(phrase) ? "(?![\\p{L}\\p{N}_])" : "";
  return left + "(" + literal + ")" + right;
}

function literalCenter(text: string, phrases: string[], width: number): number | undefined {
  const candidates = phrases.filter(value => value && value.length <= Math.min(width, 1024))
    .sort((a, b) => b.length - a.length);
  if (!candidates.length) return;
  const pattern = new RegExp(candidates.map(literalPattern).join("|"), "giu");
  const latest = new Map<number, number>();
  let best = 0;
  let bestPriority = 0;
  let center: number | undefined;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    if (candidates.length === 1) return Math.floor((start + end) / 2);

    // Coverage wins. For ties, earlier quotes get higher bits in the four-phrase mask.
    const matched = candidates[match.slice(1).findIndex(Boolean)];
    latest.set(phrases.indexOf(matched), start);
    let priority = 0;
    for (const [index, last] of latest) {
      if (end - last > width) latest.delete(index);
      else priority |= 1 << (phrases.length - index - 1);
    }
    if (latest.size < best || (latest.size === best && priority <= bestPriority)) continue;
    best = latest.size;
    bestPriority = priority;
    center = Math.floor((Math.min(...latest.values()) + end) / 2);
    if (best === candidates.length) break;
  }
  return center;
}

function excerptCenter(text: string, query: string, width: number): number {
  const phrase = query.trim();
  if (!phrase) return 0;
  const literal = literalCenter(text, [phrase], width);
  if (literal !== undefined) return literal;

  const bounded = sliceUtf16Safe(phrase, 1024);
  const quoted = bounded.matchAll(/(?<![\p{L}\p{N}_])(["'`])(.+?)\1(?![\p{L}\p{N}_])/gu);
  const comparison = literalCenter(text, Array.from(quoted, match => match[2].trim()).slice(0, 4), width);
  if (comparison !== undefined) return comparison;

  const keywords = queryKeywords(bounded);
  const terms = wordForm(keywords.length ? keywords.join(" ") : bounded).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const forms = new Set(terms.filter(word => word.length > 1).slice(0, 32));
  const words = new Set(Array.from(forms, stem));
  if (!words.size) return 0;

  // Score distinct terms in a sliding window. Repetition of one word should
  // not bury a short passage that matches the rest of the query.
  const frequencies = passageFrequencies(text, words);
  const latest = new Map<string, number>();
  const latestExact = new Map<string, number>();
  let best = 0;
  let bestExact = 0;
  let center = 0;
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    const form = wordForm(match[0]);
    const word = stem(form);
    if (!words.has(word)) continue;
    const end = match.index + match[0].length;
    latest.set(word, match.index);
    if (forms.has(form)) latestExact.set(word, match.index);
    let start = match.index;
    let score = 0;
    let exact = 0;
    let weightedPosition = 0;
    for (const [term, last] of latest) {
      if (end - last > width) {
        latest.delete(term);
        continue;
      }
      let at = last;
      const position = latestExact.get(term);
      if (position !== undefined && end - position <= width) {
        at = position;
        exact++;
      }
      start = Math.min(start, at);
      const weight = frequencies ? term.length / Math.sqrt(frequencies.get(term)!) : term.length;
      score += weight;
      if (frequencies) weightedPosition += weight * (at + term.length / 2);
    }
    if (score > best || (score === best && exact > bestExact)) {
      best = score;
      bestExact = exact;
      center = Math.floor(frequencies ? weightedPosition / score : (start + end) / 2);
      if (exact === (frequencies?.size ?? words.size)) break;
    }
  }
  return center;
}

const MIN_PASSAGE_BUDGET = 180;

function narrativeAllowance(remaining: number, next?: SearchResult): number {
  if (!next || remaining < 2 * MIN_PASSAGE_BUDGET) return remaining;

  // Splitting evenly across a long page can clip the strongest evidence.
  // Reserve at most half for the next ranked note and reuse any spare room.
  const reserve = Math.ceil(remaining / 2);
  if (next.observation.narrative.length > reserve * 3) return remaining - reserve;
  return remaining - Math.min(reserve, estimateTokens(formatResult(next, "narrative")));
}

function clipResult(
  result: SearchResult,
  format: RecallFormat,
  budget: number,
  query?: string,
): { result?: RecallResult; minimum: number } {
  const observation = result.observation;
  if (format === "compact") {
    const base: CompactResult = { ...compactResult(result), title: "", content_truncated: true };
    const minimum = estimateTokens(base);
    if (minimum > budget) return { minimum };
    return {
      result: fitText(observation.title, budget, (title) => ({ ...base, title })),
      minimum,
    };
  }

  const { type: _type, ...identity } = compactResult(result);
  const makeResult = (title: string, narrative: string): FullResult | NarrativeResult => {
    if (format === "narrative") return { ...identity, title, narrative, content_truncated: true };
    return {
      observation: {
        id: observation.id,
        sessionId: observation.sessionId,
        timestamp: observation.timestamp,
        type: observation.type,
        ...(observation.memoryType !== undefined && { memoryType: observation.memoryType }),
        title,
        facts: [],
        narrative,
        concepts: [],
        files: [],
        importance: observation.importance,
        ...(observation.confidence !== undefined && { confidence: observation.confidence }),
        ...(observation.agentId !== undefined && { agentId: observation.agentId }),
        ...(observation.origin && {
          origin: { channel: observation.origin.channel, capturedAt: observation.origin.capturedAt },
        }),
      },
      score: result.score,
      sessionId: result.sessionId,
      ...(result.layer !== undefined && { layer: result.layer }),
      content_truncated: true,
    };
  };
  const minimum = estimateTokens(makeResult("", ""));
  if (minimum > budget) return { minimum };

  const titleResult = fitText(prefix(observation.title, 120), budget, (title) => makeResult(title, ""));
  const title = "observation" in titleResult ? titleResult.observation.title : titleResult.title;
  const narrative = observation.narrative || observation.facts.join("\n");
  const available = budget - estimateTokens(titleResult);
  const center = format === "narrative" && query && available > 0
    ? excerptCenter(narrative, query, available * 2)
    : 0;
  return {
    result: fitText(narrative, budget, (text) => makeResult(title, text), center),
    minimum,
  };
}

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

function linkedNarratives(results: SearchResult[], query: string, budget: number) {
  const pair = results.slice(0, 2).map(row => formatResult(row, "narrative") as NarrativeResult);
  const titles = pair.map(row => row.title.trim());
  if (titles.some(title => title.length < 4 || title.length > 120 || /[\r\n]/.test(title))) return;
  if (titles.some((title, i) => literalCenter(title, [titles[1 - i]], 120) !== undefined)) return;
  const named = titles.map(title => literalCenter(query, [title], 120) !== undefined);
  if (!named[0] && !named[1]) return;

  const costs = pair.map(row => row.narrative.length > budget * 3 ? Infinity : estimateTokens(row));
  const previews: NarrativeResult[] = [];
  let cost = 0;
  for (const [i, row] of pair.entries()) {
    // When the question names only one source, its excerpt must explain the link to the other.
    const bridge = named[1 - i] ? undefined : titles[1 - i];
    const center = bridge ? literalCenter(row.narrative, [bridge], 120) : excerptCenter(row.narrative, query, 180);
    if (center === undefined) return;
    const narrative = sentences.segment(row.narrative).containing(center)?.segment.trim();
    if (!narrative || (bridge && literalCenter(narrative, [bridge], 120) === undefined)) return;
    const excerpt = { ...row, narrative, content_truncated: true as const };
    const size = estimateTokens(excerpt);
    previews.push(costs[i] <= size ? row : excerpt);
    cost += Math.min(costs[i], size);
    if (cost > budget) return;
  }

  // Restore complete notes in rank order when their metadata and text fit.
  for (const [i, row] of pair.entries()) {
    const extra = costs[i] - estimateTokens(previews[i]);
    if (cost + extra > budget) continue;
    previews[i] = row;
    cost += extra;
  }
  return { previews, cost };
}

export function buildRecallResponse(
  results: SearchResult[],
  format: RecallFormat,
  tokenBudget?: number,
  query?: string,
  requestedLimit?: number,
): RecallResponse {
  const selected: RecallResult[] = [];
  let used = 0;
  let clipped = false;
  let minimumBudget: number | undefined;
  const packPassages = format === "narrative" && query && tokenBudget !== undefined;
  for (const result of results) {
    const formatted = formatResult(result, format);
    const tokens = estimateTokens(formatted);
    const remaining = tokenBudget === undefined ? Infinity : tokenBudget - used;
    const allowance = packPassages ? narrativeAllowance(remaining, results[selected.length + 1]) : remaining;
    if (tokens <= allowance) {
      selected.push(formatted);
      used += tokens;
      continue;
    }
    if (selected.length > 0 && (!packPassages || remaining < MIN_PASSAGE_BUDGET)) break;
    let preview = clipResult(result, format, allowance, query);
    if (!preview.result && allowance < remaining) {
      // A large identity can cost more than its share. Keep the top match first.
      if (tokens <= remaining) {
        selected.push(formatted);
        used += tokens;
        continue;
      }
      preview = clipResult(result, format, remaining, query);
    }
    if (!preview.result) {
      if (!selected.length) minimumBudget = Math.min(preview.minimum, tokens);
      break;
    }
    selected.push(preview.result);
    used += estimateTokens(preview.result);
    clipped = true;
  }

  if (packPassages && selected.length === 1 && results.length > 1 && tokenBudget < 2 * MIN_PASSAGE_BUDGET) {
    const linked = linkedNarratives(results, query, tokenBudget);
    if (linked) {
      selected.splice(0, 1, ...linked.previews);
      used = linked.cost;
      clipped = true;
    }
  }

  const excluded = results.slice(selected.length);
  const metadata: RecallMetadata = {
    ...recallLimitMetadata(requestedLimit),
    tokens_used: used,
    tokens_budget: tokenBudget,
    truncated: clipped || excluded.length > 0,
    matched_count: results.length,
    excluded_by_budget: excluded.length,
    excluded_results: excluded.slice(0, 10).map((result) => ({
      obsId: result.observation.id,
      sessionId: result.sessionId,
      title: prefix(result.observation.title, 120),
    })),
    excluded_results_truncated: excluded.length > 10,
    ...(minimumBudget !== undefined && { minimum_budget: minimumBudget }),
  };
  if (format === "narrative") {
    const narrativeResults = selected as NarrativeResult[];
    return {
      ...metadata,
      format,
      results: narrativeResults,
      text: narrativeResults.map((result, index) => `${index + 1}. ${result.title}\n${result.narrative}`).join("\n\n"),
    };
  }
  if (format === "compact") return { ...metadata, format, results: selected as CompactResult[] };
  return { ...metadata, format, results: selected as FullResult[] };
}
