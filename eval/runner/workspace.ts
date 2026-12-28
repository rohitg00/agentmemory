import assert from "node:assert/strict";
import { startSandbox } from "./sandbox.js";
import { identity, provision, workspace } from "./workspace-client.js";

const server = await startSandbox();
try {
  const creator = identity("developer");
  const worker = identity("cloud");
  const bot = identity("bot");
  const writer = { ...creator, grants: [{ team: "atlas", permissions: ["read", "write", "forget", "export"] }] };
  const reader = { ...worker, grants: [{ team: "atlas", permissions: ["read"] }] };
  const grant = () => provision(server, [writer, reader, bot]);
  const call = (actor: typeof creator, args: object) => workspace(server, actor, { project: "release", ...args });
  const team = "atlas";
  const save = { op: "save", eventId: "first", messages: [{ role: "user", content: "Use Zephyr for billing." }] };
  const search = { op: "search", query: "billing" };
  assert.equal((await call(worker, search)).status, 503);
  await grant();
  assert.equal((await call(identity("unknown"), search)).status, 401);
  assert.equal((await call(bot, { ...search, author: creator.id })).status, 400);
  const privateRow = await call(creator, save);
  assert.equal(privateRow.status, 201);
  assert.deepEqual((await call(worker, search)).body.results, []);
  assert.equal((await call(worker, { op: "get", id: privateRow.body.id })).status, 404);
  assert.equal((await call(creator, { ...search, project: "other" })).body.results.length, 0);
  assert.deepEqual((await call(worker, { ...search, team })).body.results, []);
  assert.equal((await call(bot, { ...search, team })).status, 403);
  assert.deepEqual((await server.request("/search", { query: "billing", project: "release" })).results, []);
  console.log("pass private, team, project and legacy store isolation");

  const writes = await Promise.all(Array.from({ length: 8 }, () => call(creator, { ...save, team })));
  const id = writes[0].body.id;
  assert.notEqual(id, privateRow.body.id);
  assert.equal(writes.filter(r => r.status === 201).length, 1);
  assert.equal(writes.filter(r => r.status === 200 && r.body.replay).length, 7);
  assert.equal(new Set(writes.map(r => r.body.id)).size, 1);
  assert.equal((await call(creator, { ...save, team, session: "changed" })).status, 409);
  assert.equal((await call(creator, { ...save, team, eventId: "later",
    messages: [{ role: "assistant", content: "Zephyr expires on Friday.", timestamp: 1000 }] })).status, 201);
  const results = (await call(worker, { ...search, team })).body.results;
  assert.equal(results[0].sourceId, id);
  assert.equal(results[1].relation, "reference");
  assert.equal(results[1].via, results[0].id);
  assert.equal(results[1].date, new Date(1000).toISOString());
  assert.equal((await call(worker, { op: "get", id, team })).body.record.author, creator.id);
  for (const data of [save, { op: "forget", id }, { op: "export" }]) {
    assert.equal((await call(worker, { ...data, team })).status, 403);
  }
  assert.equal((await call(creator, { op: "export", team })).body.records.length, 2);
  console.log("pass repeat delivery, conflict, provenance, cross-session references and separate permissions");
  await provision(server, [writer, worker, bot]);
  assert.equal((await call(worker, { ...search, team })).status, 403);
  await provision(server, [writer, { ...reader, expiresAt: 1 }, bot]);
  assert.equal((await call(worker, { ...search, team })).status, 401);
  await server.restart();
  assert.equal((await call(worker, { ...search, team })).status, 401);
  await grant();
  assert.equal((await call(creator, { ...save, team })).body.replay, true);
  assert.deepEqual((await call(worker, { ...search, team })).body.results, results);
  assert.equal((await call(creator, { op: "forget", team, id })).status, 200);
  assert.equal((await call(creator, { ...save, team })).status, 410);
  assert.deepEqual((await call(worker, { ...search, team })).body.results, []);
  assert.equal((await call(creator, search)).body.results.length, 1);
  console.log("pass live revocation, expiry, restart, replay, invalidation and private retention");

  const original = await call(creator, { ...save, team, session: "build", eventId: "old-rule", summary: "Stone",
    messages: [{ role: "user", content: "Quartz", timestamp: 0 }] });
  const correction = { ...save, session: "build", team, eventId: "new-rule", supersedes: original.body.id,
    messages: [{ role: "user", content: "Topaz", timestamp: 1 }] };
  const next = await call(creator, correction);
  assert.equal(next.status, 201);
  await server.restart();
  const get = { op: "get", team, id: original.body.id };
  assert.equal((await call(worker, get)).body.supersededBy, next.body.id);
  assert.equal((await call(worker, { ...get, window: { message: 0 } })).status, 409);
  const during = { ...search, team, session: "build", from: 1, until: 2, query: "Topaz" };
  const [hit] = (await call(worker, during)).body.results;
  assert.equal(hit.sourceId, next.body.id);
  assert.equal((await call(creator, { ...get, op: "forget", id: hit.sourceId })).status, 200);
  await server.restart();
  assert.equal((await call(creator, correction)).status, 410);
  assert.deepEqual((await call(worker, { ...search, team, query: "Quartz" })).body.results, []);
  console.log("pass correction, restart and no revival on forgetting the replacement");
} finally {
  await server.close();
}
