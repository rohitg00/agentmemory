import assert from "node:assert/strict";
import { symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerWorker } from "iii-sdk";
import { client } from "./http.mjs";

export async function checkReplay(server, routes) {
  const { api } = client(server, routes);
  const load = id => api("/replay/load?sessionId=" + encodeURIComponent(id));
  const source = "/replay/import-source";
  const endpoint = "/replay/import-jsonl";
  const scope = { project: "native-replay", cwd: "/tmp/native-replay", sessionId: "replay-owner" };
  await api("/replay/load", undefined, 400);
  const empty = await load(scope.sessionId);
  assert.equal(empty.timeline.eventCount, 0);
  assert.equal(empty.session, null);
  await api("/session/start", scope);
  const { observationId } = await api("/observe", {
    ...scope, hookType: "post_tool_use", eventId: "replay-event", timestamp: new Date().toISOString(),
    data: { tool_name: "Read", tool_input: { file_path: "lib/setup.ts" } },
  }, 201);
  const live = await load(scope.sessionId);
  assert.equal(live.session.status, "active");
  assert.equal(live.timeline.events[0].id, observationId);
  assert.equal(live.timeline.events[0].kind, "tool_result");
  assert.deepEqual(live.sourceRetention, [{ observationId, retained: false }]);
  await api(source, undefined, 403);
  await api(endpoint, {}, 400);
  const path = join(server.root, "replay.jsonl");
  const hidden = "private-sentinel";
  const text = [
    ["user", hidden, 0],
    ["assistant", [{ type: "tool_use", id: "a", name: "Read", input: { file_path: hidden } }], 1],
    ["user", [{ type: "tool_result", tool_use_id: "a", is_error: true, content: hidden }], 2],
    ["assistant", [{ type: "text", text: hidden }], 5],
  ].map(([type, content, second]) => JSON.stringify({
    type, sessionId: scope.sessionId, cwd: "/tmp/" + hidden, timestamp: "2026-11-01T17:01:0" + second + ".000Z",
    message: { role: type, content },
  })).join("\n");
  writeFileSync(path, text, { mode: 0o600 });
  await server.restart();
  const metadata = await fetch(server.base + source, {
    headers: { authorization: "Bearer " + server.secret, "X-AgentMemory-Source": "cli" },
    signal: AbortSignal.timeout(7000),
  });
  assert.equal(metadata.status, 200);
  assert.equal(metadata.headers.get("cache-control"), "no-store");
  assert.deepEqual(await metadata.json(), { path, supportsProfileRebind: false });
  routes.add("GET /agentmemory" + source);
  await api(endpoint, { path: path + ".bak" }, 400);
  await api(endpoint, { path, rebindProfile: true }, 400);
  await api(endpoint, { path, maxFiles: 0 }, 400);
  writeFileSync(path, text + "\n");
  await api(endpoint, { path }, 400);
  const other = join(server.root, "other.jsonl");
  writeFileSync(other, text, { mode: 0o600 });
  unlinkSync(path);
  symlinkSync(other, path);
  await api(endpoint, { path }, 400);
  unlinkSync(path);
  writeFileSync(path, text, { mode: 0o600 });
  const args = { path, agentId: "archive-test", maxFiles: 1 };
  const result = await api(endpoint, args, 202);
  assert.equal(result.imported, 1);
  assert.equal(result.observations, 4);
  assert.equal(result.sourceOmitted, 4);
  const id = result.sessionIds[0];
  assert.notEqual(id, scope.sessionId);
  assert.equal((await load(scope.sessionId)).session.status, "active");
  const imported = await load(id);
  assert.equal(imported.session.status, "completed");
  assert.equal(imported.session.agentId, args.agentId);
  assert.equal(imported.session.observationCount, 4);
  assert.deepEqual(imported.timeline.events.map(e => [e.kind, e.offsetMs]), [
    ["prompt", 0], ["tool_call", 1000], ["tool_error", 2000], ["response", 5000],
  ]);
  assert.equal(imported.timeline.totalDurationMs, 5300);
  assert.equal(imported.timeline.events[2].toolName, "Read");
  assert.equal(imported.sourceRetention.length, 4);
  assert.doesNotMatch(JSON.stringify(imported), /private-sentinel/);
  assert.doesNotMatch(JSON.stringify(await api("/export")), /private-sentinel/);
  assert((await api("/replay/sessions")).sessions.some(row => row.id === id));
  assert.equal((await api(endpoint, args, 202)).observations, 0);
  await api(endpoint, { ...args, agentId: "other" }, 400);

  // Prove the private transcript stays out of the encoder and a blank narrative
  // cannot disable semantic matches for other records in the same batch.
  const worker = registerWorker(server.engineUrl, {
    namespace: server.namespace, workerName: "replay-encoder", enableMetricsReporting: false, otel: { enabled: false },
  });
  try {
    const seen = new Set();
    worker.registerFunction("mem::embed::cuda", async ({ texts }) => ({
      model: "all-MiniLM-L6-v2-cuda-v1",
      vectors: texts.map(text => {
        seen.add(text);
        const vector = Array(384).fill(0);
        vector[Number(text === "canine" || text === "puppy")] = 1;
        return vector;
      }),
    }));
    await server.restart(undefined, { embeddingFixture: true });
    const filter = { agentId: args.agentId, project: "replay" };
    const { memory } = await api("/remember", { ...filter, content: "puppy" }, 201);
    const { results } = await api("/search", { ...filter, query: "canine" });
    assert.equal(results[0]?.obsId, memory.id);
    assert(seen.has("User prompt") && seen.has("Assistant response"));
    assert([...seen].every(text => text.trim() && !text.includes(hidden)));
  } finally {
    await worker.shutdown();
    await server.restart();
  }
}
