// Run `npx tsx benchmark/vector-scan-bench.ts` with the same Node version on each revision.
import { VectorIndex } from "../src/state/vector-index.js";

const index = new VectorIndex();
const dimensions = 3072;
let seed = 42;
function vector(): Float32Array {
  return Float32Array.from({ length: dimensions }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 31 - 1;
  });
}

for (let i = 0; i < 2048; i++) index.add(`obs_${i}`, "session", vector());
const queries = Array.from({ length: 12 }, vector);
for (const query of queries.slice(0, 3)) index.search(query, 20);
const times: number[] = [];
let checksum = 0;
for (const query of queries) {
  const start = performance.now();
  const hits = index.search(query, 20);
  times.push(performance.now() - start);
  for (const hit of hits) checksum += hit.score;
}
times.sort((a, b) => a - b);
const median = (times[5] + times[6]) / 2;
console.log({ vectors: index.size, dimensions, medianMs: median, checksum });
