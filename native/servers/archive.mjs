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
  const { snapshot } = await api("/snapshot/create", { message: "Cross-worker recovery" }, 201);
  assert.match(snapshot.commitHash, /^[0-9a-f]{64}$/);
  await api("/snapshot/restore", { commitHash: snapshot.commitHash, mode: "replace" }, 400);
  const final = await tool("memory_governance_delete", { memoryIds: id + ", " + obsId });
  assert.equal(final.deleted, 2);
  assert.equal(final.observationsDeleted, 1);
  assert.deepEqual(await recall(), []);
  return { commitHash: snapshot.commitHash, id, obsId };
}
