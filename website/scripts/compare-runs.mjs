import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("Pass the directory containing the scored local runs");
const read = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
const methods = { hybrid: "hybrid", lexical: "lexical", mem0: "mem", supermemory: "sm", hindsight: "h", langgraph: "langgraph", sqlite: "fts" };
const budgets = { short: "400", long: "1200", five: "5" };

function aggregate(rows, mode, limit) {
  const scores = {};
  for (const [key, id] of Object.entries(methods)) {
    const passed = rows.filter((row) => {
      const result = row[id][mode][limit];
      assert.ok(result === 0 || result === 1, "Expected a binary result");
      return result === 1;
    });
    scores[key] = { hits: passed.length };
    if (id !== "hybrid" && id !== "lexical") {
      for (const rank of ["hybrid", "lexical"]) {
        scores[key][rank] = passed.filter((row) => row[rank][mode][limit] === 1).length;
      }
    }
  }
  return scores;
}

function dataset(file, name, source, sample, counts) {
  const data = read(file);
  const rows = Object.values(data);
  assert.equal(rows.length, counts.all);
  const views = Object.entries(counts).map(([id, n]) => {
    const selected = id === "all" ? rows : rows.filter((row) => row.group === id);
    assert.equal(selected.length, n, name + " " + id);
    const scores = (mode) => Object.fromEntries(Object.entries(budgets).map(([budget, limit]) =>
      [budget, aggregate(selected, mode, limit)]));
    return { id, n, original: scores("raw"), reranked: scores("shared") };
  });
  return { name, source, sample, scoresSha256: createHash("sha256").update(JSON.stringify(data)).digest("hex"), views };
}

const run = read("provider-live.json");
assert.equal(run.revision, "b1bf403b4a255fe4e617e3639e28fa17106edd61");
assert.equal(run.workload, "4a53126b0193a98f198f6854f8b94ffdf15e8929de3da6bf41e4bba65adc391f");
assert.equal(run.langgraphCheckpoint, "4.3.2");
const results = {
  date: "2026-12-12",
  revision: run.revision,
  workloadSha256: run.workload,
  provenance: "We ran AgentMemory and LangGraph locally and verified the archived results from Mem0, Supermemory and Hindsight. All five used the same questions and scoring rules.",
  scope: "Local retrieval from original passages. No answer generation or hosted services.",
  metric: "A hit requires every annotated source text in full after whitespace normalization. Identical text can match more than one source.",
  counts: "hits counts successes. The hybrid and lexical fields on other systems count successes shared with that AgentMemory ranking on the same questions.",
  cutoffs: { short: "First 400 tokens", long: "First 1200 tokens", five: "First five results" },
  tokenizer: "Qwen3-0.6B at c1899de289a04d12100db370d81485cdf75e47ca, newline separators, no special tokens",
  original: "Each local system returns up to 100 passages. Peer embeddings use BGE-small-en-v1.5, 384 dimensions.",
  reranked: "Reorder each system's candidates by reciprocal rank fusion of original and BGE similarity ranks. One-based ranks, k = 60, original order breaks ties. Exploratory client step.",
  ranker: "https://huggingface.co/Qdrant/bge-small-en-v1.5-onnx-Q/tree/aa8f8b060edb00e03bfdd08813a2949946c8ba55",
  systems: {
    hybrid: "AgentMemory development build, passage expansion with local MiniLM-L6-v2, quantized 8-bit",
    lexical: "AgentMemory development build, passage expansion with lexical search",
    mem0: "Mem0 2.2.1, local Qdrant with FastEmbed BM25, inference disabled, threshold zero",
    supermemory: "Supermemory standalone 0.0.9, instant ingestion and chunk search, no query rewriting or reranking, threshold zero",
    hindsight: "Hindsight API slim 1.3.2, PostgreSQL 17 and pgvector, high recall budget, chunks only, no fact extraction or cross-encoder",
    langgraph: `LangGraph InMemoryStore (langgraph-checkpoint ${run.langgraphCheckpoint}), one item per turn or passage, BGE cosine search within one namespace at a time`,
    sqlite: "SQLite FTS5 full-text baseline, Porter stemming, OR query, rank then row ID",
  },
  datasets: {
    locomo: dataset("locomo.json", "LoCoMo",
      "https://github.com/snap-research/locomo/blob/cbfbc1dba6bc53d00625212a0f22d55ffee7c1fc/data/locomo10.json",
      "10 conversations, 5,882 turns. Of 1,540 non-adversarial questions, four had no evidence and five had unresolved turn IDs.",
      { all: 1531, "single-hop": 840, "multi-hop": 279, temporal: 320, "open-domain": 92 }),
    hotpot: dataset("hotpot.json", "HotpotQA",
      "https://huggingface.co/datasets/hotpotqa/hotpot_qa/viewer/distractor/validation",
      "First 200 distractor validation questions. Each search covers only the supplied articles for that question, split into passages of up to 900 UTF-16 units.",
      { all: 200, bridge: 166, comparison: 34 }),
  },
};
writeFileSync(new URL("../public/comparison-runs.json", import.meta.url), JSON.stringify(results, null, 2) + "\n");
