import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { withServer } from "./compose.mjs";

const { pXX } = await import("../../benchmark/lib/percentiles.ts");
const extended = process.argv[2] === "--extended";
const mixed = process.argv[2] === "--mixed";
const binaries = process.argv.slice(extended || mixed ? 3 : 2);
const serverCpus = process.env.AGENTMEMORY_BENCH_SERVER_CPUS;
if (serverCpus) assert.match(serverCpus, /^\d+(-\d+)?(,\d+(-\d+)?)*$/, "Expected a Linux CPU list");
assert.equal(process.platform, "linux", "Worker accounting needs Linux procfs");
assert(binaries.length, "Pass one or more worker binaries, or node-reference for the built JS worker");
const ticks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
const rows = mixed ? 4096 : extended ? 1024 : 256;
const queries = extended || mixed ? 2000 : 500;

// Only charge the application worker. The client, engine and state worker are separate processes.
function sample(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const rss = Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1]);
  const anonymous = Number(status.match(/^RssAnon:\s+(\d+)/m)?.[1]);
  assert(rss > 0 && anonymous >= 0);
  return {
    cpu: (Number(fields[11]) + Number(fields[12])) * 1000 / ticks,
    rssMiB: rss / 1024, anonymousMiB: anonymous / 1024,
  };
}

async function run({ base, secret, pid }) {
  async function post(path, body) {
    const response = await fetch(base + path, {
      method: "POST", signal: AbortSignal.timeout(10000),
      headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const reply = await response.json();
    assert(response.ok, path + " " + JSON.stringify(reply).slice(0, 180));
    return reply;
  }
  const project = "native-bench";
  const expected = [];
  const start = sample(pid);
  for (let i = 0; i < rows; ++i) {
    const { memory } = await post("/remember", {
      project, content: `Change ticket${i} tracks the blue archive and zone${i % 16}.`,
    });
    expected.push(memory.id);
  }
  assert.equal(new Set(expected).size, rows);
  const written = sample(pid);
  const zones = mixed ? Array.from({ length: 16 }, (_, zone) =>
    expected.filter((_, i) => i % 16 === zone).sort().slice(0, 5)) : [];
  async function query(i) {
    const key = (i * 31) % rows;
    const ticket = "ticket" + key;
    const zone = "zone" + (key % 16);
    const probe = mixed ? i % 3 : 0;
    const response = await post("/search", {
      project, query: probe === 0 ? ticket : probe === 1 ? zone : ticket + " " + zone,
      limit: 5, targetLayer: "memory", format: "compact",
    });
    if (probe === 1) {
      assert.deepEqual(response.results.map(row => row.obsId), zones[key % 16], "wrong top five for tied scores");
    } else {
      assert.equal(response.results[0]?.obsId, expected[key], "wrong first match");
    }
  }
  for (let i = 0; i < 50; i++) await query(i);
  const before = sample(pid);
  const times = [];
  for (let i = 0; i < queries; ++i) {
    const then = performance.now();
    await query(i);
    times.push(performance.now() - then);
  }
  const after = sample(pid);
  times.sort((a,b) => a - b);
  return {
    writeCpuMs: (written.cpu - start.cpu) / rows,
    searchCpuMs: (after.cpu - before.cpu) / queries,
    rssMiB: after.rssMiB, anonymousMiB: after.anonymousMiB,
    p50Ms: pXX(times, 50), p95Ms: pXX(times, 95),
  };
}

for (const binary of binaries) {
  const sample = await withServer(binary, run, { serverCpus });
  console.log(JSON.stringify({ binary, rows, queries, serverCpus, ...(mixed && { workload: "mixed" }), ...sample }));
}
