import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { enginePath, repositoryRoot } from "./fingerprint.js";
import { startEvaluation } from "./contract.js";

const key = randomBytes(32).toString("hex");
const service = await startEvaluation(key);
try {
  const request = async (op: string, payload: object, status = 200, headers: Record<string, string> = { Authorization: "Bearer " + key }) => {
    const reply = await fetch(service.url + "/" + op, { method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000) });
    assert.equal(reply.status, status);
    return await reply.json() as any;
  };
  const ids = { user_id: "Case A", session_id: "review", request_id: "write-one" };
  const messages = [{ role: "user", content: "Billing now runs on Zephyr.", timestamp: 1000 },
    { role: "assistant", content: "Zephyr expires in October." }];
  const add = { ...ids, messages };
  const search = { user_id: ids.user_id, query: "Billing", top_k: 100 };
  await request("add", add, 401, {});
  await request("search", search, 401, { "X-Api-Key": randomBytes(32).toString("hex") });
  await request("add", { ...add, messages: [] }, 400);
  await request("search", { ...search, top_k: 101 }, 400);
  for (const reply of await Promise.all([request("add", add), request("add", add, 200, { "X-Api-Key": key })])) {
    assert.deepEqual(reply, { success: true, ...ids });
  }
  const first = await request("search", search, 200, { Authorization: "Token " + key });
  assert.equal(first.data.length, 2);
  assert.equal(first.data[0].created_at, new Date(1000).toISOString());
  assert.equal(first.data[1].created_at, undefined);
  assert.ok(first.data[0].content.includes(messages[0].content));
  assert.ok(first.data[1].content.includes(messages[1].content));
  assert.equal(new Set(first.data.map((row: any) => row.id)).size, 2);
  assert.deepEqual((await request("search", { ...search, top_k: 1, options: ["October"] })).data, first.data.slice(0, 1));
  assert.deepEqual(await request("search", { ...search, query: "unmatchedlexeme", options: ["Zephyr"] }), { data: [] });
  console.log("pass authentication, immediate read, replay, dates, choices and result limit");

  for (const user_id of ["case A", "Case A ", "Case B"]) {
    assert.deepEqual(await request("search", { ...search, user_id }), { data: [] });
  }
  await request("add", { ...add, session_id: "different" }, 409);
  await service.restart();
  assert.deepEqual(await request("search", search), first);
  assert.deepEqual(await request("add", add), { success: true, ...ids });
  await request("add", { ...add, messages: messages.slice(1) }, 409);
  console.log("pass exact user boundary, conflicting request, stable IDs and restart");
} finally {
  await service.close();
}

if (process.platform !== "win32") {
  const root = await mkdtemp(join(tmpdir(), "evaluation-cli-"));
  const child = spawn(process.execPath, ["--import", "tsx", "eval/runner/contract-serve.ts"], {
    cwd: repositoryRoot,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: root, AGENTMEMORY_EVAL_KEY: key,
      AGENTMEMORY_EVAL_III: enginePath() },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const timeout = setTimeout(() => child.kill("SIGTERM"), 90_000);
  try {
    const lines = createInterface({ input: child.stdout });
    let url: string | undefined;
    for await (const line of lines) {
      if (line.startsWith("Local evaluation endpoint ")) {
        url = line.split(" ").at(-1);
        break;
      }
    }
    assert.ok(url);
    const reply = await fetch(url + "/health", { signal: AbortSignal.timeout(5_000) });
    assert.equal(reply.status, 200);
    await reply.body?.cancel();
    child.kill("SIGINT");
    assert.equal((await exited)[0], 0);
    assert.ok(!(await readdir(root)).some(name => name.startsWith("agentmemory-eval-")));
    console.log("pass evaluation CLI health, interrupt and sandbox removal");
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
    await rm(root, { recursive: true, force: true });
  }
}
