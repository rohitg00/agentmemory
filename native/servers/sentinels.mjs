import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { state } from "./migrate.mjs";

const scope = "mem:native:sentinels";

// Read iii directly. A frontier or sentinel request can itself advance the timer.
async function background(kv, id, status) {
  const limit = Date.now() + 5000;
  let row = await kv.get(scope, id);
  while (row.status === "watching" && Date.now() < limit) {
    await sleep(25);
    row = await kv.get(scope, id);
  }
  assert.equal(row.status, status, "background timer " + row.name);
  if (status === "triggered") {
    assert.deepEqual(row.result, { reason: "timer_elapsed", durationMs: row.config.durationMs });
    assert(Date.parse(row.triggeredAt) >= Date.parse(row.createdAt) + Math.ceil(row.config.durationMs));
  }
}

const project = "sentinels";
const next = async api => (await api("/next?project=" + project)).suggestion;

export async function armSentinels(api, tool, server) {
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
  const { sentinel: withdrawn } = await api("/sentinels", {
    name: "Withdrawn", type: "timer", config: { durationMs: 60000 },
  });
  const timer = { type: "timer", config: { durationMs: 80.1 } };
  const { sentinel: late } = await api("/sentinels", {
    ...timer, name: "Too late", linkedActionIds: [expired], expiresInMs: 80.9,
  });
  const { sentinel: due } = await api("/sentinels", { ...timer, name: "Due" });
  assert.equal(due.status, "watching");
  await state(server, async kv => {
    await background(kv, due.id, "triggered");
    await background(kv, late.id, "expired");
    assert.equal((await kv.get(scope, withdrawn.id)).status, "watching");
    // Model a crash with an overdue timer on disk. The first deadline wins.
    await kv.set(scope, "snl_recovered", {
      ...due, id: "snl_recovered", createdAt: "2020-01-01T00:00:00.000Z", expiresAt: "2020-01-01T00:00:01.000Z",
    });
  });
  assert.equal((await api("/sentinels/cancel", { sentinelId: withdrawn.id })).sentinel.status, "cancelled");
  return { allowed, checkpoint, approval, obsolete, callback, late, due, withdrawn };
}

export async function fireSentinels(api, tool, { allowed, checkpoint, approval, obsolete, callback, late, due, withdrawn }, server) {
  await state(server, async kv => {
    await background(kv, "snl_recovered", "triggered");
    await background(kv, withdrawn.id, "cancelled");
  });
  const checked = await api("/sentinels/check", {});
  assert(checked.checkedCount >= 3 && Array.isArray(checked.triggered));
  const timers = async status => (await api("/sentinels?type=timer&status=" + status)).sentinels;
  assert.deepEqual((await timers("expired")).map(s => s.id), [late.id]);
  assert.deepEqual((await timers("triggered")).map(s => s.id), [due.id, "snl_recovered"]);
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
  await checkConditions(api, tool, server);
}

async function checkConditions(api, tool, server) {
  const owner = { project, cwd: "/tmp/sentinel", agentId: "qa", sessionId: "sentinel-session" };
  const threshold = { metric: "mem::fixture", operator: "gt", value: 2 };
  const pattern = "SENTINEL-[a-z]+[.]ts$";
  await api("/sentinels", { name: "Invalid", type: "pattern", config: { pattern: "[" } }, 400);
  await api("/sentinels", { name: "Invalid", type: "threshold", config: { ...threshold, operator: "ge" } }, 400);
  await api("/session/start", owner);
  const observe = (eventId, timestamp) => api("/observe", {
    ...owner, eventId, timestamp, hookType: "post_tool_use",
    data: { tool_name: "Read", tool_input: { file_path: "src/sentinel-note.ts" } },
  }, 201);
  await observe("sentinel-early", "2020-01-01T00:00:00.000Z");
  const { sentinel: watch } = await tool("memory_sentinel_create", {
    name: "Title", type: "pattern", config: JSON.stringify({ pattern }),
  });
  const { sentinel: count } = await api("/sentinels", { name: "Count", type: "threshold", config: threshold });
  const check = async () => (await api("/sentinels/check", {})).triggered;
  assert.deepEqual(await check(), []);
  await state(server, async kv => {
    await kv.set("mem:metrics", threshold.metric, { totalCalls: 2 });
    assert.deepEqual(await check(), []);
    await kv.set("mem:metrics", threshold.metric, { totalCalls: 3 });
  });
  const event = await observe("sentinel-later", new Date().toISOString());
  assert.deepEqual((await check()).sort(), [watch.id, count.id].sort());
  assert.deepEqual(await check(), []);
  const { sentinels } = await api("/sentinels?status=triggered");
  const result = id => sentinels.find(row => row.id === id).result;
  assert.deepEqual(result(watch.id), { reason: "pattern_matched", pattern,
    matchedObservationId: event.observationId, matchedTitle: "Read src/sentinel-note.ts" });
  assert.deepEqual(result(count.id), { reason: "threshold_crossed", metric: threshold.metric,
    operator: "gt", currentValue: 3, threshold: 2 });
}

export async function checkSentinels(api, { allowed }) {
  assert.deepEqual((await api("/frontier?project=" + project)).frontier.map(r => r.action.id), [allowed]);
  assert.deepEqual((await api("/sentinels?status=watching")).sentinels, []);
}
