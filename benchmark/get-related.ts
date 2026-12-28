import { registerRelationsFunction } from "../src/functions/relations.js";
import { logger } from "../src/logger.js";
import { KV } from "../src/state/schema.js";
import type { MemoryRelation } from "../src/types.js";

type Query = { memoryId: string; maxHops: number };
type GetRelated = (query: Query) => Promise<{ results: unknown[] }>;

logger.info = () => {};

function fixture(size: number, maxHops: number) {
  const relations: MemoryRelation[] = [];
  const memories = new Map([["root", { id: "root" }]]);
  const fanout = maxHops === 1 ? 100 : 50;
  const createdAt = "2026-01-01T00:00:00.000Z";
  const add = (sourceId: string, targetId: string) => {
    relations.push({ sourceId, targetId, type: "related", createdAt, confidence: 0.8 });
  };

  for (let i = 0; i < fanout; i++) {
    const id = `peer-${i}`;
    memories.set(id, { id });
    add("root", id);
    if (maxHops === 2) {
      const leaf = `leaf-${i}`;
      memories.set(leaf, { id: leaf });
      add(id, leaf);
    }
  }
  for (let i = relations.length; i < size; i++) {
    add(`unreachable-source-${i}`, `unreachable-target-${i}`);
  }

  let getRelated!: GetRelated;
  const sdk = {
    registerFunction(id: string, handler: GetRelated) {
      if (id === "mem::get-related") getRelated = handler;
    },
  };
  let rows = relations;
  const kv = {
    async *iterate() { yield rows; },
    async get(scope: string, id: string) {
      return scope === KV.memories ? memories.get(id) : null;
    },
    async set() {},
  };
  registerRelationsFunction(sdk as never, kv as never);

  return {
    call: () => getRelated({ memoryId: "root", maxHops }),
    countReads() {
      let sourceReads = 0;
      rows = relations.map(relation => ({
        ...relation,
        get sourceId() {
          sourceReads++;
          return relation.sourceId;
        },
      }));
      return () => sourceReads;
    },
  };
}

async function medianMs(call: ReturnType<typeof fixture>["call"]) {
  const batchSize = 100;
  const runBatch = async () => {
    const start = performance.now();
    for (let i = 0; i < batchSize; i++) await call();
    return (performance.now() - start) / batchSize;
  };
  await runBatch();
  const samples = [];
  for (let i = 0; i < 9; i++) samples.push(await runBatch());
  return samples.sort((a, b) => a - b)[4];
}

const cases = [];
for (const size of [100, 1_000, 5_000]) {
  for (const hops of [1, 2]) {
    const { call, countReads } = fixture(size, hops);
    cases.push({ size, hops, call, countReads, ms: await medianMs(call) });
  }
}
console.log("| Relations | Max hops | Results | sourceId reads/call | Median ms/call |");
console.log("| ---: | ---: | ---: | ---: | ---: |");
for (const { size, hops, call, countReads, ms } of cases) {
  const sourceReads = countReads();
  const { results } = await call();
  if (results.length !== 100) throw new Error(`Expected 100 results; got ${results.length}`);
  console.log(`| ${size} | ${hops} | ${results.length} | ${sourceReads()} | ${ms.toFixed(3)} |`);
}
