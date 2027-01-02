import assert from "node:assert/strict";
import { withServer } from "./compose.mjs";
import { client } from "./http.mjs";
import { checkReferenceRanking } from "./workspace.mjs";
import { checkViewerShell } from "./viewer.mjs";

// Compare public behavior, ignoring generated IDs, timestamps and backend-specific scores.
async function scenario(server) {
  const { api, request } = client(server);
  const scope = { project: "north", agentId: "ada" };
  const names = new Map();
  const events = {};
  for (const method of ["GET", "DELETE"]) {
    const { status, headers, text } = await request(method, "/mcp");
    assert.equal(status, 405);
    assert.equal(headers.get("allow"), "POST");
    events[method + " /mcp"] = JSON.parse(text);
  }
  function label(id) {
    assert(names.has(id), "unrecognized memory ID " + id);
    return names.get(id);
  }
  async function rpc(method, params = {}) {
    const value = await api("/mcp", { jsonrpc: "2.0", id: 42, method, params });
    assert.equal(value.jsonrpc, "2.0");
    assert.equal(value.id, 42);
    return value;
  }
  async function tool(name, args) {
    const { result } = await rpc("tools/call", { name, arguments: args });
    assert(!result.isError, result.content[0].text);
    assert.equal(result.content[0].type, "text");
    return JSON.parse(result.content[0].text);
  }
  const init = await rpc("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "wire", version: "1" },
  });
  events.protocol = init.result.protocolVersion;
  events.ping = (await rpc("ping")).result;
  events.tools = (await rpc("tools/list")).result.tools.map(t => t.name).sort();
  events.prompts = (await rpc("prompts/list")).result.prompts.map(p => p.name).sort();
  events.resources = (await api("/mcp/resources")).resources.map(r => r.uri).sort();
  for (const [method, params] of [
    ["unknown", {}], ["tools/call", { name: "missing", arguments: {} }],
    ["resources/read", { uri: "agentmemory://missing" }], ["prompts/get", { name: "missing" }],
  ]) events[method] = (await rpc(method, params)).error.code;
  for (const [name, args] of [["memory_save", { content: " " }], ["memory_recall", { query: " " }]]) {
    const { result } = await rpc("tools/call", { name, arguments: args });
    events["invalid-" + name] = [result.isError, result.content[0].type, !!result.content[0].text];
  }
  for (const [path, body] of [
    ["/remember", { content: " " }], ["/remember", { content: "invalid", ttlDays: -1 }],
    ["/search", { query: " " }], ["/search", { query: "a", targetLayer: "invalid" }],
    ["/search", { query: "a", format: "invalid" }], ["/search", { query: "a", token_budget: -1 }],
    ["/search", { query: "a", excludeObservationIds: 1 }],
  ]) {
    const { error } = await api(path, body, 400);
    assert.equal(typeof error, "string");
    assert(error.length > 0);
  }
  const options = { query: "quartz", targetLayer: "memory", format: "compact", ...scope };
  events.auth = (await request("POST", "/search", options, "invalid")).status;
  for (const [name, owner] of [["original", scope], ["agent", { ...scope, agentId: "ben" }],
    ["project", { ...scope, project: "south" }]]) {
    const { memory } = await api("/remember", { ...owner, content: "Quartz archive " + name }, 201);
    names.set(memory.id, name);
  }
  const [memoryId] = names.keys();
  const result = response => response.results.map(hit => label(hit.obsId));
  events.search = result(await api("/search", options));
  const check = await api("/smart-search", { ...options, includeLessons: false });
  events.connectionCheck = [result(check), "lessons" in check];
  await api("/smart-search", { ...options, includeLessons: "false" }, 400);
  events.agent = result(await api("/search", { ...options, agentId: "ben" }));
  events.project = result(await api("/search", { ...options, project: "south" }));
  const tiny = await api("/search", { ...options, token_budget: 1 });
  events.budget = [result(tiny), tiny.truncated, tiny.excluded_by_budget];
  events.expand = result(await api("/smart-search", { ...scope, expandIds: [memoryId] }));
  events.excluded = result(await api("/search", { ...options, excludeObservationIds: [memoryId] }));
  // The public lookup takes only an ID. check.mjs separately requires native
  // workers to enforce optional project filters on this route.
  events.lookup = label((await api("/memories/" + memoryId)).memory.id);
  events.delete = (await api("/forget", { ...scope, memoryId })).deleted;
  events.after = result(await api("/search", options));
  events.survivor = result(await api("/search", { ...options, agentId: "ben" }));
  events.deleteMissing = await api("/forget", { ...scope, memoryId: "mem_missing" });
  await api("/memories/" + memoryId, undefined, 404);

  const record = { ...scope, type: "bug", content: "Sage archive", concepts: ["herb"], files: ["core.ts"] };
  const { memory } = await tool("memory_save", record);
  names.set(memory.id, "first");
  events.save = [memory.project, memory.agentId, memory.type, memory.content, memory.files,
    memory.concepts, memory.version, memory.isLatest, memory.origin.channel];
  function full(reply) {
    assert.equal(reply.format, "full");
    return reply.results.map(({ layer, sessionId, observation: { id, timestamp, ...rest } }) => {
      assert(Number.isFinite(Date.parse(timestamp)));
      return [label(id), layer, sessionId, rest];
    });
  }
  const query = { ...scope, query: "sage" };
  events.full = full(await api("/search", query));
  events.recall = full(await tool("memory_recall", query));
  events.normalized = result(await api("/search", { ...query, format: " COMPACT " }));
  const edit = { memoryId: memory.id, newContent: "Spice archive", newType: "architecture" };
  const { memory: updated } = await api("/evolve", edit);
  names.set(updated.id, "second");
  events.evolve = [updated.content, updated.type, updated.version, updated.isLatest,
    label(updated.parentId), updated.supersedes.map(label)];
  events.conflict = (await api("/evolve", edit, 409)).code;
  events.previous = (await api("/memories/" + memory.id)).memory.isLatest;
  const list = "/memories?project=north&agentId=ada";
  events.count = await api(list + "&count=true");
  events.latestCount = await api(list + "&latest=true&count=true");
  events.history = (await api(list)).memories.map(m => label(m.id)).sort();
  events.latest = (await api(list + "&latest=true")).memories.map(m => label(m.id));
  events.retired = full(await api("/search", query));
  const resource = await rpc("resources/read", { uri: "agentmemory://memories/latest" });
  events.latestResource = JSON.parse(resource.result.contents[0].text).map(m => label(m.id)).sort();
  events.forgotOld = (await api("/forget", { ...scope, memoryId: memory.id })).deleted;
  events.newRetained = full(await api("/search", { ...scope, query: "spice" }));

  const lesson = { project: scope.project, content: "Verify quartz pressure", tags: "quality,pressure" };
  const learned = await api("/lessons", lesson, 201);
  const key = { lessonId: learned.lesson.id, project: scope.project };
  events.lesson = [learned.action, learned.lesson.tags, learned.lesson.confidence];
  const repeat = await api("/lessons", lesson);
  events.reinforced = [repeat.action, repeat.lesson.reinforcements, repeat.lesson.confidence];
  events.findLesson = (await api("/lessons/search", { project: scope.project, query: "quartz" }))
    .lessons.map(l => [l.id === key.lessonId, l.content]);
  const smart = { project: scope.project, query: "quartz" };
  for (const extra of [{}, { includeLessons: false }, { includeLessons: true }]) {
    const reply = await api("/smart-search", { ...smart, ...extra });
    events["lessonPreview-" + (extra.includeLessons ?? "default")] =
      reply.lessons?.map(l => [l.lessonId === key.lessonId, l.content]) ?? null;
  }
  await api("/lessons/get", { ...key, project: "south" }, 404);
  events.forgetLesson = (await api("/lessons/delete", key)).lesson.deleted;
  await api("/lessons/delete", key, 404);

  const { session } = await api("/session/start", { ...scope, sessionId: "session-ref", cwd: "/tmp/reference" });
  const entry = s => [s.id, s.status, s.project, s.agentId, s.cwd, s.observationCount];
  events.start = entry(session);
  events.sessions = (await api("/sessions?project=north&agentId=ada")).sessions.map(entry);
  events.mcpSessions = (await tool("memory_sessions", scope)).sessions.map(entry);
  const status = await api("/mcp/resources/read", { uri: "agentmemory://status" });
  const counts = JSON.parse(status.contents[0].text);
  events.status = [counts.sessionCount, counts.memoryCount];
  events.end = (await api("/session/end", { sessionId: session.id })).ended;

  const { action } = await api("/actions", { project: scope.project, title: "Ship watch" }, 201);
  events.action = [action.title, action.status, action.priority];
  events.next = (await api("/next?project=north")).suggestion.actionId === action.id;
  events.frontier = (await tool("memory_frontier", { project: scope.project })).frontier.map(r => r.action.id === action.id);
  events.complete = (await api("/actions/update", { actionId: action.id, status: "done" })).action.status;
  events.idle = (await api("/next?project=north")).suggestion;

  const content = "Keystone test " + 'β𝄞"\\'.repeat(400);
  const { memory: long } = await api("/remember", { ...scope, content }, 201);
  const limited = { ...scope, query: "keystone", targetLayer: "memory" };
  const tinyFull = await api("/search", { ...limited, token_budget: 1 });
  events.emptyFull = [tinyFull.excluded_by_budget, tinyFull.excluded_results[0].title, tinyFull.minimum_budget > 1];
  const preview = await api("/search", { ...limited, token_budget: 240 });
  const [hit] = preview.results;
  assert.equal(hit.observation.id, long.id);
  assert(content.startsWith(hit.observation.narrative) && hit.observation.narrative.length > 0);
  assert.equal(preview.tokens_used, Math.ceil(JSON.stringify(hit).length / 3));
  assert(preview.tokens_used <= 240);
  events.clipped = [preview.truncated, hit.content_truncated, hit.observation.facts];

  const narrative = { ...limited, format: "narrative" };
  const empty = await api("/search", { ...narrative, token_budget: 1 });
  events.emptyNarrative = [empty.results, empty.text, empty.truncated];
  const clipped = await tool("memory_recall", { ...narrative, token_budget: 240 });
  const [excerpt] = clipped.results;
  assert.equal(excerpt.obsId, long.id);
  assert.equal(clipped.text, "1. " + excerpt.title + "\n" + excerpt.narrative);
  assert(content.includes(excerpt.narrative) && excerpt.narrative.length > 0);
  assert.equal(clipped.tokens_used, Math.ceil(JSON.stringify(excerpt).length / 3));
  assert(clipped.tokens_used <= 240);
  events.narrative = [clipped.truncated, excerpt.content_truncated, excerpt.title];

  const quote = "  Étoile quartz. Next flight leaves at 8.  ";
  const evidenceRow = await api("/remember", { ...scope, content: quote }, 201);
  const evidence = { ...scope, query: "étoile", format: "evidence" };
  const packet = await api("/search", evidence);
  assert.deepEqual(packet, { evidence: [[evidenceRow.memory.id, 2, quote.trim()]] });
  assert(Buffer.byteLength(JSON.stringify(packet)) <= 200);
  assert.deepEqual(await tool("memory_recall", evidence), packet);
  const exact = Buffer.byteLength(JSON.stringify(packet));
  assert.deepEqual(await api("/search", { ...evidence, token_budget: exact }), packet);
  const smaller = await api("/search", { ...evidence, token_budget: exact - 1 });
  assert(Buffer.byteLength(JSON.stringify(smaller)) < exact);
  for (const value of [47, Number.MAX_SAFE_INTEGER + 1]) {
    await api("/search", { ...evidence, token_budget: value }, 400);
  }
  events.evidenceMin = await api("/search", { ...evidence, token_budget: 48, limit: 101 });
  events.evidenceScope = await tool("memory_recall", { ...evidence, project: "south" });
  const line = "Quicksilver has a timer.";
  const source = "𝄞".repeat(250) + ".\n  " + line;
  const note = await api("/remember", { ...scope, content: source }, 201);
  const bounded = await api("/search", { ...evidence, query: "quicksilver" });
  assert.deepEqual(bounded, { evidence: [[note.memory.id, source.indexOf(line), line]] });

  const tail = "Cinnabar is stable.";
  const paragraph = "Leading material ".repeat(130) + "ends. " + tail;
  const last = await api("/remember", { ...scope, content: paragraph }, 201);
  const packetAtEnd = await tool("memory_recall", { ...evidence, query: "cinnabar" });
  assert.deepEqual(packetAtEnd, { evidence: [[last.memory.id, paragraph.indexOf(tail), tail]] });
  const window = await api("/search", { ...narrative, query: "cinnabar", token_budget: 240 });
  assert(window.text.includes(tail));
  assert(window.tokens_used <= 240);

  for (let i = 0; i < 11; i++) {
    await api("/remember", { ...scope, content: "Orchard row " + i }, 201);
  }
  const page = { ...scope, query: "orchard", format: "compact" };
  events.restLimit = (await api("/search", page)).results.length;
  events.mcpLimit = (await tool("memory_recall", page)).results.length;
  events.override = (await tool("memory_recall", { ...page, limit: 11 })).results.length;
  events.workspaceRanking = await checkReferenceRanking(server);
  return events;
}

const binaries = process.argv.slice(2);
assert(binaries.length, "Pass at least one native server binary");
const expected = await withServer("node-reference", scenario);
assert.deepEqual(expected.search, ["original"]);
assert.deepEqual(expected.survivor, ["agent"]);
assert.deepEqual(expected.after, []);
assert.deepEqual(expected.history, ["first", "second"]);
assert.deepEqual(expected.latest, ["second"]);
assert.deepEqual(expected.retired, []);
assert.equal(expected.forgotOld, 1);
assert.deepEqual(expected.clipped, [true, true, []]);
assert.deepEqual([expected.restLimit, expected.mcpLimit, expected.override], [11, 10, 11]);
for (const binary of binaries) {
  const actual = await withServer(binary, scenario);
  assert.deepEqual(actual, expected, binary + " differs from the Node worker");
  await withServer(binary, checkViewerShell, { viewer: true });
  console.log(binary, "matched", Object.keys(expected).length, "Node scenarios");
}
