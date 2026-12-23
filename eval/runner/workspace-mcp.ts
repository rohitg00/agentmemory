import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { startSandbox } from "./sandbox.js";
import { identity, provision } from "./workspace-client.js";

const server = await startSandbox();
const writer = identity("desktop");
const worker = identity("cloud");
const team = "atlas";
const scope = { team, project: "release" };
const protocolVersion = "2025-03-26";
const init = { protocolVersion, capabilities: {}, clientInfo: { name: "workspace-check", version: "1" } };
let id = 0;
const rpc = (method: string, params: object) => ({ jsonrpc: "2.0", id: ++id, method, params });
const tool = (name: string, args: object) => ({ name, arguments: { ...scope, ...args } });
const read = (result: any) => {
  assert.ok(result?.content && !result.isError, "Expected a successful tool response");
  return JSON.parse(result.content[0].text);
};

async function remote(method: string, params = {}, status = 200) {
  const res = await fetch(server.baseUrl + "/workspace/mcp", {
    method: "POST", signal: AbortSignal.timeout(15_000),
    headers: { Authorization: "Bearer " + worker.token, "Content-Type": "application/json",
      Accept: "application/json, text/event-stream", "MCP-Protocol-Version": protocolVersion },
    body: JSON.stringify(rpc(method, params)),
  });
  assert.equal(res.status, status, method);
  return await res.json() as any;
}

async function stdio(origin: string, run: (call: (method: string, params?: object) => Promise<any>) => Promise<void>) {
  const child = spawn(process.execPath, [join(process.cwd(), "dist/standalone.mjs")], {
    cwd: server.directory, stdio: ["pipe", "pipe", "ignore"],
    env: { HOME: server.home, USERPROFILE: server.home, PATH: process.env.PATH,
      AGENTMEMORY_URL: origin, AGENTMEMORY_WORKSPACE_TOKEN: writer.token },
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  try {
    await run(async (method, params = {}) => {
      const request = rpc(method, params);
      const pending = once(lines, "line", { signal: AbortSignal.timeout(15_000) });
      child.stdin.write(JSON.stringify(request) + "\n");
      const [line] = await pending;
      const reply = JSON.parse(line);
      assert.equal(reply.id, request.id);
      return reply.result;
    });
  } finally {
    child.stdin.end();
    const timeout = setTimeout(() => child.kill(), 5000);
    const [code] = await exited;
    clearTimeout(timeout);
    assert.equal(code, 0);
  }
}

try {
  await provision(server, [
    { ...writer, grants: [{ team, permissions: ["read", "write", "schedule"] }] },
    { ...worker, grants: [{ team, permissions: ["read", "run"] }] },
  ]);
  await stdio(new URL(server.baseUrl).origin, async call => {
    assert.equal((await remote("initialize", init)).result.protocolVersion, protocolVersion);
    assert.equal((await call("initialize", init)).protocolVersion, protocolVersion);
    const tools = (await remote("tools/list")).result.tools;
    assert.equal(tools.length, 14);
    assert.deepEqual((await call("tools/list")).tools, tools);
    assert.deepEqual((await remote("resources/list")).result.resources, []);
    assert.deepEqual((await remote("prompts/list")).result.prompts, []);
    assert.ok((await remote("tools/call", tool("memory_recall", {}))).error);
    assert.ok((await call("tools/call", tool("memory_remember", {}))).isError);
    const save = tool("workspace_save", { eventId: "release", messages: [{ role: "user", content: "Ship Zephyr" }] });
    assert.ok((await remote("tools/call", save)).result.isError);
    const saved = read(await call("tools/call", save));
    const search = tool("workspace_search", { query: "Zephyr" });
    const hits = read((await remote("tools/call", search)).result);
    assert.equal(hits.results[0].sourceId, saved.id);
    const hit = hits.results[0];
    const window = tool("workspace_get", { id: hit.sourceId, window: { message: hit.message, start: hit.start } });
    const nearby = read((await remote("tools/call", window)).result);
    assert.deepEqual(nearby, read(await call("tools/call", window)));
    assert.equal(nearby.window.passages[0].content, "Ship Zephyr");
    const followUp = tool("workspace_search", { query: "Zephyr", exclude: [hit.id], session: hit.session });
    assert.deepEqual(read((await remote("tools/call", followUp)).result).results, []);
    assert.deepEqual(read(await call("tools/call", followUp)).results, []);
    const more = tool("workspace_save", { session: hit.session, messages: [{ role: "assistant", content: "Zephyr arrived" }] });
    read(await call("tools/call", more));
    const grouped = tool("workspace_search", { query: "Zephyr", groupBy: "session" });
    assert.equal(read(await call("tools/call", search)).results.length, 2);
    const sessions = read((await remote("tools/call", grouped)).result);
    assert.equal(sessions.results.length, 1);
    assert.deepEqual(sessions, read(await call("tools/call", grouped)));
    assert.ok((await remote("tools/call", tool("workspace_search", { query: "x", op: "export" }))).result.isError);
    console.log("pass isolated inventory, grant enforcement and stdio write to HTTP recall");

    const now = Date.now();
    const scheduled = read(await call("tools/call", tool("workspace_schedule", {
      content: "Check release", runAt: now, expiresAt: now + 60_000, eventId: "job",
    })));
    const job = read((await remote("tools/call", tool("workspace_claim", {}))).result).job;
    assert.equal(job.id, scheduled.id);
    const { id, receipt, revision, step } = job;
    read((await remote("tools/call", tool("workspace_ack", { id, receipt, revision, step }))).result);
    assert.equal(read(await call("tools/call", tool("workspace_status", { id }))).state, "completed");
    await provision(server, [identity("replacement")]);
    await remote("tools/list", {}, 401);
    assert.ok((await call("tools/call", search)).isError);
    console.log("pass desktop to cloud job delivery, acknowledgement and live revocation");
  });
  for (const origin of ["http://127.0.0.1:1", "http://example.invalid"]) {
    await stdio(origin, async call => {
      const result = await call("tools/call", tool("workspace_search", { query: "Zephyr" }));
      assert.ok(result.isError);
      assert.ok(!JSON.stringify(result).includes(writer.token));
      if (origin.endsWith(".invalid")) assert.match(result.content[0].text, /HTTPS/);
    });
  }
  console.log("pass unavailable and insecure origins fail closed");
} finally {
  await server.close();
}
