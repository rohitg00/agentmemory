import assert from "node:assert/strict";
import { resolve } from "node:path";
import { withServer } from "./compose.mjs";
import { client } from "./http.mjs";
import { checkPatterns, checkPrompts } from "./prompts.mjs";
import { checkProfile } from "./profile.mjs";
import { createSlots, restoreSlots } from "./slots.mjs";
import { checkGraph, checkRecent, checkTeam, shareMemory, team } from "./relations.mjs";
import { checkFacets, readSignals, sendSignals, tagFacets } from "./coordination.mjs";
import { checkCompleted, completeActions, prepareActions } from "./actions.mjs";
import { checkPromoted, prepareSketches, resolveSketches } from "./sketches.mjs";
import { armSentinels, checkSentinels, fireSentinels } from "./sentinels.mjs";
import { checkConfig, checkDiagnostics, checkCitation, checkTransport } from "./diagnostics.mjs";
import { checkGraph as checkGraphMaintenance } from "./graph.mjs";
import { checkFlow } from "./flow.mjs";
import { checkVersions } from "./versions.mjs";
import { checkMesh, checkMeshExchange } from "./mesh.mjs";
import { checkFiles } from "./archive-files.mjs";
import { checkRoutines } from "./routines.mjs";
import { checkReplay } from "./archive-replay.mjs";
import { checkArchive } from "./archive.mjs";
import { prepareWorkspace, checkWorkspace } from "./workspace.mjs";
import { checkExtra } from "./cli-extra.mjs";
import { checkLifecycle } from "./cli-lifecycle.mjs";
import { checkHooks } from "./hook-client.mjs";
import { checkCli } from "./cli-client.mjs";
import { inventory } from "./inventory.mjs";

// Keep iii fixture diagnostics off the machine-readable report stream.
console.debug = console.error;
const { fingerprintId } = await import("../../src/state/schema.ts");
const flags = process.argv.slice(2);
if (flags.at(-1) === "--require-parity") flags.pop();
const [binary, alternate] = flags;
assert(binary && flags.length <= 2 && !flags.some(f => f.startsWith("-")), "Usage: node native/servers/check.mjs <binary> [restart-binary] [--require-parity]");
const expected = inventory();

const report = await withServer(resolve(binary), async server => {
  const { restart } = server;
  const checked = { workspaceTools: new Set(), routes: new Set(), tools: new Set(), resources: new Set() };
  const { request, api } = client(server, checked.routes);
  // Probe only our fresh disposable server. An auth challenge alone proves no functionality.
  const challenges = [];
  for (const route of expected.routes) {
    const [method, template] = route.split(" ");
    const path = template.slice("/agentmemory".length).replace(/\{[^}]*\}/g, "probe");
    if (path === "/livez") continue;
    const res = await request(method, path, ["GET", "HEAD"].includes(method) ? undefined : {}, "wrong");
    if (res.status === 401) challenges.push(route);
  }
  const live = await api("/livez");
  assert.equal(live.service, "agentmemory");
  assert.equal(live.status, "ok");
  assert.equal(live.viewerSkipped, true);
  const health = await api("/health");
  assert.equal(health.status, "healthy");
  assert.equal(health.service, "agentmemory");
  assert(health.version);
  await api("/status");
  await checkConfig(api, { slots: true, routes: checked.routes });
  await checkTransport(request, checked.routes);
  await api("/remember", { content: " " }, 400);
  await api("/remember", { content: "unexpected fields", id: "mem_injected" }, 400);
  await api("/remember", [{ content: "unexpected array" }], 400);
  await api("/search", { query: "unexpected", memoryId: "mem_injected" }, 400);
  assert.deepEqual((await api("/audit?operation=remember")).entries, []);
  for (const args of [{ type: null }, { type: "" }, { type: 4 }, { ttlDays: 36501 }]) {
    await api("/remember", { content: "invalid", ...args }, 400);
  }
  const scope = { project: "north", agentId: "ada" };
  const args = { ...scope, query: "quartz", targetLayer: "memory", format: "compact" };
  const saved = await api("/remember", { ...scope, content: "Quartz archive uses blue labels." }, 201);
  const id = saved.memory.id;
  assert.match(id, /^mem_/);
  await api("/remember", { ...scope, project: "south", content: "Quartz sample with red labels." }, 201);
  await api("/remember", { ...scope, agentId: "ben", content: "Quartz sample with green labels." }, 201);
  const ids = reply => reply.results.map(r => r.obsId);
  const result = await api("/search", args);
  assert.deepEqual(ids(result), [id]);
  assert.equal(result.matched_count, 1);
  assert.equal(result.truncated, false);
  assert.equal(result.excluded_by_budget, 0);
  assert.deepEqual(result.excluded_results, []);
  assert.equal(result.excluded_results_truncated, false);
  assert(Number.isInteger(result.tokens_used) && result.tokens_used > 0);
  const full = await api("/search", { ...args, token_budget: result.tokens_used });
  assert.deepEqual(ids(full), [id]);
  assert.equal(full.truncated, false);
  assert.equal(full.tokens_budget, result.tokens_used);
  const tiny = await api("/search", { ...args, token_budget: 1 });
  assert.deepEqual(tiny.results, []);
  assert.equal(tiny.tokens_used, 0);
  assert.equal(tiny.matched_count, 1);
  assert.equal(tiny.excluded_by_budget, 1);
  assert.equal(tiny.excluded_results[0].obsId, id);
  assert.equal(tiny.truncated, true);
  assert(tiny.minimum_budget > 1);
  const expanded = await api("/smart-search", { ...scope, expandIds: [id] });
  assert.deepEqual(ids(expanded), [id]);
  assert.equal(expanded.mode, "expanded");
  assert.equal(expanded.truncated, false);
  assert.deepEqual(ids(await api("/smart-search", { ...scope, project: "south", expandIds: [id] })), []);
  const list = await api("/memories?project=north&agentId=ada");
  assert.deepEqual(list.memories.map(row => row.id), [id]);
  assert.equal((await api("/memories/" + id + "?project=north")).memory.id, id);
  await api("/memories/" + id + "?project=south", undefined, 404);
  const audit = await api("/audit?operation=remember");
  assert.equal(audit.legacyFrozen, false);
  assert(audit.entries.some(entry => entry.target === id));

  const session = { ...scope, sessionId: "sess-1", cwd: "/tmp/north" };
  const start = await api("/session/start", session);
  assert.equal(start.session.id, session.sessionId);
  assert.equal(start.session.status, "active");
  assert.equal(start.session.agentId, scope.agentId);
  assert.equal(start.session.observationCount, 0);
  assert.equal(typeof start.context, "string");
  await api("/session/start", { ...session, project: "south" }, 409);
  assert.deepEqual((await api("/sessions?project=south")).sessions, []);
  assert.equal((await api("/sessions?project=north")).sessions[0].id, session.sessionId);
  const commit = { sessionId: session.sessionId, sha: "abc1234", branch: "test", repo: "local" };
  assert.deepEqual((await api("/session/commit", commit)).commit.sessionIds, [session.sessionId]);
  assert.equal((await api("/commits?branch=test")).commits[0].sha, commit.sha);
  assert.deepEqual((await api("/commits?branch=other")).commits, []);
  assert.equal((await api("/session/end", { ...scope, sessionId: session.sessionId })).ended, true);
  assert.equal((await api("/session/end", { ...scope, sessionId: session.sessionId })).reason, "already_completed");

  let seq = 0;
  async function rpc(method, params) {
    const packet = await api("/mcp", { jsonrpc: "2.0", id: ++seq, method, params });
    assert.equal(packet.id, seq);
    assert.equal(packet.jsonrpc, "2.0");
    assert(!packet.error, JSON.stringify(packet.error));
    return packet.result;
  }
  const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
  assert(init.capabilities.tools && init.capabilities.resources);
  assert.deepEqual(await rpc("ping", {}), {});
  const { tools } = await rpc("tools/list", {});
  const advertised = tools.map(t => t.name);
  let activeTools = tools;
  async function tool(name, args, { text = false } = {}) {
    const schema = activeTools.find(t => t.name === name)?.inputSchema;
    assert(schema, "Missing " + name);
    for (const key of Object.keys(args)) {
      assert(Object.hasOwn(schema.properties, key), name + " doesn't advertise " + key);
    }
    const result = await rpc("tools/call", { name, arguments: args });
    assert(!result.isError, name + " failed");
    checked.tools.add(name);
    return text ? result.content[0].text : JSON.parse(result.content[0].text);
  }
  assert.deepEqual(ids(await tool("memory_recall", args)), [id]);
  const other = await tool("memory_save", { ...scope, content: "Saffron schedule for next week." });
  assert.match(other.memory.id, /^mem_/);
  assert.deepEqual(ids(await tool("memory_smart_search", { ...scope, expandIds: [other.memory.id] })), [other.memory.id]);
  assert.deepEqual((await api("/mcp/tools")).tools.map(t => t.name), advertised);
  const direct = await api("/mcp/call", { name: "memory_recall", arguments: args });
  assert.deepEqual(ids(JSON.parse(direct.content[0].text)), [id]);
  assert.equal((await tool("memory_sessions", { ...scope, limit: 1 })).sessions[0].id, session.sessionId);
  assert.equal((await tool("memory_commits", { branch: "test" })).commits[0].sha, commit.sha);
  assert.deepEqual((await tool("memory_commit_lookup", { sha: commit.sha })).commit.sessionIds, [session.sessionId]);
  assert((await tool("memory_audit", { operation: "remember" })).entries.some(e => e.target === id));
  await api("/smart-search", { ...scope, expandIds: id }, 400);
  assert.deepEqual(ids(await tool("memory_smart_search", { ...scope, expandIds: id + "," + other.memory.id })), [id, other.memory.id]);
  const envelope = { name: "memory_recall", agentScope: "shared", agentId: "ada", arguments: { project: "north", query: "quartz" } };
  const scoped = await api("/mcp/call", envelope);
  assert.deepEqual(ids(JSON.parse(scoped.content[0].text)), [id]);
  await api("/mcp/call", { ...envelope, agentScope: "isolated" }, 400);
  await api("/mcp/call", { ...envelope, arguments: { ...args, agentId: "ben" } }, 400);
  checked.prompts = new Set(await checkPrompts(api, rpc, session, id));
  const { resources } = await api("/mcp/resources");
  const templates = resources.filter(r => r.uri.includes("{"));
  assert.deepEqual((await rpc("resources/list", {})).resources, resources.filter(r => !r.uri.includes("{")));
  assert.deepEqual((await rpc("resources/templates/list", {})).resourceTemplates,
    templates.map(({ uri, ...other }) => ({ ...other, uriTemplate: uri })));
  async function resource(uri, template = uri) {
    assert(resources.some(r => r.uri === template), "Missing " + template);
    const content = (await rpc("resources/read", { uri })).contents[0];
    assert.equal(content.uri, uri);
    assert.equal(content.mimeType, "application/json");
    assert.deepEqual((await api("/mcp/resources/read", { uri })).contents[0], content);
    checked.resources.add(template);
    return JSON.parse(content.text);
  }
  await api("/mcp/resources/read", { uri: "agentmemory://memories/latest", project: "south" }, 400);
  for (const invalid of ["%FF", "%2", "%GG", "{name}"]) {
    await api("/mcp/resources/read", { uri: "agentmemory://project/" + invalid + "/profile" }, 400);
  }
  const status = await resource("agentmemory://status");
  assert.equal(status.sessionCount, 1);
  assert.equal((await api("/status")).sessions, status.sessionCount);
  assert.equal(status.memoryCount, 4);
  const latest = await resource("agentmemory://memories/latest");
  assert(latest.some(r => r.id === id));
  assert(latest.every(r => !("content" in r)));
  const capture = { ...session, sessionId: "capture" };
  await api("/session/start", capture);
  const event = {
    ...capture, hookType: "post_tool_use", timestamp: new Date().toISOString(), eventId: "event-1234",
    data: { tool_name: "Read", tool_input: { file_path: "src/hello.ts" }, tool_response: "private payload" },
  };
  const accepted = await api("/observe", event, 201);
  const obsId = accepted.observationId;
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.state, "completed");
  assert.match(obsId, /^obs_/);
  assert.equal((await api("/observe", event)).status, "duplicate");
  await api("/observe", { ...event, project: "south" }, 409);
  const all = await api("/observations?sessionId=capture");
  assert.equal(all.total, 1);
  assert.equal(all.observations[0].id, obsId);
  assert.deepEqual(all.observations[0].files, ["src/hello.ts"]);
  assert(!JSON.stringify(all).includes("private payload"));
  assert.equal((await api("/observations/locate?ids=" + obsId)).sessions[obsId], capture.sessionId);
  const anchor = { anchor: "Read", project: "north" };
  const timeline = await api("/timeline", anchor);
  assert.equal(timeline.entries[0].observation.id, obsId);
  assert.deepEqual((await api("/timeline", { ...anchor, project: "south" })).entries, []);
  assert.deepEqual(await tool("memory_timeline", anchor), timeline);
  const lookup = { ...scope, targetLayer: "observation", sessionId: capture.sessionId, query: "Read" };
  assert.deepEqual(ids(await api("/search", lookup)), [obsId]);
  assert.deepEqual(ids(await api("/search", { ...lookup, agentId: "ben" })), []);
  assert.deepEqual(ids(await api("/search", { ...lookup, excludeObservationIds: [obsId] })), []);
  assert.deepEqual(ids(await api("/smart-search", { ...scope, expandIds: [obsId] })), [obsId]);
  const lesson = { project: "north", content: "Inspect quartz before deployment.", tags: "release,linux", sourceIds: [session.sessionId] };
  const key = { project: lesson.project, lessonId: fingerprintId("lsn_v1", JSON.stringify([lesson.project, lesson.content.toLowerCase()])) };
  const created = await api("/lessons", lesson, 201);
  assert.equal(created.action, "created");
  assert.equal(created.lesson.id, key.lessonId);
  assert.deepEqual(created.lesson.tags, ["release", "linux"]);
  assert.equal((await api("/lessons", lesson)).action, "unchanged");
  await api("/lessons/get", { ...key, project: "south" }, 404);
  await api("/lessons/get", { lessonId: key.lessonId }, 404);
  const stronger = (await api("/lessons/strengthen", key)).lesson;
  assert.equal(stronger.reinforcements, 1);
  assert(stronger.confidence > created.lesson.confidence);
  assert.deepEqual((await api("/lessons?project=south")).lessons, []);
  const recall = { project: "north", query: "quartz" };
  assert.equal((await api("/lessons/search", recall)).lessons[0].id, key.lessonId);
  assert.equal((await tool("memory_lesson_recall", recall)).lessons[0].id, key.lessonId);
  const independent = await tool("memory_lesson_save", { ...lesson, project: "south" });
  assert.notEqual(independent.lesson.id, key.lessonId);
  assert((await tool("memory_lesson_delete", { lessonId: independent.lesson.id })).success);
  const tied = { project: "ties", query: "violet", limit: 3, targetLayer: "memory" };
  const ordered = [];
  for (let i = 0; i < 8; ++i) {
    const item = await api("/remember", { project: tied.project, content: "Violet ledger card" + i }, 201);
    ordered.push(item.memory.id);
  }
  const cutoff = [...ordered].sort().slice(0, tied.limit);
  assert.deepEqual(ids(await api("/search", tied)), cutoff);
  // One document matches both lists. It must appear once, even at the cutoff.
  const boosted = [ordered[7], ...cutoff.filter(id => id !== ordered[7])].slice(0, tied.limit);
  for (const query of ["card7 violet", "violet card7", "violet card7 violet"]) {
    assert.deepEqual(ids(await api("/search", { ...tied, query })), boosted);
  }
  const disjoint = ids(await api("/search", { ...tied, query: "card7 card2" }));
  assert.deepEqual(disjoint, [ordered[7], ordered[2]].sort());
  assert.deepEqual(ids(await api("/search", { ...tied, query: "card7 violet", excludeObservationIds: [ordered[7]] })),
    ordered.filter(id => id !== ordered[7]).sort().slice(0, tied.limit));
  const { index } = await api("/status");
  assert.equal(index.vectorDocuments, 0);
  assert.equal(index.cudaEmbeddedRows, 0);
  const citation = await checkDiagnostics(api, tool, obsId);
  await createSlots(api, tool);
  const shared = await shareMemory(api, tool);
  const sent = await sendSignals(api, tool);
  await tagFacets(api, tool, id, obsId);
  const workflow = await prepareActions(api, tool);
  const drafts = await prepareSketches(api, tool);
  const watches = await armSentinels(api, tool, server);
  const workspace = await prepareWorkspace(server, checked);
  await restart(alternate, { cold: true });
  await checkWorkspace(server, checked, workspace);
  activeTools = (await rpc("tools/list", {})).tools;
  assert.deepEqual(activeTools.map(t => t.name).sort(), advertised.toSorted());
  await checkCitation(api, tool, citation);
  await fireSentinels(api, tool, watches, server);
  await restoreSlots(api, tool);
  await checkTeam(api, tool, resource, shared);
  await readSignals(api, tool, sent);
  await checkFacets(api, tool, id, obsId);
  await completeActions(api, tool, workflow);
  await resolveSketches(api, tool, drafts);
  assert.deepEqual(ids(await api("/search", tied)), cutoff);
  assert.equal((await api("/lessons/get", key)).lesson.reinforcements, 1);
  assert.equal((await api("/lessons", lesson)).action, "unchanged");
  assert.equal((await api("/lessons/delete", key)).lesson.deleted, true);
  assert.deepEqual(ids(await api("/search", lookup)), [obsId]);
  assert.equal((await api("/observe", event)).status, "duplicate");
  assert.deepEqual((await api("/observations?sessionId=capture")).observations, all.observations);
  const restored = (await api("/sessions?project=north")).sessions.find(s => s.id === capture.sessionId);
  assert.equal(restored.observationCount, 1);
  const link = await api("/session/by-commit?sha=" + commit.sha);
  assert((await api("/audit?operation=remember")).entries.some(entry => entry.target === id));
  assert.equal(link.sessions[0].status, "completed");
  assert.deepEqual(link.sessions[0].commitShas, [commit.sha]);
  assert.deepEqual(ids(await api("/search", args)), [id]);
  assert.equal((await api("/forget", { ...scope, project: "south", memoryId: id })).deleted, 0);
  assert.equal((await api("/forget", { ...scope, memoryId: id })).deleted, 1);
  await restart();
  activeTools = tools;
  await checkCompleted(api, workflow);
  await checkPromoted(api, drafts);
  await checkSentinels(api, watches);
  await api("/slot?label=rollout_notes", undefined, 404);
  assert.deepEqual((await api("/signals?agentId=ben&unreadOnly=true")).signals, []);
  assert.equal((await api("/facets/stats?targetType=memory")).totalFacets, 0);
  assert.deepEqual(ids(await api("/search", tied)), cutoff);
  assert.deepEqual(ids(await api("/search", args)), []);
  assert.deepEqual(ids(await api("/search", { ...args, query: "saffron" })), [other.memory.id]);

  assert.deepEqual((await api("/lessons/search", recall)).lessons, []);
  assert.equal((await api("/lessons", lesson)).deleted, true);
  await checkPatterns(api, rpc, tool);
  await checkProfile(api, rpc, tool);
  checked.resources.add("agentmemory://project/{name}/profile");
  await checkRecent(api, resource);
  await checkGraph(api, tool, resource);
  const verifyReset = await checkGraphMaintenance(server, checked.routes, tool);
  const routines = await checkRoutines(server, checked.routes, tool);
  const flow = await checkFlow(server, checked.routes, routines.run);
  await checkMesh(server, checked.routes, tool);
  const archive = await checkArchive(server, checked.routes, tool);
  await restart(alternate);
  await verifyReset();
  await checkRoutines(server, checked.routes, tool, routines);
  await checkFlow(server, checked.routes, routines.run, flow);
  await checkArchive(server, checked.routes, tool, archive);
  await checkReplay(server, checked.routes, tool);
  await checkFiles(server, checked.routes, tool);
  const versions = await checkVersions(server, checked.routes);
  // Persisted records must remain private after a restart without opt-ins.
  await restart(binary, { cold: true, slots: false, team: null });
  await verifyReset();
  await checkVersions(server, checked.routes, versions);
  await checkConfig(api, { routes: checked.routes });
  await api("/vision-search", { queryText: "seed" }, 503);
  await api("/vision-embed", { imageRef: "disabled" }, 503);
  await api("/slots", undefined, 503);
  await api("/slot", { label: "disabled" }, 503);
  assert(!(await rpc("tools/list", {})).tools.some(t => t.name.startsWith("memory_slot_")));
  await api("/team/feed", undefined, 404);
  // Unknown fields must be refused before a disabled team handler can return 404.
  await api("/team/share", { itemId: id, itemType: "memory", unexpected: true }, 400);
  const teamUri = "agentmemory://team/{id}/profile";
  assert.equal((await resource(teamUri.replace("{id}", team.teamId), teamUri)).sharedItems, 0);
  assert.deepEqual(ids(await api("/search", tied)), cutoff);
  assert.equal((await api("/status")).index.cudaEmbeddedRows, 0);
  assert.deepEqual([...checked.resources].sort(), resources.map(r => r.uri).sort());
  assert.deepEqual([...checked.tools].sort(), [...advertised].sort());
  checked.hooks = new Set(await checkHooks(server, checked.routes));
  for (const route of checked.routes) {
    if (route !== "GET /agentmemory/livez") assert(challenges.includes(route), "Expected authentication for " + route);
  }
  const lifecycle = await checkLifecycle(server);
  checked.commands = new Set([...await checkCli(server), ...await checkExtra(server), ...Object.keys(lifecycle)]);
  const coverage = Object.fromEntries(Object.entries(expected).map(([name, items]) => {
    const ran = [...(checked[name] ?? [])].sort();
    assert(ran.every(key => items.includes(key)), "Unexpected " + name);
    return [name, { expected: items.length, exercised: ran, unverified: items.filter(key => !ran.includes(key)) }];
  }));
  return { binary, alternate, advertised, coverage, lifecycle };
}, { slots: true, team, snapshots: true, replay: true, files: true, mesh: { project: "native-mesh", origin: "https://mesh.example.invalid" } });
await checkMeshExchange(binary, alternate ?? binary);
console.log(JSON.stringify(report, null, 2));
for (const [name, group] of Object.entries(report.coverage)) {
  assert.deepEqual(group.unverified, [], "Missing coverage for " + name);
}
