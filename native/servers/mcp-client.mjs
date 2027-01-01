import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client, ProtocolErrorCode, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { withServer } from "./compose.mjs";
import { client as http } from "./http.mjs";

const binaries = process.argv.slice(2);
assert(binaries.length, "Usage: node native/servers/mcp-client.mjs <binary> [<binary>...]");

const { getAllTools } = await import("../../src/mcp/tools-registry.ts");

function checkPersonalSchemas(tools) {
  for (const { name, inputSchema } of getAllTools()) {
    const native = tools.find(t => t.name === name)?.inputSchema;
    assert(native, "Missing " + name);
    const missing = Object.keys(inputSchema.properties).filter(k => !Object.hasOwn(native.properties, k));
    assert.deepEqual(missing, [], name + " options");
    const required = inputSchema.required ?? [];
    assert.deepEqual((native.required ?? []).toSorted(), required.toSorted(), name + " required");
  }
}

async function exercise(server) {
  const { api } = http(server);
  const files = join(realpathSync(server.root), "files");
  const vault = join(files, "vault");
  await api("/obsidian/export", {}, 400);
  mkdirSync(files, { mode: 0o700 });
  await server.restart();
  const info = { name: "agentmemory-interop", version: "1.0.0" };
  const transport = token => new StreamableHTTPClientTransport(new URL(server.base + "/mcp"), {
    requestInit: { headers: { authorization: "Bearer " + token }, redirect: "error" },
  });
  const unauthorized = new Client(info);
  try {
    await assert.rejects(unauthorized.connect(transport("wrong")), { status: 401 });
  } finally {
    await unauthorized.close();
  }

  const mcp = new Client(info);
  const connection = transport(server.secret);
  let closed = false;
  mcp.onclose = () => { closed = true; };
  try {
    await mcp.connect(connection);
    assert(connection.protocolVersion);
    assert.equal(mcp.getServerVersion().name, "agentmemory");
    const capabilities = mcp.getServerCapabilities();
    assert(capabilities.tools && capabilities.prompts && capabilities.resources);
    await mcp.ping();

    const { tools } = await mcp.listTools();
    assert.deepEqual(tools, (await api("/mcp/tools")).tools);
    checkPersonalSchemas(tools);
    const validator = new AjvJsonSchemaValidator();
    const schemas = new Map(tools.map(t => [t.name, validator.getValidator(t.inputSchema)]));
    assert.equal(schemas.size, tools.length);
    for (const name of ["memory_save", "memory_recall"]) {
      assert.equal(schemas.get(name)({}).valid, false, name + " accepts missing input");
    }
    async function call(name, args) {
      const { properties } = tools.find(t => t.name === name).inputSchema;
      for (const key of Object.keys(args)) assert(Object.hasOwn(properties, key), name + " missing " + key);
      const validation = schemas.get(name)(args);
      assert(validation.valid, validation.errorMessage);
      const result = await mcp.callTool({ name, arguments: args });
      assert(!result.isError, name + " failed");
      assert.equal(result.content[0].type, "text");
      return JSON.parse(result.content[0].text);
    }
    symlinkSync(server.root, vault);
    await api("/obsidian/export", {}, 400);
    assert(!existsSync(join(server.root, "MOC.md")));
    unlinkSync(vault);
    for (const vaultDir of [null, "", files]) await api("/obsidian/export", { vaultDir }, 400);
    assert(!existsSync(vault));
    const exported = await call("memory_obsidian_export", { types: "memories" });
    assert.equal(exported.vaultDir, vault);
    assert.match(readFileSync(join(vault, "MOC.md"), "utf8"), /agentmemory vault/);
    assert.deepEqual(await api("/obsidian/export", { types: "memories" }), exported);

    const { resources } = await mcp.listResources();
    const { resourceTemplates } = await mcp.listResourceTemplates();
    assert(resources.every(r => !r.uri.includes("{")));
    assert(resourceTemplates.every(t => t.uriTemplate.includes("{")));
    async function read(uri, template) {
      if (template) assert(resourceTemplates.some(t => t.uriTemplate === template));
      else assert(resources.some(r => r.uri === uri));
      const [content] = (await mcp.readResource({ uri })).contents;
      assert.equal(content.uri, uri);
      assert.equal(content.mimeType, "application/json");
      return JSON.parse(content.text);
    }
    const count = async () => (await read("agentmemory://status")).memoryCount;
    assert.equal(await count(), 0);
    const recent = "agentmemory://project/{name}/recent";
    assert.deepEqual(await read(recent.replace("{name}", "interop"), recent), []);
    for (const params of [{ name: "unknown_tool", arguments: {} }, { name: "memory_save", arguments: [] }]) {
      await assert.rejects(mcp.callTool(params), { code: ProtocolErrorCode.InvalidParams });
    }
    const invalid = await mcp.callTool({ name: "memory_save", arguments: {} });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /content/i);
    assert.equal(await count(), 0);
    const scope = { project: "interop", agentId: "ada" };
    const { memory } = await call("memory_save", {
      ...scope, content: "Quartz labels are blue.", type: "architecture", concepts: "labels, colors",
      files: ["src/labels.ts"], ttlDays: 1, sourceObservationIds: [],
    });
    assert.match(memory.id, /^mem_/);
    assert.equal(memory.type, "architecture");
    assert.deepEqual(memory.concepts, ["labels", "colors"]);
    assert.deepEqual(memory.files, ["src/labels.ts"]);
    assert(Number.isFinite(Date.parse(memory.forgetAfter)));
    assert.equal(await count(), 1);
    assert.deepEqual((await read("agentmemory://memories/latest")).map(r => r.id), [memory.id]);
    const recall = async (project = scope.project) => (await call("memory_recall", {
      ...scope, project, query: "quartz", targetLayer: "memory",
    })).results.map(r => r.obsId);
    assert.deepEqual(await recall("elsewhere"), []);
    assert.deepEqual(await recall(), [memory.id]);
    const { prompts } = await mcp.listPrompts();
    assert(prompts.some(p => p.name === "recall_context"));
    const prompt = await mcp.getPrompt({ name: "recall_context", arguments: { task_description: "quartz" } });
    assert(prompt.messages.some(m => m.content.type === "text" && m.content.text.includes(memory.id)));

    for (const [index, flag] of ["false", false].entries()) {
      const label = "wire_" + index;
      const { slot } = await call("memory_slot_create", { label, pinned: flag });
      assert.equal(slot.pinned, false);
      assert.equal((await api("/slot?label=" + label)).slot.pinned, false);
      await call("memory_profile", { project: scope.project, refresh: flag });
      await call("memory_signal_read", { agentId: scope.agentId, unreadOnly: flag });
    }
    await call("memory_heal", { categories: "leases", dryRun: "true" });
    assert(!schemas.get("memory_slot_create")({ label: "wire", pinned: "yes" }).valid);
    assert(!schemas.get("memory_claude_bridge_sync")({}).valid);
    assert(!schemas.get("memory_recall")({ query: "quartz", format: "unknown" }).valid);
    assert(!schemas.get("memory_graph_query")({ sourceKind: "other" }).valid);
    for (const args of [{ review: "true" }, { review: null }, scope, { ...scope, review: false }]) {
      const rejected = await mcp.callTool({ name: "memory_patterns", arguments: args });
      assert.equal(rejected.isError, true);
    }

    const project = scope.project;
    const query = { project, query: "quartz" };
    const prefix = "quartz ".padEnd(239, "x");
    const { lesson } = await api("/lessons", {
      project, content: prefix + "𝄞 tail", sourceIds: ["private-evidence"], tags: "wire",
    }, 201);
    await api("/lessons", { project: "other", content: "quartz belongs elsewhere" }, 201);
    const smart = options => call("memory_smart_search", { ...query, ...options });
    const { lessons } = await smart({ includeLessons: true });
    assert.deepEqual(lessons.map(l => l.lessonId), [lesson.id]);
    assert.equal(lessons[0].content, prefix + "…");
    assert.deepEqual(lessons[0].tags, ["wire"]);
    assert(!("sourceIds" in lessons[0]));
    assert.deepEqual((await smart({})).lessons.map(l => l.lessonId), [lesson.id]);
    assert.deepEqual((await api("/smart-search", query)).lessons.map(l => l.lessonId), [lesson.id]);
    for (const options of [{ includeLessons: false }, { agentId: "ada" }, { sessionId: "empty" },
      { targetLayer: "memory" }, { expandIds: [memory.id] }]) {
      assert(!("lessons" in (await smart({ includeLessons: true, ...options }))));
      assert(!("lessons" in (await api("/smart-search", { ...query, includeLessons: true, ...options }))));
    }
    const bad = await mcp.callTool({ name: "memory_smart_search", arguments: { ...query, includeLessons: "true" } });
    assert.equal(bad.isError, true);

    const cwd = "/tmp/interop";
    for (let i = 0; i < 21; i++) {
      await api("/session/start", { ...scope, sessionId: "wire-" + i, cwd });
    }
    await api("/session/start", { project, sessionId: "another", agentId: "ben", cwd });
    const first = await call("memory_sessions", { ...scope, cursor: " " });
    assert.equal(first.sessions.length, 20);
    assert(first.nextCursor);
    const second = await call("memory_sessions", { ...scope, cursor: first.nextCursor });
    const rest = await api("/sessions?project=interop&agentId=ada&limit=21");
    assert.deepEqual([...first.sessions, ...second.sessions], rest.sessions);
    assert.equal(second.nextCursor, null);
    assert.equal((await call("memory_sessions", { project, agentId: "*", limit: 50 })).sessions.length, 22);
    assert.equal((await call("memory_sessions", { project, agentId: "ben" })).sessions.length, 1);

    const observe = async (sessionId, agentId, cwd) => {
      const response = await api("/observe", {
        sessionId, project, agentId, cwd, hookType: "post_tool_use",
        eventId: "wire-event-" + sessionId, timestamp: new Date().toISOString(),
        data: { tool_name: "Read", tool_input: { file_path: "src/reader.ts" } },
      }, 201);
      return response.observationId;
    };
    const nested = cwd + "/src";
    await api("/session/start", { ...scope, sessionId: "nested", cwd: nested });
    const rootId = await observe("wire-0", scope.agentId, cwd);
    const nestedId = await observe("nested", scope.agentId, nested);
    await observe("another", "ben", cwd);
    const filter = { ...scope, query: "Read", targetLayer: "observation" };
    for (const [path, ids] of [[cwd, [rootId]], [nested, [nestedId]], ["/tmp", []]]) {
      const args = { ...filter, cwd: path };
      const found = await call("memory_recall", args);
      assert.deepEqual(found.results.map(hit => hit.obsId), ids);
      assert.deepEqual(found, await api("/search", args));
      const first = await call("memory_recall", { ...args, limit: 1 });
      assert.deepEqual(first.results.map(hit => hit.obsId), ids);
    }
    const standalone = await call("memory_recall", { ...query, cwd: nested, targetLayer: "memory" });
    assert.deepEqual(standalone.results.map(hit => hit.obsId), [memory.id]);
    await api("/smart-search", { ...filter, cwd }, 400);
    for (const cwd of [" ", null, 42]) await api("/search", { ...filter, cwd }, 400);

    // Deletion is a REST operation in the personal API.
    assert.equal((await api("/forget", { ...scope, memoryId: memory.id })).deleted, 1);
    assert.equal(await count(), 0);
    assert.deepEqual(await recall(), []);
    return {
      protocol: connection.protocolVersion, tools: tools.length, resources: resources.length,
      templates: resourceTemplates.length, prompts: prompts.length,
    };
  } finally {
    await mcp.close();
    assert(closed, "MCP client did not close");
  }
}

for (const binary of binaries) {
  const result = await withServer(resolve(binary), exercise, { slots: true, files: true });
  console.log(JSON.stringify({ binary, ...result }));
}
