import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bm25Adapter } from "../../adapters/bm25.js";
import { fileDigest } from "../../fingerprint.js";
import type { Adapter, Session } from "../../types.js";
import type { AtmQuestion } from "./data.js";

export const TOP_K = 10;
export const atmScorer = {
  revision: "ef4e5dff1a47ec71213a06e359f02753defa8fb1",
  path: "memqa/utils/evaluator/evaluate_retrieval/comprehensive_eval.py",
  sha256: "eeda90fa3338b84906048b918ae0d6efdaf675ef28442884784a4f3e0d5c4d7b",
};
const scorerPath = fileURLToPath(new URL("./comprehensive_eval.py", import.meta.url));
const scorerEntry = [
  "import json, runpy, sys",
  "compute_metrics = runpy.run_path(sys.argv[1])['compute_metrics']",
  "rows, groups = json.loads(sys.stdin.buffer.read(int(sys.argv[3])))",
  "def score(indices):",
  "    return compute_metrics([rows[i] for i in indices], [int(sys.argv[2])])",
  "json.dump({key: score(indices) for key, indices in groups.items()}, sys.stdout)",
].join("\n");

export interface RetrievalDetail {
  question_id: string;
  question_type: string;
  evidence_modality: AtmQuestion["modality"];
  gt_evidence_ids: string[];
  retrieval_ids: string[];
}

interface OfficialResult {
  count: number;
  metrics: { "recall@10": number; "recall@gt": number; "hit@1": number };
  gt_stats: { count_with_gt: number; count_empty_gt: number; gt_count_avg?: number; gt_count_min?: number; gt_count_max?: number };
}

export function scoreAtmRetrieval(details: RetrievalDetail[]) {
  if (!details.length) throw new Error("Cannot score an empty ATM-Bench run");
  const groups = new Map<string, number[]>();
  for (const [i, row] of details.entries()) {
    const source = row.evidence_modality === "image" || row.evidence_modality === "video" ? "media" : row.evidence_modality;
    for (const key of ["overall", "qtype:" + row.question_type, "modality:" + row.evidence_modality, "source:" + source]) {
      let group = groups.get(key);
      if (!group) groups.set(key, group = []);
      group.push(i);
    }
  }
  if (fileDigest(scorerPath) !== atmScorer.sha256) throw new Error("ATM-Bench scorer SHA256 does not match the upstream pin");
  // Send each result once and frame the UTF-8 payload so the scorer need not wait for EOF.
  const input = Buffer.from(JSON.stringify([details, Object.fromEntries(groups)]));
  const args = ["-I", "-B", "-c", scorerEntry, scorerPath, String(TOP_K), String(input.length)];
  const official = JSON.parse(execFileSync("python3", args, {
    input, encoding: "utf8", timeout: 30_000,
  })) as Record<string, OfficialResult>;

  function summarize(key: string, rows: RetrievalDetail[]) {
    const scored = rows.filter((row) => row.gt_evidence_ids.length > 0);
    const hits = scored.filter((row) => row.retrieval_ids.slice(0, TOP_K).some((id) => row.gt_evidence_ids.includes(id)));
    return { official: official[key], "any-evidence-hit@10": hits.length / (scored.length || 1) };
  }
  return {
    overall: summarize("overall", details),
    categories: Object.fromEntries([...groups].filter(([key]) => key !== "overall").map(([key, indices]) =>
      [key, summarize(key, indices.map(i => details[i]))])),
  };
}

export async function retrieveAtmBench(sessions: Session[], questions: AtmQuestion[], adapter: Adapter = bm25Adapter, k = TOP_K): Promise<RetrievalDetail[]> {
  const state = await adapter.init(sessions);
  try {
    const details: RetrievalDetail[] = [];
    for (const item of questions) {
      const ranked = await adapter.query(item.question, state, k);
      details.push({
        question_id: item.id,
        question_type: item.type,
        evidence_modality: item.modality,
        gt_evidence_ids: item.evidenceIds,
        retrieval_ids: ranked.map((row) => row.sessionId),
      });
    }
    return details;
  } finally {
    await adapter.teardown?.(state);
  }
}
