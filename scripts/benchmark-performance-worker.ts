import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildContent, CONCEPTS, mulberry32, NOUNS } from "../benchmark/lib/corpus.js";
import { pXX } from "../benchmark/lib/percentiles.js";
import type { CompressedObservation } from "../src/types.js";
import { fixtures, type PerformanceSample } from "./benchmark-performance.js";

const source = (file: string) => pathToFileURL(join(process.argv[2], "src/state", file)).href;
const { SearchIndex }: typeof import("../src/state/search-index.js") = await import(source("search-index.ts"));
const { VectorIndex }: typeof import("../src/state/vector-index.js") = await import(source("vector-index.ts"));

function cpuMs(start: NodeJS.CpuUsage) {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1_000;
}

function retainedBytes() {
  if (!global.gc) throw new Error("Retained memory requires --expose-gc");
  // Collect wrappers and their backing stores before counting retained vector bytes.
  global.gc();
  global.gc();
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return heapUsed + arrayBuffers;
}

type Hit = { obsId: string; score: number };
type Index<Q> = { size: number; has(id: string): boolean; search(query: Q, k: number): Hit[] };

function measure<Q, I extends Index<Q>, Row>(
  { records, k }: { records: number; k: number },
  queries: Q[],
  create: () => I,
  generate: (count: number) => Row[],
  add: (index: I, row: Row) => void,
) {
  // Keep input generation outside the write timer and drop temporary rows before GC.
  function build(count: number) {
    const rows = generate(count);
    const index = create();
    const start = process.cpuUsage();
    for (const row of rows) add(index, row);
    return { index, writeCpuMsPer1k: cpuMs(start) * 1_000 / count };
  }

  build(512);
  const empty = retainedBytes();
  const { index, writeCpuMsPer1k } = build(records);
  for (let pass = 0; pass < 2; pass++) {
    for (const query of queries) index.search(query, k);
  }
  const retainedMiB = (retainedBytes() - empty) / 2 ** 20;
  if (index.size !== records) throw new Error("Incomplete performance index");

  const times: number[] = [];
  let cpu = 0;
  for (let pass = 0; pass < fixtures.timedPasses; pass++) {
    const results: Hit[][] = [];
    const start = process.cpuUsage();
    for (const query of queries) {
      const before = performance.now();
      const hits = index.search(query, k);
      times.push(performance.now() - before);
      results.push(hits);
    }
    cpu += cpuMs(start);
    for (const hits of results) {
      if (hits.length !== k || new Set(hits.map(h => h.obsId)).size !== k ||
          hits.some(h => !index.has(h.obsId) || !Number.isFinite(h.score))) {
        throw new Error("Invalid performance search results");
      }
    }
  }
  times.sort((a, b) => a - b);
  return { timedQueries: times.length, p50Ms: pXX(times, 50), p95Ms: pXX(times, 95),
    cpuMsPerQuery: cpu / times.length, retainedMiB, writeCpuMsPer1k };
}

function observations(count: number): CompressedObservation[] {
  const rng = mulberry32(42);
  return Array.from({ length: count }, (_, i) => ({
    id: "obs_" + i, sessionId: "session_" + i, timestamp: "2026-12-01T00:00:00.000Z",
    type: "discovery", title: "", narrative: buildContent(rng, i), facts: [], concepts: [], files: [], importance: 5,
  }));
}

function vectors(count: number, seed: number) {
  return Array.from({ length: count }, () => {
    const values = new Float32Array(fixtures.vector.dimensions);
    for (let j = 0; j < values.length; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      values[j] = seed / 2 ** 31 - 1;
    }
    return values;
  });
}

const queries = NOUNS.flatMap((noun, i) => {
  const concept = CONCEPTS[i % CONCEPTS.length];
  return [
    noun + " " + concept,
    "What did we learn about " + noun + " " + concept + "?",
    "How many of the team's " + noun + " changes were about " + concept + "?",
    "What is the name of the " + noun + " " + concept + "?",
  ];
});
const sample: PerformanceSample = {
  keyword: measure(fixtures.keyword, queries, () => new SearchIndex(), observations, (index, row) => index.add(row)),
  vector: measure(fixtures.vector, vectors(fixtures.vector.queriesPerPass, 43), () => new VectorIndex(),
    count => vectors(count, 42).map((values, i) => ({ id: "obs_" + i, values })),
    (index, row) => index.add(row.id, "session", row.values)),
};
console.log(JSON.stringify(sample));
