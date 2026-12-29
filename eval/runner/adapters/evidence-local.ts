import type { Adapter, Session } from "../types.js";
import { sessionText } from "../input.js";
import { evidenceAdapter } from "./evidence.js";
import { encodeEvidence, evidenceModel } from "./evidence-model.js";

type Encoder = (texts: string[]) => Promise<Float32Array[]>;
type State = {
  lexical: Awaited<ReturnType<typeof evidenceAdapter.init>>;
  documents: { session: Session; vectors: Float32Array[] }[];
};

function passages(session: Session): string[] {
  const turns = session.turns?.filter(t => /^(user|human)$/i.test(t.role)).map(t => t.content.trim()).filter(Boolean);
  if (turns?.length) return turns;
  // Speaker-labelled dialogue benefits from passage matches. Keep structured records together.
  const lines = session.content.split("\n").map(s => s.trim()).filter(Boolean);
  const speakers = new Set(lines.map(line => /^([^:]{1,64}):\s/.exec(line)?.[1]));
  return lines.length > 1 && !speakers.has(undefined) && speakers.size <= 3 ? lines : [session.content];
}

export async function checkedEmbeddings(encode: Encoder, texts: string[]) {
  const vectors = await encode(texts);
  if (vectors.length !== texts.length || vectors.some(v => v.length !== 384 || !v.every(Number.isFinite))) {
    throw new Error("Invalid evidence embeddings");
  }
  return vectors;
}

export function dot(a: Float32Array, b: Float32Array) {
  let sum = 0;
  // Keep the summation order stable for ties and dimensions with a short tail.
  let j = 0;
  for (; j + 3 < a.length; j += 4) {
    sum += a[j] * b[j];
    sum += a[j + 1] * b[j + 1];
    sum += a[j + 2] * b[j + 2];
    sum += a[j + 3] * b[j + 3];
  }
  for (; j < a.length; j++) sum += a[j] * b[j];
  return sum;
}

export function scale(values: number[]) {
  let low = Infinity, high = -Infinity;
  for (const v of values) { low = Math.min(low, v); high = Math.max(high, v); }
  return values.map(value => (value - low) / Math.max(1e-6, high - low));
}

export function createEvidenceLocal(encode: Encoder = encodeEvidence): Adapter<State> {
  return {
    name: "agentmemory-evidence-local",
    async init(sessions) {
      const lexical = await evidenceAdapter.init(sessions);
      const documents = sessions.map(session => ({ session, vectors: [] as Float32Array[] }));
      const queue = documents.flatMap(doc => passages(doc.session).map((text, index) => ({ doc, text, index })));
      queue.sort((a, b) => a.text.length - b.text.length);
      for (let i = 0; i < queue.length; i += 32) {
        const batch = queue.slice(i, i + 32);
        const rows = await checkedEmbeddings(encode, batch.map(entry => entry.text));
        batch.forEach(({ doc, index }, j) => { doc.vectors[index] = rows[j]; });
      }
      return { lexical, documents };
    },
    async query(query, { lexical, documents }, k) {
      if (!Number.isSafeInteger(k) || k < 1) throw new Error("Invalid evidence limit");
      if (!documents.length || !query.trim()) return [];
      const [vector] = await checkedEmbeddings(encode, [query]);
      const sparse = new Map(lexical.search(query, documents.length).map(row => [row.id, row.score]));
      const words = scale(documents.map(({ session }) => sparse.get(session.id) ?? 0));
      const meaning = scale(documents.map(({ vectors }) =>
        vectors.reduce((best, v) => Math.max(best, dot(v, vector)), -Infinity)));
      return documents.map(({ session }, i) => ({
        sessionId: session.id, content: sessionText(session), score: words[i] + meaning[i],
      })).sort((a, b) => b.score - a.score || (a.content < b.content ? -1 : a.content > b.content ? 1 : 0)).slice(0, k);
    },
  };
}

export const evidenceLocalAdapter = createEvidenceLocal();

export function evidenceMode(name: string | undefined) {
  if (name === "evidence") return evidenceAdapter;
  if (name === "evidence-local") return evidenceLocalAdapter;
}

export function evidenceReceipt(adapter: Adapter) {
  if (adapter !== evidenceAdapter && adapter !== evidenceLocalAdapter) return {};
  return {
    lexical: "full text with additional human turn weight in mixed-role histories",
    ...(adapter === evidenceLocalAdapter ? {
      embedding: evidenceModel,
      passages: "human turns when available, otherwise speaker lines or full text",
      fusion: "equal sum of min-max normalized lexical and best passage cosine scores",
    } : {}),
  };
}
