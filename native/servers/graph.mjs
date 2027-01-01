import assert from "node:assert/strict";
import { checkConsolidation } from "./graph-consolidation.mjs";
import { checkVision } from "./graph-vision.mjs";
import { client } from "./http.mjs";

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
  assert.equal((await api("/graph/extract", { observations })).batches, 1);
  await checkAdmin(server, routes, tool, session);
  await api("/session/end", { sessionId: session.sessionId, project });

  const incomplete = await api("/graph/index/incomplete?limit=1");
  assert.equal(incomplete.records.length, 1);
  assert(incomplete.nextCursor);
  const second = await api("/graph/index/incomplete?limit=1&cursor=" + incomplete.nextCursor);
  assert.notEqual(second.records[0].id, incomplete.records[0].id);
  await api("/graph/index/incomplete?limit=0", undefined, 400);
  await api("/graph/index/migrate", {}, 400);
  const partial = await api("/graph/build", { batchSize: 1 });
  assert.equal(partial.batches, 1);
  assert(partial.truncated && partial.cursor);
  await api("/graph/build", { cursor: "wrong" }, 400);
  assert.equal((await api("/graph/index/migrate", { allowLegacyScan: true })).state, "ready");
  assert.equal((await api("/graph/index")).incompleteRecords, 0);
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
  const rebuilt = await api("/graph/snapshot-rebuild", { force: true, project, repairIndexes: true });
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
  assert(dry.idsRemoved > 0);
  assert.equal((await api("/graph/compact", { project })).idsRemoved, dry.idsRemoved);
  assert.equal((await api("/graph/compact", { project })).idsRemoved, 0);
  await remember("Monitor changes.");
  assert.equal((await api("/graph/index")).ready, false);
  assert.equal((await api("/graph/index/resume", {})).ready, true);
  await api("/graph/reset", { project }, 400);
  assert((await api("/graph/reset", {})).success);
  assert.equal((await api("/graph/stats")).totalNodes, 0);
  assert.equal((await api("/memories/" + a)).memory.id, a);
  await remember("Inspect a new location.");
  assert.equal((await api("/graph/query", { project })).nodes.length, 3);
  await checkConsolidation(api, tool);
  const status = await api("/consolidation/status");
  assert.deepEqual((await api("/viewer/snapshot")).consolidation, { lastRun: status.lastRun, status });
  await checkVision(server, routes, tool);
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
  for (const [path, mime] of [["/viewer", "text/html"], ["/viewer/events", "text/event-stream"]]) {
    const { status, headers, text } = await request("GET", path);
    assert.equal(status, 200);
    assert(headers.get("content-type").startsWith(mime));
    assert.equal(headers.get("cache-control"), "no-store");
    assert.doesNotMatch(text, /southpier|graph-node|north pier/);
    if (path === "/viewer") {
      assert.match(text, /<h1>AgentMemory<\/h1>/);
      assert.match(headers.get("content-security-policy"), /default-src 'none'/);
    } else {
      assert.equal(JSON.parse(text.match(/^data: (.+)$/m)[1]).observations, snapshot.counts.observations);
    }
    routes.add("GET /agentmemory" + path);
  }
  assert(Date.parse(lease.expiresAt) <= Date.now());
  const opts = { categories: ["leases"] };
  await api("/diagnostics/heal", { ...opts, dryRun: "invalid" }, 400);
  const preview = await tool("memory_heal", { categories: "leases", dryRun: "true" });
  assert(preview.details.some(d => d.includes(lease.id)));
  assert.equal((await api("/diagnostics/heal", opts)).fixed, preview.fixed);
  assert.equal((await api("/diagnostics/heal", opts)).fixed, 0);
}
