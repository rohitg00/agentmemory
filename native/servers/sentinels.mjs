import assert from "node:assert/strict";

const project = "sentinels";
const next = async api => (await api("/next?project=" + project)).suggestion;

export async function armSentinels(api, tool) {
  const action = async title => (await api("/actions", { title, project }, 201)).action.id;
  const allowed = await action("Await review");
  const cancelled = await action("Cancelled review");
  const expired = await action("Expired review");
  const { checkpoint } = await api("/checkpoints", {
    name: "Review tests", type: "ci", linkedActionIds: [allowed],
  }, 201);
  const { sentinel: approval } = await tool("memory_sentinel_create", {
    name: "Owner review", type: "approval", linkedActionIds: allowed, config: JSON.stringify({ team: "qa" }),
  });
  assert.equal(approval.status, "watching");
  assert.equal(approval.config.team, "qa");
  const { sentinel: obsolete } = await api("/sentinels", {
    name: "Retired", type: "custom", linkedActionIds: [cancelled],
  });
  const { sentinel: callback } = await api("/sentinels", {
    name: "Manual handoff", type: "webhook", config: { path: "/manual" },
  });
  const timer = { type: "timer", config: { durationMs: 1 } };
  const { sentinel: late } = await api("/sentinels", {
    ...timer, name: "Too late", linkedActionIds: [expired], expiresInMs: 1,
  });
  const { sentinel: due } = await api("/sentinels", { ...timer, name: "Due" });
  return { allowed, checkpoint, approval, obsolete, callback, late, due };
}

export async function fireSentinels(api, tool, { allowed, checkpoint, approval, obsolete, callback, late, due }) {
  const checked = await api("/sentinels/check", {});
  assert(checked.checkedCount >= 3 && Array.isArray(checked.triggered));
  const timers = async status => (await api("/sentinels?type=timer&status=" + status)).sentinels;
  assert.deepEqual((await timers("expired")).map(s => s.id), [late.id]);
  assert.deepEqual((await timers("triggered")).map(s => s.id), [due.id]);
  const { edges } = await api("/actions/get?actionId=" + allowed);
  assert(edges.some(e => e.type === "gated_by" && e.targetActionId === approval.id));
  assert.equal((await api("/sentinels/cancel", { sentinelId: obsolete.id })).sentinel.status, "cancelled");
  assert.equal((await api("/sentinels/trigger", { sentinelId: obsolete.id })).success, false);
  assert.equal((await api("/sentinels/trigger", { sentinelId: callback.id })).success, true);
  assert.equal((await api("/checkpoints/resolve", { checkpointId: checkpoint.id, status: "passed" })).unblockedCount, 0);
  assert.equal(await next(api), null);
  const result = { approved: true };
  const fired = await tool("memory_sentinel_trigger", { sentinelId: approval.id, result: JSON.stringify(result) });
  assert.deepEqual(fired.sentinel.result, result);
  assert.equal(fired.unblockedCount, 1);
  assert.equal((await next(api)).actionId, allowed);
}

export async function checkSentinels(api, { allowed }) {
  assert.deepEqual((await api("/frontier?project=" + project)).frontier.map(r => r.action.id), [allowed]);
  assert.deepEqual((await api("/sentinels?status=watching")).sentinels, []);
}
