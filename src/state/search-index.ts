import { promptForSearch } from "../functions/observation-source.js";
import type { CompressedObservation } from "../types.js";
import { fingerprintId } from "./schema.js";
import { getSearchResultLayer, isSearchResultLayer, matchesSearchLayer, type SearchLayer, type SearchResultLayer } from "./search-layer.js";
import { stem } from "./stemmer.js";
import { getSynonyms } from "./synonyms.js";
import { segmentCjk, hasCjk } from "./cjk-segmenter.js";

// JSON omits symbol keys. Snapshots keep the existing separate reverse list.
const termsKey = Symbol("terms");
const slotKey = Symbol("slot");

interface IndexEntry {
  [termsKey]: string[] | undefined;
  [slotKey]: number;
  obsId: string;
  sessionId: string;
  termCount: number;
  layer: SearchResultLayer;
  timestamp?: string;
  agentId?: string | null;
  project?: string;
}

const ASSISTANT_RESPONSE_TERM_CAP = 1000;
const TOOL_OUTPUT_TERM_CAP = 1000;
const TOKEN_SEPARATORS = /[^\p{L}\p{M}\p{N}\s/.\\_-]/gu;
const FILE_TERM = /\.[a-zA-Z]\w*$/;
const SLASH_WORDS = /^[\p{L}\p{M}\p{N}]+(?:\/[\p{L}\p{M}\p{N}]+)+$/u;
const SLASH_VERSION = /^[\p{L}][\p{L}\p{N}]*\/\d+(?:\.\d+)*$/u;
const PROSE_VERSION = /(?:^|\s)(\p{L}[\p{L}\p{N}]*)([ \t]+|\/)(\d+(?:\.\d+)*)(-\p{L}[\p{L}\p{M}\p{N}]*)*\.?(?=$|\s)/gu;
type TokenSource = "query" | "prose" | "files";

// A slash may join words, but folding marks inside a literal path can change its identity.
function isSlashPhrase(value: string): boolean {
  return value.includes("/") && foldArabicVowels(value) === value &&
    (SLASH_WORDS.test(value) || SLASH_VERSION.test(value));
}

function isFileToken(term: string): boolean {
  return FILE_TERM.test(term) || /[/\\]/.test(term);
}

function fileName(term: string): string {
  return term.slice(Math.max(term.lastIndexOf("/"), term.lastIndexOf("\\")) + 1);
}

function stripTrailingPeriods(raw: string): string {
  let end = raw.length;
  while (end && raw[end - 1] === ".") end--;
  return raw.slice(0, end);
}

function normalizePath(word: string): string {
  const path = word.replaceAll("\\", "/").replace(/^-+/, "");
  return path.startsWith("./") && isFileToken(path.slice(2)) ? path.slice(2) : path;
}

// The tokenizer strips # from user input. A component shares the posting
// lifecycle of a word without changing the word's document frequency.
const COMPONENT = "#";
const V4_STEM = "#/";
const SPACED_PATH = "#=path:";
// "=" cannot occur in a token. Preserve this spelling separately from the
// shared stem of like, liked and likely without changing BM25 document length.
const LITERAL_LIKELY = "#=likely";
const FLAG_LIKELY = "#=flag:likely";
const FLAG_SETTER = /^(?:marks?|sets?|toggles?|switch(?:es)?|turns?|makes?|keeps?|labels?)$/i;
const FLAG_TOGGLE = /^(?:enables?|disables?)$/i;
const FLAG_STATE = /^(?:on|off|active|inactive|enabled|disabled|true|false)$/i;
const SETTING_VALUE = /^(?:low|medium|high|critical|ready|pending|deprecated|experimental|stable)$/i;

// Like other #= terms, this posting is neither searchable prose nor part of the BM25 document length.
function memoryContentTerm(content: string): string {
  return fingerprintId("#=memory", content);
}

function likelyNameRole(text: string): "flag" | "hint" | undefined {
  // A setting can just be probable. Require a flag label or an operation on it.
  let property = false;
  const names = /\b(?:([a-z]+)[ \t]+)?(?:a|the|this|our|my|your|which|what)[ \t]+likely[ \t]+(flag|field|option|setting)\b/gi;
  for (const [, action, noun] of text.matchAll(names)) {
    if (noun.toLowerCase() === "flag" || (action && (FLAG_SETTER.test(action) || FLAG_TOGGLE.test(action)))) return "flag";
    property = true;
  }
  return property ? "hint" : undefined;
}

function mentionsLikelyFlag(text: string, raw: string): boolean {
  if (!text.includes("likely")) return false;
  // Qualified names are otherwise indexed as filenames. Keep their alias
  // private to flag questions so it cannot match a search for "liked".
  if (/(?:^|[^\w./\\-])(?:--|(?:[a-z_$][\w$]*\.)+)likely\b(?![.-]\w|[/\\])/.test(text)) return true;
  // Keyword normalization strips the equals sign in assignments.
  if (/\blikely[ \t]*=/i.test(raw) || /["']likely["'][ \t]*:|(?:^|[{,])[ \t]*likely[ \t]*:[ \t]*(?:true|false)\b/m.test(text)) return true;
  const assignments = /\b(?:([a-z]+)[ \t]+)?([a-z]+)[ \t]+likely[ \t]+(to[ \t]+)?([a-z]+)\b/g;
  for (const [, previous, verb, to, value] of text.matchAll(assignments)) {
    if (!FLAG_SETTER.test(verb)) continue;
    if (FLAG_STATE.test(value)) return true;
    if (!SETTING_VALUE.test(value)) continue;
    if (!previous || to || verb.endsWith("s") || /^(?:i|we|you|they|to|will|can|must|should)$/.test(previous)) return true;
    // "Set" also serves as the past tense in "Rosa set", unlike a noun such as "the training set".
    if (verb === "set" && !/^(?:a|the|this|that|our|your|my|[a-z]+ing)$/.test(previous)) return true;
  }
  return likelyNameRole(text) === "flag" ||
    /\blikely (?:is|was) (?:enabled|disabled|on|off|true|false)\b/.test(text) ||
    /\btreats? likely as\b/.test(text) ||
    /\b(?:raise|enable|disable|toggle)s? likely(?= (?:after|before|if|when|once|until|for|in)\b|[.,;!?]|$)/m.test(text);
}

// A full filename must stay distinct from the stem of a word, a path
// component and the individual terms in a slash-separated phrase.
function extensionlessKey(name: string): string | undefined {
  return /^[\p{L}\p{N}_-][\p{L}\p{M}\p{N}_-]+$/u.test(name)
    ? COMPONENT + COMPONENT + name.toLowerCase()
    : undefined;
}

function splitTokens(text: string): string[] {
  if (!/[./\\]/.test(text)) return text.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [];
  const out: string[] = [];
  for (const raw of text.match(/[\p{L}\p{M}\p{N}./\\_-]+/gu) ?? []) {
    const word = stripTrailingPeriods(raw);
    if (word.includes("-") && !isFileToken(word)) {
      for (const part of word.split("-")) out.push(part);
    } else {
      out.push(word);
    }
  }
  return out;
}

function spacedPathKey(value: string): string | undefined {
  if (!/\s/.test(value)) return;
  const path = stripTrailingPeriods(value.normalize("NFKC").toLowerCase().trim());
  if (/\s/.test(path) && isFileToken(path)) return SPACED_PATH + normalizePath(path);
}

function addWord(out: string[], raw: string, prefix = ""): void {
  if (raw.length < 2 && !hasCjk(raw)) return;
  if (/^\w+$/.test(raw)) {
    out.push(prefix + stem(raw));
    return;
  }
  if (/^\p{M}+$/u.test(raw)) return;
  const word = foldArabicVowels(raw);
  if (hasCjk(word)) {
    for (const seg of segmentCjk(word)) out.push(prefix + seg);
  } else if (word.length >= 2) {
    out.push(prefix + stem(word));
  }
}

function slashKey(phrase: string): string {
  // Stemming turns HTTPS into HTTP. A version belongs to the named protocol.
  return COMPONENT + (SLASH_VERSION.test(phrase) ? phrase : phrase.split("/").map(stem).join("/"));
}

function addPathTerms(out: string[], word: string, prose: boolean): void {
  const path = normalizePath(word);
  out.push(path);
  if (prose && isSlashPhrase(word)) {
    out.push(slashKey(word));
    for (const part of word.split("/")) addWord(out, part, COMPONENT);
  } else if (hasCjk(path)) {
    for (const part of path.split("/")) {
      if (hasCjk(part)) addWord(out, part, COMPONENT);
    }
  }

  if (!path.includes("-")) return;
  // In "src/auth.ts-based", the suffix qualifies a file reference in prose.
  const dash = path.indexOf("-", path.lastIndexOf(".") + 1);
  if (prose && dash > path.lastIndexOf("/") && FILE_TERM.test(path.slice(0, dash))) {
    out.push(path.slice(0, dash));
  }
  for (const segment of path.split(/[/.]/)) {
    if (!segment.includes("-")) continue;
    for (const part of segment.split("-")) addWord(out, part, COMPONENT);
  }
}

const QUERY_STOP_WORDS = new Set(
  ("a an the of in at to from for by as and or is are am was were be been being " +
    "what which who whom whose when where how why can could should would do does did " +
    "have has had this that these those it its they them their we us our my me you your").split(" "),
);

const QUESTION_FILLERS = new Set(
  ("he she him his her hers himself herself themselves theirs ours yours " +
    "there here with about many much").split(" "),
);

type LikelyRole = "filler" | "hint" | "flag";

function likelyRole(query: string): LikelyRole | undefined {
  const name = likelyNameRole(query);
  if (name) return name;
  const would = query.search(/\bwould\b/i);
  if (would < 0 || query.match(/\blikely\b/gi)?.length !== 1) return;
  const clause = query.slice(would);
  if (/^(?:what|which|who)\s+would\s+likely\s/i.test(query) || /\bbe\s+likely\s+to\s/i.test(clause) ||
      /^would\s+(?:i|we|you|they|he|she|it)\s+likely\s/i.test(clause)) return "filler";

  const ending = /\s(\p{L}+)\s+likely\s+(?:to\s+)?(\p{L}+)[?？]$/iu.exec(clause);
  if (!ending) return;
  const before = ending[1].toLowerCase();
  if (QUERY_STOP_WORDS.has(before) || QUESTION_FILLERS.has(before)) return;
  // "The team set likely high" has a value after the flag. A verb alone
  // is ambiguous because "training set" and "network switch" are nouns.
  const subject = clause.slice("would".length, ending.index).trim();
  if (/^be$/i.test(ending[2])) return "filler";
  // "Which build" supplies the object of the action. "What time" only asks when.
  const asksWhen = /^(?:what|which)\s+(?:time(?:\s+of\s+day)?|date|day|hour|week|month|year)\s+would\b/i.test(query);
  if (subject && !asksWhen && /^(?:(?:what|which|whose|whom?)\b|how\s+(?:many|much)\b)/i.test(query)) return "hint";
  const flagState = FLAG_STATE.test(ending[2]);
  if (subject && (flagState || FLAG_TOGGLE.test(before))) return "flag";
  const pronoun = /^(?:i|we|you|they|he|she|it)$/i.test(subject);
  if (subject && FLAG_SETTER.test(before) && (pronoun || SETTING_VALUE.test(ending[2]))) return "flag";
  // "We archive likely permanently" names an object. A trailing -ly alone
  // cannot identify one because it also occurs in verbs such as "apply".
  if (pronoun && /^(?:activate|deactivate|archive|suspend|remove|delete|restore|rename|retire)$/.test(before)) return "flag";
  if (flagState) return;
  return "hint";
}

function focusQuestion(query: string, keywords: string[]) {
  if (keywords.length < 3 || !/[?？]$/.test(query)) return;
  // A possessive can introduce a second subject. Keep pronouns in that case,
  // and leave quotes, code and paths outside question filtering.
  const plain = query.replace(/(\p{L})['’]s\b/gu, "$1");
  if (!/^[\p{L}\p{M}\p{N}\s,]+[?？]$/u.test(plain)) return;
  if (plain !== query && /\b(?:he|she|they)\b/i.test(query)) return;

  const asksLabel = /^(?:what|which)\s+(?:(?:is|was)\s+the\s+name\s+of\s+the|(?:types|kinds|sorts)\s+of)\s/i.test(query);
  const elapsed = /^how\s+many\s+(?:seconds|minutes|hours|days|weeks|months|years)\s+(?:have|had)\s+passed\s+since\s/i.test(query);
  const passed = elapsed ? keywords.findIndex(term => /^passed$/i.test(term)) : -1;
  const likely = keywords.includes("likely") ? likelyRole(query) : undefined;
  const focused = keywords.filter((term, i) => {
    if (/^[A-Z]{2,}$/.test(term)) return true;
    const word = term.toLowerCase();
    if (i === 0 && asksLabel) return false;
    if (passed >= 0 && (i === passed || i === passed + 1)) return false;
    if (likely === "filler" && term === "likely") return false;
    return !QUESTION_FILLERS.has(word);
  });
  if (focused.length >= 2) return { keywords: focused, likely };
}

export function normalizeKeywordText(value: string): string {
  // Keep symbols at word boundaries before compatibility folding turns ™ into TM.
  return value.replace(/\p{S}\p{M}*/gu, " ").normalize("NFKC");
}

export function foldArabicVowels(value: string): string {
  // Short vowels and other harakat are optional in prose. Keep hamza and marks in other scripts.
  return value.replace(/[\u064B-\u0652\u0670]/g, "");
}

export function queryKeywords(query: string, minimumTokens = 4): string[] {
  return selectKeywords(splitTokens(normalizeKeywordText(query)), minimumTokens);
}

function selectKeywords(words: string[], minimumTokens: number, allowSingleCjk = true): string[] {
  let longTokenCount = 0;
  const tokens = words.filter((token) => {
    if (!/[\p{L}\p{N}]/u.test(token)) return false;
    if (token.length < 2) return allowSingleCjk && hasCjk(token);
    longTokenCount++;
    return true;
  });
  if (longTokenCount < minimumTokens) return [];
  return tokens.flatMap((token) => {
    if (/^[A-Z]{2,}$/.test(token)) return [token];
    return QUERY_STOP_WORDS.has(token.toLowerCase()) ? [] : [token];
  });
}

function queryFilenameKey(query: string): string | undefined {
  // Keep hyphens, stop words and short fragments inside the filename.
  const text = normalizeKeywordText(query).replace(TOKEN_SEPARATORS, " ").trim();
  const words = text.split(/\s+/).map(stripTrailingPeriods);
  const names = words.length === 1 ? words : selectKeywords(words, 1, false);
  return names.length === 1 ? extensionlessKey(names[0]) : undefined;
}

export interface SearchIndexRevision {
  isCurrent(): boolean;
  release(): void;
}

const PAGE_SIZE = 512;

function lowerBound<T>(items: T[], before: (item: T) => boolean): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (before(items[mid])) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Keep prefix iteration in lexical order (including ties in BM25 scores).
// After the first query, a new term shifts at most one page of strings.
class PrefixVocabulary {
  private readonly pages: string[][] = [];

  constructor(terms: Iterable<string>) {
    const sorted = Array.from(terms).sort();
    for (let i = 0; i < sorted.length; i += PAGE_SIZE) {
      this.pages.push(sorted.slice(i, i + PAGE_SIZE));
    }
  }

  private pageFor(term: string): number {
    return lowerBound(this.pages, page => page[page.length - 1] < term);
  }

  add(term: string): void {
    if (!this.pages.length) {
      this.pages.push([term]);
      return;
    }
    const i = Math.min(this.pageFor(term), this.pages.length - 1);
    const page = this.pages[i];
    page.splice(lowerBound(page, word => word < term), 0, term);
    if (page.length > PAGE_SIZE) {
      this.pages.splice(i + 1, 0, page.splice(PAGE_SIZE / 2));
    }
  }

  remove(term: string): void {
    const i = this.pageFor(term);
    const page = this.pages[i];
    page.splice(lowerBound(page, word => word < term), 1);
    if (!page.length) {
      this.pages.splice(i, 1);
    } else if (i > 0 && this.pages[i - 1].length + page.length <= PAGE_SIZE / 2) {
      this.pages[i - 1].push(...page);
      this.pages.splice(i, 1);
    }
  }

  *completions(prefix: string): Iterable<string> {
    const first = this.pageFor(prefix);
    for (let i = first; i < this.pages.length; i++) {
      const page = this.pages[i];
      const start = i === first ? lowerBound(page, word => word < prefix) : 0;
      for (let j = start; j < page.length; j++) {
        const word = page[j];
        if (!word.startsWith(prefix)) return;
        // A combining mark belongs to the last character, not to a completion.
        if (word !== prefix && !/^\p{M}/u.test(word.slice(prefix.length))) yield word;
      }
    }
  }
}

// Keep one copy of each term even when thousands of documents contain it.
class Postings extends Map<string, number> {
  constructor(readonly term: string, counts?: Map<string, number>) {
    super(counts);
  }
}

export class SearchIndex {
  private entries: Map<string, IndexEntry> = new Map();
  // Removal and snapshots use the distinct terms on each entry, in first-seen order.
  private invertedIndex = new Map<string, Postings>();
  private totalDocLength = 0;
  private vocabulary?: PrefixVocabulary;
  private readonly pathsByName = new Map<string, string | Set<string>>();
  private legacyFileStems = false;
  private completeSpacedPaths = true;
  private revisionGeneration: object = {};
  private absentRevisions = new Map<string, { token: object; readers: number }>();

  private readonly k1 = 1.2;
  private readonly b = 0.75;

  constructor(private readonly options: { indexType?: boolean } = {}) {}

  add(obs: CompressedObservation, layer: SearchResultLayer = "observation", project?: string, turnText?: string): void {
    this.invalidateAbsentRevision(obs.id);
    if (this.entries.has(obs.id)) this.remove(obs.id);
    // Join verified pages before tokenizing to preserve terms across page boundaries.
    // A turn contributes one BM25 document, independent of its page count.
    const terms = this.extractTerms(obs, turnText);
    if (layer === "memory" && obs.narrative) terms.push(memoryContentTerm(obs.narrative));
    let termCount = 0;
    // Compact the owned token array in place. Only previously read slots are reused.
    let unique = 0;
    for (const term of terms) {
      let postings = this.invertedIndex.get(term);
      if (!postings) {
        postings = new Postings(term);
        this.invertedIndex.set(term, postings);
        this.vocabulary?.add(term);
        this.addPath(term);
      }
      const prior = postings.get(obs.id);
      if (prior === undefined) terms[unique++] = postings.term;
      postings.set(obs.id, (prior ?? 0) + 1);
      if (!term.startsWith(COMPONENT)) termCount++;
    }
    terms.length = unique;
    if (!termCount) termCount = unique;
    this.entries.set(obs.id, {
      obsId: obs.id,
      sessionId: obs.sessionId,
      termCount,
      layer,
      timestamp: obs.timestamp,
      agentId: obs.agentId ?? null,
      project,
      [termsKey]: terms,
      [slotKey]: 0,
    });
    this.totalDocLength += termCount;
  }

  watchRevision(id: string): SearchIndexRevision {
    const generation = this.revisionGeneration;
    const entry = this.entries.get(id);
    if (entry) {
      return {
        isCurrent: () => this.revisionGeneration === generation && this.entries.get(id) === entry,
        release: () => {},
      };
    }
    // Only absent IDs need a lease: retaining deleted-ID tombstones would grow
    // forever, while one shared absent epoch would cancel unrelated writes.
    let slot = this.absentRevisions.get(id);
    if (!slot) {
      slot = { token: {}, readers: 0 };
      this.absentRevisions.set(id, slot);
    }
    slot.readers++;
    const token = slot.token;
    let released = false;
    return {
      isCurrent: () => !released && this.revisionGeneration === generation &&
        this.entries.get(id) === undefined && slot.token === token,
      release: () => {
        if (released) return;
        released = true;
        slot.readers--;
        if (slot.readers === 0 && this.absentRevisions.get(id) === slot) this.absentRevisions.delete(id);
      },
    };
  }

  private invalidateAbsentRevision(id: string): void {
    const slot = this.absentRevisions.get(id);
    if (slot) slot.token = {};
  }

  invalidateRevision(id: string): void {
    this.invalidateAbsentRevision(id);
    const entry = this.entries.get(id);
    if (entry) this.entries.set(id, { ...entry });
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  sessionOf(id: string): string | undefined {
    return this.entries.get(id)?.sessionId;
  }

  timestampOf(id: string): string | undefined {
    return this.entries.get(id)?.timestamp;
  }

  scopeFilter(project?: string, agentId?: string): ((id: string) => boolean) | undefined {
    if (!project && !agentId) return undefined;
    return (id) => {
      const entry = this.entries.get(id);
      // Missing metadata on older indexes and vector-only rows must fall through
      // to the authoritative record checks. A null owner is known to be untagged.
      if (!entry) return true;
      if (agentId && entry.agentId !== undefined && entry.agentId !== agentId) return false;
      return !project || entry.project === undefined || entry.project === project;
    };
  }

  layerOf(id: string): SearchResultLayer | undefined {
    return this.entries.get(id)?.layer;
  }

  countMissingDocuments(hasDocument: (id: string) => boolean, since?: string | null, activeIds?: ReadonlySet<string>): number {
    const cutoff = typeof since === "string" ? Date.parse(since) : Number.NaN;
    let missing = 0;
    for (const entry of this.entries.values()) {
      if (entry.layer !== "observation" && entry.layer !== "memory") continue;
      if (Number.isFinite(cutoff) && !(Date.parse(entry.timestamp ?? "") > cutoff) && !activeIds?.has(entry.obsId)) continue;
      if (!hasDocument(entry.obsId)) missing++;
    }
    return missing;
  }

  observationCountsBySession(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const entry of this.entries.values()) {
      if (entry.layer !== "observation") continue;
      counts.set(entry.sessionId, (counts.get(entry.sessionId) ?? 0) + 1);
    }
    return counts;
  }

  documentKindCounts(): { memories: number; lessons: number } {
    let memories = 0;
    let lessons = 0;
    for (const entry of this.entries.values()) {
      if (entry.layer === "memory") memories++;
      else if (entry.layer === "lesson") lessons++;
    }
    return { memories, lessons };
  }

  remove(id: string): void {
    this.invalidateAbsentRevision(id);
    const entry = this.entries.get(id);
    if (!entry) return;

    const terms = entry[termsKey];
    if (terms) {
      for (const term of terms) {
        const postingList = this.invertedIndex.get(term);
        if (postingList) {
          postingList.delete(id);
          if (postingList.size === 0) {
            this.invertedIndex.delete(term);
            this.vocabulary?.remove(term);
            const name = fileName(this.pathKey(term));
            const paths = this.pathsByName.get(name);
            if (paths === term || (paths instanceof Set && paths.delete(term) && !paths.size)) {
              this.pathsByName.delete(name);
            }
          }
        }
      }
    }

    this.totalDocLength = Math.max(0, this.totalDocLength - entry.termCount);
    this.entries.delete(id);
  }

  memoryContentCandidates(content: string): Iterable<string> {
    return this.invertedIndex.get(memoryContentTerm(content))?.keys() ?? [];
  }

  search(
    query: string,
    limit = 20,
    targetLayer: SearchLayer = "all",
    accepts?: (obsId: string) => boolean,
  ): Array<{ obsId: string; sessionId: string; score: number }> {
    const original = queryKeywords(query);
    const focus = focusQuestion(query, original);
    const keywords = focus?.keywords ?? original;
    const text = keywords.length ? keywords.join(" ") : query;
    const results = this.searchTerms(text, limit, targetLayer, accepts, query, focus?.likely);
    return keywords.length === 1 && results.length === 0 && limit > 0
      ? this.searchTerms(query, limit, targetLayer, accepts)
      : results;
  }

  canSearchLiteralFallback(query: string): boolean {
    return queryKeywords(query).length === 1;
  }

  searchLiteralFallback(query: string, limit: number, targetLayer: SearchLayer, accepts?: (obsId: string) => boolean) {
    return this.canSearchLiteralFallback(query)
      ? this.searchTerms(query, limit, targetLayer, accepts)
      : [];
  }

  private searchTerms(
    text: string,
    limit: number,
    targetLayer: SearchLayer,
    accepts?: (obsId: string) => boolean,
    original = text,
    likely?: LikelyRole,
  ): Array<{ obsId: string; sessionId: string; score: number }> {
    const pathKey = this.completeSpacedPaths ? spacedPathKey(original) : undefined;
    const pathSuffixes = pathKey ? [...this.matchingPaths(pathKey)] : [];
    const literalPath = pathKey && (this.invertedIndex.has(pathKey) || pathSuffixes.length) ? pathKey : undefined;
    const rawTerms = literalPath ? [literalPath] : this.tokenize(text);
    const fileKey = literalPath ? undefined : queryFilenameKey(original);
    const files = fileKey && this.invertedIndex.get(fileKey);
    if (!rawTerms.length && !files) return [];

    const N = this.entries.size;
    if (N === 0) return [];
    const avgDocLen = this.totalDocLength / N;

    const queryTerms = new Map<string, { weight: number; slashPhrase: boolean }>();
    for (const raw of rawTerms) {
      const term = !literalPath && isFileToken(raw) ? normalizePath(raw) : raw;
      const prior = queryTerms.get(term);
      if (!prior || prior.weight < 1) queryTerms.set(term, { weight: 1, slashPhrase: isSlashPhrase(raw) });
      else if (raw !== term) prior.slashPhrase = false;
      if (literalPath) continue;
      for (const synonym of getSynonyms(term)) {
        if (!queryTerms.has(synonym)) queryTerms.set(synonym, { weight: 0.7, slashPhrase: false });
      }
    }

    if (likely === "hint") {
      // Visit a zero-weight hint last so it cannot break ties between subject
      // matches. An explicit term like "liked" still owns its stem.
      const key = stem("likely");
      if (rawTerms.indexOf(key) === rawTerms.lastIndexOf(key) && queryTerms.delete(key)) {
        queryTerms.set(key, { weight: 0, slashPhrase: false });
      }
    }

    // Spelling alone breaks ties with "liked" without adding any score.
    const exact = likely === "flag" ? this.invertedIndex.get(LITERAL_LIKELY) : undefined;
    type Hit = [obsId: string, score: number];
    const byScore = (a: Hit, b: Hit) => b[1] - a[1] || (exact ? Number(exact.has(b[0])) - Number(exact.has(a[0])) : 0);
    const batch = Number.isSafeInteger(limit) && limit > 0 ? 2 * limit : Infinity;
    const hits: Hit[] = [];
    let cutoff = -Infinity;
    const rank = (score: number, obsId: string) => {
      if (accepts && !accepts(obsId)) return;
      // Only flag questions can win a tie at the numeric cutoff.
      if (score <= cutoff && (!exact || byScore([obsId, score], hits[limit - 1]) >= 0)) return;
      hits.push([obsId, score]);
      if (hits.length === batch) {
        hits.sort(byScore);
        hits.length = limit;
        cutoff = hits[limit - 1][1];
      }
    };

    // A single term produces disjoint exact and partial hits. Select the best
    // as they arrive instead of accumulating a score for every match.
    const single = queryTerms.size === 1 && !files && !accepts && !likely;
    const matched: IndexEntry[] = [];
    const scores: number[] = [];
    // Reuse a slot only when this query put the same entry there. Score arrays
    // are query-local and complete before a filter can run another search.
    const addScore = (entry: IndexEntry, value: number) => {
      const slot = entry[slotKey];
      if (matched[slot] === entry) {
        scores[slot] += value;
      } else {
        entry[slotKey] = matched.length;
        matched.push(entry);
        scores.push(value);
      }
    };

    const idf = (df: number) => Math.log((N - df + 0.5) / (df + 0.5) + 1);
    const scoreMatch = (obsId: string, tf: number, termWeight: number, literalFile = false): void => {
      const entry = this.entries.get(obsId)!;
      if (!matchesSearchLayer(obsId, entry.sessionId, targetLayer, entry.layer)) return;
      const denominator = tf + this.k1 * (1 - this.b + this.b * (entry.termCount / avgDocLen));
      const normalized = tf * (this.k1 + 1) / denominator;
      // BM25's term frequency factor is bounded by k1 + 1. For a filename
      // lookup, one literal hit must beat even a much shorter completion.
      const relevance = literalFile ? this.k1 + 1 + normalized : normalized;
      if (single) rank(termWeight * relevance, obsId);
      else addScore(entry, termWeight * relevance);
    };

    for (const [term, { weight, slashPhrase }] of queryTerms) {
      // A scope filter can still reject the subject hits and need the fallback.
      if (weight === 0 && !accepts && limit > 0 && scores.length >= limit) continue;
      const bareFile = queryTerms.size === 1 && FILE_TERM.test(term) && !term.includes("/");
      const matchingDocs = this.invertedIndex.get(term);
      if (matchingDocs) {
        const termWeight = idf(matchingDocs.size) * weight;
        matchingDocs.forEach((tf, obsId) => scoreMatch(obsId, tf, termWeight, bareFile || slashPhrase));
      }

      let partialFrequencies: Map<string, number> | undefined;
      if (slashPhrase && !SLASH_VERSION.test(term)) {
        partialFrequencies = new Map();
        for (const id of this.slashWordMatches(term)) {
          if (!matchingDocs?.has(id)) partialFrequencies.set(id, 1);
        }
      }
      const basenameHits = bareFile ? new Set<string>() : undefined;
      for (const indexTerm of literalPath ? pathSuffixes : this.relatedTerms(term, slashPhrase)) {
        const basename = bareFile && fileName(this.pathKey(indexTerm)) === term;
        const obsIds = this.invertedIndex.get(indexTerm)!;
        // Borrow one unfiltered completion. Copy it before combining frequencies.
        if (!partialFrequencies && !matchingDocs && !bareFile && !slashPhrase) {
          partialFrequencies = obsIds;
          continue;
        }
        if (!partialFrequencies || partialFrequencies instanceof Postings) {
          partialFrequencies = new Map(partialFrequencies);
        }
        for (const [obsId, tf] of obsIds) {
          if (matchingDocs?.has(obsId)) continue;
          if (basename) basenameHits!.add(obsId);
          else if (basenameHits?.has(obsId)) continue;
          partialFrequencies.set(obsId, Math.max(partialFrequencies.get(obsId) ?? 0, tf));
        }
      }
      // Count each document once, even if several paths or completions match.
      if (!partialFrequencies?.size) continue;
      const partialDf = (matchingDocs?.size ?? 0) + partialFrequencies.size;
      const partialWeight = idf(partialDf) * 0.5 * weight;
      partialFrequencies.forEach((tf, obsId) => scoreMatch(obsId, tf, partialWeight, basenameHits?.has(obsId)));
    }

    if (files) {
      // One file can tokenize into many words. Bound the whole query by
      // the largest possible IDF per term, including synonyms.
      const weight = idf(1) * Math.max(1, queryTerms.size);
      for (const id of files.keys()) scoreMatch(id, 1, weight, true);
    }

    const flag = likely === "flag" ? this.invertedIndex.get(FLAG_LIKELY) : undefined;
    if (flag) {
      // A plain question scores each term at most once. One common offset
      // above the BM25 bound preserves the ranking between flag policies.
      const bonus = idf(1) * queryTerms.size * (this.k1 + 1);
      for (const id of flag.keys()) {
        const entry = this.entries.get(id)!;
        if (matchesSearchLayer(id, entry.sessionId, targetLayer, entry.layer)) {
          addScore(entry, bonus);
        }
      }
    }

    for (let i = 0; i < matched.length; i++) rank(scores[i], matched[i].obsId);
    return hits.sort(byScore).slice(0, limit).map(([obsId, score]) => ({
      obsId, sessionId: this.entries.get(obsId)!.sessionId, score,
    }));
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.revisionGeneration = {};
    this.absentRevisions.clear();
    this.entries.clear();
    this.invertedIndex.clear();
    this.pathsByName.clear();
    this.legacyFileStems = false;
    this.completeSpacedPaths = true;
    this.totalDocLength = 0;
    this.vocabulary = undefined;
  }

  restoreFrom(other: SearchIndex): void {
    this.revisionGeneration = {};
    this.absentRevisions.clear();
    this.entries = new Map(
      Array.from(other.entries, ([k, v]) => [k, { ...v, [termsKey]: v[termsKey]?.slice() }]),
    );
    this.invertedIndex = new Map(Array.from(other.invertedIndex, ([term, ids]) => [term, new Postings(term, ids)]));
    this.totalDocLength = other.totalDocLength;
    this.legacyFileStems = other.legacyFileStems;
    this.completeSpacedPaths = other.completeSpacedPaths;
    this.pathsByName.clear();
    for (const term of this.invertedIndex.keys()) this.addPath(term);
    this.vocabulary = undefined;
  }

  serialize(): string {
    const entries = Array.from(this.entries.entries());
    const inverted = Array.from(this.invertedIndex, ([term, ids]) => [term, Array.from(ids.keys())]);
    const docTerms = entries.map(([id, entry]) => [
      id, entry[termsKey]!.map(term => [term, this.invertedIndex.get(term)!.get(id)!]),
    ]);
    return JSON.stringify({
      v: this.legacyFileStems ? 3 : this.completeSpacedPaths ? 6 : 5,
      entries,
      inverted,
      docTerms,
      totalDocLength: this.totalDocLength,
    });
  }

  static deserialize(json: string): SearchIndex {
    try {
      const idx = new SearchIndex();
      const data = JSON.parse(json);
      if (!data?.entries || !data?.inverted || !data?.docTerms) return idx;
      // Older snapshots split hyphens and stemmed file extensions (.ts became .t).
      idx.legacyFileStems = (data.v ?? 0) < 4;
      idx.completeSpacedPaths = data.v >= 6 || data.entries.length === 0;
      for (const [key, val] of data.entries) {
        if (!Number.isSafeInteger(val.termCount) || val.termCount < 0 || idx.entries.has(key)) return new SearchIndex();
        idx.totalDocLength += val.termCount;
        idx.entries.set(key, {
          obsId: key,
          sessionId: val.sessionId,
          termCount: val.termCount,
          layer: isSearchResultLayer(val.layer) ? val.layer : getSearchResultLayer(key, val.sessionId),
          timestamp: val.timestamp,
          agentId: val.agentId,
          project: val.project,
          [termsKey]: undefined,
          [slotKey]: 0,
        });
      }
      // The inverted lists determine tie order. Fill frequencies from the
      // reverse lists without changing that order, rejecting incomplete pairs.
      let missing = 0;
      for (const [term, ids] of data.inverted) {
        if (!Array.isArray(ids) || idx.invertedIndex.has(term)) return new SearchIndex();
        const postings = new Postings(term);
        for (const id of ids) postings.set(id, 0);
        if (postings.size !== ids.length) return new SearchIndex();
        missing += ids.length;
        idx.invertedIndex.set(term, postings);
        idx.addPath(term);
      }
      let restored = 0;
      for (const [id, counts] of data.docTerms) {
        const entry = idx.entries.get(id);
        if (!entry || entry[termsKey] || !Array.isArray(counts)) return new SearchIndex();
        // Every posting must be filled exactly once by a known, nonempty document.
        if (counts.length && !entry.termCount) return new SearchIndex();
        const terms = new Array<string>(counts.length);
        for (let i = 0; i < counts.length; i++) {
          const [term, count] = counts[i];
          const postings = idx.invertedIndex.get(term);
          if (postings?.get(id) !== 0 || !Number.isSafeInteger(count) || count <= 0) return new SearchIndex();
          postings.set(id, count);
          terms[i] = postings.term;
        }
        missing -= counts.length;
        entry[termsKey] = terms;
        restored++;
        if (data.v !== 4) continue;
        // v4 stemmed the entire slash token. Keep that lookup confined to
        // old postings, even when new files are added after restore.
        for (const [term, count] of counts) {
          if (!/[/\\]/.test(term) || FILE_TERM.test(term)) continue;
          const key = SLASH_VERSION.test(term) ? slashKey(term) : V4_STEM + normalizePath(term);
          let aliases = idx.invertedIndex.get(key);
          if (!aliases) {
            aliases = new Postings(key);
            idx.invertedIndex.set(key, aliases);
          }
          if (!aliases.has(id)) terms.push(aliases.term);
          aliases.set(id, count);
        }
      }
      if (missing || restored !== idx.entries.size) return new SearchIndex();
      return idx;
    } catch {
      return new SearchIndex();
    }
  }

  private extractTerms(obs: CompressedObservation, turnText?: string): string[] {
    const parts = [
      obs.title,
      obs.subtitle || "",
      obs.narrative,
      ...obs.facts,
      ...obs.concepts,
    ];
    if (this.options.indexType !== false) parts.push(obs.type);
    if (turnText) parts.push(turnText);
    if (!turnText && obs.source?.userPrompt) {
      parts.push(promptForSearch(obs.source));
    }
    if (!turnText && obs.source?.assistantResponse) {
      parts.push(
        obs.source.assistantResponse.slice(0, ASSISTANT_RESPONSE_TERM_CAP),
      );
    }
    if (
      obs.source?.toolName === "conversation" &&
      typeof obs.source.toolOutput === "string"
    ) {
      parts.push(obs.source.toolOutput.slice(0, TOOL_OUTPUT_TERM_CAP));
    }
    const prose = parts.join("\n");
    const terms = this.tokenize(prose, "prose");
    if (!this.legacyFileStems && /\p{N}/u.test(prose)) {
      // Keep field boundaries. A qualifier can end a version in prose
      // ("HTTP 2.0-compatible"), but a filename or path must match literally.
      const words = prose.normalize("NFKC").replace(TOKEN_SEPARATORS, "\n");
      for (const [, name, separator, version, qualifier] of words.matchAll(PROSE_VERSION)) {
        if (separator === "/" && !qualifier) continue; // Already indexed by addPathTerms.
        terms.push(slashKey(`${name.toLowerCase()}/${version}`));
      }
    }
    if (!obs.files.length) return terms;
    const files = this.tokenize(obs.files.join(" "), "files");
    if (!this.legacyFileStems) {
      for (const path of obs.files) {
        if (typeof path !== "string") continue;
        const key = extensionlessKey(normalizeKeywordText(fileName(path)));
        if (key) files.push(key);
        const intact = spacedPathKey(path);
        if (intact) files.push(intact);
      }
    }
    return terms.concat(files);
  }

  private tokenize(text: string, source: TokenSource = "query"): string[] {
    if (this.legacyFileStems) text = text.replaceAll("-", " ");
    const out: string[] = [];
    const normalized = normalizeKeywordText(text).toLowerCase();
    const flag = source === "prose" && mentionsLikelyFlag(normalized, text);
    if (flag) out.push(FLAG_LIKELY);
    for (const word of splitTokens(normalized)) {
      if (word.length < 2 && !hasCjk(word)) continue;
      if (!isFileToken(word) || this.legacyFileStems) {
        addWord(out, word, source === "files" && !this.legacyFileStems ? COMPONENT : "");
        if (word === "likely" && source === "prose" && !flag) out.push(LITERAL_LIKELY);
      } else if (source === "query") {
        // Keep ./ and backslashes until scoring can distinguish an explicit path.
        out.push(word);
      } else {
        addPathTerms(out, word, source === "prose");
      }
    }
    return out;
  }

  private pathKey(term: string): string {
    if (term.startsWith(SPACED_PATH)) return term.slice(SPACED_PATH.length);
    if (!this.legacyFileStems) return term;
    const path = term.replaceAll("\\", "/");
    // In v3 a trailing period prevented the extension from being stemmed.
    if (!path.endsWith(".")) return path;
    const literal = stripTrailingPeriods(path);
    return FILE_TERM.test(literal) ? stem(literal) : path;
  }

  private addPath(term: string): void {
    const path = this.pathKey(term);
    const name = fileName(path);
    if (name === path || (!FILE_TERM.test(name) && !term.startsWith(SPACED_PATH))) return;
    const paths = this.pathsByName.get(name);
    if (!paths) this.pathsByName.set(name, term);
    else if (typeof paths === "string") this.pathsByName.set(name, new Set([paths, term]));
    else paths.add(term);
  }

  // A slash can also join words. Require every word in the same document, with
  // no prefix matches that would turn a common directory into a keyword hit.
  private *slashWordMatches(term: string): Iterable<string> {
    const parts = term.split("/");
    if (parts.some(part => part.length < 2)) return;
    const words = new Set(this.tokenize(parts.join(" ")));
    if (words.size < 2) return;
    const postings: Map<string, number>[] = [];
    for (const word of words) {
      const ids = this.invertedIndex.get(word);
      if (!ids) return;
      postings.push(ids);
    }
    const smallest = postings.reduce((a, b) => a.size <= b.size ? a : b);
    for (const id of smallest.keys()) {
      if (postings.every(ids => ids.has(id))) yield id;
    }
  }

  private *matchingPaths(term: string): Iterable<string> {
    const query = this.pathKey(term);
    // One reverse lookup per filename, regardless of the depth of the path.
    const paths = this.pathsByName.get(fileName(query));
    if (!paths) return;
    const suffix = "/" + query;
    for (const path of typeof paths === "string" ? [paths] : paths) {
      if (path === term) continue;
      const normalized = this.pathKey(path);
      if (normalized === query || normalized.endsWith(suffix)) yield path;
    }
  }

  private *relatedTerms(term: string, slashPhrase: boolean): Iterable<string> {
    if (slashPhrase || !term.includes("/")) {
      const key = slashPhrase ? slashKey(term) : COMPONENT + term;
      if (this.invertedIndex.has(key)) yield key;
    }
    if (FILE_TERM.test(term)) yield* this.matchingPaths(term);
    if (term.includes("/") && !FILE_TERM.test(term)) {
      const key = V4_STEM + stem(term);
      if (this.invertedIndex.has(key)) yield key;
    }
    const version = slashPhrase && SLASH_VERSION.test(term);
    if (term.includes("/") && !version) return;
    this.vocabulary ??= new PrefixVocabulary(this.invertedIndex.keys());
    // Only prose has slash aliases. A dot boundary keeps HTTP/2 apart from HTTP/20.
    if (version) {
      yield* this.vocabulary.completions(slashKey(term) + ".");
      return;
    }
    yield* this.vocabulary.completions(term);
    yield* this.vocabulary.completions(COMPONENT + term);
  }
}
