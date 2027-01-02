import assert from "node:assert/strict";
import { client } from "./http.mjs";

export async function checkFlow(server, routes, run, previous) {
  const { api } = client(server, routes);
  const project = "native-routine";
  const agentId = "ada";
  const endpoint = "/flow/compress";
  const request = { runId: run.id, project, agentId };
  const reverse = { actionIds: [...run.actionIds].reverse(), project, agentId };
  if (previous) {
    assert.deepEqual(await api(endpoint, request), previous);
    assert.deepEqual(await api(endpoint, reverse), previous);
    return;
  }
  for (const args of [{}, { actionIds: [] }, { ...request, project: "other" }, { ...request, agentId: "ben" },
    { actionIds: [run.actionIds[0], run.actionIds[0]] }, { actionIds: ["act_missing"] }]) {
    await api(endpoint, args, 400);
  }
  const empty = await api(endpoint, { project, agentId: "ben" });
  assert.equal(empty.compressed, 0);
  assert.equal(empty.memoryId, undefined);
  const results = await Promise.all([api(endpoint, request), api(endpoint, reverse)]);
  const flow = results[0];
  assert.equal(flow.success, true);
  assert.deepEqual(flow, results[1]);
  assert.deepEqual(await api(endpoint, { project, agentId }), flow);
  assert.equal(flow.compressed, run.actionIds.length);
  assert.match(flow.summary.steps, /Compile \(artifact built\)\n2\. Checks/);
  assert.doesNotMatch(JSON.stringify(flow), /hidden/);
  const { memory } = await api("/memories/" + flow.memoryId);
  assert.equal(memory.type, "workflow");
  assert.equal(memory.project, project);
  assert.equal(memory.agentId, agentId);
  assert.deepEqual(memory.concepts, ["build", "test"]);
  assert.equal(memory.metadata.flowCompressed, true);
  assert.deepEqual(memory.metadata.actionIds, [...run.actionIds].sort());
  assert.doesNotMatch(JSON.stringify(memory), /hidden/);
  const find = async owner => (await api("/search", { query: "Compile", project, agentId: owner })).results.filter(r => r.obsId === flow.memoryId);
  assert.equal((await find(agentId)).length, 1);
  assert.deepEqual(await find("ben"), []);
  return flow;
}
