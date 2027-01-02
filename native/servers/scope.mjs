import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { withServer } from "./compose.mjs";
import { client } from "./http.mjs";

const binaries = process.argv.slice(2);
assert(binaries.length, "Pass at least one native server binary");

for (const binary of binaries) {
  for (const agent of ["", "  ", "*", "a".repeat(129)]) {
    const result = spawnSync(resolve(binary), [], {
      env: {
        AGENTMEMORY_SECRET: randomUUID(), III_ENGINE_URL: "ws://127.0.0.1:1", III_NAMESPACE: "unused",
        AGENTMEMORY_AGENT_SCOPE: "isolated", AGENT_ID: agent,
      },
      encoding: "utf8", timeout: 3000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AGENT_ID/);
  }

  await withServer(binary, async server => {
    const { api, request } = client(server);
    const project = "shared";
    const session = { sessionId: "other", project, cwd: "/work" };
    const event = { hookType: "post_tool_use", timestamp: new Date().toISOString(), data: { tool_name: "Read", tool_input: {} } };
    const query = { project, query: "quartz" };
    const save = async args => (await api("/remember", { project, ...args }, 201)).memory;
    const ids = response => response.results.map(r => r.obsId);
    const rpc = (method, params) => api("/mcp", { jsonrpc: "2.0", method, id: 1, params });
    const tool = async params => JSON.parse((await api("/mcp/call", params)).content[0].text);
    const other = await save({ agentId: "ben", content: "quartz green" });
    await api("/lessons", { project, content: "quartz shared project rule" }, 201);
    await save({ content: "quartz unowned" });
    await api("/session/start", { ...session, agentId: "ben" });
    await api("/session/commit", { sessionId: "other", sha: "abc1234" });
    const { observationId } = await api("/observe", { ...session, ...event, agentId: "ben", eventId: "other-read" }, 201);
    await api("/slot", { label: "rollout_notes", content: "Shared secret", pinned: true }, 201);

    await server.restart(binary, { agentId: "ada", cold: true });
    assert.equal((await request("GET", "/status", undefined, "invalid")).status, 401);
    assert.equal((await request("POST", "/workspace", {})).status, 401);
    const own = await save({ content: "quartz blue" });
    assert.equal(own.agentId, "ada");
    assert.deepEqual(ids(await api("/search", query)), [own.id]);
    assert.deepEqual(ids(await api("/smart-search", { expandIds: [other.id, own.id, observationId] })), [own.id]);
    assert.equal((await api("/memories?count=true")).total, 1);
    await api("/memories/" + other.id, undefined, 404);
    assert.equal((await api("/forget", { memoryId: other.id })).deleted, 0);
    for (const agentId of ["ben", "*", "", null, ["ada"]]) {
      await api("/search", { ...query, agentId }, 400);
      await api("/remember", { content: "invalid", agentId }, 400);
    }
    await api("/memories?agentId=ben", undefined, 400);
    await api("/forget?agentId=ben", { memoryId: other.id }, 400);
    await api("/session/end", { sessionId: "other" }, 409);
    await api("/context", { sessionId: "other", project }, 409);
    await api("/observe", { ...session, ...event, eventId: "forbidden" }, 409);
    assert.deepEqual((await api("/commits")).commits, []);
    assert.deepEqual((await api("/observations?sessionId=other")).observations, []);
    assert.deepEqual((await api("/observations/locate?ids=" + observationId)).sessions, {});
    const mine = { ...session, sessionId: "own" };
    const start = await api("/session/start", mine);
    assert.equal(start.session.agentId, "ada");
    assert.equal(start.context, "");
    await api("/codex/observe", { ...mine, ...event, eventId: "own-read" }, 201);
    assert.equal((await api("/context", { sessionId: "own", project })).context, own.content);
    const sessions = await api("/sessions?limit=100&facets=true");
    assert.deepEqual(sessions.sessions.map(r => r.id), ["own"]);
    const countOne = value => [{ value, count: 1 }];
    const scoped = { projects: countOne(project), agents: countOne("ada") };
    assert.deepEqual(sessions.facets, { ...scoped, statuses: countOne(start.session.status) });
    const memories = await api("/memories?latest=true&limit=100&facets=true");
    assert.deepEqual(memories.facets, { ...scoped, types: countOne(own.type) });
    assert.deepEqual(await api("/status"), { status: "ok", memories: 1, sessions: 1, observations: 1 });
    for (const path of ["/export", "/audit", "/slots", "/viewer", "/viewer/events", "/viewer/snapshot", "/replay/import-source"]) {
      await api(path, undefined, 403);
    }
    await api("/governance/bulk-delete", { memoryIds: [other.id] }, 403);

    const recall = { name: "memory_recall", arguments: query };
    assert.deepEqual(ids(await tool({ ...recall, agentId: "ada", agentScope: "isolated" })), [own.id]);
    assert.deepEqual(ids(JSON.parse((await rpc("tools/call", recall)).result.content[0].text)), [own.id]);
    const smart = await tool({ name: "memory_smart_search", arguments: query });
    assert.deepEqual(ids(smart), [own.id]);
    assert.equal(smart.lessons, undefined);
    const tools = (await api("/mcp/tools")).tools;
    assert(!Object.hasOwn(tools.find(t => t.name === "memory_smart_search").inputSchema.properties, "includeLessons"));
    assert.deepEqual((await rpc("tools/list")).result.tools, tools);
    assert.deepEqual(tools.map(t => t.name).sort(), [
      "memory_commit_lookup", "memory_commits", "memory_recall", "memory_save",
      "memory_sessions", "memory_smart_search", "memory_timeline",
    ]);
    for (const body of [
      { ...recall, agentId: "ben" }, { ...recall, agentScope: "shared" },
      { ...recall, arguments: { ...query, agentId: "ben" } },
      { name: "memory_sessions", arguments: { agentId: "*" } }, { name: "memory_export" },
    ]) {
      await api("/mcp/call", body, 400);
      const result = await rpc("tools/call", body);
      assert(result.error || result.result.isError);
    }
    assert.deepEqual((await rpc("prompts/list")).result.prompts, []);
    assert((await rpc("prompts/get", { name: "session_handoff", arguments: { session_id: "other" } })).error);
    assert.deepEqual((await rpc("resources/templates/list")).result.resourceTemplates, []);
    const resources = (await api("/mcp/resources")).resources;
    assert.deepEqual((await rpc("resources/list")).result.resources, resources);
    assert.deepEqual(resources.map(r => r.uri).sort(), ["agentmemory://memories/latest", "agentmemory://status"]);
    const resource = async uri => JSON.parse((await rpc("resources/read", { uri })).result.contents[0].text);
    assert.equal((await resource("agentmemory://status")).memoryCount, 1);
    assert.deepEqual((await resource("agentmemory://memories/latest")).map(r => r.id), [own.id]);
    assert((await rpc("resources/read", { uri: "agentmemory://project/shared/profile" })).error);
    assert.equal((await tool({ name: "memory_save", arguments: { content: "new" } })).memory.agentId, "ada");

    await server.restart(binary, { agentId: "ben", cold: true });
    assert.deepEqual(ids(await api("/search", query)), [other.id]);
    assert.deepEqual((await api("/sessions")).sessions.map(r => r.id), ["other"]);
    assert.equal((await api("/observations?sessionId=other")).observations[0].id, observationId);
    const linked = await save({ content: "Reviewed rollout notes", sourceObservationIds: [observationId] });
    const fromSession = await api("/memories?latest=true&sessionId=other&limit=50");
    assert.equal(fromSession.total, 1);
    assert.deepEqual(fromSession.memories.map(r => r.id), [linked.id]);
    assert.deepEqual((await api("/memories?latest=true&sessionId=own&limit=50")).memories, []);
  }, { slots: true });
  console.log(binary, "passed isolated-agent REST and MCP across cold restarts");
}
