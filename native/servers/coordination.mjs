import assert from "node:assert/strict";

export async function sendSignals(api, tool) {
  const outgoing = { from: "ada", to: "  ben  ", type: "request", content: "  Check the rollout.  " };
  const { signal } = await api("/signals/send", outgoing, 201);
  assert.match(signal.id, /^sig_/);
  assert.equal(signal.to, "ben");
  assert.equal(signal.content, outgoing.content.trim());
  assert.equal(signal.type, outgoing.type);
  assert(signal.threadId);
  const burst = await tool("memory_signal_send", { from: "ada", content: "Build finished." });
  assert.equal(burst.signal.type, "info");
  assert.deepEqual((await api("/signals?agentId=cam")).signals, [burst.signal]);
  assert.deepEqual((await api("/signals?agentId=ada&unreadOnly=true")).signals, []);
  // The next read is after a cold checkpoint and restart.
  await api("/signals/send", { ...outgoing, expiresInMs: 1 }, 201);
  return signal;
}

export async function readSignals(api, tool, sent) {
  await api("/signals?agentId=ben&limit=0", undefined, 400);
  const { signals } = await tool("memory_signal_read", { agentId: "ben", unreadOnly: "true" });
  assert.deepEqual(signals.map(s => s.id), [sent.id]);
  assert(Number.isFinite(Date.parse(signals[0].readAt)));
  assert.deepEqual((await api("/signals?agentId=ben&unreadOnly=true")).signals, []);
  const { signal } = await tool("memory_signal_send", {
    from: "ben", to: "ada", replyTo: ` ${sent.id} `, content: "Checked.", type: "response",
  });
  assert.equal(signal.threadId, sent.threadId);
  const thread = await api("/signals?agentId=ada&threadId=" + encodeURIComponent(sent.threadId));
  assert.deepEqual(thread.signals.map(s => s.id), [signal.id, sent.id]);
  assert.equal(thread.signals[0].replyTo, sent.id);
}

export async function tagFacets(api, tool, memoryId, obsId) {
  const tag = { targetId: memoryId, targetType: "memory", dimension: "team", value: "server" };
  const { facet } = await api("/facets", tag);
  assert.match(facet.id, /^fct_/);
  const duplicate = await tool("memory_facet_tag", { ...tag, value: " server " });
  assert.equal(duplicate.skipped, true);
  assert.equal(duplicate.facet.id, facet.id);
  await tool("memory_facet_tag", { ...tag, dimension: "priority", value: "high" });
  await api("/facets", { ...tag, targetId: obsId, targetType: "observation" });
}

export async function checkFacets(api, tool, memoryId, obsId) {
  const all = ["team:server", "priority:high"];
  const both = await api("/facets/query", { matchAll: all });
  assert.deepEqual(both.results, [{ targetId: memoryId, targetType: "memory", matchedFacets: all }]);
  assert.deepEqual(await tool("memory_facet_query", { matchAll: all.join(", ") }), both);
  const either = await api("/facets/query", { matchAny: all });
  assert.deepEqual(either.results.map(r => r.targetId).sort(), [memoryId, obsId].sort());
  const stats = await api("/facets/stats?targetType=memory");
  assert.equal(stats.totalFacets, 2);
  assert.deepEqual(stats.dimensions.find(d => d.dimension === "team").values, [{ value: "server", count: 1 }]);
  const remove = { targetId: memoryId, dimension: "priority" };
  assert.equal((await api("/facets/remove", { ...remove, value: "low" })).removed, 0);
  assert.equal((await api("/facets/remove", remove)).removed, 1);
  const tags = await api("/facets?targetId=" + memoryId);
  assert.deepEqual(tags.dimensions, [{ dimension: "team", values: ["server"] }]);
}
