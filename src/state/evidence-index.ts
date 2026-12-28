import { hasCjk, segmentCjk } from "./cjk-segmenter.js";
import { stem } from "./stemmer.js";

export interface EvidenceDocument {
  id: string;
  content: string;
  userTurns?: readonly string[];
}

// Each posting stores a document index followed by total and user term counts.
const POSTING_SIZE = 3;

const stop = new Set((
  "a an the about of or and on in at to from by up as is are was were will would could should " +
  "can may might have has had having being been do does did be for before after between than " +
  "since during until when which what who why where how that those this these there here then " +
  "i my me we our us you your him his her she it its them their they not no any if so am with " +
  "much many ever all both some more most least such just out into over under other every " +
  "get got yet also around now last ago first recently different long name own put thing things tell"
).split(" "));

// Count and time words often describe the requested answer rather than its subject.
const modifiers = new Set((
  "time day week month year yesterday today tomorrow recent earlier earliest late latest " +
  "current currently past next previous various few several order total number mention " +
  "one two three four five six seven eight nine ten something"
).split(" ").map(stem));

function words(text: string): string[] {
  const tokens = text.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [];
  return hasCjk(text) ? tokens.flatMap(term => hasCjk(term) ? segmentCjk(term) : [term]) : tokens;
}

function normalize(word: string): string {
  return word.length <= 64 && /^[a-z]+$/.test(word) ? stem(word) : word;
}

// Build one index per authorized corpus. User turns are a second field of the
// same document, never additional results or inferred from inline role labels.
export class EvidenceIndex {
  private readonly postings = new Map<string, number[]>();
  private readonly norms: number[];
  private readonly scores: Float64Array;
  private readonly docs: { id: string; content: string }[] = [];

  constructor(sources: readonly EvidenceDocument[]) {
    this.scores = new Float64Array(sources.length);
    const cache = new Map<string, string>();
    const ids = new Set<string>();
    const lengths: number[] = [];
    for (const [doc, source] of sources.entries()) {
      if (ids.has(source.id)) throw new Error("Duplicate evidence source");
      ids.add(source.id);
      this.docs.push({ id: source.id, content: source.content });
      const add = (text: string, field: "total" | "user") => {
        const offset = field === "total" ? 1 : 2;
        const tokens = words(text);
        for (const token of tokens) {
          let term = cache.get(token);
          if (term === undefined) {
            term = normalize(token);
            if (cache.size < 65536) cache.set(token, term);
          }
          let rows = this.postings.get(term);
          if (!rows) this.postings.set(term, rows = []);
          if (!rows.length || rows[rows.length - POSTING_SIZE] !== doc) rows.push(doc, 0, 0);
          rows[rows.length - POSTING_SIZE + offset]++;
        }
        return tokens.length;
      };
      lengths.push(add(source.content, "total"));
      for (const turn of source.userTurns ?? []) add(turn, "user");
    }
    const mean = lengths.reduce((a, b) => a + b, 0) / lengths.length || 1;
    this.norms = lengths.map(n => 0.3 + 0.9 * n / mean);
  }

  search(query: string, limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid evidence limit");
    const raw = words(query);
    const keys = raw.filter(w => !stop.has(w) && (w.length > 1 || /\d/.test(w) || hasCjk(w)));
    const scores = this.scores;
    const touched: number[] = [];
    const boost = /\b(you|your)\b/i.test(query) ? 1 : 3;
    for (const term of new Set((keys.length ? keys : raw).map(normalize))) {
      const rows = this.postings.get(term);
      if (!rows) continue;
      const idf = Math.log((this.docs.length + 1) / (rows.length / POSTING_SIZE + 0.5));
      const weight = idf ** 1.25 * (modifiers.has(term) || /^\d{1,2}$/.test(term) ? 1 / 3 : 1);
      for (let i = 0; i < rows.length; i += POSTING_SIZE) {
        const doc = rows[i], total = rows[i + 1], user = rows[i + 2];
        // Saturate each field independently so a lengthy reply cannot drown out a short user statement.
        const contribution = total / (total + this.norms[doc]) + boost * user / (user + 1.2);
        if (scores[doc] === 0) touched.push(doc);
        scores[doc] += weight * contribution;
      }
    }
    const docs = this.docs;
    const order = (a: number, b: number) => scores[b] - scores[a] ||
      (docs[a].content < docs[b].content ? -1 : docs[a].content > docs[b].content ? 1 : 0);
    // Prune only after every term has contributed. A later tie can win by
    // content, but identical hits retain the order in which they first matched.
    let cutoff: number | undefined;
    const best: number[] = [];
    for (const doc of touched) {
      if (cutoff !== undefined && order(doc, cutoff) >= 0) continue;
      best.push(doc);
      if (best.length === limit * 2) {
        best.sort(order);
        best.length = limit;
        cutoff = best[limit - 1];
      }
    }
    best.sort(order);
    if (best.length > limit) best.length = limit;
    const hits = best.map(i => ({ ...docs[i], score: scores[i] }));
    for (const i of touched) scores[i] = 0;
    return hits;
  }
}
