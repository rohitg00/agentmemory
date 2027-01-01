import assert from "node:assert/strict";
import { client } from "./http.mjs";
import { seedState } from "./versions.mjs";

export async function checkRoutines(server, routes, tool, previous) {
  const { api } = client(server, routes);
  const project = "native-routine";
  const status = id => api("/routines/status?runId=" + id);
  const get = async id => (await api("/actions/get?actionId=" + id)).action;
  const list = async id => (await api("/crystals?project=" + project + "&crystalId=" + id)).crystals;
  if (previous) {
    const { run, crystal, pending } = previous;
    assert.deepEqual((await status(run.id)).run, run);
    assert.deepEqual(await list(crystal.id), [crystal]);
    assert.equal((await get(run.actionIds[0])).crystallizedInto, crystal.id);
    assert.equal((await status(pending.id)).progress.blocked, 1);
    assert.equal((await get(pending.actionIds[1])).status, "blocked");
    await checkCrystalRecovery(api, get);
    return;
  }

  const name = "Build and verify";
  for (const steps of [
    [{ title: "Missing", dependsOn: [8] }],
    [{ title: "First" }, { title: "Repeated", order: 0 }],
    [{ title: "First", dependsOn: [1] }, { title: "Second", dependsOn: [0] }],
    [{ title: "Unsafe", actionTemplate: { status: "done" } }],
  ]) await api("/routines", { name, steps }, 400);
  const { routine } = await api("/routines", {
    name, steps: [
      { order: 8, title: "Build", actionTemplate: { priority: 7, tags: ["build"] } },
      { order: 9, title: "Checks", dependsOn: [8] },
    ],
  }, 201);
  assert.deepEqual((await api("/routines?frozen=true")).routines.find(r => r.id === routine.id), routine);
  const params = { routineId: routine.id, project, initiatedBy: "ada" };
  await api("/routines/run", { ...params, overrides: { 7: { title: "Invalid" } } }, 400);
  const { run, actionsCreated } = await api("/routines/run", {
    ...params, overrides: { 8: { title: "Compile", tags: ["test"] } },
  }, 201);
  assert.equal(actionsCreated, 2);
  const [one, two] = run.actionIds;
  const first = await get(one);
  assert.equal(first.title, "Compile");
  assert.equal(first.priority, 7);
  assert.deepEqual(first.tags, ["build", "test", "routine:" + routine.id]);
  assert.equal((await get(two)).status, "blocked");
  assert.equal((await status(run.id)).progress.blocked, 1);
  assert.equal((await api("/crystals/create", { project, actionIds: [one] })).success, false);
  const lease = { actionId: one, agentId: "ada" };
  assert((await api("/leases/acquire", lease)).success);
  assert.equal((await status(run.id)).progress.active, 1);
  await api("/leases/release", { ...lease, result: "artifact built" });
  assert.equal((await get(two)).status, "pending");
  await api("/actions/update", { actionId: two, status: "done", result: "<private>hidden</private>" });
  const completed = await status(run.id);
  assert.equal(completed.run.status, "completed");
  assert.deepEqual(completed.run.stepStatus, { 8: "done", 9: "done" });
  assert.equal((await api("/crystals/create", { project: "other", actionIds: [one] })).success, false);
  const { crystal } = await tool("memory_crystallize", { project, actionIds: one + "," + two });
  assert.deepEqual(crystal.sourceActionIds, [one, two]);
  assert(!JSON.stringify(crystal).includes("hidden"));
  assert.deepEqual(await list(crystal.id), [crystal]);
  assert.deepEqual((await api("/crystals?project=other&crystalId=" + crystal.id)).crystals, []);
  const { action } = await api("/actions", { project, title: "Archive artifacts" }, 201);
  await api("/actions/update", { actionId: action.id, status: "done" });
  const auto = { project, olderThanDays: 0 };
  const preview = await api("/crystals/auto", { ...auto, dryRun: true });
  assert.deepEqual(preview.groups[0].actionIds, [action.id]);
  assert.equal((await api("/crystals/auto", auto)).crystalIds.length, 1);
  assert.equal((await api("/crystals/auto", auto)).groupCount, 0);
  const { run: pending } = await tool("memory_routine_run", params);
  assert.equal((await status(pending.id)).progress.blocked, 1);
  await checkDerived(api, project);
  await seedCrystalRecovery(server);
  return { run: completed.run, crystal, pending };
}

async function checkDerived(api, project) {
  const scope = { project, agentId: "ada" };
  const { memory } = await api("/remember", { ...scope, type: "fact", content: "Release is signed." }, 201);
  const view = async (op, agent = "ada") => (await api("/" + op + "?project=" + project + "&agentId=" + agent))[op];
  assert.deepEqual((await view("semantic"))[0].sourceMemoryIds, [memory.id]);
  assert.deepEqual(await view("semantic", "ben"), []);
  await api("/forget", { ...scope, memoryId: memory.id });
  assert.deepEqual(await view("semantic"), []);
  await api("/remember", { ...scope, type: "workflow", content: "Build\nSign" }, 201);
  assert.deepEqual((await view("procedural"))[0].steps, ["Build", "Sign"]);
  await api("/generate-rules", { project, review: true, limit: 21 }, 400);
  for (let i = 0; i < 3; i++) {
    const session = { project, sessionId: "rules-" + i, cwd: "/tmp/rules" };
    await api("/session/start", session);
    await api("/observe", {
      ...session, timestamp: new Date().toISOString(), eventId: "rules-event-" + i, hookType: "post_tool_failure",
      data: { tool_name: "Read", tool_input: { file_path: "src/rules.ts" } },
    }, 201);
  }
  const { rules } = await api("/generate-rules", { project });
  assert.equal(rules.length, 1);
  assert.match(rules[0], /3 times across 3 sessions/);
  assert.deepEqual((await api("/generate-rules", { project: "empty-rules" })).rules, []);
}

const project = "native-crystal-recovery";
const createdAt = "2024-01-01T00:00:00.000Z";
const batch = Array.from({ length: 129 }, (_, i) => "act_batch_" + String(i).padStart(3, "0"));
const digest = (id, sourceActionIds) => ({ id, sourceActionIds, project, createdAt,
  narrative: "Completed.", keyOutcomes: [], filesAffected: [], lessons: [] });
const partial = { ...digest("crys_partial", ["act_linked", "act_missing_link"]), sessionId: "build" };
const unlinked = digest("crys_unlinked", ["act_auto_link", "act_auto_second"]);

// The first worker has already loaded these tables. Stage crash images in the
// disposable engine and let its successor recover them after restart.
async function seedCrystalRecovery(server) {
  const action = (id, extra) => ["mem:native:actions", { id, edges: [], action: {
    id, project, createdAt, updatedAt: createdAt, status: "done", title: "Verify release", ...extra,
  } }];
  const conflict = { ...digest("crys_conflict", ["act_safe", "act_conflict"]), project: "conflict" };
  await seedState(server, [
    ...[partial, unlinked, conflict].map(row => ["mem:native:crystals", row]),
    action("act_linked", { crystallizedInto: partial.id }), action("act_missing_link"),
    ...unlinked.sourceActionIds.map(id => action(id)),
    action("act_safe", { project: "conflict" }), action("act_conflict", { project: "conflict", crystallizedInto: "crys_other" }),
    ...batch.toReversed().map(id => action(id)),
  ]);
}

async function checkCrystalRecovery(api, get) {
  const audits = async () => (await api("/audit?operation=crystallize")).entries
    .map(entry => entry.target).filter(id => id === partial.id || id === unlinked.id).sort();
  const create = { project, sessionId: partial.sessionId, actionIds: partial.sourceActionIds };
  for (const bad of [{ project: "other" }, { sessionId: "other" }, { actionIds: ["act_missing_link"] }]) {
    assert.equal((await api("/crystals/create", { ...create, ...bad })).success, false);
  }
  assert.equal((await get("act_missing_link")).crystallizedInto, undefined);
  assert.equal((await api("/crystals/auto", { project: "conflict" }, 400)).error, "conflicting crystal");
  assert.equal((await get("act_safe")).crystallizedInto, undefined);
  assert.equal((await get("act_conflict")).crystallizedInto, "crys_other");
  for (let i = 0; i < 2; i++) assert.deepEqual((await api("/crystals/create", create)).crystal, partial);
  assert.equal((await get("act_missing_link")).crystallizedInto, partial.id);
  const preview = await api("/crystals/auto", { project, dryRun: true });
  assert.equal(preview.groupCount, 2);
  assert.deepEqual(preview.groups.map(g => g.actionCount), [128, 1]);
  assert.deepEqual(preview.groups.flatMap(g => g.actionIds), batch);
  assert.deepEqual(await audits(), [partial.id]);
  for (const id of unlinked.sourceActionIds) assert.equal((await get(id)).crystallizedInto, undefined);
  const result = await api("/crystals/auto", { project });
  assert.equal(result.groupCount, preview.groupCount);
  assert.equal(result.crystalIds.length, result.groupCount);
  for (const id of unlinked.sourceActionIds) assert.equal((await get(id)).crystallizedInto, unlinked.id);
  const { crystals } = await api("/crystals?project=" + project);
  assert.equal(crystals.length, 4);
  for (const [i, id] of result.crystalIds.entries()) {
    assert.deepEqual(crystals.find(c => c.id === id).sourceActionIds, preview.groups[i].actionIds);
  }
  assert.equal((await api("/crystals/auto", { project })).groupCount, 0);
  assert.deepEqual(await audits(), [partial.id, unlinked.id]);
}
