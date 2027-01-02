import assert from "node:assert/strict";

export const team = { teamId: "parity-team", userId: "parity-user" };

export async function shareMemory(api, tool) {
  const project = "team-check";
  const { memory } = await api("/remember", {
    project, content: "Fix task-42 in work-17 before rollout.", concepts: ["rollout"], files: ["deploy.sh"],
  }, 201);
  const args = { itemId: memory.id, itemType: "memory" };
  await api("/team/share", { ...args, project: "another-team" }, 404);
  for (const content of ["<private>Personal note</private>", "Bearer\tplaceholder", "bearer\nplaceholder",
    "Bearer\u00a0placeholder", "Bearer\u2003placeholder", "Bearer\ufeffplaceholder",
    "Fix task-42 with SK-example", "itemsk-0123456789abcdef"]) {
    const hidden = await api("/remember", { project, content }, 201);
    await api("/team/share", { ...args, itemId: hidden.memory.id }, 400);
  }
  const { sharedItem } = await api("/team/share", { ...args, project }, 201);
  assert.equal(sharedItem.content.id, memory.id);
  assert.equal(sharedItem.sharedBy, team.userId);
  assert.equal(sharedItem.visibility, "shared");
  const shared = await tool("memory_team_share", { ...args, itemType: "pattern" });
  assert.equal(shared.sharedItem.type, "pattern");
  assert.notEqual(shared.sharedItem.id, sharedItem.id);
  return [sharedItem.id, shared.sharedItem.id].sort();
}

export async function checkTeam(api, tool, resource, ids) {
  const feed = await api("/team/feed");
  assert.equal(feed.total, 2);
  assert.deepEqual(feed.items.map(item => item.id).sort(), ids);
  const latest = await api("/team/feed?limit=1");
  assert.equal(latest.total, 2);
  assert.deepEqual(latest.items, feed.items.slice(0, 1));
  assert.deepEqual(await tool("memory_team_feed", { limit: 1 }), latest);
  const profile = await api("/team/profile");
  assert.equal(profile.teamId, team.teamId);
  assert.deepEqual(profile.members, [team.userId]);
  assert.equal(profile.totalSharedItems, 2);
  assert.deepEqual(profile.topConcepts, [{ concept: "rollout", frequency: 2 }]);
  assert.deepEqual(profile.topFiles, [{ file: "deploy.sh", frequency: 2 }]);
  const uri = "agentmemory://team/{id}/profile";
  assert.deepEqual(await resource(uri.replace("{id}", team.teamId), uri), {
    teamId: team.teamId, sharedItems: 2,
  });
  assert.deepEqual(await resource(uri.replace("{id}", "other"), uri), { teamId: "other", sharedItems: 0 });
}

export async function checkGraph(api, tool, resource) {
  const project = "graph-check";
  const file = "src/cache.ts";
  const one = await api("/remember", {
    project, content: "Cache locally.", files: [file, file], concepts: ["storage"],
  }, 201);
  const two = await api("/remember", { project, content: "Flush after writes.", files: [file] }, 201);
  await api("/remember", { project: "elsewhere", content: "Separate app.", files: [file] }, 201);
  const stats = await api("/graph/stats?project=" + project);
  assert.equal(stats.totalNodes, 4);
  assert.equal(stats.totalEdges, 3);
  assert.equal(stats.nodesByType.file, 1);
  assert.equal(stats.edgesByType.uses, 2);
  assert.deepEqual(await resource("agentmemory://graph/stats"), await api("/graph/stats"));

  const args = { project, nodeType: "file", query: "CACHE" };
  const result = await api("/graph/query", args);
  assert.deepEqual(await tool("memory_graph_query", args), result);
  assert.deepEqual(result.nodes.map(n => n.name), [file]);
  assert.deepEqual(result.nodes[0].sourceObservationIds.toSorted(), [one.memory.id, two.memory.id].sort());
  const walk = { project, startNodeId: one.memory.id, maxDepth: 1 };
  const direct = await api("/graph/query", walk);
  assert.equal(direct.nodes.length, 3);
  assert.deepEqual(direct.edges.map(e => e.type).sort(), ["related_to", "uses"]);
  const viaFile = await api("/graph/query", { ...walk, maxDepth: 2 });
  assert.equal(viaFile.nodes.length, 4);
  assert(viaFile.nodes.some(n => n.id === two.memory.id));
  assert.deepEqual((await api("/graph/query", { ...walk, project: "elsewhere" })).nodes, []);
  const sources = { project, sourceKind: "node", sourceId: result.nodes[0].id };
  const empty = { nodes: [], edges: [], depth: 0 };
  assert.deepEqual(await tool("memory_graph_query", sources), { ...empty, sourceIds: result.nodes[0].sourceObservationIds });
  const edge = { project, sourceKind: "edge", sourceId: direct.edges[0].id };
  assert.deepEqual(await api("/graph/query", edge), { ...empty, sourceIds: [one.memory.id] });
  assert.deepEqual(await tool("memory_graph_query", { ...edge, project: "elsewhere" }), { ...empty, sourceIds: [] });
  for (const bad of [
    { sourceId: "x" }, { sourceKind: "node" }, { ...edge, sourceKind: "file" },
    { ...edge, sourceCursor: 1 }, { ...edge, project: " " + project },
  ]) {
    await api("/graph/query", bad, 400);
  }
  assert.equal((await api("/forget", { project, memoryId: two.memory.id })).deleted, 1);
  assert.deepEqual((await api("/graph/query", args)).nodes[0].sourceObservationIds, [one.memory.id]);
  assert.deepEqual(await api("/graph/query", sources), { ...empty, sourceIds: [one.memory.id] });
  await checkOwnerPages(api, tool);
}

async function checkOwnerPages(api, tool) {
  const scope = { project: "graph:évidence", agentId: "sam" };
  const files = Array.from({ length: 34 }, (_, i) => "cache:a/" + i + ".ts");
  const { memory } = await api("/remember", { ...scope, content: "Evidence.", files: [...files, files[0]] }, 201);
  const graph = await api("/graph/query", scope);
  const args = { ...scope, sourceKind: "observation", sourceId: memory.id };
  const page = await api("/graph/query", { ...args, sourceCursor: "" });
  assert.equal(page.sourceOwners.length, 64);
  assert(page.sourceCursor);
  const resume = { ...args, sourceCursor: page.sourceCursor };
  const last = await tool("memory_graph_query", resume);
  assert.equal(last.sourceCursor, undefined);
  assert.deepEqual([...page.sourceOwners, ...last.sourceOwners], [
    ...graph.nodes.map(({ id }) => ({ kind: "node", id })),
    ...graph.edges.map(({ id }) => ({ kind: "edge", id })),
  ]);
  for (const change of [{ agentId: undefined }, { project: undefined }, { sourceKind: "node" }, { sourceCursor: "bad" }]) {
    await api("/graph/query", { ...resume, ...change }, 400);
  }
  assert.deepEqual((await api("/graph/query", { ...args, agentId: "other" })).sourceOwners, []);
  assert.equal((await api("/forget", { ...scope, memoryId: memory.id })).deleted, 1);
  await api("/graph/query", resume, 400);
  assert.deepEqual((await tool("memory_graph_query", args)).sourceOwners, []);
}

export async function checkRecent(api, resource) {
  const project = "recent";
  const file = "src/demo.ts";
  for (let i = 0; i < 6; i++) {
    const session = { project, sessionId: "recent-" + i, cwd: "/tmp/recent" };
    await api("/session/start", session);
    if (i === 5) {
      const { observationId } = await api("/observe", {
        ...session, hookType: "post_tool_use", timestamp: new Date().toISOString(), eventId: "recent-write",
        data: { tool_name: "Write", tool_input: { file_path: file }, tool_response: "private payload" },
      }, 201);
      const owners = await api("/graph/query", { project, sourceKind: "observation", sourceId: observationId });
      const edge = owners.sourceOwners.find(owner => owner.kind === "edge");
      assert.deepEqual((await api("/graph/query", { project, sourceKind: "edge", sourceId: edge.id })).sourceIds, [observationId]);
    }
    await api("/session/end", { project, sessionId: session.sessionId });
  }
  const uri = "agentmemory://project/{name}/recent";
  const recent = await resource(uri.replace("{name}", "%72ecent"), uri);
  assert.deepEqual(recent.map(s => s.sessionId), [5, 4, 3, 2, 1].map(i => "recent-" + i));
  assert(recent.every(s => s.project === project && Number.isFinite(Date.parse(s.createdAt))));
  assert.equal(recent[0].observationCount, 1);
  assert.deepEqual(recent[0].filesModified, [file]);
  assert(!JSON.stringify(recent).includes("private payload"));
  assert.deepEqual(await resource(uri.replace("{name}", "absent"), uri), []);
}
