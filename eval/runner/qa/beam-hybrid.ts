import { VectorIndex } from "../../../src/state/vector-index.js";
import { evidenceAdapter } from "../adapters/evidence.js";
import { checkedEmbeddings } from "../adapters/evidence-local.js";
import { encodeEvidence, evidenceModel } from "../adapters/evidence-model.js";
import type { Adapter, Session } from "../types.js";
import { countInput } from "./compact-text.js";

export const beamHybridConfig = {
  embedding: evidenceModel,
  indexed: "user messages without trailing dataset references",
  fusion: "reciprocal rank of lexical chunks and unique chunks by best user turn",
  offset: 10,
  conversationProfile: "explicit standing user instructions up to one eighth of the prompt or 1700 tokens",
};

// The 10M release appends numeric references to some user turns. They are not conversation text.
export function beamUserText(content: string) {
  return content.replace(/\s*->->\s*\d+(?:\s*,\s*\d+)*\s*$/, "").trim();
}

// Built once per conversation, before any questions. Never infer preferences from assistant turns.
export function beamProfile(sessions: readonly Session[], limit: number) {
  const directive = /^(?:(?:please|remember to|make sure (?:you|to)|i(?:'d like| want| need) you to|do|just)\s+)*(?:always|never|do not|don't|from now on|going forward|in (?:the )?future|whenever|every time|when (?:i|we) (?:ask|discuss|talk|request))\b/i;
  const persistent = /\b(?:when(?:ever)?|if|every time|going forward|from now on|in (?:the )?future|each time)\b/i;
  const seen = new Set<string>();
  const heading = "Earlier user instructions (apply only where relevant):\n";
  const cap = Math.min(1700, Math.floor(limit / 8));
  let remaining = cap - countInput(heading + "\n");
  const lines: string[] = [];
  for (const session of sessions) {
    for (const turn of session.turns ?? []) {
      if (turn.role !== "user" || !persistent.test(turn.content)) continue;
      for (const raw of beamUserText(turn.content).split(/(?<=[.?!])\s+|\n+/)) {
        const sentence = raw.replace(/^[\s*>-]+/, "").trim();
        if (sentence.length > 320 || sentence.includes("?") || !directive.test(sentence) || !persistent.test(sentence)) continue;
        const key = sentence.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ");
        if (seen.has(key)) continue;
        seen.add(key);
        const line = "- " + sentence + "\n";
        const tokens = countInput(line);
        if (tokens > remaining) continue;
        lines.push(line);
        remaining -= tokens;
      }
    }
  }
  while (lines.length) {
    const text = heading + lines.join("") + "\n";
    if (countInput(text) <= cap) return text;
    lines.pop();
  }
  return "";
}

type State = {
  lexical: Awaited<ReturnType<typeof evidenceAdapter.init>>;
  dense: VectorIndex;
};

export function beamHybrid(encode = encodeEvidence): Adapter<State> {
  return {
    name: "agentmemory-beam-hybrid",
    async init(sessions) {
      const chunks: Session[] = [];
      const turns: { sessionId: string; text: string }[] = [];
      const unique = new Set<string>();
      for (const session of sessions) {
        if (!session.turns?.length) throw new Error("BEAM hybrid retrieval requires structured turns");
        const lines = [];
        for (const turn of session.turns) {
          if (turn.role !== "user") continue;
          const text = beamUserText(turn.content);
          if (!text) continue;
          lines.push(text);
          turns.push({ sessionId: session.id, text });
          unique.add(text);
        }
        if (lines.length) chunks.push({ id: session.id, content: lines.join("\n") });
      }
      const texts = [...unique].sort((a, b) => a.length - b.length);
      const vectors = new Map<string, Float32Array>();
      for (let i = 0; i < texts.length; i += 32) {
        const batch = texts.slice(i, i + 32);
        const rows = await checkedEmbeddings(encode, batch);
        batch.forEach((text, j) => vectors.set(text, rows[j]));
      }
      const dense = new VectorIndex();
      turns.forEach(({ sessionId, text }, i) => dense.add(String(i), sessionId, vectors.get(text)!));
      return { lexical: await evidenceAdapter.init(chunks), dense };
    },
    async query(question, { lexical, dense }, k) {
      const [vector] = await checkedEmbeddings(encode, [question]);
      const words = await evidenceAdapter.query(question, lexical, 2 * k);
      const semantic = new Set(dense.search(vector, 6 * k).map(hit => hit.sessionId));
      const scores = new Map<string, number>();
      for (const ranking of [words.map(hit => hit.sessionId), [...semantic].slice(0, 2 * k)]) {
        ranking.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (beamHybridConfig.offset + i)));
      }
      return [...scores].sort((a, b) => b[1] - a[1]).slice(0, k).map(([sessionId, score]) => ({ sessionId, score }));
    },
  };
}
