import { bm25Adapter } from "../adapters/bm25.js";
import { dot } from "../adapters/evidence-local.js";
import type { Session } from "../types.js";
import { similarity, type Vectors } from "./compact-vectors.js";

function standardize(values: number[]) {
  // A missing speaker contributes no signal and should not lower a lexical match.
  const known = values.filter(Number.isFinite);
  if (!known.length) return values.map(() => 0);
  const mean = known.reduce((sum, v) => sum + v, 0) / known.length;
  const variance = known.reduce((sum, v) => sum + (v - mean) ** 2, 0) / known.length;
  const scale = variance > 1e-12 ? 1 / Math.sqrt(variance) : 0;
  return values.map(v => Number.isFinite(v) ? (v - mean) * scale : 0);
}

interface Match {
  sessionId: string;
  score: number;
  opener?: Float32Array;
}

// Reward follow-ups that resemble the leaders more than the surrounding conversations.
// Exclude self-matches and keep the first result as the anchor for the second pass.
function rerank(matches: Match[]) {
  const pool = matches.slice(0, 20);
  const leaders = 5;
  if (pool.length <= leaders || pool[leaders - 1].score === pool[leaders].score ||
      pool.at(-1)?.score === matches[pool.length]?.score) return;
  const vectors: Float32Array[] = [];
  for (const match of pool) {
    if (!match.opener) return;
    vectors.push(match.opener);
  }
  const all = new Float32Array(vectors[0].length);
  const top = new Float32Array(all.length);
  for (let i = 0; i < vectors.length; i++) {
    const vector = vectors[i];
    for (let j = 0; j < vector.length; j++) all[j] += vector[j];
    if (i === leaders - 1) top.set(all);
  }
  const support = standardize(vectors.map((v, i) => {
    const self = dot(v, v);
    const near = i < leaders ? (dot(v, top) - self) / (leaders - 1) : dot(v, top) / leaders;
    return near - (dot(v, all) - self) / (pool.length - 1);
  }));
  for (let i = 1; i < pool.length; i++) pool[i].score += support[i];
  pool[0].score = Math.max(...pool.map(m => m.score));
  matches.sort((a, b) => b.score - a.score);
}

function searchable(session: Session) {
  if (!session.turns?.some(t => t.role === "user")) return session;
  // Bound the contribution of generated replies to BM25. The reader still sees the original session.
  const content = session.turns.map(t => t.role === "user" ? t.content : t.content.slice(0, 200)).join("\n\n");
  return { ...session, content };
}

export function contextAdapter(vectors: Vectors): typeof bm25Adapter {
  return {
    name: "agentmemory-session-bge",
    init(sessions) {
      return bm25Adapter.init(sessions.map(searchable));
    },
    async query(question, state, k) {
      if (!state.sessions.size || k <= 0) return [];
      const lexical = state.index.search(question, state.sessions.size);
      const words = new Map(lexical.map(r => [r.sessionId, r.score]));
      const score = similarity(vectors, question);
      const rows = [];
      for (const session of state.sessions.values()) {
        const weight = words.get(session.id) ?? 0;
        let best = -Infinity;
        let opener: Float32Array | undefined;
        for (const turn of session.turns ?? []) {
          if (turn.role !== "user") continue;
          best = Math.max(best, score(turn.content));
          opener ??= vectors.get(turn.content);
        }
        if (opener || weight > 0) rows.push({ id: session.id, weight, best, opener });
      }
      if (!rows.length) return [];
      const strongest = rows.reduce((a, b) => a.best >= b.best ? a : b);
      if (!strongest.opener) return lexical.slice(0, k).map(r => ({ sessionId: r.sessionId, score: r.score }));

      // Opening turns give short follow-ups a topic. Tied leaders provide no reliable feedback.
      const topic = rows.some(r => r !== strongest && r.best === strongest.best) ? undefined : strongest.opener;
      const leader = lexical[0]?.score !== lexical[1]?.score ? lexical[0]?.sessionId : undefined;
      const keyword = leader === undefined ? undefined : rows.find(r => r.id === leader)?.opener;
      const signals = rows.map(r => {
        if (!r.opener) return -Infinity;
        const semantic = topic ? dot(r.opener, topic) : 0;
        return keyword && keyword !== topic ? semantic + dot(r.opener, keyword) : semantic;
      });
      const support = standardize(signals);
      const sparse = standardize(rows.map(r => r.weight));
      const dense = standardize(rows.map(r => r.best));
      const hits = rows.map((r, i) => ({
        sessionId: r.id, score: sparse[i] + dense[i] + support[i], opener: r.opener,
      })).sort((a, b) => b.score - a.score);
      rerank(hits);
      return hits.slice(0, k).map(({ sessionId, score }) => ({ sessionId, score }));
    },
  };
}
