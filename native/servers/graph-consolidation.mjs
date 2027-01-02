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
  await new Promise(resolve => setTimeout(resolve, 3));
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
  await checkRetention(api);
}

async function checkRetention(api) {
  const project = "native-aging";
  const ago = days => new Date(Date.now() - days * 86_400_000).toISOString();
  const createdAt = ago(75);
  const origin = { channel: "consolidation", capturedAt: createdAt };
  const sample = {
    project, createdAt, updatedAt: createdAt, origin, type: "fact", tier: "semantic",
    title: "Ferry", content: "Retain the ferry route.", strength: 5, version: 1, isLatest: true,
    concepts: [], files: [], sessionIds: [], supersedes: [], sourceObservationIds: [],
  };
  const memory = (key, extra = {}) => ({ ...sample, id: "mem_age_" + key, ...extra });
  const load = async key => (await api("/memories/mem_age_" + key)).memory;
  const session = { id: "age-active", project, cwd: "/tmp/aging", status: "active", startedAt: ago(200) };
  const observation = (id, days, importance) => ({
    id: "obs_age_" + id, sessionId: session.id, captureProject: project, timestamp: ago(days),
    type: "command_run", title: "Test " + id, narrative: "Aging check", importance, files: [],
  });
  const content = "Always confirm every ferry crossing with local operators before scheduling overnight freight deliveries";
  const topic = { content, concepts: ["ferry", "port"], tier: "episodic" };
  const tie = { ...topic, content: "Keep records with equal creation times." };
  const exportData = {
    version: "native-v1", summaries: [],
    sessions: [session, { ...session, id: "age-empty" }],
    observations: { [session.id]: [observation("old", 190, 2), observation("low", 110, 2.5), observation("high", 120, 7)] },
    memories: [
      memory("ferry"), memory("read", { lastAccessedAt: ago(1) }),
      memory("once", { lastDecayedAt: ago(35), strength: 0.11, tier: "procedural" }),
      memory("min", { strength: 0.1 }), memory("elsewhere", { project: project + "-other" }),
      memory("old", { isLatest: false, createdAt: ago(100) }),
      memory("equal-a", tie), memory("equal-b", tie),
      memory("previous", { ...topic, content: "  " + content.replace(" ", "   "), createdAt: ago(85) }),
      memory("negation", { ...topic, content: content + " not", createdAt: ago(40) }),
      memory("extension", { ...topic, content: content + " again", createdAt: ago(35), concepts: ["PORT"] }),
    ],
  };
  for (const key of ["lastAccessedAt", "lastDecayedAt"]) {
    await api("/import", { exportData: { ...exportData, memories: [memory("bad", { [key]: "invalid" })] } }, 400);
  }
  await api("/import", { exportData });
  const decay = async () => (await api("/consolidate-pipeline", { project, tier: "decay" })).results.decay;
  const stats = await decay();
  assert.deepEqual(stats.semantic, { scanned: 3, written: 1 });
  assert.deepEqual(stats.procedural, { scanned: 1, written: 1 });
  const ferry = await load("ferry");
  assert(Math.abs(ferry.strength - 4.05) < 1e-9);
  assert.equal(ferry.updatedAt, createdAt);
  assert(Number.isFinite(Date.parse(ferry.lastDecayedAt)));
  assert.equal((await load("read")).strength, 5);
  assert.equal((await load("once")).strength, 0.1);
  assert.equal((await load("elsewhere")).strength, 5);
  assert.equal((await decay()).semantic.written, 0);
  assert.deepEqual(await load("ferry"), ferry);
  const preview = await api("/auto-forget", { dryRun: true });
  assert(preview.lowValueObs.includes("obs_age_old"));
  assert(!preview.lowValueObs.includes("obs_age_low"));
  assert(!preview.contradictions.some(p => p.memoryA === "mem_age_negation" || p.memoryB === "mem_age_negation"));
  assert(!preview.contradictions.some(p => p.memoryA.includes("equal-") && p.memoryB.includes("equal-")));
  const matched = preview.contradictions.find(p => p.memoryB === "mem_age_previous");
  assert.equal(matched.memoryA, "mem_age_extension");
  assert(matched.similarity > 0.9 && matched.similarity < 1);
  assert.equal((await load("previous")).isLatest, true);
  await api("/auto-forget", {});
  assert.equal((await load("previous")).isLatest, false);
  assert.equal((await load("negation")).isLatest, true);
  for (const key of ["equal-a", "equal-b"]) assert.equal((await load(key)).isLatest, true);
  const dry = await api("/evict", { dryRun: true });
  assert(dry.staleSessions >= 2 && dry.lowImportanceObs >= 1 && dry.nonLatestMemories >= 1);
  assert.deepEqual(await api("/evict", {}), { ...dry, dryRun: false });
  await api("/memories/mem_age_old", undefined, 404);
  const archive = await api("/export");
  assert(!archive.sessions.some(s => s.id === "age-empty"));
  const kept = archive.sessions.find(s => s.id === session.id);
  assert.equal(kept.status, "completed");
  assert.equal(kept.observationCount, 1);
  assert.deepEqual(archive.observations[session.id].map(o => o.id), ["obs_age_high"]);
  const aged = archive.memories.find(m => m.id === ferry.id);
  assert.deepEqual(aged, ferry);
  await api("/import", { exportData: { ...exportData, memories: [aged], sessions: [], observations: {} } });
  assert.equal((await decay()).semantic.written, 0);
}
