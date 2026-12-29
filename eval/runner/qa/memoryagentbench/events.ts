import { EvidenceIndex } from "../../../../src/state/evidence-index.js";
import { stem } from "../../../../src/state/stemmer.js";

export interface EventQuestion {
  previous: string[];
  choices: string[];
}

const filler = new Set(("we you they it its he him his her she hers that those who whom what did how the this to them on " +
  "for was were had has or and an if in of is up out down by with at are as so about be get got why say when where " +
  "not because after off during and while there their from then went which seen see too no but made before into").split(" "));

function terms(text: string) {
  const words = text.toLowerCase().normalize("NFC").match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  return [...new Set(words.filter(word => !filler.has(word)).map(stem))];
}

function frequencies(rows: Iterable<string>[]) {
  const counts = new Map<string, number>();
  for (const row of rows) for (const word of row) counts.set(word, (counts.get(word) ?? 0) + 1);
  return counts;
}

type Anchor = { position: number; weight: number };

// Keep several candidate locations for a recurring character or scene. Reward histories
// which occur in order. Only the preceding events supplied in this question are visible.
function locate(matches: (event: string) => Anchor[], events: string[], pages: number) {
  let anchors: Anchor[] = [];
  for (const event of events) {
    const hits = matches(event);
    if (!hits.length) continue;
    anchors = hits.map(({ position, weight }) => {
      let prior = 0;
      for (const older of anchors) {
        const distance = position - older.position;
        const continuity = (distance >= -1 ? 1 : 0.2) * Math.exp(-Math.abs(distance) * 16 / pages);
        prior = Math.max(prior, older.weight * continuity);
      }
      return { position, weight: 0.85 * prior + weight };
    });
  }
  anchors.sort((a, b) => b.weight - a.weight);
  return anchors.slice(0, 6).map(({ position, weight }) => ({ position, weight: (weight / anchors[0].weight) ** 4 }));
}

export function eventReader(chunks: string[]) {
  const words = chunks.join(" ").match(/\S+/g) ?? [];
  if (!words.length) throw new Error("Missing story");
  const docs = [];
  for (let i = 0; i < words.length; i += 40) {
    docs.push({ id: String(docs.length), content: words.slice(i, i + 80).join(" ") });
  }
  const index = new EvidenceIndex(docs);
  const pages = docs.map(doc => new Set(terms(doc.content)));
  const count = frequencies(pages);
  const idf = (word: string) => Math.log((pages.length + 1) / (0.5 + (count.get(word) ?? 0)));

  // Neighboring questions can repeat the same prior events. Reuse only the raw
  // story matches. Each question still scores the sequence from scratch.
  const recent = new Map<string, Anchor[]>();
  function matches(event: string) {
    const saved = recent.get(event);
    if (saved) return saved;
    const hits = index.search(event, 30);
    const rows = hits.map(({ id, score }) => ({ position: Number(id), weight: score / hits[0].score }));
    if (recent.size >= 16) recent.delete(recent.keys().next().value!);
    recent.set(event, rows);
    return rows;
  }

  return ({ previous, choices }: EventQuestion) => {
    if (!previous.length || choices.length < 2) throw new Error("Incomplete event question");
    const anchors = locate(matches, previous, pages.length);
    const alternatives = choices.map(terms);
    const frequency = frequencies(alternatives);
    const shared = (term: string) => frequency.get(term)! >= choices.length * 0.7;
    const features = alternatives.map((tokens, i) => {
      // A repeated name helps to find the scene, but cannot distinguish the alternatives.
      const distinct = tokens.filter(t => !shared(t));
      const names = tokens.filter(shared);
      const sum = (list: string[], page?: Set<string>) =>
        list.reduce((s, t) => s + (!page || page.has(t) ? idf(t) : 0), 0);
      const evidence = sum(distinct) || 1;
      const common = sum(names) || 1;
      let scene = 0, coverage = 0, relevance = 0, continuity = 0;
      for (const hit of index.search(choices[i], 70)) {
        const position = Number(hit.id);
        const match = sum(distinct, pages[position]) / evidence;
        const overlap = sum(names, pages[position]) / common;
        let proximity = 0;
        for (const anchor of anchors) {
          const d = position - anchor.position;
          const near = (d >= -1 ? 1 : 0.12) * Math.exp(-Math.abs(d) * 48 / pages.length);
          proximity = Math.max(proximity, near * anchor.weight);
        }
        // A continuation can span several nearby passages. An isolated match elsewhere gets little weight.
        continuity += proximity * match;
        const strength = match ** 0.72 * (0.42 + overlap * 0.6) * (1 + 0.08 * Math.log1p(distinct.length));
        scene = Math.max(scene, strength * (1 + proximity));
        coverage = Math.max(coverage, strength + 0.22 * proximity + 0.18 * overlap);
        relevance = Math.max(relevance, hit.score / (1 + tokens.length) ** 0.55 * (1 + 0.64 * proximity));
      }
      const support = distinct.filter(t => count.has(t)).length / Math.max(1, distinct.length);
      return [scene, coverage, relevance, support, continuity];
    });
    const maxima = features[0].map((_, j) => Math.max(...features.map(f => f[j])) || 1);
    const scores = features.map(f => f.reduce((s, value, j) => s + value / maxima[j], 0));
    return choices[scores.indexOf(Math.max(...scores))];
  };
}
