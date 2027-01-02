import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: { smoke, cuda } } = parseArgs({
  options: { smoke: { type: "boolean" }, cuda: { type: "boolean" } },
});
const fixture = fileURLToPath(new URL("./recall.mjs", import.meta.url));
const backends = cuda ? ["node", "cuda"] : ["node", "rust", "blood"];
const samples = Object.fromEntries(backends.map(name => [name, []]));
const args = ["--expose-gc", fixture];
if (!smoke) args.push("--timings");
if (cuda) args.push("--cuda");
const rounds = smoke ? 1 : 6;
for (let round = 0; round < rounds; round++) {
  // Alternate the pair or balance all six permutations of the trio.
  const first = round % backends.length;
  const order = [...backends.slice(first), ...backends.slice(0, first)];
  if (!cuda && round >= 3) order.reverse();
  for (const backend of order) {
    const stdout = execFileSync(process.execPath, args, {
      encoding: "utf8", timeout: 60000, env: { ...process.env, AGENTMEMORY_VECTOR_BACKEND: backend },
    });
    const sample = JSON.parse(stdout.trim().split("\n").at(-1));
    assert.equal(sample.backend, backend);
    samples[backend].push(sample);
  }
}

const medians = {};
const regressions = [];
if (!smoke) {
  for (const backend of backends) {
    const median = read => {
      const values = samples[backend].map(s => read(s.rest)).sort((a, b) => a - b);
      assert(values.every(Number.isFinite));
      return (values[2] + values[3]) / 2;
    };
    const result = medians[backend] = {
      p50Ms: median(s => s.p50Ms), p95Ms: median(s => s.p95Ms),
      cpuMsPerQuery: median(s => s.cpuMsPerQuery),
      retainedMiB: median(s => s.after.retainedMiB), rssMiB: median(s => s.after.rssMiB),
    };
    if (backend === "node") continue;
    for (const metric of ["p50Ms", "p95Ms", "cpuMsPerQuery", "retainedMiB"]) {
      const base = medians.node[metric];
      const limit = metric === "retainedMiB" ? base + 0.75 : base * 1.05;
      if (result[metric] > limit) regressions.push({ backend, metric, base, limit, actual: result[metric] });
    }
  }
}
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch,
  rounds, medians, regressions, samples }, null, 2));
if (regressions.length) process.exitCode = 1;
