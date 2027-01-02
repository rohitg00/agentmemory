import assert from "node:assert/strict";
import { registerWorker } from "iii-sdk";
import { checkConsolidation } from "./graph-consolidation.mjs";
import { checkVision } from "./graph-vision.mjs";
import { client } from "./http.mjs";
import { checkLiveCounts } from "./viewer.mjs";

export async function checkGraph(server, routes, tool) {
  const { api } = client(server, routes);
  const project = "graph-index-test";
  const concept = "ocean + café";
  const remember = async (content, owner = project) => (await api("/remember", {
    content, project: owner, concepts: [concept], files: ["app/main.ts"],
  }, 201)).memory.id;
  const a = await remember("Remember the north pier.");
  const b = await remember("Review the north pier.");
  const c = await remember("Repair a railing.");
  const d = await remember("Other crew.", "separate");
  const link = { sourceId: a, targetId: b, type: "extends", confidence: 0.8 };
  const first = await api("/relations", link, 201);
  assert.equal(first.relation.confidence, 0.8);
  assert.equal((await api("/relations", link, 201)).relationId, first.relationId);
  assert.deepEqual((await api("/memories/" + b)).memory.relatedIds, [a]);
  await api("/relations", { ...link, targetId: d }, 404);
  await api("/relations", { ...link, sourceId: b, targetId: c, confidence: 0.4 }, 201);
  const related = () => tool("memory_relations", { memoryId: a, maxHops: 2 });
  assert.deepEqual((await related()).results.map(r => [r.memory.id, r.hop]), [[b, 1], [c, 2]]);
  assert.deepEqual((await tool("memory_relations", { memoryId: a, minConfidence: 0.5 })).results.map(r => r.memory.id), [b]);
  assert((await api("/relations")).relations.some(r => r.sourceId === a && r.targetId === b));

  const session = { sessionId: "graph-node-observation", project, cwd: "/tmp/graph-node" };
  await api("/session/start", session);
  await api("/observe", {
    ...session, hookType: "post_tool_use", timestamp: new Date().toISOString(), eventId: "graph-extract",
    data: { tool_name: "Write", tool_input: { file_path: "docs.md" }, tool_response: "not stored" },
  }, 201);
  const observations = (await api("/observations?sessionId=" + session.sessionId)).observations;
  assert.equal(observations.length, 1);
  await api("/graph/extract", { observations: [{ id: "missing" }] }, 400);
  const extract = await api("/graph/extract", { observations });
  assert.equal(extract.batches, 1);
  assert.equal(extract.remaining, 0);
  assert.equal((await api("/graph/extract", { observations })).nodesAdded, 0);
  await checkAdmin(server, routes, tool, session);
  await api("/session/end", { sessionId: session.sessionId, project });

  const incomplete = await api("/graph/index/incomplete?limit=1");
  assert.equal(incomplete.records.length, 1);
  assert(incomplete.nextCursor);
  const second = await api("/graph/index/incomplete?limit=1&cursor=" + incomplete.nextCursor);
  assert.notEqual(second.records[0].id, incomplete.records[0].id);
  for (const limit of ["0", "01", "101"]) {
    await api("/graph/index/incomplete?limit=" + limit, undefined, 400);
  }
  await api("/graph/index/migrate", {}, 400);
  const partial = await api("/graph/build", { batchSize: 1 });
  assert.equal(partial.batches, 1);
  assert(partial.truncated && partial.cursor);
  await api("/graph/build", { cursor: "wrong" }, 400);
  assert.equal((await api("/graph/index/migrate", { allowLegacyScan: true })).state, "ready");
  const ready = await api("/graph/index");
  const totals = await api("/graph/stats");
  assert.equal(ready.incompleteRecords, 0);
  assert.equal(ready.nodes, totals.totalNodes);
  assert.equal(ready.edges, totals.totalEdges);
  await api("/graph/index/incomplete?cursor=" + second.nextCursor, undefined, 400);
  const node = (await api("/graph/query", { project, query: concept, nodeType: "concept" })).nodes[0];
  const path = "/graph/node?id=" + encodeURIComponent(node.id) + "&limit=2";
  await api(path + "&project=separate", undefined, 404);
  const detail = await api(path);
  assert.equal(detail.relationsTotal, 3);
  assert.deepEqual(detail.provenance.memories.map(m => m.id).sort(), [a, b, c].sort());
  const next = await api(path + "&cursor=" + detail.relationsCursor);
  assert.equal(next.relations.length, 1);
  assert.equal(new Set([...detail.relations, ...next.relations].map(r => r.edgeId)).size, 3);
  const rebuild = "/graph/snapshot-rebuild?project=" + project;
  assert.equal((await api(rebuild, {})).legacyCorpus, true);
  await api(rebuild, { project: "elsewhere", force: true }, 400);
  const rebuilt = await api(rebuild, { force: true, repairIndexes: true });
  assert(Number.isFinite(Date.parse(rebuilt.updatedAt)));
  assert(rebuilt.tookMs >= 0);
  const snapshot = await api("/graph/compact", { scope: "snapshot", project });
  assert.equal(snapshot.snapshotTrimmed, false);
  assert.equal(snapshot.idsRemoved, 0);
  assert.equal((await api(rebuild, {})).success, true);
  assert.equal(rebuilt.totalNodes, (await api("/graph/stats?project=" + project)).totalNodes);

  const summary = await api("/reflect", { project });
  assert.equal(summary.newInsights, 1);
  assert.equal((await tool("memory_reflect", { project })).clustersUnchanged, 1);
  const insights = await api("/insights?project=" + project);
  assert.equal(insights.insights.length, 1);
  assert.deepEqual(await tool("memory_insight_list", { project }), insights);
  assert.deepEqual(insights.insights[0].sourceMemoryIds.toSorted(), [a, b, c].sort());
  const hits = await api("/insights/search", { query: "ocean", project });
  assert.equal(hits.insights[0].id, insights.insights[0].id);
  await api("/forget", { project, memoryId: b });
  assert.deepEqual((await related()).results, []);
  assert.equal((await api("/insights?project=" + project)).insights.length, 0);
  await api(path + "&cursor=" + detail.relationsCursor, undefined, 400);
  const dry = await api("/graph/compact", { dryRun: true, project });
  assert.equal(dry.idsRemoved, 3);
  assert.equal(dry.nodesTrimmed, 1);
  assert.equal(dry.edgesTrimmed, 2);
  assert.equal(dry.nextOffset, null);
  assert(!("total" in dry));
  await api("/graph/compact?project=" + project, {}, 400);
  for (const invalid of [{ project: " " + project }, { limit: "1" }, { offset: -1 }, { dryRun: "true" }]) {
    await api("/graph/compact", invalid, 400);
  }
  assert.equal((await api("/graph/compact", { project: "separate" })).idsRemoved, 0);
  const nodes = await api("/graph/compact", { project, scope: "nodes" });
  assert.equal(nodes.idsRemoved, 1);
  assert.equal(nodes.edgesScanned, 0);
  assert.equal((await api("/graph/compact", { project, scope: "nodes" })).idsRemoved, 0);
  const edgePreview = await api("/graph/compact", { project, dryRun: true, scope: "edges" });
  assert.equal(edgePreview.edgesTrimmed, 2);
  let offset = 0;
  let trimmed = 0;
  for (let page = 0; offset !== null && page < edgePreview.total; page++) {
    const edges = await api("/graph/compact", { project, scope: "edges", limit: 1, offset });
    assert.equal(edges.nodesScanned, 0);
    assert.equal(edges.edgesScanned, 1);
    trimmed += edges.idsRemoved;
    offset = edges.nextOffset;
  }
  assert.equal(offset, null);
  assert.equal(trimmed, edgePreview.edgesTrimmed);
  assert.equal((await api("/graph/compact", { project })).idsRemoved, 0);
  await remember("Monitor changes.");
  assert.equal((await api("/graph/index")).ready, false);
  assert.equal((await api("/graph/index/resume", {})).ready, true);
  await checkProvenanceSample(api);
  await api("/graph/reset", { project }, 400);
  assert((await api("/graph/reset", {})).success);
  const reset = await api("/graph/index");
  assert(reset.generation && reset.ready);
  assert.notEqual(reset.buildId, ready.buildId);
  await api("/graph/build", { cursor: partial.cursor }, 400);
  assert.equal((await api(rebuild, {})).legacyCorpus, true);
  assert.equal((await api("/graph/stats")).totalNodes, 0);
  assert.equal((await api("/memories/" + a)).memory.id, a);
  const fresh = await remember("Inspect a new location.");
  assert.equal((await api("/graph/query", { project })).nodes.length, 3);
  await checkConsolidation(api, tool);
  const status = await api("/consolidation/status");
  assert.deepEqual((await api("/viewer/snapshot")).consolidation, { lastRun: status.lastRun, status });
  await checkVision(server, routes, tool);
  await checkResetPages(server, fresh);
  return async function verifyReset() {
    await checkResetPages(server);
    assert.equal((await api("/graph/index")).generation, reset.generation);
    const visible = await api("/graph/query", { project, nodeType: "decision" });
    assert.deepEqual(visible.nodes.map(item => item.id), [fresh]);
    assert.equal((await api("/graph/stats?project=graph-many-sources")).totalNodes, 0);
    assert.equal((await api("/memories/" + a)).memory.id, a);
  };
}

async function checkResetPages(server, fresh) {
  const worker = registerWorker(server.engineUrl, {
    namespace: server.namespace, workerName: "graph-reset-fixture", enableMetricsReporting: false, otel: { enabled: false },
  });
  const state = (op, args = {}) => worker.trigger({
    function_id: "state::" + op, payload: { scope: "mem:native:graph-reset", ...args }, timeoutMs: 5000,
  });
  try {
    const { pages } = await state("get", { key: "origins" });
    assert(pages.length > 1);
    const keys = await state("list_keys");
    assert.deepEqual((Array.isArray(keys) ? keys : keys.keys).sort(), ["origins", ...pages].sort());
    if (fresh) {
      // An interrupted second reset staged a page but never published its manifest.
      const id = "page:interrupted";
      await state("set", { key: id, value: { id, hidden: [fresh] } });
    }
  } finally {
    await worker.shutdown();
  }
}

async function checkProvenanceSample(api) {
  const project = "graph-many-sources";
  const ids = [];
  for (let i = 0; i < 65; i++) {
    const { memory } = await api("/remember", { project, content: "Note " + i, concepts: ["dock"] }, 201);
    ids.push(memory.id);
  }
  const { nodes: [node] } = await api("/graph/query", { project, nodeType: "concept" });
  assert.deepEqual(node.sourceObservationIds, ids.sort().slice(-32));
  const detail = await api("/graph/node?id=" + encodeURIComponent(node.id));
  assert.deepEqual(detail.node.sourceObservationIds, node.sourceObservationIds);
  assert.equal(detail.provenance.truncated, true);
  assert.equal(detail.relationsTotal, ids.length);
  const args = { project, sourceKind: "node", sourceId: node.id };
  const first = await api("/graph/query", args);
  assert.equal(first.sourceIds.length, 64);
  const second = await api("/graph/query", { ...args, sourceCursor: first.sourceCursor });
  assert.deepEqual([...first.sourceIds, ...second.sourceIds], ids);
}

async function checkAdmin(server, routes, tool, session) {
  const { api, request } = client(server, routes);
  const { project, sessionId, cwd } = session;
  await api("/session/commit", { sessionId, sha: "cafe812", branch: "pier" });
  const branch = async op => api("/branch/" + op + "?cwd=" + encodeURIComponent(cwd));
  assert.equal((await branch("detect")).branch, "pier");
  assert.deepEqual((await branch("worktrees")).worktrees, [
    { path: cwd, branch: "pier", head: "cafe812", bare: false },
  ]);
  assert.deepEqual((await branch("sessions")).sessions.map(s => s.id), [sessionId]);
  assert.equal((await api("/branch/detect?cwd=/tmp/graph-node2")).branch, null);
  await api("/branch/detect?cwd=", undefined, 400);

  await api("/observe", {
    ...session, hookType: "post_tool_use", timestamp: new Date().toISOString(), eventId: "graph-wire",
    data: { tool_name: "Read", tool_input: { file_path: "southpier.ts" } },
  }, 201);
  const stats = () => api("/diagnostics/followup");
  const lookup = (query, source) => api("/smart-search", { sessionId, project, query, source });
  await api("/metrics/reset", { functionId: "mem::smart-search" });
  await lookup("docs", "viewer");
  await lookup("missingterm");
  assert.equal((await stats()).agentInitiatedSearches, 0);
  for (const query of ["docs", "docs", "southpier"]) {
    assert.equal((await lookup(query)).results.length, 1);
  }
  const counters = await stats();
  assert.equal(counters.agentInitiatedSearches, 3);
  assert.equal(counters.followupWithinWindow, 1);
  assert(Math.abs(counters.rate - 1 / 3) < 1e-6);
  await api("/metrics/reset", { functionId: "" }, 400);
  await api("/metrics/reset", { functionId: "unrelated" });
  assert.deepEqual(await stats(), counters);
  await api("/metrics/reset", {});
  assert.equal((await stats()).agentInitiatedSearches, 0);

  const { action } = await api("/actions", { project, title: "Test lease expiry" }, 201);
  const { lease } = await api("/leases/acquire", { actionId: action.id, agentId: "pier", ttlMs: 1 });
  const snapshot = await api("/viewer/snapshot");
  assert.equal(snapshot.graph.totalNodes, (await api("/graph/stats")).totalNodes);
  assert.equal(snapshot.counts.memories, (await api("/counts")).counts.memories);
  const { status, headers, text } = await request("GET", "/viewer");
  assert.equal(status, 200);
  assert.match(headers.get("content-type"), /^text\/html/);
  assert.equal(headers.get("cache-control"), "no-store");
  assert.doesNotMatch(text, /southpier|graph-node|north pier/);
  assert.match(text, /<h1>AgentMemory<\/h1>/);
  assert.match(headers.get("content-security-policy"), /default-src 'none'/);
  routes.add("GET /agentmemory/viewer");
  await checkLiveCounts(server, snapshot.counts);
  routes.add("GET /agentmemory/viewer/events");
  assert(Date.parse(lease.expiresAt) <= Date.now());
  const opts = { categories: ["leases"] };
  await api("/diagnostics/heal", { ...opts, dryRun: "invalid" }, 400);
  const preview = await tool("memory_heal", { categories: "leases", dryRun: "true" });
  assert(preview.details.some(d => d.includes(lease.id)));
  assert.equal((await api("/diagnostics/heal", opts)).fixed, preview.fixed);
  assert.equal((await api("/diagnostics/heal", opts)).fixed, 0);
}
