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

function queryDate(question: string) {
  const dates = /\b(?:(\d{4}-\d\d-\d\d)|([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}))\b/gi;
  for (const [, iso, name, day, year] of question.matchAll(dates)) {
    if (iso) return utcDay(iso);
    const word = name.toLowerCase().replace(/^sept$/, "sep");
    const month = months.findIndex(m => m === word || m.slice(0, 3) === word) + 1;
    if (month) return utcDay([year, String(month).padStart(2, "0"), day.padStart(2, "0")].join("-"));
  }
  return NaN;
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

function calendar(question: string, { index, records }: Archive, k: number): Match[] {
  if (!Number.isSafeInteger(k) || k < 1) throw new Error("Invalid ATM-Bench retrieval limit");
  const preferred = sourcePreference(question);
  const day = queryDate(question);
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
function fuse(archive: Archive, sparse: Match[], dense: Match[], k: number) {
  const scores = new Map<number, number>();
  for (const [hits, weight] of [[sparse, 0.45], [dense, 0.55]] as const) {
    hits.forEach(({ position }, i) => scores.set(position, (scores.get(position) ?? 0) + weight / (5 + i)));
  }
  const ranked = Array.from(scores, ([position, score]) => ({ position, score })).sort((a, b) => b.score - a.score);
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
  method: "Fuse first-page ranks and query term coverage. Leave later records in their original order.",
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
  const topics = new Set(terms.filter(t => t.length > 1 && !requestTerms.has(t)));
  const scores = records.map(({ text }, i) => {
    const words = new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(stem));
    let matches = 0;
    for (const term of topics) if (words.has(term)) matches++;
    const coverage = matches / (topics.size || 1);
    return (1 / (8 + i) + 1 / (8 + order.indexOf(i))) * Math.exp(0.45 * coverage);
  });
  const ranked = page.map(({ position }, i) => ({ position, score: scores[i] })).sort((a, b) => b.score - a.score);
  return ranked.concat(hits.slice(page.length).map(({ position }, i) => ({ position, score: 2 / (8 + page.length + i) })));
}

export function createAtmHybrid(encode = encodeEvidence, predict?: typeof scorePairs): Adapter<Archive & { vectors: VectorIndex }> {
  return {
    name: predict ? "agentmemory-atm-hybrid-rerank" : "agentmemory-atm-hybrid",
    async init(sessions) {
      const archive = build(sessions);
      const vectors = new VectorIndex();
      const queue = archive.records.map(({ text }, position) => ({
        position, text: text.replace(/^(?:Type|Timestamp|Short Caption|Caption|Location|OCR|Tags|Summary|Detail): /gm, ""),
      })).sort((a, b) => a.text.length - b.text.length);
      for (let i = 0; i < queue.length; i += 32) {
        const batch = queue.slice(i, i + 32);
        const embeddings = await checkedEmbeddings(encode, batch.map(row => row.text));
        batch.forEach(({ position }, j) => vectors.add(String(position), String(position), embeddings[j]));
      }
      return { ...archive, vectors };
    },
    async query(question, archive, k) {
      if (!Number.isSafeInteger(k) || k < 1) throw new Error("Invalid ATM-Bench retrieval limit");
      if (!archive.records.length || !question.trim()) return [];
      const depth = Math.max(k, 100);
      const [vector] = await checkedEmbeddings(encode, [question]);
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
      const hits = fuse(archive, calendar(question, archive, depth), dense, limit);
      if (!predict) return results(archive, hits);
      const ordered = await orderPage(question, archive, hits, predict);
      return results(archive, ordered.slice(0, k));
    },
  };
}
