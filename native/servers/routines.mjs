import assert from "node:assert/strict";
import { client } from "./http.mjs";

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
