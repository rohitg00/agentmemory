import { resolve } from "node:path";
import { repositoryRoot } from "./fingerprint.js";
import { ensureDataset } from "./qa/datasets.js";

export const budgetTokenizer = {
  name: "Qwen/Qwen3-0.6B",
  revision: "c1899de289a04d12100db370d81485cdf75e47ca",
} as const;

const files = [
  ["tokenizer.json", 11422654, "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4"],
  ["tokenizer_config.json", 9732, "d5d09f07b48c3086c508b30d1c9114bd1189145b74e982a265350c923acd8101"],
] as const;

export async function prepareBudgetTokenizer(download = false) {
  const { name, revision } = budgetTokenizer;
  const root = resolve(repositoryRoot, "eval/reports/models", name, revision);
  for (const [file, bytes, sha256] of files) {
    const defaultPath = resolve(root, file);
    const url = "https://huggingface.co/" + name + "/resolve/" + revision + "/" + file;
    await ensureDataset({ name, file, revision, bytes, sha256, defaultPath, url }, defaultPath,
      { download, allowUnpinned: false });
  }
  return root;
}

export async function loadTokenCounter() {
  const root = await prepareBudgetTokenizer();
  const { AutoTokenizer } = await import("@huggingface/transformers");
  const tokenizer = await AutoTokenizer.from_pretrained(root, { local_files_only: true });
  return (text: string) => tokenizer.encode(text, { add_special_tokens: false }).length;
}
