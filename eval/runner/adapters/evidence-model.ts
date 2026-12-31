import { resolve } from "node:path";
import { repositoryRoot } from "../fingerprint.js";
import { ensureDataset } from "../qa/datasets.js";

export const evidenceModel = {
  name: "BAAI/bge-small-en-v1.5",
  revision: "5c38ec7c405ec4b44b94cc5a9bb96e735b38267a",
  dtype: "fp32", pooling: "cls", maxTokens: 256,
} as const;
export const pairModel = {
  name: "cross-encoder/ms-marco-MiniLM-L6-v2",
  revision: "233902d25c440f23af6f7d6e94d2946bac0bee0a",
  dtype: "fp32",
} as const;

const pairFiles = [
  ["config.json", 794, "380e02c93f431831be65d99a4e7e5f67c133985bf2e77d9d4eba46847190bacc"],
  ["tokenizer.json", 711396, "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66"],
  ["tokenizer_config.json", 1330, "a5c2e5a7b1a29a0702cd28c08a399b5ecc110c263009d17f7e3b415f25905fd8"],
  ["onnx/model.onnx", 91011230, "5d3e70fd0c9ff14b9b5169a51e957b7a9c74897afd0a35ce4bd318150c1d4d4a"],
] as const;
const files = [
  ["config.json", 743, "094f8e891b932f2000c92cfc663bac4c62069f5d8af5b5278c4306aef3084750"],
  ["tokenizer.json", 711396, "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66"],
  ["tokenizer_config.json", 366, "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3"],
  ["onnx/model.onnx", 133093490, "828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35"],
] as const;

export async function prepareEvidenceModel(download = false, model: typeof evidenceModel | typeof pairModel = evidenceModel) {
  const { name, revision } = model;
  const root = resolve(repositoryRoot, "eval/reports/models", name, revision);
  for (const [file, bytes, sha256] of model.name === pairModel.name ? pairFiles : files) {
    const defaultPath = resolve(root, file);
    const url = "https://huggingface.co/" + name + "/resolve/" + revision + "/" + file;
    await ensureDataset({ name, file, revision, bytes, sha256, defaultPath, url }, defaultPath,
      { download, allowUnpinned: false });
  }
  return root;
}

async function loadEncoder() {
  const root = await prepareEvidenceModel();
  const { AutoTokenizer, AutoModel } = await import("@huggingface/transformers");
  const tokenizer = await AutoTokenizer.from_pretrained(root, { local_files_only: true });
  const model = await AutoModel.from_pretrained(root, {
    dtype: evidenceModel.dtype, local_files_only: true, session_options: { intraOpNumThreads: 4 },
  });
  const encode = async (texts: string[]) => {
    const inputs = tokenizer(texts, { padding: true, truncation: true, max_length: evidenceModel.maxTokens });
    const output = await model(inputs);
    const rows = output.last_hidden_state.slice(null, 0).normalize(2, -1).tolist() as number[][];
    return rows.map(row => Float32Array.from(row));
  };
  return { encode, size: (text: string) => tokenizer.encode(text).length };
}

async function loadPairModel() {
  const root = await prepareEvidenceModel(false, pairModel);
  const { AutoTokenizer, AutoModelForSequenceClassification } = await import("@huggingface/transformers");
  const tokenizer = await AutoTokenizer.from_pretrained(root, { local_files_only: true });
  const model = await AutoModelForSequenceClassification.from_pretrained(root, {
    dtype: pairModel.dtype, local_files_only: true, session_options: { intraOpNumThreads: 4 },
  });
  return async (query: string, texts: string[], maxTokens: number) => {
    const scores: number[] = [];
    for (let i = 0; i < texts.length; i += 16) {
      const batch = texts.slice(i, i + 16);
      const inputs = tokenizer(batch.map(() => query), {
        text_pair: batch, padding: true, truncation: true, max_length: maxTokens,
      });
      const result = await model(inputs);
      scores.push(...Array.from(result.logits.data as Float32Array));
    }
    return scores;
  };
}

let pairs: ReturnType<typeof loadPairModel> | undefined;

export async function scorePairs(query: string, texts: string[], maxTokens: number) {
  const score = await (pairs ??= loadPairModel());
  return score(query, texts, maxTokens);
}

let loaded: ReturnType<typeof loadEncoder> | undefined;

export async function encodeEvidence(texts: string[]) {
  const { encode } = await (loaded ??= loadEncoder());
  return encode(texts);
}

export async function evidenceTokenCounter() {
  return (await (loaded ??= loadEncoder())).size;
}
