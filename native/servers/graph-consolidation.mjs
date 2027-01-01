import assert from "node:assert/strict";

export async function checkConsolidation(api, tool) {
  const project = "native-retention";
  await api("/consolidate", { project, minObservations: 0 }, 400);
  await api("/consolidate-pipeline", { tier: "unknown" }, 400);
  const empty = await api("/consolidate", { project });
  assert.equal(empty.reason, "insufficient_observations");
  const sessionId = "retention-0";
  for (let i = 0; i < 5; i++) {
    const session = { sessionId: "retention-" + i, project, cwd: "/tmp/retention" };
    await api("/session/start", session);
    for (const file_path of ["todo-river.md", "harbor.md"]) {
      await api("/observe", {
        ...session, hookType: "post_tool_use", timestamp: new Date().toISOString(), eventId: "sweep-" + i + file_path,
        data: { tool_name: "Write", tool_input: { file_path } },
      }, 201);
    }
    await api("/session/end", { sessionId: session.sessionId, project });
  }
  const options = { sessionId, maxObservations: 2 };
  await api("/slot/reflect", { ...options, maxObservations: 0 }, 400);
  assert.equal((await api("/slot/reflect", options)).applied, 2);
  assert.equal((await api("/slot/reflect", options)).applied, 0);
  const { slot: pending } = await api("/slot?label=pending_items");
  assert.match(pending.content, /todo-river/);
  const prefix = "x".repeat(pending.sizeLimit - pending.content.length - 1) + "\n";
  await api("/slot/replace", { label: pending.label, content: prefix });
  assert.equal((await api("/slot/reflect", options)).applied, 1);
  assert.equal((await api("/slot?label=pending_items")).slot.content, prefix + pending.content);
  await api("/slot/replace", { label: pending.label, content: pending.content });
  assert.match((await api("/slot?label=project_context")).slot.content, /harbor/);

  assert.equal((await api("/consolidate", { project })).consolidated, 2);
  assert.equal((await api("/consolidate", { project })).consolidated, 0);
  const rows = (await api("/memories?project=" + project)).memories;
  assert.equal(rows.length, 2);
  assert(rows.every(m => m.sourceObservationIds.length === 5 && m.sessionIds.length === 5));
  const { results } = await api("/consolidate-pipeline", { project });
  assert.equal(results.semantic.newFacts, 2);
  assert.equal(results.procedural.newProcedures, 2);
  assert.equal(results.decay.semantic.scanned, 2);
  assert((await tool("memory_consolidate", { tier: "decay" })).success);
  const status = await api("/consolidation/status");
  assert.equal(status.lastRun.tier, "decay");
  assert(status.enabled && !status.llmConfigured && status.recurringPatterns >= 2);
  assert.equal(status.tiers[0].state, "ran");

  const save = async opts => (await api("/remember", {
    project, content: "The river is navigable.", concepts: ["water"], ...opts,
  }, 201)).memory.id;
  const original = await save({});
  const copy = await save({});
  const tag = { targetId: original, targetType: "memory", dimension: "river", value: "source" };
  const { facet } = await api("/facets", tag);
  const linked = await save({ content: "Keep the dock open." });
  const twin = await save({ content: "Keep the dock open." });
  await api("/relations", { sourceId: linked, targetId: twin, type: "related" }, 201);
  const scoped = await save({ agentId: "other" });
  const until = await save({ ttlDays: 0.00000001 });
  await api("/auto-forget", { dryRun: "true" }, 400);
  await api("/evict", { dryRun: 1 }, 400);
  const dry = await api("/auto-forget", { dryRun: true });
  assert(dry.ttlExpired.includes(until));
  const dupe = dry.contradictions.find(pair => pair.memoryB === original);
  assert.equal(dupe.memoryA, copy);
  for (const id of [scoped, linked, twin]) {
    assert(!dry.contradictions.some(({ memoryA, memoryB }) => [memoryA, memoryB].includes(id)));
  }
  assert.equal((await api("/memories/" + original)).memory.id, original);
  const sweep = await api("/auto-forget", {});
  assert(sweep.ttlExpired.includes(until));
  assert.equal((await api("/memories/" + original)).memory.isLatest, false);
  const healed = await api("/diagnostics/heal", { categories: ["facets"] });
  assert(!healed.details.some(detail => detail.includes(facet.id)));
  assert.deepEqual((await api("/facets?targetId=" + original)).dimensions, [
    { dimension: tag.dimension, values: [tag.value] },
  ]);
  await api("/memories/" + until, undefined, 404);
  const latest = await api("/memories?latest=true&project=" + project);
  assert(!latest.memories.some(m => m.id === original));
  for (const id of [copy, linked, twin]) assert(latest.memories.some(m => m.id === id));
  assert.equal((await api("/memories/" + scoped)).memory.id, scoped);
  assert(!(await api("/auto-forget", { dryRun: true })).ttlExpired.includes(until));
  await save({ ttlDays: 0.00000001 });
  assert((await api("/evict", { dryRun: true })).expiredMemories >= 1);
  assert((await api("/evict", {})).expiredMemories >= 1);
  assert.equal((await api("/evict", { dryRun: true })).expiredMemories, 0);
}
