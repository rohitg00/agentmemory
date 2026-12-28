import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repositoryRoot } from "../../fingerprint.js";
import { ensureDataset } from "../datasets.js";
import { atmScorer } from "./retrieval.js";

const pins = [
  ["config.py", 3890, "2a72ab0c4b18a31570bcfe014d877dac3be648de85393d67f0b09d3e6b9fc179"],
  ["normalizer.py", 21337, "1980cce4fbd572d11d2317725cb955d99cf55cf20e8645cd4ba6908fbdcf0e3d"],
  ["evaluate_qa.py", 48202, "0581963c1c6b9729398d8007f3d40664b2c026499c9cbf0436a92f77dcb1b66e"],
] as const;
const script = fileURLToPath(new URL("./score.py", import.meta.url));

export type Response = { type: string; question: string; answer: string; prediction: string };

export async function prepareScorer(offline: boolean) {
  const revision = atmScorer.revision;
  const files = await Promise.all(pins.map(([file, bytes, sha256]) => {
    const defaultPath = resolve(repositoryRoot, "eval/data/atmbench/scorer", revision, file);
    const url = "https://raw.githubusercontent.com/JingbiaoMei/ATM-Bench/" + revision + "/memqa/utils/evaluator/" + file;
    return ensureDataset({ name: "ATM-Bench scorer", file, url, bytes, revision, sha256, defaultPath }, defaultPath,
      { download: !offline, allowUnpinned: false });
  }));
  return {
    sources: files.map(({ path, ...file }) => file),
    evaluate(rows: Response[]): (number | string)[] {
      return JSON.parse(execFileSync("python3", ["-I", "-B", script], {
        input: JSON.stringify({ files, rows }), encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
        env: { PATH: process.env.PATH },
      }));
    },
  };
}
