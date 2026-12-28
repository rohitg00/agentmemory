import { hasCjk, segmentCjk } from "./cjk-segmenter.js";
import { stem } from "./stemmer.js";

export interface EvidenceDocument {
  id: string;
  content: string;
  userTurns?: readonly string[];
}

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
  private readonly stride: 2 | 3;
  private readonly lengths: Uint32Array;
  private readonly meanLength: number;
  private readonly norms: Float64Array;
  private readonly scores: Float64Array;
  private readonly touched: Uint32Array;
  private readonly docs: { id: string; content: string }[] = [];

  constructor(sources: readonly EvidenceDocument[]) {
    // Omit the user-count column for plain documents. Mixed corpora share one layout.
    const stride = sources.some(source => source.userTurns?.length) ? 3 : 2;
    this.stride = stride;
    this.scores = new Float64Array(sources.length);
    this.touched = new Uint32Array(sources.length);
    const cache = new Map<string, number[]>();
    const ids = new Set<string>();
    this.lengths = new Uint32Array(sources.length);
    for (const [doc, source] of sources.entries()) {
      if (ids.has(source.id)) throw new Error("Duplicate evidence source");
      ids.add(source.id);
      this.docs.push({ id: source.id, content: source.content });
      const add = (text: string, field: "total" | "user") => {
        const offset = field === "total" ? 1 : 2;
        const tokens = words(text);
        for (const token of tokens) {
          let rows = cache.get(token);
          if (!rows) {
            const term = normalize(token);
            rows = this.postings.get(term);
            if (!rows) this.postings.set(term, rows = []);
            if (cache.size < 65536) cache.set(token, rows);
          }
          if (!rows.length || rows[rows.length - stride] !== doc) {
            if (stride === 3) rows.push(doc, 0, 0);
            else rows.push(doc, 0);
          }
          rows[rows.length - stride + offset]++;
        }
        return tokens.length;
      };
      this.lengths[doc] = add(source.content, "total");
      for (const turn of source.userTurns ?? []) add(turn, "user");
    }
    this.meanLength = this.lengths.reduce((a, b) => a + b, 0) / sources.length || 1;
    this.norms = Float64Array.from(this.lengths, length => 0.3 + 0.9 * length / this.meanLength);
  }

  search(query: string, limit: number, include?: (sourceIndex: number) => boolean) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid evidence limit");
    // Count only the requested subset in BM25 statistics, as if it had a separate index.
    let size = this.docs.length, mean = this.meanLength;
    let allowed: Uint8Array | undefined;
    if (include) {
      allowed = new Uint8Array(size);
      let count = 0, total = 0;
      for (let i = 0; i < size; i++) {
        if (!include(i)) continue;
        allowed[i] = 1;
        count++;
        total += this.lengths[i];
      }
      if (!count) return [];
      size = count;
      mean = total / count || 1;
    }
    const raw = words(query);
    const keys = raw.filter(w => !stop.has(w) && (w.length > 1 || /\d/.test(w) || hasCjk(w)));
    const { scores, stride, touched } = this;
    let matched = 0;
    const boost = /\b(you|your)\b/i.test(query) ? 1 : 3;
    for (const term of new Set((keys.length ? keys : raw).map(normalize))) {
      const rows = this.postings.get(term);
      if (!rows) continue;
      let frequency = rows.length / stride;
      if (allowed) {
        frequency = 0;
        for (let i = 0; i < rows.length; i += stride) frequency += allowed[rows[i]];
        if (!frequency) continue;
      }
      const idf = Math.log((size + 1) / (frequency + 0.5));
      const weight = idf ** 1.25 * (modifiers.has(term) || /^\d{1,2}$/.test(term) ? 1 / 3 : 1);
      for (let i = 0; i < rows.length; i += stride) {
        const doc = rows[i], total = rows[i + 1], user = stride === 3 ? rows[i + 2] : 0;
        if (allowed && !allowed[doc]) continue;
        const norm = allowed ? 0.3 + 0.9 * this.lengths[doc] / mean : this.norms[doc];
        // Saturate each field independently so a lengthy reply cannot drown out a short user statement.
        const contribution = total / (total + norm) + (user ? boost * user / (user + 1.2) : 0);
        if (scores[doc] === 0) touched[matched++] = doc;
        scores[doc] += weight * contribution;
      }
    }
    const docs = this.docs;
    const order = (a: number, b: number) => scores[b] - scores[a] ||
      (docs[a].content < docs[b].content ? -1 : docs[a].content > docs[b].content ? 1 : 0);
    // Prune only after every term has contributed. A later tie can win by
    // content, but identical hits retain the order in which they first matched.
    let cutoff = -Infinity;
    const best: number[] = [];
    const batch = Math.ceil(limit * 1.5);
    for (let i = 0; i < matched; i++) {
      const doc = touched[i];
      if (scores[doc] < cutoff || (scores[doc] === cutoff && order(doc, best[limit - 1]) >= 0)) continue;
      best.push(doc);
      if (best.length === batch) {
        best.sort(order);
        best.length = limit;
        cutoff = scores[best[limit - 1]];
      }
    }
    best.sort(order);
    if (best.length > limit) best.length = limit;
    const hits = best.map(i => ({ id: docs[i].id, content: docs[i].content, score: scores[i] }));
    for (let i = 0; i < matched; i++) scores[touched[i]] = 0;
    return hits;
  }
}
