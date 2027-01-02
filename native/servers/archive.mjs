import assert from "node:assert/strict";
import { client } from "./http.mjs";

export async function checkArchive(server, routes, tool, previous) {
  const { api } = client(server, routes);
  const project = "native-archive";
  const recall = async () => (await api("/search", { project, query: "ambergear" })).results.map(hit => hit.obsId);
  if (previous) {
    const { commitHash, id, obsId } = previous;
    assert((await api("/snapshots")).snapshots.some(s => s.commitHash === commitHash));
    assert.deepEqual(await recall(), []);
    const restored = await api("/snapshot/restore", { commitHash, mode: "merge" });
    assert.equal(restored.success, true);
    assert.equal(restored.counts.observations, 1);
    assert.deepEqual(await recall(), [id]);
    assert.deepEqual((await api("/observations/locate?ids=" + obsId)).sessions[obsId], "archive-owner");
    const again = await api("/snapshot/restore", { commitHash });
    assert.equal(again.counts.observations, 0);
    assert.equal(again.counts.memories, 0);
    const { workflow, earlier, current } = previous;
    assert.deepEqual((await api("/memories/" + current.id)).memory, current);
    const assertCurrent = async () => {
      const hits = await api("/search", { project, query: "runbook" });
      assert.deepEqual(hits.results.map(hit => hit.obsId), [current.id]);
      const edit = { memoryId: workflow.id, newContent: "Old runbook" };
      assert.equal((await api("/evolve", edit, 409)).code, "not_latest");
      const history = (await api("/export?collections=memories")).memories.find(r => r.id === workflow.id);
      assert.equal(history.isLatest, false);
      assert.deepEqual(history.metadata, workflow.metadata);
    };
    await api("/snapshot/restore", { commitHash: earlier });
    await assertCurrent();
    // The descendant still retires its ancestor even if history was pruned.
    await api("/governance/memories", { memoryIds: [workflow.id] }, 200, "DELETE");
    const exportData = { version: "native-v1", sessions: [], observations: {}, memories: [workflow], summaries: [] };
    assert.equal((await api("/import", { exportData })).memories, 1);
    await assertCurrent();
    return;
  }
  const scope = { project, cwd: "/tmp/native-archive", sessionId: "archive-owner" };
  await api("/session/start", scope);
  const { observationId: obsId } = await api("/observe", {
    ...scope, hookType: "post_tool_use", eventId: "archive-event", timestamp: new Date().toISOString(),
    data: { tool_name: "Read", tool_input: { file_path: "lib/setup.ts" } },
  }, 201);
  const { memory } = await api("/remember", { project, content: "Ambergear test.", type: "bug" }, 201);
  const id = memory.id;
  const second = await api("/remember", { project, content: "Second item." }, 201);
  await api("/facets", { targetId: id, targetType: "memory", dimension: "team", value: "archive" });
  const page = await api("/export?collections=memories&collectionLimit=1");
  assert.equal(page.collectionPagination.hasMore, true);
  assert.equal(page.memories.length, 1);
  assert.deepEqual(page.sessions, []);
  const data = await tool("memory_export", { collections: "memories" });
  assert(data.memories.some(m => m.id === id));
  await api("/import", { exportData: page, strategy: "replace" }, 400);
  const mismatch = await api("/import", { exportData: page, expectedEmbeddingProvider: "unexpected" });
  assert.deepEqual(mismatch, { success: false, error: "embedding_provider_changed" });
  for (const filter of [{}, { dryRun: false }, { project, dryRun: "false" }, { project, bad: true }, { dateFrom: "invalid" }, { type: [" fact "] }]) {
    await api("/governance/bulk-delete", filter, 400);
  }
  await api("/governance/memories", { memoryIds: [" " + id] }, 400, "DELETE");
  const preview = await api("/governance/bulk-delete", { project, type: ["bug"], dryRun: true });
  assert.deepEqual(preview.ids, [id]);
  assert.deepEqual(await recall(), [id]);
  const before = await tool("memory_snapshot_create", { message: "Before archive tests" });
  assert.equal(before.snapshot.storage, "native");
  const bulk = await api("/governance/bulk-delete", { project, type: ["fact"] });
  assert.equal(bulk.deleted, 1);
  await api("/memories/" + second.memory.id, undefined, 404);
  const deleted = await api("/governance/memories", { memoryIds: [id, id, "mem_missing"], reason: "test deletion" }, 200, "DELETE");
  assert.deepEqual(deleted.notFound, ["mem_missing"]);
  assert.equal(deleted.deleted, 1);
  assert.deepEqual(await recall(), []);
  const subset = { ...data, memories: [memory] };
  for (const invalid of [memory, { ...memory, id: obsId }, { ...memory, id: "mem_test", content: null }]) {
    await api("/import", { exportData: { ...subset, memories: [memory, invalid] } }, 400);
    assert.deepEqual(await recall(), []);
  }
  assert.equal((await api("/import", { exportData: subset })).memories, 1);
  await api("/import", { exportData: { ...subset, memories: [{ ...memory, project: "other" }] } }, 400);
  assert.equal((await api("/import", { exportData: subset, strategy: "skip" })).skipped, 1);
  assert.deepEqual(await recall(), [id]);
  assert.deepEqual((await api("/facets?targetId=" + id)).dimensions, []);
  const { action } = await api("/actions", { project, title: "Previous runbook" }, 201);
  await api("/actions/update", { actionId: action.id, status: "done" });
  const { memoryId } = await api("/flow/compress", { project, actionIds: [action.id] });
  const { memory: workflow } = await api("/memories/" + memoryId);
  assert.equal(workflow.metadata.flowCompressed, true);
  const { snapshot: earlier } = await api("/snapshot/create", {}, 201);
  const { memory: current } = await api("/evolve", { memoryId, newTitle: "Runbook", newContent: "Current runbook", newType: "fact" });
  assert.equal(current.type, "fact");
  assert(!("metadata" in current));
  const { snapshot } = await api("/snapshot/create", { message: "Cross-worker recovery" }, 201);
  assert.match(snapshot.commitHash, /^[0-9a-f]{64}$/);
  await api("/snapshot/restore", { commitHash: snapshot.commitHash, mode: "replace" }, 400);
  const final = await tool("memory_governance_delete", { memoryIds: [id, obsId, current.id].join(", ") });
  assert.equal(final.deleted, 3);
  assert.equal(final.observationsDeleted, 1);
  assert.deepEqual(await recall(), []);
  return { commitHash: snapshot.commitHash, id, obsId, earlier: earlier.commitHash, workflow, current };
}
