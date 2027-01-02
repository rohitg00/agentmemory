import assert from "node:assert/strict";

export async function checkConfig(api, { slots = false, cuda = false, routes } = {}) {
  const config = await api("/config/flags");
  assert(config.version);
  assert.equal(config.provider, "noop");
  assert.equal(config.supportsImportEmbeddingCheck, true);
  assert.equal(config.isolatedImportAgentId, null);
  const enabled = key => config.flags.find(f => f.key === key)?.enabled;
  assert.equal(enabled("AGENTMEMORY_SLOTS"), slots);
  assert.equal(enabled("EMBEDDING_PROVIDER"), cuda);
  assert.equal(config.embeddingProvider, cuda ? "cuda (384 dims)" : "none");
  assert.deepEqual(await api("/maintenance"), { enabled: false });
  assert.deepEqual(await api("/maintenance?offset=0"), { enabled: false });
  await api("/maintenance?offset=-1", undefined, 400);
  await api("/maintenance", { action: "retry_failed" }, 409);
  await api("/maintenance", { action: "run", id: "bad" }, 400);
  routes?.add("POST /agentmemory/maintenance");
}

export async function checkTransport(request, routes) {
  for (const method of ["GET", "DELETE"]) {
    const denied = await request(method, "/mcp", undefined, "wrong");
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get("www-authenticate") ?? "", /^Bearer\b/);
    const unsupported = await request(method, "/mcp");
    assert.equal(unsupported.status, 405);
    assert.equal(unsupported.headers.get("allow"), "POST");
    assert.equal(JSON.parse(unsupported.text).error.code, -32600);
    routes.add(method + " /agentmemory/mcp");
  }
}

export async function checkDiagnostics(api, tool, obsId) {
  const { counts } = await api("/counts");
  assert.equal(counts.sessions, 2);
  assert.equal(counts.activeSessions, 1);
  assert.equal(counts.observations, 1);
  assert.equal(counts.memories, 12);
  assert.equal(counts.latestMemories, counts.memories);
  assert.equal(counts.lessons, 1);
  assert.equal(counts.actions, 0);
  const facets = await api("/diagnostics", { categories: ["facets"] });
  assert.equal(facets.success, true);
  assert.deepEqual(facets.summary, { pass: 1, warn: 0, fail: 0, fixable: 0 });
  assert.deepEqual(facets.checks.map(check => check.name), ["facets-ok"]);
  assert.deepEqual(await tool("memory_diagnose", { categories: "facets" }), facets);
  const report = await tool("memory_diagnose", { categories: "sessions, memories" });
  assert.deepEqual([...new Set(report.checks.map(c => c.category))].sort(), ["memories", "sessions"]);
  assert.doesNotMatch(JSON.stringify([report, facets]), /Quartz|Saffron|hello\.ts|private payload/i);
  await api("/diagnostics", { categories: ["unsupported"] }, 400);
  await api("/verify", {}, 400);
  const observation = await tool("memory_verify", { id: obsId });
  assert.equal(observation.type, "observation");
  assert.equal(observation.observation.id, obsId);
  assert.equal(observation.session.project, "north");
  const { memory } = await api("/remember", {
    project: "north", agentId: "ada", content: "Cited release decision.", sourceObservationIds: [obsId],
  }, 201);
  const verified = await api("/verify", { id: memory.id });
  assert.equal(verified.success, true);
  assert.equal(verified.type, "memory");
  assert.equal(verified.memory.id, memory.id);
  assert.equal(verified.citationCount, 1);
  assert.equal(verified.citations[0].observationId, obsId);
  assert.equal(verified.citations[0].sessionProject, "north");
  assert.equal(verified.citations[0].sessionStatus, "active");
  assert(!Object.hasOwn(verified.memory, "content"));
  assert.doesNotMatch(JSON.stringify(verified), /private payload/);
  return verified;
}

export async function checkCitation(api, tool, verified) {
  const id = verified.memory.id;
  assert.deepEqual(await tool("memory_verify", { id }), verified);
  assert.equal((await api("/forget", { project: "north", agentId: "ada", memoryId: id })).deleted, 1);
  assert.deepEqual(await api("/verify", { id }), { success: false, error: "not found" });
}
