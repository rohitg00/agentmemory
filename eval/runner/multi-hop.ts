import { scale } from "./adapters/evidence-local.js";
import { scorePairs } from "./adapters/evidence-model.js";
import { rankLinked, type Article } from "./passages.js";

const stop = new Set(("who where when which why how can is was are were of on for they whom from to and the did " +
  "does at what have has by as had it this do that his her its been he she their or be in an so than a").split(" "));

function phrase(text: string) {
  return " " + (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).join(" ") + " ";
}

function queryCoverage(query: string, texts: string[]) {
  const terms = [...new Set(query.trim().split(" "))].filter(t => t && !stop.has(t)).slice(0, 128);
  const weights = terms.flatMap(t => {
    const word = " " + t + " ";
    const df = texts.filter(text => text.includes(word)).length;
    return df ? [{ word, weight: Math.log((texts.length + 1) / (df + 0.5)) }] : [];
  });
  const total = weights.reduce((sum, t) => sum + t.weight, 0);
  return (a: string, b = "", skip = "") => {
    let covered = 0;
    for (const { word, weight } of weights) {
      if (!skip.includes(word) && (a.includes(word) || b.includes(word))) covered += weight;
    }
    return total ? covered / total : 0;
  };
}

function titleLink(query: string, text: string, title: string) {
  if (title.length < 5 || query.includes(title)) return 0;
  if (text.includes(title)) return title.length >= 6 ? 1 : 0.5;
  const words = title.trim().split(" ");
  for (let n = Math.min(words.length - 1, 12); n > 0; n--) {
    const prefix = " " + words.slice(0, n).join(" ") + " ";
    if (prefix.length < 6 || query.includes(prefix)) break;
    if (text.includes(prefix)) return 0.5 * n / words.length;
  }
  return 0;
}

export function rankBridges(question: string, articles: Article[], cosine: number[], logits: number[]) {
  const single = rankLinked(question, articles, cosine, logits);
  const prior = new Map(single.map(({ sessionId, score }) => [sessionId, score]));
  const query = phrase(question);
  const texts = articles.map(a => phrase(a.content));
  const coverage = queryCoverage(query, texts);
  const dense = scale(cosine);
  const cross = scale(logits);
  const rows = articles.map(({ id, title }, i) => {
    const name = phrase((title ?? "").split(" (")[0]);
    const named = name.length >= 4 && query.includes(name);
    const seed = (dense[i] + cross[i] + Number(named)) / 2;
    return { id, i, name, named, seed, partner: -1, score: articles.length === 1 ? seed : -Infinity };
  });

  // Score each pair once. A document with many links gets only its strongest partner.
  for (const a of rows) {
    for (let j = a.i + 1; j < rows.length; j++) {
      const b = rows[j];
      const overlap = a.name.includes(b.name) || b.name.includes(a.name);
      const distinct = a.named && b.named ? (overlap ? -0.5 : 0.25) : 0;
      const link = a.name === b.name ? 0
        : Math.max(titleLink(query, texts[a.i], b.name), titleLink(query, texts[j], a.name));
      const score = a.seed + b.seed + 2 * coverage(texts[a.i], texts[j]) + link + distinct;
      if (score > a.score) { a.score = score; a.partner = j; }
      if (score > b.score) { b.score = score; b.partner = a.i; }
    }
  }
  const ranked = [...rows].sort((a, b) => b.score - a.score || prior.get(b.id)! - prior.get(a.id)!);
  // Several pairs can tie. Keep the leading passage with an actual partner
  // rather than taking two unrelated halves of equally strong pairs.
  const leader = ranked[0];
  if (leader && leader.partner >= 0 && leader.partner !== ranked[1].i) {
    const second = ranked.findIndex(row => row.i === leader.partner);
    ranked.splice(1, 0, ...ranked.splice(second, 1));
  }
  if (ranked.length > 1) ranked[1].partner = leader.i;
  return ranked.map(({ id, score, i, partner, name }) => {
    const linked = partner >= 0 && name !== rows[partner].name;
    return {
      id, score, article: articles[i], name, partner: linked ? rows[partner].name : undefined, coverage,
      inbound: linked && name.length >= 5 && !query.includes(name) && texts[partner].includes(name),
    };
  });
}

type RankedArticle = ReturnType<typeof rankBridges>[number];
type Span = { id: string; start: number; end: number };
type Candidate = Span & { text: string; rank: number; score: number };
const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });

function shouldJoin(prevText: string, nextText: string, gap: string) {
  if (/(?:\r\n|\r|\n)[ \t]*(?:\r\n|\r|\n)/.test(gap)) return false;
  if (/\b(?:Dr|Prof|Mr|Mrs|Ms|St|Mt|Gen|Rev|Sr|Jr|Lt|Rep|Gov|Sen|Capt|Col)\.$/.test(prevText)) return true;
  if (!/\b[A-Z]\.$/.test(prevText)) return false;
  if (/^[A-Z]\./.test(nextText)) return true;
  if (!/^[A-Z](?:['’][A-Z])?\p{Ll}/u.test(nextText)) return false;
  const nextWord = nextText.match(/^[A-Z]\p{Ll}+/u)?.[0]?.toLowerCase() ?? "";
  if (stop.has(nextWord)) return false;
  return /^[A-Z]\.$|(?:^|\s)(?:[A-Z]\.|[A-Z][\p{L}'’-]*\p{Ll}[\p{L}'’-]*\.?)\s+[A-Z]\.$/u.test(prevText);
}

function sentences({ content, title }: Article) {
  const offset = title && content.startsWith(title + "\n") ? title.length + 1 : 0;
  const body = content.slice(offset);
  const normalized = body.replace(/(?:\r\n|\r|\n)(?:[ \t]*(?:\r\n|\r|\n))*/g, m =>
    /(?:\r\n|\r|\n)/.test(m.slice(m.startsWith("\r\n") ? 2 : 1)) ? m : " ".repeat(m.length),
  );
  const spans: Array<{ start: number; end: number }> = [];
  for (const { segment, index } of segmenter.segment(normalized)) {
    if (!segment.trim()) continue;
    const start = offset + index + segment.length - segment.trimStart().length;
    const end = offset + index + segment.trimEnd().length;
    const prev = spans.at(-1);
    if (prev && shouldJoin(content.slice(prev.start, prev.end), content.slice(start, end), content.slice(prev.end, start))) {
      prev.end = end;
    } else {
      if (spans.length >= 12) break;
      spans.push({ start, end });
    }
  }
  return spans;
}

export async function scoreSentences(question: string, ranked: RankedArticle[], score = scorePairs) {
  const entries = ranked.slice(0, 12).flatMap((row, rank) =>
    sentences(row.article).map(({ start, end }, index) => {
      const text = row.article.content.slice(start, end);
      const input = row.article.title ? row.article.title + "\n" + text : text;
      return { row, rank, start, end, text, input, index };
    }));
  if (!entries.length) return [];
  const logits = await score(question, entries.map(e => e.input), 192);
  if (logits.length !== entries.length || !logits.every(Number.isFinite)) throw new Error("Invalid sentence scores");
  const peaks = ranked.map(() => -Infinity);
  entries.forEach(({ rank }, i) => { peaks[rank] = Math.max(peaks[rank], logits[i]); });
  return entries.map(({ row, rank, start, end, text, index }, i): Candidate => {
    const line = phrase(text);
    const forward = row.partner && row.partner.length >= 5 && line.includes(row.partner);
    const reverse = index === 0 && row.inbound;
    // Compare sentence relevance within its own source so a direct match cannot drown out the second hop.
    const value = 2 * Number(rank < 2) + 3 * (row.score - ranked[0].score)
      + Number(index === 0) + 1 / (index + 1) + Number(!!forward) + Number(!!reverse)
      + 2 * row.coverage(line, "", row.name) + 0.25 * (logits[i] - peaks[rank]);
    return { id: row.id, start, end, text, rank, score: value };
  }).sort((a, b) => b.score - a.score);
}

export function packEvidence(candidates: Candidate[], budget: number, count: (text: string) => number) {
  if (!Number.isSafeInteger(budget) || budget < 1) throw new Error("Invalid token budget");
  const seen = new Set<string>();
  let selected: Candidate[] = [];
  let tokens = 0;
  for (const candidate of candidates) {
    if (tokens === budget) break;
    const key = candidate.text.replace(/\s+/g, " ");
    if (seen.has(key)) continue;
    const next = [...selected, candidate].sort((a, b) => a.rank - b.rank || a.start - b.start);
    const cost = count(next.map(c => c.text).join("\n"));
    if (!Number.isSafeInteger(cost) || cost < 1) throw new Error("Invalid token count");
    if (cost > budget) continue;
    tokens = cost;
    selected = next;
    seen.add(key);
  }
  return { budget, tokens, spans: selected.map(({ id, start, end }): Span => ({ id, start, end })) };
}
