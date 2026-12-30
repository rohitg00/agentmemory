import { EvidenceIndex } from "../../../../src/state/evidence-index.js";
import { queryKeywords } from "../../../../src/state/search-index.js";
import { stem } from "../../../../src/state/stemmer.js";
import { VectorIndex } from "../../../../src/state/vector-index.js";
import { sliceUtf16Safe } from "../../../../src/utils/utf16.js";
import { checkedEmbeddings } from "../../adapters/evidence-local.js";
import { encodeEvidence, pairModel, type scorePairs } from "../../adapters/evidence-model.js";
import type { Adapter, Session } from "../../types.js";

const requestTerms = new Set("find help please show memory remember recall image photo picture email saw took see video".split(" ").map(stem));
const months = "january february march april may june july august september october november december".split(" ");

function utcDay(iso?: string) {
  if (!iso) return NaN;
  const ms = Date.parse(iso + "T00:00:00Z");
  // Date.parse can normalize impossible dates into the following month.
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(iso) ? ms / 86_400_000 : NaN;
}

function record(session: Session) {
  const text = session.content.replace(/^ID: [^\n]*(?:\n|$)/, "");
  const header = /^(?:Type: (image|video)\n)?Timestamp: (\d{4}-\d{2}-\d{2}(?=\s|T|$))?/.exec(text);
  return { session, text, kind: header?.[1] ?? "email", day: utcDay(header?.[2]) };
}

const archiveDates = /\b(?:(\d{4}-\d\d-\d\d)|([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}))\b/gi;

function queryDate(question: string) {
  for (const [, iso, name, day, year] of question.matchAll(archiveDates)) {
    if (iso) return utcDay(iso);
    const word = name.toLowerCase().replace(/^sept$/, "sep");
    const month = months.findIndex(m => m === word || m.slice(0, 3) === word) + 1;
    if (month) return utcDay([year, String(month).padStart(2, "0"), day.padStart(2, "0")].join("-"));
  }
  return NaN;
}

const monthNames = new RegExp("\\b(?:" + months.join("|") + ")\\b", "gi");

function period(question: string, day: number) {
  if (!Number.isFinite(day) && question.match(archiveDates)) return { year: NaN, month: NaN };
  const years = new Set(question.match(/\b(?:19|20)\d\d\b/g));
  const names = question.toLowerCase().replace(/\bmay (?:i|we|you|be|have|also|want|need)\b/g, "");
  const found = new Set(names.match(monthNames));
  return {
    year: years.size === 1 ? Number([...years][0]) : NaN,
    month: found.size === 1 ? months.indexOf([...found][0]) : NaN,
  };
}

function sourcePreference(question: string) {
  if (/\b(?:videos?|footage|clips?)\b/i.test(question)) return "video";
  if (/\b(?:photos?|photographs?|images?|pictures?|snapshots?)\b/i.test(question)) return "image";
  if (/\be-?mails?\b/i.test(question)) return "email";
  if (/\b(?:saw|see|seeing|seen|visited|visiting|looked|remember)\b/i.test(question)) return "media";
}

function mediumWeight(preferred: string | undefined, kind: string, exact: number, media: number) {
  if (preferred === kind) return exact;
  return preferred === "media" && kind !== "email" ? media : 1;
}

function proximity(a: number, b: number, days: number) {
  return Number.isFinite(a) && Number.isFinite(b) ? Math.exp(-Math.abs(a - b) / days) : 0;
}

function build(sessions: Session[]) {
  const records = sessions.map(record);
  // Source IDs can encode dates. Only the released text and timestamp should affect ranks or ties.
  const index = new EvidenceIndex(records.map(({ text }, i) => ({ id: String(i), content: text })));
  return { index, records };
}

type Archive = ReturnType<typeof build>;
type Match = { position: number; score: number };

function calendar(question: string, { index, records }: Archive, k: number, day = queryDate(question), preferred = sourcePreference(question)): Match[] {
  if (!Number.isSafeInteger(k) || k < 1) throw new Error("Invalid ATM-Bench retrieval limit");
  const ranked = index.search(question, Math.max(300, k)).map(hit => {
    const position = Number(hit.id);
    const { kind, day: recorded } = records[position];
    const boost = mediumWeight(preferred, kind, 3, 2);
    return { position, recorded, score: hit.score * boost * (1 + proximity(day, recorded, 5)) };
  }).sort((a, b) => b.score - a.score);

  // Multiple independent matches close in time can identify a shared event.
  // Freeze the seed scores so boosting one result never changes the next.
  const anchors = ranked.slice(0, 3);
  const best = anchors[0]?.score ?? 0;
  if (!(best > 0)) return [];
  return ranked.map(hit => {
    let support = 0;
    for (const anchor of anchors) {
      if (anchor !== hit) support += proximity(anchor.recorded, hit.recorded, 3) * anchor.score / best;
    }
    return { position: hit.position, score: hit.score * (1 + 0.3 * support) };
  }).sort((a, b) => b.score - a.score).slice(0, k);
}

function results({ records }: Archive, matches: Match[]) {
  return matches.map(({ position, score }) => {
    const { session } = records[position];
    return { sessionId: session.id, content: session.content, score };
  });
}

export const atmCalendarAdapter: Adapter<Archive> = {
  name: "agentmemory-atm-calendar",
  async init(sessions) {
    return build(sessions);
  },
  async query(question, archive, k) {
    return results(archive, calendar(question, archive, k));
  },
};

// Fuse ranks because BM25 and cosine scores have different scales. Only compare
// dates with the first three matches, before applying any event support.
function fuse(archive: Archive, sparse: Match[], dense: Match[], k: number, { year, month }: ReturnType<typeof period>) {
  const scores = new Map<number, number>();
  for (const [hits, weight] of [[sparse, 0.45], [dense, 0.55]] as const) {
    hits.forEach(({ position }, i) => scores.set(position, (scores.get(position) ?? 0) + weight / (5 + i)));
  }
  const hasPeriod = Number.isFinite(year) || Number.isFinite(month);
  const ranked = Array.from(scores, ([position, score]) => {
    if (!hasPeriod) return { position, score };
    const date = new Date(archive.records[position].day * 86_400_000);
    const boost = 1 + (year === date.getUTCFullYear() ? 0.55 : 0) + (month === date.getUTCMonth() ? 0.65 : 0);
    return { position, score: score * boost };
  }).sort((a, b) => b.score - a.score);
  const anchors = ranked.slice(0, 3);
  for (const hit of ranked) {
    const day = archive.records[hit.position].day;
    let support = 0;
    for (const anchor of anchors) {
      if (anchor !== hit) support += proximity(day, archive.records[anchor.position].day, 3);
    }
    hit.score *= 1 + support / 3;
  }
  return ranked.sort((a, b) => b.score - a.score).slice(0, k);
}

export const atmPairPolicy = {
  model: pairModel, depth: 10, maxTokens: 192,
  method: "Fuse first-page ranks with query terms weighted by inverse document frequency within that page. Leave later records in their original order.",
} as const;

// Give short visual fields space before a lengthy caption can consume the model input.
function pairPassage({ text, kind }: Archive["records"][number]) {
  if (kind === "email") return sliceUtf16Safe(text.replace(/\n+/g, " "), 1240);
  const [head, fields = ""] = text.split("\nCaption: ", 2);
  const [caption, tail = ""] = fields.split("\nOCR: ", 2);
  const [ocr, tags = ""] = tail.split("\nTags: ", 2);
  return [head.replace(/(?:^|\n)(?:Short Caption|Location|Type|Timestamp): /g, " ").trim(),
    sliceUtf16Safe(ocr.trim(), 114), sliceUtf16Safe(tags.trim(), 117), sliceUtf16Safe(caption, 840),
  ].filter(Boolean).join("\n");
}

// Rerank only within the first page, preserving membership at 10 and 30.
async function orderPage(question: string, archive: Archive, hits: Match[], predict: typeof scorePairs) {
  const page = hits.slice(0, atmPairPolicy.depth);
  if (page.length < 2) return hits;
  const records = page.map(hit => archive.records[hit.position]);
  const focus = question.replace(/\b(?:I (?:remember|recall)(?: (?:seeing|taking))?|can you (?:help me |please )?(?:find|recall|locate|show me)|please (?:find|show me|recall))\b/ig, " ")
    .replace(/\s+/g, " ").trim();
  const predictions = await predict(focus || question, records.map(pairPassage), atmPairPolicy.maxTokens);
  if (predictions.length !== page.length || !predictions.every(Number.isFinite)) {
    throw new Error("Invalid ATM-Bench pair scores");
  }
  const order = page.map((_, i) => i).sort((a, b) => predictions[b] - predictions[a]);
  const terms = queryKeywords(question.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " "), 1).map(stem);
  const topics = new Map<string, number[]>();
  for (const term of terms) {
    if (term.length > 1 && !requestTerms.has(term)) topics.set(term, []);
  }
  // Count each term once per record. Repeated words in a long caption get no extra credit.
  for (const [i, { text }] of records.entries()) {
    for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      const seen = topics.get(stem(word));
      if (seen && seen[seen.length - 1] !== i) seen.push(i);
    }
  }
  const matches = new Float64Array(page.length);
  let total = 0;
  for (const seen of topics.values()) {
    if (!seen.length) continue;
    const weight = Math.log((page.length + 1) / (seen.length + 1));
    total += weight;
    for (const i of seen) matches[i] += weight;
  }
  const scores = page.map((_, i) => {
    const coverage = matches[i] / (total || 1);
    return (1 / (8 + i) + 1 / (8 + order.indexOf(i))) * Math.exp(0.45 * coverage);
  });
  const ranked = page.map(({ position }, i) => ({ position, score: scores[i] })).sort((a, b) => b.score - a.score);
  return ranked.concat(hits.slice(page.length).map(({ position }, i) => ({ position, score: 2 / (8 + page.length + i) })));
}

const labels = /^(?:Type|Timestamp|Short Caption|Caption|Location|OCR|Tags|Summary|Detail): /gm;
const eventRadius = 4 * 3_600_000;

function denseFields({ text, kind }: Archive["records"][number]) {
  const end = text.indexOf(kind === "email" ? "\nDetail: " : "\nCaption: ");
  if (end < 0) return [text.replace(labels, "")];
  const lead = text.slice(0, end).replace(/^Timestamp:[^\n]*\n?/m, "").replace(labels, "").trim();
  if (kind === "email") return [lead || text.replace(labels, "")];
  const tags = text.lastIndexOf("\nTags: ");
  const full = text.replace(labels, "");
  if (tags < end || lead === kind) return [full];
  const keywords = sliceUtf16Safe(text.slice(tags + "\nTags: ".length).trim(), 239);
  return [[lead, keywords].filter(Boolean).join("\n"), full];
}

function instant({ text, day }: Archive["records"][number]) {
  if (!Number.isFinite(day)) return NaN;
  // Use UTC for unzoned wall times. A date without a time does not establish proximity.
  const time = /^(?:Type: (?:image|video)\n)?Timestamp: (\d{4}-\d\d-\d\d)[ T]((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(Z|[+-]\d\d:\d\d)?(?:\n|$)/.exec(text);
  return time ? Date.parse(time[1] + "T" + time[2] + (time[3] ?? "Z")) : NaN;
}

function blend(base: Float32Array, context: Float32Array | Float64Array, weight: number) {
  let squared = 0;
  for (const value of context) squared += value * value;
  const scale = squared < 1e-14 ? 0 : weight / Math.sqrt(squared);
  const out = new Float32Array(base.length);
  let length = 0;
  for (let i = 0; i < base.length; i++) {
    out[i] = base[i] + context[i] * scale;
    length += out[i] * out[i];
  }
  const norm = Math.sqrt(length) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
}

async function encodeArchive(records: Archive["records"], encode: typeof encodeEvidence) {
  // Group roughly equal token counts to limit padding. Encoding order must not affect weights.
  const queue = records.flatMap((record, position) => denseFields(record).map((text, view) => ({
    position, text, view, size: text.match(/[a-z]+|\d+|[^a-z\d\s]/gi)?.length ?? 0,
  }))).sort((a, b) => a.size - b.size);
  const rows = new Array<Float32Array>(records.length);
  const batchSize = 16;
  for (let i = 0; i < queue.length; i += batchSize) {
    const batch = queue.slice(i, i + batchSize);
    const embeddings = await checkedEmbeddings(encode, batch.map(row => row.text));
    batch.forEach(({ position, view }, j) => {
      const value = embeddings[j];
      const previous = rows[position];
      if (!previous) rows[position] = value.slice();
      else if (view === 1) rows[position] = blend(previous, value, 2 / 3);
      else rows[position] = blend(value, previous, 2 / 3);
    });
  }
  return rows;
}

// Nearby messages can identify a scene. Only original vectors contribute to
// the rolling sum, so an image cannot pass a signal on to a distant neighbor.
function indexArchive(records: Archive["records"], rows: Float32Array[]) {
  const order = records.map((r, i) => ({ i, time: instant(r) }))
    .filter(r => Number.isFinite(r.time)).sort((a, b) => a.time - b.time);
  const active = new Map<number, Float32Array>();
  const sum = new Float64Array(384);
  const update = (vector: Float32Array, sign: number) => {
    for (let d = 0; d < sum.length; d++) sum[d] += sign * vector[d];
  };
  let lo = 0, hi = 0;
  for (const { i, time } of order) {
    while (hi < order.length && order[hi].time <= time + eventRadius) {
      const j = order[hi++].i;
      active.set(j, rows[j]);
      update(rows[j], 1);
    }
    while (lo < hi && order[lo].time < time - eventRadius) {
      const j = order[lo++].i;
      update(active.get(j)!, -1);
      active.delete(j);
    }
    if (records[i].kind !== "email" && active.size > 1) {
      const original = rows[i];
      update(original, -1);
      rows[i] = blend(original, sum, 0.25);
      update(original, 1);
    }
  }
  const vectors = new VectorIndex();
  rows.forEach((value, i) => vectors.addTransferred(String(i), String(i), value));
  return vectors;
}

function denseQuery(question: string) {
  const separated = question.replace(/\b([A-Za-z]{2,})(20\d\d)\b/g, "$1 $2");
  return separated.replace(/^(?:(?:could|can) you )?(?:help me (?:find|recall|remember|locate)|show me (?:the|all)|I (?:remember seeing|remember|recall))\s+/i, "").trim() || question;
}

export function createAtmHybrid(encode = encodeEvidence, predict?: typeof scorePairs): Adapter<Archive & { vectors: VectorIndex }> {
  return {
    name: predict ? "agentmemory-atm-hybrid-rerank" : "agentmemory-atm-hybrid",
    async init(sessions) {
      const archive = build(sessions);
      const vectors = indexArchive(archive.records, await encodeArchive(archive.records, encode));
      return { ...archive, vectors };
    },
    async query(question, archive, k) {
      if (!Number.isSafeInteger(k) || k < 1) throw new Error("Invalid ATM-Bench retrieval limit");
      if (!archive.records.length || !question.trim()) return [];
      const depth = Math.max(k, 100);
      const [vector] = await checkedEmbeddings(encode, [denseQuery(question)]);
      const preferred = sourcePreference(question);
      const day = queryDate(question);
      const dense = archive.vectors.search(vector, depth).map(hit => {
        const position = Number(hit.obsId);
        const record = archive.records[position];
        const boost = mediumWeight(preferred, record.kind, 1.5, 1.35);
        const score = hit.score * boost * (1 + 0.5 * proximity(day, record.day, 5));
        return { position, score };
      }).sort((a, b) => b.score - a.score);
      const limit = predict ? Math.max(atmPairPolicy.depth, k) : k;
      const sparse = calendar(question, archive, depth, day, preferred);
      const hits = fuse(archive, sparse, dense, limit, period(question, day));
      if (!predict) return results(archive, hits);
      const ordered = await orderPage(question, archive, hits, predict);
      return results(archive, ordered.slice(0, k));
    },
  };
}
