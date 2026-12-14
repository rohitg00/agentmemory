import { evidenceLocalAdapter, dot, scale } from "./adapters/evidence-local.js";
import { encodeEvidence, scorePairs } from "./adapters/evidence-model.js";
import type { RankedDoc } from "./types.js";

export type Passage = { id: string; content: string };
export type Article = Passage & { title?: string };

function checkedScale(scores: number[], length: number) {
  if (scores.length !== length || !scores.every(Number.isFinite)) throw new Error("Invalid passage scores");
  return scale(scores);
}

function validate(passages: Passage[]) {
  const ids = new Set<string>();
  for (const { id, content } of passages) {
    if (!id.trim() || !content.trim() || ids.has(id)) throw new Error("Expected distinct nonempty passages");
    ids.add(id);
  }
}

const byScore = (a: RankedDoc, b: RankedDoc) => b.score - a.score;

// Build for a single authorized conversation. Neighbors never cross a session boundary.
export async function indexTurns(sessions: Passage[][], adapter = evidenceLocalAdapter, score = scorePairs) {
  const groups = sessions.map(turns => turns.map(({ id, content }) => ({ id, content })));
  const passages = groups.flat();
  validate(passages);
  const sources = new Map<string, { turns: Passage[]; index: number }>();
  for (const turns of groups) {
    turns.forEach(({ id }, index) => sources.set(id, { turns, index }));
  }
  const state = await adapter.init(passages);
  return async (question: string) => {
    const ranked = await adapter.query(question, state, 100);
    const seen = new Set<string>();
    const results = ranked.map(({ sessionId, score }) => {
      const source = sources.get(sessionId);
      if (!source || seen.has(sessionId) || !Number.isFinite(score)) throw new Error("Invalid ranked turn");
      seen.add(sessionId);
      return { sessionId, score, content: source.turns[source.index].content };
    });
    if (results.length <= 1) return results;
    const top = results.slice(0, 30);
    const focus = top.map(row => row.content);
    const context = top.map(row => {
      const { turns, index } = sources.get(row.sessionId)!;
      return turns.slice(Math.max(0, index - 1), index + 2).map(t => t.content).join("\n");
    });
    const scores = await score(question, [...focus, ...context], 192);
    const direct = checkedScale(scores.slice(0, top.length), top.length);
    const surrounding = checkedScale(scores.slice(top.length), top.length);
    const prior = (i: number) => 1 / (1 + 0.19 * i);
    const base = new Map(results.map((row, i) => [row.sessionId, {
      ...row, score: prior(i) + (direct[i] ?? 0) + (surrounding[i] ?? 0),
    }]));
    const head = [...base.values()].sort(byScore).slice(0, 10);
    if (head.length < 10) return head;

    // A strong match may explain the adjacent reply. Expand only the tail and
    // use the original scores so support cannot propagate beyond one turn.
    const candidates = new Map(base);
    top.forEach(({ sessionId }, i) => {
      const { turns, index } = sources.get(sessionId)!;
      for (const neighbor of [turns[index - 1], turns[index + 1]]) {
        if (!neighbor) continue;
        const score = prior(i) + direct[i] + 0.5 * (base.get(neighbor.id)?.score ?? 0);
        if (score > (candidates.get(neighbor.id)?.score ?? 0)) {
          candidates.set(neighbor.id, { sessionId: neighbor.id, content: neighbor.content, score });
        }
      }
    });
    for (const row of head) candidates.delete(row.sessionId);
    const tail = [...candidates.values()].sort(byScore).slice(0, 100 - head.length);
    return [...head, ...tail.map(row => ({ ...row, score: Math.min(head[9].score, row.score) }))];
  };
}

function phrase(text: string) {
  return " " + (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).join(" ") + " ";
}

// A single strong neighbor can support a passage. Repeated mentions cannot stack.
export function rankLinked(question: string, articles: Article[], cosine: number[], logits: number[]): RankedDoc[] {
  if (articles.length > 100) throw new Error("Shortlist at most 100 passages before linking");
  validate(articles);
  const dense = checkedScale(cosine, articles.length);
  const cross = checkedScale(logits, articles.length);
  const seed = dense.map((s, i) => (s + cross[i]) / 2);
  const query = phrase(question);
  const titles = articles.map(a => phrase((a.title ?? "").split(" (")[0]));
  const texts = articles.map(a => phrase(a.content));
  const named = titles.map(t => Number(t.length >= 4 && query.includes(t)));
  const mentions = (i: number, j: number) => titles[j].length >= 5 && texts[i].includes(titles[j]);
  return articles.map(({ id, content }, i) => {
    let support = 0;
    for (let j = 0; j < articles.length; j++) {
      if (i !== j && (mentions(i, j) || mentions(j, i))) {
        support = Math.max(support, seed[j] + 0.25 * named[j]);
      }
    }
    return { sessionId: id, content, score: seed[i] + 0.3 * named[i] + 0.28 * support };
  }).sort(byScore);
}

export async function articleScores(question: string, articles: Article[]) {
  if (articles.length > 100) throw new Error("Shortlist at most 100 passages before linking");
  validate(articles);
  if (!question.trim() || !articles.length) return { cosine: [], logits: [] };
  const [query] = await encodeEvidence([question]);
  const texts = articles.map(a => a.content);
  const cosine: number[] = [];
  for (let i = 0; i < texts.length; i += 16) {
    const vectors = await encodeEvidence(texts.slice(i, i + 16));
    cosine.push(...vectors.map(v => dot(query, v)));
  }
  return { cosine, logits: await scorePairs(question, texts, 384) };
}

export async function rankArticles(question: string, articles: Article[]) {
  const { cosine, logits } = await articleScores(question, articles);
  return cosine.length ? rankLinked(question, articles, cosine, logits) : [];
}
