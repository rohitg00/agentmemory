import assert from "node:assert/strict";
import { withServer } from "./compose.mjs";
import { client } from "./http.mjs";

// Compare public behavior, ignoring generated IDs, timestamps and backend-specific scores.
async function scenario(server) {
  const { api, request } = client(server);
  const scope = { project: "north", agentId: "ada" };
  const names = new Map();
  const events = {};
  const options = { query: "quartz", targetLayer: "memory", format: "compact", ...scope };
  events.auth = (await request("POST", "/search", options, "invalid")).status;
  for (const [name, owner] of [["original", scope], ["agent", { ...scope, agentId: "ben" }],
    ["project", { ...scope, project: "south" }]]) {
    const { memory } = await api("/remember", { ...owner, content: "Quartz archive " + name }, 201);
    names.set(memory.id, name);
  }
  const [memoryId] = names.keys();
  const result = response => response.results.map(hit => names.get(hit.obsId));
  events.search = result(await api("/search", options));
  events.agent = result(await api("/search", { ...options, agentId: "ben" }));
  events.project = result(await api("/search", { ...options, project: "south" }));
  const tiny = await api("/search", { ...options, token_budget: 1 });
  events.budget = [result(tiny), tiny.truncated, tiny.excluded_by_budget];
  events.expand = result(await api("/smart-search", { ...scope, expandIds: [memoryId] }));
  events.excluded = result(await api("/search", { ...options, excludeObservationIds: [memoryId] }));
  // The public lookup takes only an ID. check.mjs separately requires native
  // workers to enforce optional project filters on this route.
  events.lookup = names.get((await api("/memories/" + memoryId)).memory.id);
  events.delete = (await api("/forget", { ...scope, memoryId })).deleted;
  events.after = result(await api("/search", options));
  events.survivor = result(await api("/search", { ...options, agentId: "ben" }));
  return events;
}

const binaries = process.argv.slice(2);
assert(binaries.length, "Pass at least one native server binary");
const expected = await withServer("node-reference", scenario);
assert.deepEqual(expected.search, ["original"]);
assert.deepEqual(expected.survivor, ["agent"]);
assert.deepEqual(expected.after, []);
for (const binary of binaries) {
  const actual = await withServer(binary, scenario);
  assert.deepEqual(actual, expected, binary + " differs from the Node worker");
  console.log(binary, "matched", Object.keys(expected).length, "Node scenarios");
}
