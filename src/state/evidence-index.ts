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
  const source = text.normalize("NFC").toLowerCase();
  // Non-ASCII punctuation alone does not require Unicode word matching or CJK segmentation.
  if (!/(?!\p{ASCII})[\p{L}\p{M}\p{N}]/u.test(source)) return source.match(/[a-z0-9]+/g) ?? [];
  const tokens = source.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? [];
  return hasCjk(text) ? tokens.flatMap(term => hasCjk(term) ? segmentCjk(term) : [term]) : tokens;
}

function normalize(word: string): string {
  return word.length <= 64 && /^[a-z]+$/.test(word) ? stem(word) : word;
}

type Block = { data: Uint32Array; width: 1 | 2 };

// One word holds a 24-bit position and an 8-bit count. Widen just this
// term when either value no longer fits, including across batch boundaries.
function appendBlock(rows: number[], prefix?: Block): Block {
  let width: 1 | 2 = prefix?.width ?? 1;
  if (width === 1) {
    for (let i = 0; i < rows.length; i += 2) {
      if (rows[i] >= 2 ** 24 || rows[i + 1] > 255) {
        width = 2;
        break;
      }
    }
  }
  const previous = prefix ? prefix.data.length / prefix.width : 0;
  const data = new Uint32Array(width * (previous + rows.length / 2));
  if (prefix?.width === width) data.set(prefix.data);
  else if (prefix) {
    for (let i = 0; i < previous; i++) {
      data[2 * i] = prefix.data[i] >>> 8;
      data[2 * i + 1] = prefix.data[i] & 255;
    }
  }
  if (width === 2) data.set(rows, 2 * previous);
  else {
    for (let i = 0; i < rows.length; i += 2) {
      data[previous + i / 2] = (rows[i] << 8) | rows[i + 1];
    }
  }
  return { data, width };
}

// Build one index per authorized corpus. User turns are a second field of the
// same document, never additional results or inferred from inline role labels.
export class EvidenceIndex {
  private readonly postings: Map<string, number[] | Block>;
  private readonly stride: 2 | 3;
  private readonly canScan: boolean;
  private readonly lengths: Uint32Array;
  private readonly meanLength: number;
  private readonly norms: Float64Array;
  private readonly scores: Float64Array;
  private readonly touched: Uint32Array;
  private readonly docs: { id: string; content: string }[] = [];

  constructor(sources: readonly EvidenceDocument[], indexText?: (content: string, index: number) => string) {
    // Omit the user-count column for plain documents. Mixed corpora share one layout.
    const stride = sources.some(source => source.userTurns?.length) ? 3 : 2;
    this.stride = stride;
    this.canScan = !indexText;
    const postings = new Map<string, number[]>();
    const compact = stride === 2 && sources.length >= 1024;
    const blockSize = Math.max(8192, Math.ceil(sources.length / 14));
    const packed = new Map<string, Block>();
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
            rows = postings.get(term);
            if (!rows) postings.set(term, rows = []);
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
      this.lengths[doc] = add(indexText ? indexText(source.content, doc) : source.content, "total");
      for (const turn of source.userTurns ?? []) add(turn, "user");
      // Bound the temporary arrays for frequent terms without copying the entire
      // index at once. Keep their identity because the token cache holds references.
      const last = doc + 1 === sources.length;
      if (compact && (last || (doc + 1) % blockSize === 0)) {
        for (const [term, rows] of postings) {
          if (!rows.length || (rows.length < 256 && !(last && packed.has(term)))) continue;
          packed.set(term, appendBlock(rows, packed.get(term)));
          rows.length = 0;
        }
      }
    }
    this.postings = postings;
    for (const [term, block] of packed) this.postings.set(term, block);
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
    let matched = 0, dense = false;
    const boost = /\b(you|your)\b/i.test(query) ? 1 : 3;
    for (const term of new Set((keys.length ? keys : raw).map(normalize))) {
      const entry = this.postings.get(term);
      if (!entry) continue;
      const rows = Array.isArray(entry) ? entry : entry.data;
      const packed = !Array.isArray(entry) && entry.width === 1;
      let frequency = packed ? rows.length : rows.length / stride;
      if (allowed) {
        frequency = 0;
        if (packed) {
          for (let i = 0; i < rows.length; i++) frequency += allowed[rows[i] >>> 8];
        } else {
          for (let i = 0; i < rows.length; i += stride) frequency += allowed[rows[i]];
        }
        if (!frequency) continue;
      }
      const idf = Math.log((size + 1) / (frequency + 0.5));
      const weight = idf ** 1.25 * (modifiers.has(term) || /^\d{1,2}$/.test(term) ? 1 / 3 : 1);
      if (packed) {
        // With broad terms, a sequential scan costs less than recording every match.
        // An indexText projection can give identical source strings different first matches.
        if (this.canScan && (frequency >= scores.length / 10 || matched >= scores.length / 6)) dense = true;
        const norms = this.norms;
        if (dense && !allowed) {
          for (let i = 0; i < rows.length; i++) {
            const word = rows[i], doc = word >>> 8, total = word & 255;
            scores[doc] += weight * (total / (total + norms[doc]));
          }
          continue;
        }
        for (let i = 0; i < rows.length; i++) {
          const word = rows[i], doc = word >>> 8, total = word & 255;
          if (allowed && !allowed[doc]) continue;
          const norm = allowed ? 0.3 + 0.9 * this.lengths[doc] / mean : norms[doc];
          if (!dense && scores[doc] === 0) touched[matched++] = doc;
          scores[doc] += weight * (total / (total + norm));
        }
        continue;
      }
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
    let cutoff = 0;
    const best: number[] = [];
    const batch = Math.ceil(limit * 1.5);
    if (dense) matched = scores.length;
    for (let i = 0; i < matched; i++) {
      const doc = dense ? i : touched[i];
      const score = scores[doc];
      if (score < cutoff) {
        // Dense scores are contiguous. Skip a run without rechecking the
        // document mapping, but keep equal scores for the content tie-break.
        if (dense) {
          while (i + 1 < matched && scores[i + 1] < cutoff) i++;
        }
        continue;
      }
      if (score === cutoff && (score === 0 || order(doc, best[limit - 1]) >= 0)) continue;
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
    if (dense) scores.fill(0);
    else for (let i = 0; i < matched; i++) scores[touched[i]] = 0;
    return hits;
  }
}
