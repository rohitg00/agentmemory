import assert from "node:assert/strict";

const project = "drafts";

export async function prepareSketches(api, tool) {
  const { sketch } = await tool("memory_sketch_create", { title: "Explore release", project });
  assert.equal(sketch.status, "active");
  const draft = { sketchId: sketch.id };
  const { action } = await api("/sketches/add", { ...draft, title: "Stage" });
  assert.equal(action.sketchId, sketch.id);
  const dependent = { title: "Inspect", dependsOn: [action.id] };
  const { action: inspect, edges } = await api("/sketches/add", { ...draft, ...dependent });
  assert.equal(edges.length, 1);
  assert.equal(edges[0].sourceActionId, inspect.id);
  assert.equal(edges[0].targetActionId, action.id);

  const { sketch: other } = await api("/sketches", { project, title: "Alternate plan" });
  const discard = { sketchId: other.id };
  assert.equal((await api("/sketches/add", { ...discard, ...dependent })).success, false);
  await api("/sketches/add", { ...discard, title: "Build again" });
  assert.deepEqual((await api("/frontier?project=" + project)).frontier, []);
  const { sketch: stale } = await api("/sketches", { project: "short-lived", title: "Expire", expiresInMs: 1 });
  return { draft, discard, stale, ids: [action.id, inspect.id] };
}

export async function resolveSketches(api, tool, { draft, discard, stale, ids }) {
  const { sketches } = await api("/sketches?status=active&project=" + project);
  assert.equal(sketches.length, 2);
  const active = sketches.find(s => s.id === draft.sketchId);
  assert.equal(active.actionCount, ids.length);
  assert.deepEqual(active.actionIds, ids);
  assert.deepEqual((await api("/actions?project=" + project)).actions, []);
  assert.equal((await api("/sketches/promote", { sketchId: stale.id })).success, false);
  assert.equal((await api("/sketches/gc", {})).collected, 1);
  assert.equal((await api("/sketches/discard", discard)).discardedCount, 1);
  assert.equal((await api("/sketches/promote", discard)).success, false);
  const promoted = await tool("memory_sketch_promote", { ...draft, project: "release" });
  assert.deepEqual(promoted.promotedIds, ids);
  assert.equal((await api("/sketches/discard", draft)).success, false);
  const { sketch } = await api("/sketches", { project, title: "Small plan" });
  const { action } = await api("/sketches/add", { sketchId: sketch.id, title: "Ship docs" });
  assert.deepEqual((await api("/sketches/promote", { sketchId: sketch.id })).promotedIds, [action.id]);
}

export async function checkPromoted(api, { draft, ids }) {
  assert.equal((await api("/sketches/gc", {})).collected, 0);
  const { actions } = await api("/actions?project=release");
  assert.deepEqual(actions.map(a => a.id).sort(), ids.toSorted());
  assert(actions.every(a => !a.sketchId));
  assert.deepEqual((await api("/frontier?project=release")).frontier.map(r => r.action.id), [ids[0]]);
  const audit = await api("/audit?operation=sketch_promote");
  assert(audit.entries.some(e => e.target === draft.sketchId));
}
