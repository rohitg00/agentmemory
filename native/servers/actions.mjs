import assert from "node:assert/strict";

const project = "action-tests";
const get = async (api, actionId) => (await api("/actions/get?actionId=" + actionId)).action;

export async function prepareActions(api, tool) {
  const { action: build } = await api("/actions", { project, title: "Build artifacts" }, 201);
  const { action: test } = await tool("memory_action_create", {
    project, title: "Check artifacts", requires: build.id, tags: "ci, release", priority: 10, agentId: "ada",
  });
  assert.equal(test.status, "blocked");
  assert.deepEqual(test.tags, ["ci", "release"]);
  assert.equal(test.createdBy, "ada");
  await tool("memory_facet_tag", { targetType: "action", targetId: test.id, dimension: "queue", value: "ci" });
  const { action: ship } = await api("/actions", { project, title: "Publish artifacts", priority: 9 }, 201);
  const edge = { type: "requires", sourceActionId: ship.id, targetActionId: test.id };
  await api("/actions/edges", { ...edge, targetActionId: ship.id }, 400);
  assert.equal((await api("/actions/edges", edge, 201)).edge.targetActionId, test.id);
  assert.equal((await api("/next?project=" + project)).suggestion.actionId, build.id);
  assert.deepEqual((await tool("memory_frontier", { project })).frontier.map(r => r.action.id), [build.id]);
  assert.equal((await api("/leases/acquire", { actionId: test.id, agentId: "ada" })).success, false);

  const { checkpoint: ci } = await api("/checkpoints", {
    name: "CI", type: "ci", linkedActionIds: [test.id],
  }, 201);
  const { checkpoint: approval } = await tool("memory_checkpoint", {
    operation: "create", name: "Review", type: "approval", linkedActionIds: ship.id,
  });
  assert.equal(ci.status, "pending");
  assert.equal(approval.status, "pending");
  const claims = await Promise.all(["ada", "ben"].map(agentId =>
    api("/leases/acquire", { actionId: build.id, agentId })));
  assert.deepEqual(claims.map(c => c.success).sort(), [false, true]);
  const { lease } = claims.find(c => c.success);
  assert.equal(claims.find(c => !c.success).heldBy, lease.agentId);
  return { build, test, ship, ci, approval, lease };
}

export async function completeActions(api, tool, { build, test, ship, ci, approval, lease }) {
  const matches = await api("/facets/query", { targetType: "action", matchAll: ["queue:ci"] });
  assert.deepEqual(matches.results.map(r => r.targetId), [test.id]);
  const owner = { actionId: build.id, agentId: lease.agentId };
  const other = { ...owner, agentId: owner.agentId === "ada" ? "ben" : "ada" };
  assert.equal((await api("/leases/renew", other)).success, false);
  assert.equal((await api("/leases/renew", owner)).lease.id, lease.id);
  const held = await tool("memory_lease", { ...owner, operation: "acquire" });
  assert.equal(held.lease.id, lease.id);
  assert.deepEqual((await api(`/frontier?project=${project}&agentId=${other.agentId}`)).frontier, []);
  const release = { ...owner, leaseId: lease.id, result: "Build complete" };
  assert.equal((await api("/leases/release", { ...release, leaseId: "stale" })).success, false);
  assert.equal((await api("/leases/release", release)).released, true);
  assert.equal((await get(api, build.id)).status, "done");
  assert.equal((await get(api, test.id)).status, "blocked");
  assert.equal((await tool("memory_next", { project })).suggestion, null);

  const pending = await api("/checkpoints?status=pending&type=ci");
  assert.deepEqual(pending.checkpoints.map(c => c.id), [ci.id]);
  assert.equal((await api("/checkpoints/resolve", { checkpointId: ci.id, status: "passed" })).unblockedCount, 1);
  assert.equal((await tool("memory_next", { project })).suggestion.actionId, test.id);
  assert.equal((await tool("memory_action_update", { actionId: test.id, status: "done" })).action.status, "done");
  assert.equal((await get(api, ship.id)).status, "blocked");
  const resolved = await tool("memory_checkpoint", {
    operation: "resolve", checkpointId: approval.id, status: "passed",
  });
  assert.equal(resolved.unblockedCount, 1);
  assert.equal((await api("/next?project=" + project)).suggestion.actionId, ship.id);
  assert.equal((await api("/actions/update", { actionId: ship.id, status: "done" })).action.status, "done");
}

export async function checkCompleted(api, { build, test, ship }) {
  const { actions } = await api(`/actions?project=${project}&status=done`);
  assert.deepEqual(actions.map(a => a.id).sort(), [build.id, test.id, ship.id].sort());
  assert.equal((await api("/next?project=" + project)).suggestion, null);
}
