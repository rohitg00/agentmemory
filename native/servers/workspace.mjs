import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync, unlinkSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { client } from "./http.mjs";
import { checkWorkspaceRanking, checkWorkspaceSearch } from "./workspace-search.mjs";

const team = "alpha";
const project = "workspace-project";
const target = { project, team };
const timestampLimit = 9_223_372_036_854;
const timestamps = [-timestampLimit, 0, timestampLimit];
const note = {
  ...target, eventId: "translation", session: "w-session",
  messages: [{ role: "user", content: "Coastline maintenance 海岸", timestamp: 12345 },
    { role: "assistant", content: "<private>not for persistence</private>" }],
};

function policy(server, principals) {
  writeFileSync(join(server.root, "workspaces.json"), JSON.stringify({ principals }), { mode: 0o600 });
}

function actor(id, token, permissions) {
  return { id, tokenSha256: createHash("sha256").update(token).digest("hex"), grants: [{ team, permissions }] };
}

function workspace(server, checked, token) {
  const { request } = client(server);
  async function post(path, body, status = 200, credential = token) {
    const res = await request("POST", path, body, credential);
    assert.equal(res.status, status, path + " " + (body.op ?? body.method));
    if (res.status < 300) checked.routes.add("POST /agentmemory" + path);
    return JSON.parse(res.text);
  }
  async function rpc(method, params = {}) {
    const reply = await post("/workspace/mcp", { jsonrpc: "2.0", id: 1, method, params });
    assert.equal(reply.id, 1);
    return reply;
  }
  async function call(op, args) {
    const name = "workspace_" + op;
    const reply = await rpc("tools/call", { name, arguments: args });
    assert(reply.result && !reply.result.isError, name + " failed");
    const body = JSON.parse(reply.result.content[0].text);
    checked.workspaceTools.add(name);
    return body;
  }
  const rest = (op, args, status, credential) => post("/workspace", { ...args, op }, status, credential);
  return { request, rpc, call, rest };
}

export async function checkReferenceRanking(server) {
  const token = randomUUID();
  policy(server, [actor("owner", token, ["read", "write"])]);
  const checked = { routes: new Set(), workspaceTools: new Set() };
  return checkWorkspaceRanking(workspace(server, checked, token));
}

// Hold the initial policy read open while replacing the file for the second
// check. This exercises in-flight revocation without racing a fast request.
async function revokeDuringRead(server, admin, next, read) {
  const path = join(server.root, "workspaces.json");
  unlinkSync(path);
  execFileSync("mkfifo", ["-m", "600", path]);
  const result = read();
  let fd;
  try {
    for (let attempt = 0; attempt < 150; attempt++) {
      try {
        fd = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
        break;
      } catch (error) {
        if (error.code !== "ENXIO") throw error;
        await delay(10);
      }
    }
    unlinkSync(path);
    policy(server, next);
    assert(fd !== undefined, "Worker did not read the initial policy");
    writeFileSync(fd, JSON.stringify({ principals: [admin] }));
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return result;
}

export async function prepareWorkspace(server, checked) {
  const owner = randomUUID(), other = randomUUID();
  const admin = actor("owner", owner, ["read", "write", "forget", "export", "run", "schedule", "steer", "cancel"]);
  const peer = actor("reader", other, ["read"]);
  const { request, rpc, call, rest } = workspace(server, checked, owner);
  policy(server, [admin, { ...peer, expiresAt: 1 }]);
  await rest("save", note, 401, other);
  policy(server, [admin, peer, { ...admin, id: "impersonator" }]);
  await rest("save", note, 401);
  policy(server, [admin, peer]);
  await rest("save", note, 401, server.secret);
  assert.equal((await request("POST", "/workspace/mcp", {}, server.secret)).status, 401);
  assert.equal((await request("GET", "/status", undefined, owner)).status, 401);
  for (const method of ["GET", "DELETE"]) {
    const reply = await request(method, "/workspace/mcp", undefined, owner);
    assert.equal(reply.status, 405);
    assert.equal(reply.headers.get("allow"), "POST");
    assert.deepEqual(JSON.parse(reply.text), {
      jsonrpc: "2.0", error: { code: -32600, message: "Method not allowed: the MCP endpoint accepts POST only" },
    });
    checked.routes.add(method + " /agentmemory/workspace/mcp");
  }
  const { workspaceTools } = await import("../../src/mcp/workspace-tools.ts");
  const advertised = (await rpc("tools/list")).result.tools;
  const expected = workspaceTools();
  const save = expected.find(tool => tool.name === "workspace_save");
  Object.assign(save.inputSchema.properties.messages.items.properties.timestamp,
    { minimum: -timestampLimit, maximum: timestampLimit });
  assert.deepEqual(advertised, expected);
  assert.equal((await rpc("tools/call", { name: "memory_save", arguments: note })).error.code, -32602);
  assert.equal((await rpc("tools/call", { name: "workspace_get", arguments: { op: "forget" } })).error.code, -32602);
  await rest("save", note, 403, other);
  await rest("save", { ...note, extra: "bad" }, 400);
  await rest("save", { ...note, messages: [] }, 400);
  for (const timestamp of [-timestampLimit - 1, timestampLimit + 1]) {
    await rest("save", { ...note, messages: [{ ...note.messages[0], timestamp }] }, 400);
  }
  const { id } = await call("save", note);
  assert.equal((await rest("save", note)).replay, true);
  await rest("save", { ...note, session: "different" }, 409);
  await rest("get", { project, id }, 404);
  await rest("get", { ...target, project: "another", id }, 404);
  assert.equal((await rest("get", { ...target, id }, 200, other)).record.author, "owner");
  const sensitive = ["\t", "\n", "\r"].map((separator, index) => ({
    role: "user", content: "BeArEr" + separator + randomUUID(), timestamp: timestamps[index],
  }));
  const { id: mine } = await rest("save", { project, messages: sensitive }, 201);
  await rest("get", { project, id: mine }, 404, other);
  const plan = { ...target, eventId: "job1", runAt: 1, expiresAt: Date.now() + 600_000,
    requirements: ["tests"], content: "Check the release" };
  const job = await call("schedule", plan);
  const claims = await Promise.all([call("claim", target), call("claim", target)]);
  assert.equal(claims.filter(item => item.job).length, 1);
  const lease = claims.find(item => item.job).job;
  assert.equal(lease.id, job.id);
  const handle = { ...target, id: lease.id, receipt: lease.receipt };
  await rest("check", { ...handle, receipt: randomUUID() }, 409);
  await rest("ack", { ...handle, revision: 1, step: 0 }, 409);
  assert.equal((await call("check", handle)).job.revision, 1);
  assert((await call("renew", { ...handle, revision: 1, leaseSeconds: 300 })).leaseUntil >= lease.leaseUntil);
  const checkpoint = { ...handle, revision: 1, step: 0, progress: "checked", next: "review",
    checks: [{ name: "tests", passed: true, evidence: "green" }] };
  assert.equal((await call("checkpoint", checkpoint)).step, 1);
  await rest("checkpoint", checkpoint, 409);
  return { id, mine, plan, handle, checkpoint, owner, admin, peer };
}

export async function checkWorkspace(server, checked, state) {
  const { id, mine, plan, handle, checkpoint, owner, admin, peer } = state;
  const { call, rest, rpc } = workspace(server, checked, owner);
  assert.equal((await rest("save", note)).replay, true);
  assert.equal((await rest("schedule", plan)).replay, true);
  const { record } = await call("get", { project, id: mine });
  assert.equal(record.author, "owner");
  assert.deepEqual(record.messages.map(m => m.timestamp), timestamps);
  const bounds = await call("get", { project, id: mine, window: { message: 1 } });
  assert.deepEqual(bounds.window.passages.map(p => Date.parse(p.date)), timestamps);
  assert(record.messages.length === 3 && record.messages.every(m => m.content === "[REDACTED_SECRET]"));
  await rest("search", { ...target, query: "coastline", ranking: "hybrid" }, 503);
  const hits = await call("search", { ...target, query: "coastline", from: 12345, until: 12346, ranking: "lexical" });
  assert.equal(hits.results.length, 1);
  assert.equal(hits.results[0].sourceId, id);
  assert.equal(hits.indexedSessions, 1);
  const { window } = await call("get", { ...target, id, window: { message: 0 } });
  assert.equal(window.anchor, hits.results[0].id);
  assert.equal(window.passages.length, 2);
  assert(!JSON.stringify(window).includes("not for persistence"));
  const replacement = await call("save", { ...note, eventId: "correction", supersedes: id });
  const exported = await call("export", target);
  assert.equal(exported.records.find(r => r.id === id).supersededBy, replacement.id);
  await call("forget", { ...target, id: replacement.id });
  await rest("save", { ...note, eventId: "correction", supersedes: id }, 410);
  assert.deepEqual((await call("search", { ...target, query: "coastline" })).results, []);
  const job = { ...target, id: handle.id };
  assert.equal((await call("check", handle)).job.checkpoint.step, 1);
  assert.equal((await call("steer", { ...job, revision: 1, content: "Repeat verification" })).revision, 2);
  const ack = { ...handle, revision: 2, step: 1 };
  await rest("ack", ack, 409);
  assert.equal((await call("checkpoint", { ...checkpoint, revision: 2, step: 1 })).step, 2);
  assert.equal((await call("ack", { ...ack, step: 2 })).state, "completed");
  assert.equal((await call("ack", { ...ack, step: 2 })).replay, true);
  const status = await call("status", job);
  assert.equal(status.state, "completed");
  assert(!("content" in status || "lease" in status || "receipt" in status));
  const second = await call("schedule", { ...plan, eventId: "other" });
  assert.equal((await call("cancel", { ...target, id: second.id })).state, "cancelled");
  if (process.platform !== "win32") {
    await revokeDuringRead(server, admin, [{ ...admin, grants: [] }], () => rest("get", { ...target, id }, 403));
    const denied = await revokeDuringRead(server, admin, [{ ...admin, id: "other" }], () =>
      rpc("tools/call", { name: "workspace_get", arguments: { project, id: mine } }));
    assert(denied.result.isError && JSON.parse(denied.result.content[0].text).error === "Unauthorized");
  }
  policy(server, [peer, { ...admin, grants: [] }]);
  await rest("export", target, 403);
  policy(server, [peer]);
  await rest("export", { project }, 401);

  const { entries } = await client(server).api("/audit?limit=50");
  const workspaceEvents = entries.filter(entry => entry.functionId === "mem::workspace");
  assert(workspaceEvents.every(entry => entry.userId === "owner"));
  const expected = [
    ["remember", id], ["remember", mine], ["remember", replacement.id], ["forget", replacement.id],
    ["export", undefined, { count: 2 }],
    ...["schedule", "claim", "renew", "checkpoint", "steer", "checkpoint", "ack", "schedule", "cancel"]
      .map((transition, i) => [transition === "schedule" ? "action_create" : "action_update", i < 7 ? job.id : second.id, { transition }]),
  ];
  assert.deepEqual(workspaceEvents.map(e => JSON.stringify([e.operation, e.targetIds, e.details])).sort(),
    expected.map(([op, key, details = {}]) => JSON.stringify([op, key ? [key] : [], details])).sort());
  const auditText = JSON.stringify(workspaceEvents);
  for (const value of [owner, handle.receipt, project, plan.content, note.messages[0].content]) {
    assert(!auditText.includes(value));
  }
  policy(server, [admin]);
  const { stripPrivateData } = await import("../../src/functions/privacy.ts");
  const examples = [
    "task-42", "Use this key: Enter", "The keyboard: red", "authorship: Pat",
    "API_KEY=" + randomUUID(), "sk-" + randomUUID(), "auth\ufeff=" + randomUUID(),
    ...["\u00a0", "\u2003", "\ufeff"].map(separator => "Bearer" + separator + randomUUID()),
  ];
  const messages = examples.map(content => ({ role: "user", content }));
  const saved = await rest("save", { project, messages }, 201);
  const restored = await call("get", { project, id: saved.id });
  assert.deepEqual(restored.record.messages.map(m => m.content), examples.map(value => stripPrivateData(value)));
  await checkWorkspaceSearch(server, { rest, call });
}
