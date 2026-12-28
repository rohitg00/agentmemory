import assert from "node:assert/strict";
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { startSandbox } from "./sandbox.js";
import { identity, provision, workspace } from "./workspace-client.js";

const server = await startSandbox();
const team = "trial";
const app = identity("release-app");
const worker = identity("tester");
const durations: number[] = [];

async function send(actor: typeof app, input: object, status = 200) {
  const response = await workspace(server, actor, { team, project: "perf", ...input });
  assert.equal(response.status, status);
  return response.body;
}

async function run(index: number, finish: boolean) {
  const runAt = Date.now();
  const start = performance.now();
  const { id } = await send(app, { op: "schedule", eventId: "run-" + index, content: "Test build " + index,
    runAt, expiresAt: runAt + 300_000, requirements: ["reported"] }, 201);
  const { job } = await send(worker, { op: "claim", leaseSeconds: 180 });
  assert.equal(job.id, id);
  const lease = { id, receipt: job.receipt, revision: job.revision };
  const { step } = await send(worker, { op: "checkpoint", ...lease, step: 0, progress: "Build " + index + " verified",
    next: "Report", checks: [{ name: "reported", passed: true, evidence: "Receipt " + index }] });
  assert.equal(step, 1);
  const ack = { op: "ack", ...lease, step };
  if (finish) {
    const result = await send(worker, ack);
    const elapsed = performance.now() - start;
    assert.equal(result.state, "completed");
    if (index >= 0) durations.push(elapsed);
  }
  return ack;
}

try {
  await provision(server, [
    { ...app, grants: [{ team, permissions: ["schedule", "read"] }] },
    { ...worker, grants: [{ team, permissions: ["run"] }] },
  ]);
  const completed = [];
  for (let i = -4; i < 24; i++) completed.push(await run(i, true));
  durations.sort((a, b) => a - b);
  const n = durations.length;
  console.log(JSON.stringify({ jobs: n, medianMs: (durations[n / 2 - 1] + durations[n / 2]) / 2,
    p95Ms: durations[Math.ceil(n * 0.95) - 1] }));

  const active = await run(24, false);
  // Simulate losing every state-worker snapshot without depending on a race
  // with its save timer. Only the sandbox's recovery files survive.
  await server.stop();
  const store = join(server.directory, "state", "state_store.db");
  const backup = join(server.directory, "original-store");
  await rename(store, backup);
  await mkdir(store, { mode: 0o700 });
  await rename(join(backup, ".workspace-recovery"), join(store, ".workspace-recovery"));
  await server.start();

  for (const ack of completed) {
    assert.equal((await send(app, { op: "status", id: ack.id })).state, "completed");
    assert.equal((await send(worker, ack)).replay, true);
  }
  assert.equal((await send(worker, { op: "claim" })).job, null);
  const { job } = await send(worker, { op: "check", id: active.id, receipt: active.receipt });
  assert.equal(job.checkpoint.progress, "Build 24 verified");
  assert.equal((await send(worker, active)).state, "completed");
  console.log("pass restored all completions, active lease and checkpoint without a state snapshot");
} finally {
  await server.close();
}
