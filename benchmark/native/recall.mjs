import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import "tsx/esm";

const { values: { timings, cuda } } = parseArgs({
  options: { timings: { type: "boolean" }, cuda: { type: "boolean" } },
});
const backend = process.env.AGENTMEMORY_VECTOR_BACKEND || "node";
// Keep a full GPU batch eligible even after removing the last memory.
const [count, dimensions] = timings ? [2048, 3072] : [cuda || backend === "cuda" ? 1025 : 128, 1536];
const home = mkdtempSync(fileURLToPath(new URL("./.recall-", import.meta.url)));
const standalone = fileURLToPath(new URL("../../dist/standalone.mjs", import.meta.url));
const secret = randomUUID();
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, AGENTMEMORY_DATA_DIR: home, AGENTMEMORY_ENV_FILE: home + "/.env",
  AGENTMEMORY_AGENT_SCOPE: "shared", AGENT_ID: "", RERANK_ENABLED: "false",
});

const handlers = new Map();
const routes = new Map();
const sdk = {
  registerFunction(id, fn) { handlers.set(id.id ?? id, fn); },
  registerTrigger({ type, config, function_id }) {
    if (type === "http" && config.http_method === "POST" && ["api::search", "mcp::http"].includes(function_id)) {
      routes.set(config.api_path, function_id);
    }
  },
  trigger({ function_id, payload }) { return handlers.get(function_id)(payload); },
};
const server = createServer(async (request, response) => {
  try {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const reply = await sdk.trigger({ function_id: routes.get(request.url),
      payload: { method: request.method, headers: request.headers, body: JSON.parse(raw) } });
    response.writeHead(reply.status_code, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
});

try {
  const { createGraphIndexState } = await import("../../test/helpers/graph-index-state.ts");
  const { registerSearchFunction, getSearchIndex, setHybridRanker } = await import("../../src/functions/search.ts");
  const { HybridSearch } = await import("../../src/state/hybrid-search.ts");
  const { VectorIndex } = await import("../../src/state/vector-index.ts");
  const { memoryToObservation } = await import("../../src/state/memory-utils.ts");
  const { KV } = await import("../../src/state/schema.ts");
  const { registerApiTriggers } = await import("../../src/triggers/api.ts");
  const { registerMcpEndpoints } = await import("../../src/mcp/server.ts");
  const { MODERN_PROTOCOL_VERSIONS } = await import("../../src/mcp/streamable-http.ts");
  const { logger } = await import("../../src/logger.ts");
  logger.info = () => {};
  const { kv, calls } = createGraphIndexState();
  const index = getSearchIndex();
  const vectors = new VectorIndex();
  assert.equal(vectors.backend, backend);
  let scoredRows = vectors.cudaScoredRows;
  function verifyCuda(operation) {
    if (backend !== "cuda") return;
    assert(vectors.cudaScoredRows > scoredRows, `No CUDA rows scored for ${operation}`);
    scoredRows = vectors.cudaScoredRows;
  }
  const embedding = (distance) => {
    const row = new Float32Array(dimensions).fill(1 / Math.sqrt(dimensions - 1));
    row[row.length - 1] = distance;
    return row;
  };
  const provider = { embed: async () => embedding(0) };
  const hybrid = new HybridSearch(index, vectors, provider, kv, 0.4, 0.6, 0, false);
  setHybridRanker(hybrid.search.bind(hybrid));
  registerSearchFunction(sdk, kv);
  registerApiTriggers(sdk, kv, secret);
  registerMcpEndpoints(sdk, kv, secret);

  // The strongest match belongs to a different project. Only the second query has a lexical match.
  for (let i = count; i >= 0; i--) {
    const memory = { id: "mem_" + i, project: i ? "alpha" : "other", type: "fact",
      concepts: [], files: [], strength: 7, sessionIds: [],
      title: i === 17 ? "Saffron" : "Record " + i, content: "Stored value " + i,
      createdAt: "2026-01-01T00:00:00Z", isLatest: true };
    await kv.set(KV.memories, memory.id, memory);
    index.add(memoryToObservation(memory), "memory", memory.project);
    vectors.add(memory.id, "memory", embedding(i));
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  async function post(path, body, headers = {}) {
    const reply = await fetch(base + "/agentmemory/" + path, {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", authorization: "Bearer " + secret, ...headers },
      signal: AbortSignal.timeout(5000),
    });
    const text = await reply.text();
    calls.length = 0; // Don't measure the fixture's unbounded call history.
    assert.equal(reply.status, 200, text);
    verifyCuda(path === "mcp" ? "MCP HTTP" : body.query);
    return JSON.parse(text);
  }
  const args = { query: "quartz", targetLayer: "memory", project: "alpha", limit: 3, format: "compact" };
  const version = MODERN_PROTOCOL_VERSIONS[0];
  const message = { jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "memory_recall", arguments: args, _meta: {
      "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {},
    } } };
  const unpack = (packet) => JSON.parse(packet.result.content[0].text);
  const ids = (result) => result.results.map(row => row.obsId);
  const baseline = await post("search", args);
  assert.deepEqual(ids(baseline), ["mem_1", "mem_2", "mem_3"]);
  assert.deepEqual(ids(await post("search", { ...args, query: "saffron" })), ["mem_17", "mem_1", "mem_2"]);
  const http = await post("mcp", message, {
    "mcp-method": message.method, "mcp-name": message.params.name, "mcp-protocol-version": version,
  });
  assert.deepEqual(unpack(http), baseline);
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [standalone], {
      timeout: 10000, env: {
        HOME: home, USERPROFILE: home, AGENTMEMORY_FORCE_PROXY: "1", AGENTMEMORY_URL: base, AGENTMEMORY_SECRET: secret,
      },
    }, (error, output) => error ? reject(error) : resolve(output));
    child.stdin.end(JSON.stringify(message) + "\n");
  });
  assert.deepEqual(unpack(JSON.parse(stdout)), baseline);
  verifyCuda("MCP stdio");
  const last = "mem_" + count;
  vectors.add(last, "memory", embedding(0.5));
  assert.deepEqual(ids(await post("search", args)), [last, "mem_1", "mem_2"]);
  vectors.remove(last);
  assert.deepEqual(ids(await post("search", args)), ids(baseline));
  vectors.add(last, "memory", embedding(count));
  const report = { backend, transports: ["REST", "MCP HTTP", "stdio"], ids: ids(baseline), count, dimensions };
  if (timings) {
    const retained = () => {
      if (!global.gc) return null;
      global.gc();
      global.gc();
      const { heapUsed, arrayBuffers, rss } = process.memoryUsage();
      return { retainedMiB: (heapUsed + arrayBuffers) / 2 ** 20, rssMiB: rss / 2 ** 20 };
    };
    const warmups = 40, timedQueries = 200;
    const requests = [args, { ...args, query: "saffron" }];
    const times = [];
    for (let i = 0; i < warmups; i++) await post("search", requests[i % 2]);
    const before = retained();
    const start = process.cpuUsage();
    for (let i = 0; i < timedQueries; i++) {
      const then = performance.now();
      const result = await post("search", requests[i % 2]);
      times.push(performance.now() - then);
      assert.equal(result.results[0].obsId, i % 2 ? "mem_17" : "mem_1");
    }
    const { user, system } = process.cpuUsage(start);
    times.sort((a, b) => a - b);
    const percentile = fraction => times[Math.ceil(fraction * timedQueries) - 1];
    report.rest = { warmups, timedQueries, p50Ms: percentile(0.5), p95Ms: percentile(0.95),
      cpuMsPerQuery: (user + system) / 1000 / timedQueries, before, after: retained() };
  }
  assert.equal(vectors.backend, backend);
  if (backend === "cuda") report.cudaScoredRows = scoredRows;
  console.log(JSON.stringify(report));
} finally {
  server.close();
  rmSync(home, { recursive: true, force: true });
}
