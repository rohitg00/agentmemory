import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { coverageWeights, memoryPhrase } from "./linked-memories.js";
import { recallLimitMetadata } from "./recall-response.js";
import { queryKeywords } from "../state/search-index.js";
import type { SearchResult } from "../types.js";
import type { SearchExpansionId } from "../mcp/search-arguments.js";

export function invalidEvidenceBudget(budget: number | undefined) {
  return budget !== undefined && (!Number.isSafeInteger(budget) || budget < 48);
}

export const EVIDENCE_BUDGET_ERROR = "token_budget must be a safe integer of at least 48 for evidence";

type Citation = [SearchExpansionId, ...(number | string)[]];
type Counter = (wire: string) => number;
let segmenter: Intl.Segmenter | undefined;
let cached: { directory: string; counter: Promise<Counter> } | undefined;

async function localCounter(directory: string): Promise<Counter> {
  if (!isAbsolute(directory)) throw new Error("AGENTMEMORY_EVIDENCE_TOKENIZER_DIR must be an absolute path");
  try {
    // Transformers.js caches a missing tokenizer_config.json for the life of the process.
    for (const name of ["tokenizer.json", "tokenizer_config.json"]) {
      if (!(await stat(join(directory, name))).isFile()) throw new Error("Expected a tokenizer file");
    }
    const { AutoTokenizer } = await import("@huggingface/transformers");
    const tokenizer = await AutoTokenizer.from_pretrained(directory, { local_files_only: true });
    return wire => tokenizer.encode(wire, { add_special_tokens: false }).length;
  } catch {
    throw new Error("Unable to load local tokenizer. Check AGENTMEMORY_EVIDENCE_TOKENIZER_DIR and optional dependencies.");
  }
}

function getCounter() {
  const directory = process.env.AGENTMEMORY_EVIDENCE_TOKENIZER_DIR;
  if (!directory) return (wire: string) => Buffer.byteLength(wire);
  if (cached?.directory !== directory) {
    const counter = localCounter(directory);
    cached = { directory, counter };
    void counter.catch(() => {
      if (cached?.counter === counter) cached = undefined;
    });
  }
  return cached.counter;
}

function rankSources(results: SearchResult[], query: string) {
  const question = memoryPhrase(query.slice(0, 1024));
  const terms = [...new Set(queryKeywords(question, 1))].slice(0, 32).map(term => " " + term + " ");
  const rows = results.slice(0, 10).map(({ observation, layer, sessionId }, rank) => {
    const title = observation.title.length <= 160 ? observation.title.split(" (", 1)[0] : "";
    const name = memoryPhrase(title);
    const named = name.length >= 5 && question.includes(name);
    const source = layer === "memory" ? observation.id : { obsId: observation.id, sessionId };
    const text = observation.narrative.slice(0, 4096).replace(/[\uD800-\uDBFF]$/, "");
    return { rank, source, name, named, text, body: memoryPhrase(text), partner: -1, score: -rank };
  });
  const weights = coverageWeights(terms, rows);
  const total = weights.reduce((sum, term) => sum + term.weight, 0);
  for (const a of rows) {
    for (const b of rows.slice(a.rank + 1)) {
      const link = (b.name.length >= 5 && !b.named && a.body.includes(b.name))
        || (a.name.length >= 5 && !a.named && b.body.includes(a.name));
      const comparison = a.named && b.named && !a.name.includes(b.name) && !b.name.includes(a.name);
      const coverage = weights.reduce((sum, word) =>
        sum + (word.hits[a.rank] || word.hits[b.rank] ? word.weight : 0), 0);
      const score = (total ? 2 * coverage / total : 0) + Number(link) + Number(comparison)
        + (Number(a.named) + Number(b.named)) / 2 - (a.rank + b.rank) / 20;
      if (score > a.score) { a.score = score; a.partner = b.rank; }
      if (score > b.score) { b.score = score; b.partner = a.rank; }
    }
  }

  return { rows, weights };
}

const AUXILIARY = /^(?:am|is|are|was|were|do|does|did|has|have|had|will|would|can|could|shall|should|must|may|might)\b/;
const SENTENCE_START = /^(?:The|This|That|These|Those|Our|Your|Their|Next|Then|Later|However|Instead|Meanwhile|Finally|Background|Context|Details|Notes?|Summary|Please)(?:\s|[,:])/;

function startsPredicate(text: string): boolean {
  // Preserve case for "Louis May 3" and require a complement for verbs
  // that can also be nouns, as in "I sent Smith plans for the office".
  return AUXILIARY.test(text) || /^(?:needs?|wants?|plans?)\s+(?:to|an?|the)\s+[a-z]/.test(text)
    || /^(?:begins?|starts?|ends?)\s+(?:at|on|in|with|today|tomorrow|next)\b/.test(text);
}

function startsClause(next: string): boolean {
  const subject = /^\p{Lu}[\p{L}-]+\s+/u.exec(next);
  return !!subject && startsPredicate(next.slice(subject[0].length));
}

function continuesPlace(text: string, next: string): boolean {
  // "St." can introduce a place even after a street-like prefix. Keep a
  // direction with the address, including dotted forms such as "N.W.".
  if (/^(?:[NS]\.?[EW]|[NSEW]|(?:North|South)(?:east|west)?|East|West)(?=[.,\s]|$)/.test(next)) return true;
  const address = /(?:^|\b(?:on|at|near|to|along|from|off|down|onto|\d+)\s+)(?:[\p{Lu}\d][\p{L}\d'’-]*\s+){1,4}St\.$/u;
  if (!address.test(text)) return true;
  if (/^(?:Bring|Meet|Call|Use|Enter|Park|Turn|Go|Take|Follow)\s/.test(next)) return false;
  return !SENTENCE_START.test(next) && !startsClause(next);
}

function endsWithRecipient(text: string): boolean {
  // Work back from the final name so a noun ("the contact") cannot
  // mask the actual action ("worked with"). Ignore introductory phrases.
  const clause = text.replace(/\s+/g, " ")
    .replace(/^(?:after|before|during|following|upon|by|at|on|in|per|since) [^,]+, /i, "");
  const name = / (?:\p{Lu}[\p{L}'’.-]* ){0,5}[A-Z]\.$/u.exec(clause);
  if (!name) return false;
  const lead = clause.slice(0, name.index);
  const passive = /(?:^|\b(?:(?:has|have|had)\s+been|am|is|are|was|were)\s+(?:\p{L}+ly\s+)?)(?:\p{L}+ed|sent|written)\s+by$/iu;
  const contact = /\b(?:(?:works?|worked|spoke|met)\s+with|(?:call|contact|email|ask|text)(?:ed|s)?|message[ds]?|notif(?:y|ies|ied)|meets?|met)$/i;
  const action = passive.exec(lead) ?? contact.exec(lead);
  if (!action) return false;
  if (action.index === 0) return true;

  const subject = lead.slice(0, action.index).trimEnd()
    .replace(/\s+(?:has|have|had|will|would|can|could|must|should)$/i, "");
  // English can omit "that" before a second subject ("the file I emailed").
  const preposition = /^(?:of|on|in|at|for|with|from|to|by|near|under|above|below|behind|beside|across|between|around|outside|inside|over|before|after|through|without)$/i;
  const embedded = subject.split(" ").some((word, i, words) => {
    if (i === 0) return false;
    const previous = words[i - 1];
    if (/^(?:I|he|she|we|they)$/.test(word)) return true;
    if (preposition.test(previous)) return false;
    // "with you" is a modifier. "John and you" can start another clause.
    if (word === "it" || word === "you") return true;
    return /^(?:the|my|our|their|his|her|your|an?)$/.test(word) && !/^(?:and|or)$/i.test(previous);
  });
  if (/\b(?:who|whom|whose|which|that|where|when|while|if|unless|because)\b/i.test(subject)
    || embedded
    || /\b(?:to|the|an?|our|your|their|his|her|my)$/i.test(subject)) return false;
  return /^(?:please|i|he|she|it|you|we|they|(?:the|our|your|their|his|her|my|an?)(?:\s+[\p{L}\d'’-]+)+)$/iu.test(subject)
    || /^\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}[\p{L}'’-]*){0,2}$/u.test(subject);
}

function continuesName(text: string, next: string): boolean {
  if (/(?:^|\s)(?:Dr|Prof|Mrs?|Ms)\.$/.test(text)) return true;
  if (/(?:^|\s)St\.$/.test(text)) return continuesPlace(text, next);
  if (!/(?:^|\s)[A-Z]\.$/.test(text) || SENTENCE_START.test(next)) return false;

  // A completed label can precede a possessive ("Option B. Alice's team").
  // Restrict "to" to destinations so "need to grade A. Smith" stays intact.
  const label = /\b(?:appendix|class|figure|grade|group|option|part|phase|plan|route|section|team|type|version)\s+[A-Z]\.$/i.exec(text);
  if (label) {
    const before = text.slice(0, label.index).trimEnd();
    if (/\b(?:use|using|choose|chose|select(?:ed)?|pick(?:ed)?|see|received|earned|for|in|on|at|from|under|during|with|into)$/i.test(before)) return false;
    if (/\b(?:assign(?:ed)?|switch(?:ed)?|move[ds]?|refer(?:red)?|revert(?:ed)?|back)\s+to$/i.test(before)) return false;
  }

  if (!endsWithRecipient(text)) return true;
  const pronoun = /^(?:He|She|They|We|You|I|It)(?=[,\s])/.exec(next);
  if (pronoun) {
    const rest = next.slice(pronoun[0].length).trimStart();
    const predicate = rest.replace(/^,\s*[^,]{1,64},\s+/, "")
      .replace(/^(?:in|at|from|on|with)\s+(?:the\s+)?[\p{L}-]+\s+/u, "");
    // An -ed ending alone can introduce a condition ("provided that ...").
    if (/^(?:then|later|finally)\s+[a-z]+ed\b/i.test(rest)) return false;
    if (/^(?!provided\b)[a-z]+ed\s+(?:the|a|an|our|their|his|her)\s+\p{L}/iu.test(rest)) return false;
    return !startsPredicate(predicate.replace(/^(?:then|also|now|still|already|later|finally)\s+/, ""));
  }
  if (/^An?\s/.test(next)) return !startsPredicate(next.replace(/^An?\s+\p{L}+\s+/u, ""));
  return !startsClause(next);
}

function passages(results: SearchResult[], query: string) {
  const { rows, weights } = rankSources(results, query);
  const first = [...rows].sort((a, b) => b.score - a.score)[0];
  const subjects = rows.filter(row => row.named && (row === first || row.rank === first.partner))
    .map(row => row.name).join("");
  const sentences = segmenter ??= new Intl.Segmenter("en", { granularity: "sentence" });
  const entries = rows.flatMap(row => {
    const spans: Array<{ row: typeof row; start: number; end: number }> = [];
    // Segment past the quote limit so the end of a slice cannot finish a claim.
    const original = results[row.rank].observation.narrative;
    const scan = original.slice(0, row.text.length + 128);
    for (const { segment, index } of sentences.segment(scan)) {
      if (!segment.trim()) continue;
      const start = index + segment.length - segment.trimStart().length;
      const end = index + segment.trimEnd().length;
      const prev = spans.at(-1);
      const continues = prev && !/\n\s*\n|\r\s*\r|\u2029/.test(original.slice(prev.end, start))
        && continuesName(row.text.slice(prev.start, prev.end), segment.trimStart());
      if (end > row.text.length || (index + segment.length === scan.length && scan.length < original.length)) {
        if (continues) spans.pop();
        break;
      }
      if (continues) {
        prev.end = end;
      } else {
        if (spans.length >= 12) break;
        spans.push({ row, start, end });
      }
    }
    return spans.map(({ start, end }, index) => ({
      row, start, end, index, line: memoryPhrase(row.text.slice(start, end)),
      pair: row === first || row.rank === first.partner,
    }));
  });
  // A comparison asks for the distinguishing property. In a linked pair, a
  // single mention of the other title can be the only evidence for the join.
  const details = weights.filter(({ word }) => !subjects.includes(word));
  const detailTotal = details.reduce((sum, term) => sum + term.weight, 0);
  const unique = new Set<(typeof entries)[number]>();
  for (const { word } of details) {
    const matches = entries.filter(entry => entry.pair && entry.line.includes(word));
    if (matches.length === 1) unique.add(matches[0]);
  }
  return entries.map(entry => {
    const { row, index, pair, line } = entry;
    const partner = rows[row.partner];
    const link = partner && partner.name.length >= 5 && !partner.named && line.includes(partner.name);
    const inbound = partner && row.name.length >= 5 && !row.named && partner.body.includes(row.name);
    const detail = details.reduce((sum, term) => sum + (line.includes(term.word) ? term.weight : 0), 0);
    const compare = row.named && partner?.named;
    const score = 3 * (row.score - first.score) + Number(pair) + 1 / (index + 1)
      + (Number(index === 0) + (detailTotal ? 2 * detail / detailTotal : 0)) * (compare ? 2 : 1)
      + 2 * Number(!!link) + Number(index === 0 && !!inbound) + 2 * Number(!compare && unique.has(entry));
    return { ...entry, score };
  }).sort((a, b) => b.score - a.score);
}

type Passage = ReturnType<typeof passages>[number];

type EvidenceNotice = {
  full: Record<string, unknown>;
  compact?: Record<string, unknown>;
};

function render(
  selected: Passage[],
  graphSkipped: boolean,
  requestedLimit?: number,
  extra?: Record<string, unknown>,
) {
  const evidence: Citation[] = [];
  let previous: Passage | undefined;
  for (const span of selected) {
    const { row, start, end } = span;
    if (previous?.row !== row) evidence.push([row.source]);
    const citation = evidence.at(-1)!;
    if (previous?.row === row && !row.text.slice(previous.end, start).trim()) {
      citation[citation.length - 1] = row.text.slice(citation.at(-2) as number, end);
    } else {
      citation.push(start, row.text.slice(start, end));
    }
    previous = span;
  }
  return {
    evidence,
    ...(graphSkipped && { graph_skipped: true }),
    ...recallLimitMetadata(requestedLimit),
    ...extra,
  };
}

export async function buildEvidenceResponse(
  results: SearchResult[],
  query: string,
  budget = 200,
  graphSkipped = false,
  counter?: Counter,
  requestedLimit?: number,
  notice?: EvidenceNotice,
) {
  if (invalidEvidenceBudget(budget)) throw new Error(EVIDENCE_BUDGET_ERROR);
  const count = counter ?? await getCounter();
  // Count the complete, compact JSON every time. Token boundaries can change at a join.
  const cost = (packet: ReturnType<typeof render>) => {
    const tokens = count(JSON.stringify(packet));
    if (!Number.isSafeInteger(tokens) || tokens < 1) throw new Error("Invalid evidence token count");
    return tokens;
  };
  let selected: Passage[] = [];
  let activeLimit = requestedLimit;
  let activeExtra = notice?.full;
  let wire = render(selected, graphSkipped, activeLimit, activeExtra);
  if (cost(wire) > budget) {
    if (notice) {
      const candidates: Array<{ limit: number | undefined; extra: Record<string, unknown> }> = [];
      if (requestedLimit !== undefined) candidates.push({ limit: undefined, extra: notice.full });
      if (notice.compact) {
        candidates.push({ limit: requestedLimit, extra: notice.compact });
        if (requestedLimit !== undefined) candidates.push({ limit: undefined, extra: notice.compact });
      }
      const fitting = candidates.find((candidate) => cost(render([], graphSkipped, candidate.limit, candidate.extra)) <= budget);
      if (!fitting) throw new Error("token_budget is too small for evidence");
      activeLimit = fitting.limit;
      activeExtra = fitting.extra;
      wire = render(selected, graphSkipped, activeLimit, activeExtra);
    } else {
      // Both flags take 56 bytes. Preserve the graph warning at the 48-byte minimum.
      if (graphSkipped && wire.applied_limit !== undefined) {
        const warning = render([], true);
        if (cost(warning) <= budget) return warning;
      }
      throw new Error("token_budget is too small for evidence");
    }
  }
  for (const span of passages(results, query).slice(0, 24)) {
    const next = [...selected, span].sort((a, b) => a.row.rank - b.row.rank || a.start - b.start);
    const packet = render(next, graphSkipped, activeLimit, activeExtra);
    const tokens = cost(packet);
    if (tokens > budget) continue;
    wire = packet;
    selected = next;
    if (tokens === budget) break;
  }
  return wire;
}
