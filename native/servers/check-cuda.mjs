import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { withServer } from "./compose.mjs";
import { checkConfig } from "./diagnostics.mjs";
import { client } from "./http.mjs";

const binaries = process.argv.slice(2);
assert.equal(binaries.length, 2, "Usage: node native/servers/check-cuda.mjs <rust> <blood>");
assert.notEqual(realpathSync(binaries[0]), realpathSync(binaries[1]), "Pass both native implementations");

async function check(server) {
  const { api } = client(server);
  const scope = { project: "north", agentId: "ada" };
  const content = "A puppy is asleep on the sofa.";
  const query = "dog sleeping atop couch";
  const words = content.toLowerCase().match(/[a-z]+/g);
  assert(query.split(" ").every(term => !words.includes(term)));
  const save = async (content, other = {}) =>
    (await api("/remember", { ...scope, ...other, content }, 201)).memory.id;
  const search = async (args = {}, path = "/search") =>
    (await api(path, { ...scope, query, targetLayer: "memory", ...args })).results.map(r => r.obsId);
  async function cache(vectorDocuments, cudaEmbeddedRows) {
    const { index } = await api("/status");
    assert.equal(index.vectorDocuments, vectorDocuments, "wrong number of stored vectors");
    assert.equal(index.cudaEmbeddedRows, cudaEmbeddedRows, "wrong number of documents embedded on CUDA");
    return index;
  }

  await checkConfig(api, { cuda: true });
  const first = await save(content);
  const south = await save(query, { project: "south" });
  const ben = await save(query, { agentId: "ben" });
  await cache(0, 0);
  assert.deepEqual(await search(), [first]);
  await cache(1, 1);
  assert.deepEqual(await search({ project: "south" }), [south]);
  assert.deepEqual(await search({ agentId: "ben" }), [ben]);
  assert.deepEqual(await search({}, "/smart-search"), [first]);
  assert.deepEqual(await search({ excludeObservationIds: [first] }), []);
  await cache(3, 3);

  assert.equal((await api("/forget", { ...scope, project: "south", memoryId: first })).deleted, 0);
  assert.equal((await api("/forget", { ...scope, memoryId: first })).deleted, 1);
  await cache(2, 3);
  assert.deepEqual(await search(), []);

  // One more row than a full provider batch. The replacement must be visible immediately.
  for (let i = 0; i < 32; ++i) await save(`Database backup partition ${i}.`);
  const replacement = await save(content);
  assert.notEqual(replacement, first);
  assert.deepEqual(await search({ limit: 1 }), [replacement]);
  await cache(35, 36);

  const session = { ...scope, sessionId: "capture", cwd: "/tmp/capture" };
  await api("/session/start", session);
  const event = {
    ...session, eventId: "cuda-capture", timestamp: new Date().toISOString(), hookType: "post_tool_use",
    data: { tool_name: "Read", tool_input: { file_path: "A puppy is asleep on the sofa.txt" }, tool_response: "private payload" },
  };
  const { observationId } = await api("/observe", event, 201);
  const filter = { targetLayer: "observation", sessionId: session.sessionId };
  assert.deepEqual(await search({ ...filter, sessionId: "other" }), []);
  assert.deepEqual(await search({ ...filter, agentId: "ben" }), []);
  assert.deepEqual(await search({ ...filter, excludeObservationIds: [observationId] }), []);
  const expanded = await api("/smart-search", { ...scope, expandIds: [observationId] });
  assert.equal(expanded.results[0].obsId, observationId);
  assert(!JSON.stringify(expanded).includes("private payload"));
  await cache(35, 36);
  assert.deepEqual(await search(filter), [observationId]);
  assert.equal((await api("/observe", event)).status, "duplicate");
  await cache(36, 37);

  // Identical input in one batch isolates the ID tie-break from model scores.
  const tie = { project: "ties", limit: 2 };
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(await save(content, { project: tie.project }));
  ids.sort();
  assert.deepEqual(await search(tie), ids.slice(0, tie.limit));
  assert.deepEqual(await search({ ...tie, excludeObservationIds: [ids[0]] }), ids.slice(1, 3));
  const before = await cache(40, 41);

  await server.restart();
  await cache(0, 0);
  assert.deepEqual(await search({ limit: 1 }), [replacement]);
  await cache(33, 33);
  const recalled = await api("/mcp/call", { name: "memory_recall", arguments: { ...scope, ...filter, query } });
  assert.deepEqual(JSON.parse(recalled.content[0].text).results.map(r => r.obsId), [observationId]);
  await cache(34, 34);
  assert.deepEqual(await search(tie), ids.slice(0, tie.limit));
  const after = await cache(38, 38);

  await server.stopEmbeddings();
  assert.deepEqual(await search(), []);
  assert.deepEqual(await search(filter), []);
  assert.deepEqual(await search({ query: "puppy" }), [replacement]);
  assert.deepEqual(await search({ ...filter, query: "puppy" }), [observationId]);
  const offline = await save("Offline test record.");
  assert.deepEqual(await search({ query: "offline" }), [offline]);
  await cache(38, 38);
  return { cuda: server.cudaInfo, before, after, stableTies: true, lexicalFallback: true };
}

for (const binary of binaries) {
  const result = await withServer(binary, check, { cuda: true });
  console.log(JSON.stringify({ binary, ...result }));
}
