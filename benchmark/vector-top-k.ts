// Run `node --import tsx benchmark/vector-top-k.ts` on base and head to compare.
import { VectorIndex } from "../src/state/vector-index.js";

type Order = "ascending" | "random" | "descending";

const DIM = 64;

function buildIndex(size: number, order: Order): { index: VectorIndex; query: Float32Array } {
  const index = new VectorIndex();
  const query = new Float32Array(DIM);
  query[0] = 1;

  let seed = 42;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };

  for (let i = 0; i < size; i++) {
    const v = new Float32Array(DIM);
    let t: number;
    if (order === "ascending") t = i / size;
    else if (order === "descending") t = 1 - i / size;
    else t = nextRand();
    const angle = Math.PI * (1 - t);
    v[0] = Math.cos(angle);
    v[1] = Math.sin(angle);
    index.add(`obs_${i}`, "session", v);
  }
  return { index, query };
}

function measureCase(size: number, limit: number, order: Order) {
  const { index, query } = buildIndex(size, order);
  const batchSize = size >= 30_000 ? 5 : size >= 10_000 ? 10 : 25;

  const runBatch = () => {
    const start = performance.now();
    for (let i = 0; i < batchSize; i++) index.search(query, limit);
    return (performance.now() - start) / batchSize;
  };

  // Warmup
  runBatch();
  const samples: number[] = [];
  for (let i = 0; i < 9; i++) samples.push(runBatch());
  samples.sort((a, b) => a - b);
  const medianMs = samples[4];

  // Count Array.prototype.sort calls and comparator invocations in a separate call
  let sorts = 0;
  let comparisons = 0;
  const origSort = Array.prototype.sort;
  Array.prototype.sort = function <T>(this: T[], compareFn?: (a: T, b: T) => number): T[] {
    sorts++;
    return origSort.call(
      this,
      compareFn
        ? (a: T, b: T) => {
            comparisons++;
            return compareFn(a, b);
          }
        : undefined,
    );
  };
  let hits: Array<{ obsId: string; sessionId: string; score: number }>;
  try {
    hits = index.search(query, limit);
  } finally {
    Array.prototype.sort = origSort;
  }

  let checksum = 0;
  for (const h of hits) checksum += h.score;
  return { size, limit, order, sorts, comparisons, medianMs, checksum };
}

const specs: Array<{ size: number; limit: number }> = [
  { size: 1_000, limit: 20 },
  { size: 5_000, limit: 20 },
  { size: 10_000, limit: 100 },
  { size: 30_000, limit: 100 },
];
const orders: Order[] = ["ascending", "random", "descending"];

console.log("| Vectors | k | Order | Sorts/call | Sort comparisons/call | Median ms/call | Score checksum |");
console.log("| ---: | ---: | --- | ---: | ---: | ---: | ---: |");
for (const { size, limit } of specs) {
  for (const order of orders) {
    const row = measureCase(size, limit, order);
    console.log(
      `| ${row.size.toLocaleString("en-US")} | ${row.limit} | ${row.order} | ${row.sorts.toLocaleString("en-US")} | ${row.comparisons.toLocaleString("en-US")} | ${row.medianMs.toFixed(3)} | ${row.checksum.toFixed(6)} |`,
    );
  }
}
