import { receipts, checkCapture } from "./capture.mjs";
import assert from "node:assert/strict";
import { registerWorker } from "iii-sdk";
import { client } from "./http.mjs";

// Write only to the disposable engine. Simulate an interrupted two-record edit
// on each side of its commit point, then let the other language recover it.
export async function seedState(server, entries) {
  const worker = registerWorker(server.engineUrl, {
    namespace: server.namespace, workerName: "native-fixtures", enableMetricsReporting: false, otel: { enabled: false },
  });
  try {
    for (const [scope, value] of entries) {
      await worker.trigger({ function_id: "state::set", payload: { scope, key: value.id, value }, timeoutMs: 5000 });
    }
  } finally {
    await worker.shutdown();
  }
}

export async function checkVersions(server, routes, previous) {
  const { api } = client(server, routes);
  const project = "version-test";
  const scope = { project, agentId: "bob" };
  const recall = async query => (await api("/search", { ...scope, query, targetLayer: "memory" })).results.map(hit => hit.obsId);
  if (previous) {
    await checkCapture(server, routes);
    const { current, newer, untouched, migrant, unicode } = previous;
    assert.deepEqual(await recall("pastmark"), []);
    assert.deepEqual(await recall("nextmark"), [current]);
    assert.deepEqual(await recall("interrupted"), []);
    assert.deepEqual(await recall("successor"), [newer]);
    assert.deepEqual(await recall("lineage"), ["mem_lineage_child"]);
    assert.deepEqual(await recall("partialimport"), ["mem_partial_child"]);
    assert(!("pendingImport" in (await api("/memories/mem_partial_child")).memory));
    assert.deepEqual(await recall("untouched"), [untouched]);
    const edit = { memoryId: unicode, newContent: "新".repeat(85) };
    assert.equal((await api("/evolve", edit)).memory.title, "新".repeat(80));
    const request = { step: "infer-memory-projects" };
    assert.equal((await api("/migrate", { ...request, dryRun: true })).updated, 1);
    assert.deepEqual(await recall("migrant"), []);
    assert.equal((await api("/migrate", request)).updated, 1);
    assert.deepEqual(await recall("migrant"), [migrant]);
    const scoped = await api("/memories?project=" + project);
    assert(!scoped.memories.some(m => m.id === "mem_mismatched" || m.id === "mem_tied"));
    assert.equal((await api("/migrate", request)).updated, 0);
    await api("/migrate", { dbPath: "/etc/passwd" }, 400);
    return;
  }
  const session = { ...scope, sessionId: "version-owner", cwd: "/tmp/versions" };
  const { session: owner } = await api("/session/start", session);
  const event = { ...session, hookType: "prompt_submit", data: { prompt: "private" }, eventId: "version-event",
    timestamp: new Date().toISOString() };
  const accepted = await api("/codex/observe", event, 201);
  const dup = await api("/observe", event);
  assert.equal(dup.status, "duplicate");
  assert.equal(dup.observationId, accepted.observationId);
  const save = async content => (await api("/remember", { ...scope, content, concepts: ["routing", "window"] }, 201)).memory;
  const old = await save("pastmark");
  await api("/evolve", { memoryId: old.id, newContent: "pastmark" }, 400);
  const edit = { memoryId: old.id, newContent: "nextmark", newType: "bug" };
  const { memory, previousId } = await api("/evolve", edit);
  assert.equal(previousId, old.id);
  assert.equal(memory.version, 2);
  assert.equal(memory.parentId, old.id);
  assert.deepEqual(memory.supersedes, [old.id]);
  assert.deepEqual(await recall("pastmark"), []);
  assert.deepEqual(await recall("nextmark"), [memory.id]);
  assert.equal((await api("/evolve", edit, 409)).code, "not_latest");
  assert.equal((await api("/cascade-update", { supersededMemoryId: old.id })).flagged.siblingMemories, 1);
  const first = await save("lineage first");
  const middle = await save("lineage middle");
  const foreign = (await api("/remember", { ...scope, project: "elsewhere", content: "lineage other" }, 201)).memory;
  const otherAgent = (await api("/remember", { ...scope, agentId: "alice", content: "lineage agent" }, 201)).memory;
  const child = { ...middle, id: "mem_lineage_child", version: 3, content: "lineage current",
    parentId: middle.id, supersedes: [first.id, foreign.id, otherAgent.id] };
  const restore = (memories, strategy) => api("/import", { strategy,
    exportData: { version: "native-v1", sessions: [], observations: {}, memories, summaries: [] } });
  assert.equal((await restore([child], "skip")).memories, 1);
  assert.deepEqual(await recall("lineage"), [child.id]);
  assert.equal((await restore([first, middle])).memories, 0);
  for (const prior of [first, middle]) {
    assert.deepEqual((await api("/memories/" + prior.id)).memory, { ...prior, isLatest: false });
    assert.equal((await api("/evolve", { memoryId: prior.id, newContent: "stale" }, 409)).code, "not_latest");
  }
  for (const prior of [foreign, otherAgent]) assert.deepEqual((await api("/memories/" + prior.id)).memory, prior);
  for (const order of ["forward", "reverse"]) {
    const parent = { ...first, id: "mem_parent_" + order };
    const head = { ...child, id: "mem_head_" + order, parentId: parent.id, supersedes: [] };
    const rows = order === "forward" ? [parent, head] : [head, parent];
    assert.equal((await restore(rows)).memories, 2);
    assert.equal((await api("/memories/" + parent.id)).memory.isLatest, false);
    assert.equal((await api("/memories/" + head.id)).memory.isLatest, true);
    await api("/governance/memories", { memoryIds: [parent.id, head.id] }, 200, "DELETE");
  }
  const partial = await save("partialimport old");
  const committed = { ...partial, id: "mem_partial_child", version: 2, pendingImport: true,
    content: "partialimport new", supersedes: [partial.id] };
  assert.equal((await restore([{ ...child, supersedes: [partial.id] }], "skip")).skipped, 1);
  assert.deepEqual(await recall("partialimport"), [partial.id]);
  const a = await save("interrupted"), b = await save("untouched");
  const newer = { ...a, id: "mem_successor", title: "successor", content: "successor", version: 2, parentId: a.id, supersedes: [a.id] };
  const migrant = { ...b, id: "mem_migrant", title: "migrant", content: "migrant", sessionIds: [session.sessionId] };
  delete migrant.project;
  const unicode = await save("旧".repeat(85));
  assert.equal(unicode.title, "旧".repeat(80));
  const second = { ...session, sessionId: "version-other", project: "foreign-version" };
  await api("/session/start", second);
  const mismatched = { ...migrant, id: "mem_mismatched", agentId: "alice" };
  const tied = { ...migrant, id: "mem_tied", sessionIds: [session.sessionId, second.sessionId, session.sessionId] };
  const entries = [mismatched, tied, { ...a, pendingVersion: newer.id }, newer, { ...b, pendingVersion: "mem_aborted" }, migrant, committed];
  await seedState(server, [...entries.map(row => ["mem:native:memories", row]), ...receipts(owner)]);
  return { current: memory.id, newer: newer.id, untouched: b.id, migrant: migrant.id, unicode: unicode.id };
}
