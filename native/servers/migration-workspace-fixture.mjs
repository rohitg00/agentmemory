import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { client } from "./http.mjs";

const project = 'shore/"海岸"';
const target = { team: "coast", project };
const message = content => [{ role: "user", content, timestamp: 1234 }];
const note = { ...target, eventId: "review", session: "s-1", messages: message("Review the coastline report\r\nAt the cafe\u0301") };
// Native redaction conservatively masks "key" followed by a colon, even in "keyboard".
const keyboard = "The keyboard: blue";
const mine = { project, eventId: "private", messages: message(keyboard) };

function access(server) {
  const owner = randomUUID(), reader = randomUUID();
  function principal(id, token, permissions) {
    return { id, tokenSha256: createHash("sha256").update(token).digest("hex"),
      grants: [{ team: target.team, permissions }] };
  }
  const members = [
    principal("owner", owner, ["read", "write", "forget", "export", "run", "schedule", "steer", "cancel"]),
    principal("reader", reader, ["read"]),
  ];
  const policy = principals => writeFileSync(join(server.root, "workspaces.json"), JSON.stringify({ principals }), { mode: 0o600 });
  policy(members);
  const { request } = client(server);
  async function rest(op, args, status = 200, token = owner) {
    const res = await request("POST", "/workspace", { op, ...args }, token);
    assert.equal(res.status, status, "workspace " + op);
    return JSON.parse(res.text);
  }
  async function call(op, args) {
    const res = await request("POST", "/workspace/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "workspace_" + op, arguments: args } }, owner);
    assert.equal(res.status, 200);
    const reply = JSON.parse(res.text);
    assert(reply.result && !reply.result.isError, "workspace_" + op);
    return JSON.parse(reply.result.content[0].text);
  }
  return { rest, call, reader, revoke: () => policy([members[0]]) };
}

export async function createWorkspaceFixture(server, beforeForget) {
  const { rest } = access(server);
  const { id } = await rest("save", note, 201);
  const { id: privateId } = await rest("save", mine, 201);
  const { id: old } = await rest("save", { ...note, eventId: "old", messages: message("outdated") }, 201);
  const correction = { ...note, supersedes: old, eventId: "correct", messages: message("deleted payload") };
  const { id: deleted } = await rest("save", correction, 201);
  beforeForget?.(deleted);
  await rest("forget", { ...target, id: deleted });
  const plan = { ...target, eventId: "job", content: keyboard, requirements: ["tests"],
    runAt: 1, expiresAt: Date.now() + 3_600_000 };
  const job = await rest("schedule", plan, 201);
  const { job: lease } = await rest("claim", { ...target, leaseSeconds: 3600 });
  assert.equal(job.id, lease.id);
  const handle = { ...target, id: job.id, receipt: lease.receipt };
  await rest("checkpoint", { ...handle, revision: 1, step: 0, progress: "checked", next: "review",
    checks: [{ name: "tests", passed: true, evidence: "green" }] });
  const { id: cancelled } = await rest("schedule", { ...plan, eventId: "cancel", content: "cancelled payload" }, 201);
  await rest("cancel", { ...target, id: cancelled });
  return { id, privateId, correction, deleted, plan, handle, cancelled };
}

// Supply fresh credentials for the same identities. Policy is never migrated.
export async function verifyWorkspaceFixture(server, fixture) {
  const { id, privateId, correction, deleted, plan, handle, cancelled } = fixture;
  const denied = await client(server).request("POST", "/workspace", { ...target, op: "get", id }, randomUUID());
  assert([401, 503].includes(denied.status), "No access without a policy");
  const { rest, call, reader, revoke } = access(server);
  const shared = { ...target, id };
  await rest("get", shared, 401, server.secret);
  await rest("get", { ...shared, team: "inland" }, 403);
  await rest("get", { ...shared, project: "inland" }, 404);
  await rest("get", { project, id }, 404);
  await rest("get", { project, id: privateId }, 404, reader);
  assert.deepEqual((await call("get", { project, id: privateId })).record.messages, mine.messages);
  assert.deepEqual((await rest("get", shared, 200, reader)).record.messages, note.messages);
  await rest("forget", shared, 403, reader);
  assert.equal((await call("save", mine)).replay, true);
  await rest("save", { ...mine, messages: message("The keyboard: red") }, 409);
  assert.equal((await rest("save", note)).replay, true);
  await rest("save", { ...note, summary: "different" }, 409);
  await rest("get", { ...target, id: deleted }, 404);
  await rest("save", correction, 410);
  assert.equal((await call("search", { ...target, query: "coastline" })).results[0].sourceId, id);
  assert.deepEqual((await call("search", { ...target, query: "outdated" })).results, []);
  assert.equal((await rest("schedule", plan)).replay, true);
  await rest("schedule", { ...plan, content: "The keyboard: red" }, 409);
  assert.equal((await rest("status", { ...target, id: cancelled })).state, "cancelled");
  await rest("check", { ...handle, receipt: randomUUID() }, 409);
  await rest("check", handle, 403, reader);
  assert.equal((await call("check", handle)).job.checkpoint.step, 1);
  await rest("renew", { ...handle, revision: 1 });
  const ack = { ...handle, revision: 1, step: 1 };
  assert.equal((await call("ack", ack)).state, "completed");
  assert.equal((await rest("ack", ack)).replay, true);
  assert.equal((await rest("schedule", plan)).replay, true);
  const sensitive = "Bearer " + randomUUID();
  const fresh = { project, eventId: "fresh", messages: message(sensitive) };
  const saved = await rest("save", fresh, 201);
  assert.equal((await rest("get", { project, id: saved.id })).record.messages[0].content, "[REDACTED_SECRET]");
  assert.equal((await rest("save", fresh)).replay, true);
  await rest("schedule", { ...plan, eventId: "fresh", content: sensitive }, 201);
  assert.equal((await rest("claim", target)).job.content, "[REDACTED_SECRET]");
  revoke();
  await rest("get", shared, 401, reader);
}
