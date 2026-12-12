import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { startSandbox } from "./sandbox.js";
import { identity, provision, workspace } from "./workspace-client.js";

const server = await startSandbox();
try {
  const supervisor = identity("team-lead");
  const local = identity("local");
  const cloud = identity("cloud");
  const team = "release";
  const call = (who: typeof supervisor, input: object) => workspace(server, who, { team, project: "calendar", ...input });
  const permissions = (who: typeof supervisor, ...rights: string[]) =>
    ({ ...who, grants: [{ team, permissions: rights }] });
  const owner = permissions(supervisor, "read", "schedule", "steer", "cancel");
  const workers = [permissions(local, "run"), permissions(cloud, "run")];
  await provision(server, [owner, ...workers]);
  const start = Date.now();
  const schedule = { op: "schedule", eventId: "calendar-fix", content: "Verify leap years",
    requirements: ["year-1900"], runAt: start, expiresAt: start + 180_000 };
  const claim = { op: "claim", leaseSeconds: 60 };
  assert.equal((await call(cloud, schedule)).status, 403);
  assert.equal((await call(supervisor, claim)).status, 403);
  const replies = await Promise.all([call(supervisor, schedule), call(supervisor, schedule)]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 201]);
  const id = replies[0].body.id;
  const race = await Promise.all([call(local, claim), call(cloud, claim)]);
  assert.equal(race.filter(r => r.body.job).length, 1);
  const winner = race[0].body.job ? local : cloud;
  const other = winner === local ? cloud : local;
  const receipt = race.find(r => r.body.job)!.body.job.receipt;
  const check = { op: "check", id, receipt };
  assert.equal((await call(other, check)).status, 409);
  assert.equal((await call(winner, { op: "cancel", id })).status, 403);
  assert.equal((await call(winner, { ...check, op: "renew", revision: 1, leaseSeconds: 3600 })).body.leaseUntil, schedule.expiresAt);
  const oldCheck = 1900 % 4 === 0;
  const checkpoint = { op: "checkpoint", revision: 1, id, receipt, step: 0, progress: "Tested divisibility by four",
    next: "Handle centuries", checks: [{ name: "year-1900", passed: !oldCheck, evidence: "1900 was marked leap" }] };
  assert.equal((await call(winner, checkpoint)).body.step, 1);
  const ack = { op: "ack", id, receipt, revision: 1, step: 1 };
  assert.equal((await call(winner, ack)).status, 409);
  const steer = { op: "steer", id, revision: 1, content: "Also verify 2000 and 2024",
    requirements: ["year-1900", "year-2000", "year-2024"] };
  assert.equal((await call(supervisor, steer)).body.expiresAt, schedule.expiresAt);
  assert.equal((await call(winner, ack)).status, 409);
  await provision(server, [owner, permissions(winner), permissions(other, "run")]);
  assert.equal((await call(winner, check)).status, 403);
  await provision(server, [owner, ...workers]);
  console.log("pass simultaneous enqueue, competing claims, worker ownership, steering and revocation");

  await server.restart();
  const resumed = (await call(winner, check)).body.job;
  assert.equal(resumed.checkpoint.next, checkpoint.next);
  assert.equal(resumed.checkpoint.checks[0].passed, false);
  assert.equal(resumed.content, steer.content);
  assert.equal(resumed.revision, 2);
  assert.equal((await call(other, claim)).body.job, null);
  const dates = [1900, 2000, 2024];
  const checks = dates.map(year => {
    const actual = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const expected = new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1;
    return { name: "year-" + year, passed: actual === expected, evidence: String(year) + " leap=" + actual };
  });
  assert.ok(checks.every(c => c.passed));
  const revised = { ...checkpoint, step: 1, revision: 2, progress: "Compared with UTC dates", next: "Finish", checks };
  assert.equal((await call(winner, revised)).body.step, 2);
  const done = { ...ack, step: 2, revision: 2 };
  assert.equal((await call(winner, done)).body.state, "completed");
  assert.equal((await call(winner, done)).body.replay, true);
  assert.equal((await call(supervisor, schedule)).body.state, "completed");
  console.log("pass restored failed check, revised requirements, actual calendar checks and replay-safe completion");

  const recovery = await call(supervisor, { ...schedule, eventId: "recover" });
  const lost = (await call(local, { ...claim, leaseSeconds: 2 })).body.job;
  assert.equal(lost.id, recovery.body.id);
  await call(local, { ...checkpoint, id: lost.id, receipt: lost.receipt });
  await sleep(Math.max(0, lost.leaseUntil - Date.now() + 50));
  const replacement = (await call(cloud, claim)).body.job;
  assert.equal(replacement.attempt, 2);
  assert.equal(replacement.checkpoint.worker, local.id);
  assert.equal((await call(local, { ...check, id: lost.id, receipt: lost.receipt })).status, 409);
  assert.equal((await call(supervisor, { op: "cancel", id: lost.id })).body.state, "cancelled");
  assert.equal((await call(cloud, { ...check, id: lost.id, receipt: replacement.receipt })).status, 409);
  const expiresAt = Date.now() + 1500;
  const future = await call(supervisor, { ...schedule, eventId: "window", runAt: expiresAt - 200, expiresAt });
  assert.equal(future.body.state, "scheduled");
  assert.equal((await call(local, claim)).body.job, null);
  await sleep(Math.max(0, expiresAt - Date.now() + 50));
  assert.equal((await call(local, claim)).body.job, null);
  assert.equal((await call(supervisor, { op: "status", id: future.body.id })).body.state, "expired");
  console.log("pass cloud takeover, stale receipt, cancellation, not-before and expiry");
} finally {
  await server.close();
}
