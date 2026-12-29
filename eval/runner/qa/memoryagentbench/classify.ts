import { fileURLToPath } from "node:url";
import { checkedEmbeddings } from "../../adapters/evidence-local.js";
import { encodeEvidence } from "../../adapters/evidence-model.js";
import { pythonRows } from "../python-json.js";

const classifier = fileURLToPath(new URL("./classify.py", import.meta.url));

export function examplesFromHistory(chunks: string[]) {
  const fields = chunks.join(" ").split(/\blabel:\s*(\d+)\b/i);
  if (fields.at(-1)?.trim()) throw new Error("Missing final example label");
  const examples: Array<{ text: string; label: string }> = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const text = fields[i].trim();
    if (!text) throw new Error("Missing example text");
    examples.push({ text, label: fields[i + 1] });
  }
  if (!examples.length) throw new Error("No labeled examples in history");
  return examples;
}

interface Classification {
  method: [boolean, "cosine" | "softmax" | "softmax-ridge", number];
  validation: number;
  correct: number;
  predictions: string[];
}

export async function classify(python: string, chunks: string[], questions: string[]) {
  const history = examplesFromHistory(chunks);
  const examples = history.map(row => row.text);
  const labels = history.map(row => row.label);
  const queries = questions.map(q => q.trim());
  const texts = [...new Set([...examples, ...queries])].sort((a, b) => a.length - b.length);
  const position = new Map(texts.map((text, i) => [text, i]));
  const vectors: Buffer[] = [];
  for (let start = 0; start < texts.length; start += 64) {
    const batch = await checkedEmbeddings(encodeEvidence, texts.slice(start, start + 64));
    for (const v of batch) vectors.push(Buffer.from(v.buffer, v.byteOffset, v.byteLength));
  }
  const [raw] = await pythonRows([classifier], {
    texts, labels, examples: examples.map(q => position.get(q)), queries: queries.map(q => position.get(q)),
    vectors: Buffer.concat(vectors).toString("base64"),
  }, 1, python);
  const result = raw as Classification;
  const allowed = new Set(labels);
  if (!Array.isArray(result?.predictions) || result.predictions.length !== queries.length ||
      result.predictions.some(label => !allowed.has(label))) {
    throw new Error("Invalid classification result");
  }
  return { ...result, examples: examples.length, classes: allowed.size };
}
