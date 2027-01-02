import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { client } from "./http.mjs";
import { withServer } from "./compose.mjs";
import { registerExchange, exchangeHandler } from "./mesh-exchange.mjs";

const project = "native-mesh";
const origin = "https://mesh.example.invalid";
const peer = { url: origin, name: "Trusted peer", syncFilter: { project } };

export async function checkMesh(server, routes, tool) {
  const { api } = client(server, routes);
  assert.deepEqual((await api("/mesh/peers")).peers, []);
  assert.deepEqual((await tool("memory_mesh_sync", { direction: "both" })).results, []);
  for (const invalid of [
    { url: "http://127.0.0.1" }, { url: origin + "@other.invalid" }, { url: origin + "/path" },
    { syncFilter: { project: "other" } }, { sharedScopes: ["graph:edges"] },
  ]) await api("/mesh/peers", { ...peer, ...invalid }, 400);
  const registered = (await api("/mesh/peers", peer, 201)).peer;
  assert.deepEqual(registered.sharedScopes, ["memories", "actions"]);
  assert.deepEqual((await api("/mesh/peers")).peers, [registered]);
  await api("/mesh/peers", peer, 400);
  assert.equal((await api("/mesh/sync", { direction: "push", peerId: "missing" })).success, false);
  await api("/mesh/sync", { direction: "unknown" }, 400);
  const { memory } = await api("/remember", { project, content: "Approved example." }, 201);
  for (const item of [
    { content: "<private>Do not transfer</private>" }, { content: "Personal", agentId: "ada" },
    { content: "Other app", project: "unrelated" },
  ]) await api("/remember", { project, ...item }, 201);
  const { action } = await api("/actions", { title: "Package example", project }, 201);
  const page = await api("/mesh/export?limit=1");
  assert.deepEqual(page.memories, [memory]);
  assert.deepEqual(page.actions, []);
  assert(page.nextCursor);
  assert.deepEqual(await api("/mesh/export?limit=1&cursor=" + page.nextCursor), {
    memories: [], actions: [action],
  });
  assert.deepEqual((await api("/mesh/export?collections=memories")), { memories: [memory] });
  assert.deepEqual(await api("/mesh/export?since=2099-01-01T00:00:00Z"), { memories: [], actions: [] });
  for (const invalid of ["cursor=invalid", "project=other", "collections=semantic", "since=bad"]) {
    await api("/mesh/export?" + invalid, undefined, 400);
  }
  const copy = { ...memory, id: "mem_meshcopy", content: "A birch project." };
  for (const invalid of [
    { memories: [copy, { ...memory, project: "other" }] },
    { memories: [copy], actions: [{ ...action, project: "other" }] },
    { memories: [copy, { ...memory, content: "<private>no</private>" }] },
    { memories: [copy], graphNodes: [] },
  ]) await api("/mesh/receive", invalid, 400);
  assert.deepEqual((await api("/mesh/export")).memories, [memory]);
  const receive = row => api("/mesh/receive", { memories: [row] });
  assert.equal((await receive(copy)).accepted, 1);
  assert.equal((await receive(copy)).accepted, 0);
  const replacement = { ...copy, updatedAt: new Date().toISOString(), content: "A spruce project." };
  assert.equal((await receive(replacement)).accepted, 1);
  assert.equal((await receive(copy)).accepted, 0);
  assert.deepEqual((await api("/search", { project, query: "birch" })).results, []);
  assert.equal((await api("/search", { project, query: "spruce" })).results[0].obsId, replacement.id);
  const restricted = (await api("/remember", { project, content: "<private>orchard</private>" }, 201)).memory;
  const child = { ...replacement, id: "mem_meshchild", version: 2, parentId: replacement.id,
    supersedes: [replacement.id, restricted.id], content: "A maple project." };
  assert.equal((await receive(child)).accepted, 1);
  assert.deepEqual((await api("/search", { project, query: "spruce" })).results, []);
  assert.equal((await receive(replacement)).accepted, 0);
  assert.equal((await api("/memories/" + restricted.id)).memory.isLatest, true);
  assert.deepEqual((await api("/mesh/export")).memories.map(row => row.id).sort(), [memory.id, child.id].sort());
  const { snapshot } = await api("/snapshot/create", {}, 201);
  await api("/snapshot/restore", { commitHash: snapshot.commitHash });
  assert.equal((await api("/memories/" + restricted.id)).memory.isLatest, true);
  const privateEdit = { ...restricted, id: "mem_localedit", version: 2, parentId: restricted.id,
    supersedes: [restricted.id], content: "<private>local update</private>" };
  await api("/import", { exportData: { version: "native-v1", sessions: [], observations: {},
    memories: [privateEdit], summaries: [] } });
  assert.equal((await api("/memories/" + restricted.id)).memory.isLatest, false);
  assert.equal((await api("/memories/" + privateEdit.id)).memory.isLatest, true);
}

export async function checkMeshExchange(binary, alternate) {
  // Only disposable workers, local loopback traffic and ephemeral credentials.
  await withServer(alternate, async remote => {
    const config = { origin: new URL(remote.base).origin, project };
    const { api: there } = client(remote);
    await withServer(binary, async local => {
      const { api } = client(local);
      const worker = registerExchange({ ...config, token: remote.secret, engineUrl: local.engineUrl, namespace: local.namespace });
      try {
        const deadline = Date.now() + 5000;
        while (worker.getConnectionState() !== "connected" && Date.now() < deadline) await delay(20);
        assert.equal(worker.getConnectionState(), "connected");
        const { peer: enrolled } = await api("/mesh/peers", { ...peer, url: config.origin }, 201);
        const { memory: localMemory } = await api("/remember", { project, content: "Outgoing orchard" }, 201);
        await api("/remember", { project, content: "<private>restricted</private>" }, 201);
        const { memory: imported } = await there("/remember", { project, content: "Incoming garden" }, 201);
        await there("/actions", { project, title: "Inventory" }, 201);
        const sync = async direction => (await api("/mesh/sync", { direction, peerId: enrolled.id })).results[0];
        const pushed = await sync("push");
        assert.deepEqual(pushed.errors, []);
        assert.equal(pushed.pushed, 1);
        assert.equal((await there("/mesh/export")).memories.length, 2);
        assert.equal((await api("/mesh/export")).memories.length, 1);
        const pulled = await sync("pull");
        assert.deepEqual(pulled.errors, []);
        assert.equal(pulled.pulled, 2);
        assert.deepEqual(await api("/mesh/export"), await there("/mesh/export"));
        const duplicate = await sync("both");
        assert.deepEqual(duplicate.errors, []);
        assert.equal(duplicate.pushed + duplicate.pulled, 0);
        assert.equal((await api("/mesh/peers")).peers[0].status, "connected");
        const { memory: revised } = await there("/evolve", { memoryId: imported.id, newContent: "Revised orchard" });
        assert.equal((await sync("pull")).pulled, 1);
        assert.deepEqual(await api("/mesh/export"), await there("/mesh/export"));
        // The peer retains independent copies. Local forget and governance deletion
        // must survive another full sync while allowing genuinely new memories.
        assert.equal((await api("/forget", { project, memoryId: localMemory.id })).deleted, 1);
        assert.equal((await api("/governance/memories", { memoryIds: [revised.id] }, 200, "DELETE")).deleted, 1);
        const { memory: fresh } = await there("/remember", { project, content: "New vineyard" }, 201);
        const resync = await sync("both");
        assert.deepEqual(resync.errors, []);
        assert.equal(resync.pulled, 1);
        assert.deepEqual((await api("/mesh/export")).memories, [fresh]);
        const handler = exchangeHandler({ ...config, token: local.secret });
        const args = { ...config, direction: "pull", scopes: ["memories"] };
        assert((await handler(args)).error);
        assert((await handler({ ...args, origin: "https://other.invalid" })).error);
      } finally {
        await worker.shutdown();
      }
      await local.restart(alternate, { cold: true });
      const page = await there("/mesh/export");
      assert.equal(page.memories.length, 3);
      assert.equal((await api("/mesh/receive", page)).accepted, 0);
      assert.deepEqual((await api("/mesh/export")).memories.map(item => item.content), ["New vineyard"]);
    }, { mesh: config });
  }, { mesh: { project, origin } });
}
