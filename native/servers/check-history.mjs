import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { receipts } from "./capture.mjs";
import { withServer } from "./compose.mjs";
import { client } from "./http.mjs";
import { checkHooks } from "./hook-client.mjs";
import { seedState } from "./versions.mjs";

const binaries = process.argv.slice(2);
assert(binaries.length, "Usage: node native/servers/check-history.mjs <binary> [<binary>...]");

async function importedHistory(api) {
  const id = "history-import";
  const rows = [
    ["obs_first", "2027-01-01T09:00:00+03:00", 7.5],
    ["obs_middle", "2027-01-01T06:30:00Z", 1],
    ["obs_last", "2027-01-01T07:00:00Z", 9],
  ].map(([key, timestamp, importance]) => ({
    id: key, timestamp, importance, sessionId: id, captureProject: "history",
    type: "conversation", title: "User prompt", narrative: "saved context", files: [], concepts: [], facts: [],
  }));
  const session = { id, project: "history", cwd: "/tmp/history", status: "completed", startedAt: rows[0].timestamp };
  const exportData = { version: "native-v1", memories: [], sessions: [session], observations: { [id]: rows }, summaries: [] };
  await api("/import", { exportData });
  const { timeline } = await api("/replay/load?sessionId=" + id);
  assert.deepEqual(timeline.events.map(e => e.id), rows.map(r => r.id));
  assert.deepEqual(timeline.events.map(e => e.offsetMs), [0, 1_800_000, 3_600_000]);
  const query = "/observations?sessionId=" + id + "&minImportance=7.5&limit=1";
  const first = await api(query);
  assert.equal(first.total, 2);
  assert.deepEqual(first.observations.map(r => r.id), ["obs_last"]);
  const second = await api(query + "&cursor=" + first.nextCursor);
  assert.deepEqual(second.observations.map(r => r.id), ["obs_first"]);
  assert.equal(second.nextCursor, null);
  await api("/observations?sessionId=" + id + "&minImportance=NaN", undefined, 400);
}

async function checkCaptureText(server, binary, next) {
  const { api } = client(server);
  assert.equal((await api("/capture")).capture.mode, "metadata");
  const timestamp = "2027-01-01T12:00:00.000Z";
  const scope = { sessionId: "excerpt-owner", cwd: "/tmp/excerpts", project: "excerpts" };
  const transcript = [
    ["user", "Find the index."],
    ["assistant", [{ type: "tool_use", id: "read", name: "Read", input: { file_path: "hidden-sentinel" } }]],
    ["user", [{ type: "tool_result", tool_use_id: "read", content: [{ type: "text", text: "The index is ready." }] }]],
    ["assistant", [{ type: "thinking", thinking: "hidden-sentinel" }, { type: "text", text: "Done." }]],
    ["user", [{ type: "text", text: "<pri" }, { type: "text", text: "vate>hidden-sentinel" }]],
  ];
  writeFileSync(join(server.root, "replay.jsonl"), transcript.map(([type, content]) => JSON.stringify({
    type, sessionId: scope.sessionId, timestamp, message: { role: type, content },
  })).join("\n"), { mode: 0o600 });
  await server.restart(binary, { captureText: true });
  assert.equal((await api("/capture")).capture.mode, "redacted");
  await checkHooks(server, new Set(), true);
  const { session } = await api("/session/start", scope);
  const event = { ...scope, hookType: "prompt_submit", timestamp, eventId: "capture-text", data: { userPrompt: "Remember alabaster" } };
  const { observationId } = await api("/observe", event, 201);
  assert.equal((await api("/observe", event)).status, "duplicate");
  await api("/observe", { ...event, data: { prompt: "another question" } }, 409);
  const hidden = [
    { prompt: "<PRIVATE reason='>'>hidden-sentinel" },
    { prompt: "hidden-sentinel " + "A".repeat(1100) + " password=value" },
    { prompt: "Basic hidden-sentinel" },
    { prompt: "hidden-sentinel", turn_id: "codex" },
    { prompt: "hidden-sentinel", internal: true },
    { tool_name: "Read", tool_input: { file_path: ".env.local" }, tool_output: "hidden-sentinel" },
    { tool_name: "Bash", tool_input: { command: "cat .env" }, tool_output: "hidden-sentinel" },
    { tool_name: "Bash", tool_input: { command: "hidden-sentinel" }, tool_response: { result: "hidden-sentinel" } },
  ];
  for (const [index, data] of hidden.entries()) {
    await api("/observe", { ...event, eventId: "blocked-" + index, hookType: data.tool_name ? "post_tool_use" : "prompt_submit", data }, 201);
  }
  await api("/codex/observe", { ...event, eventId: "codex-route", data: { prompt: "hidden-sentinel" } }, 201);
  const read = { ...event, hookType: "post_tool_use", eventId: "sensitive-file" };
  await api("/observe", { ...read, data: { tool_name: "Read", tool_input: { file_path: "src/token.ts" } } }, 201);
  await api("/observe", { ...read, data: { tool_name: "Read", tool_input: { file_path: "<private>hidden-sentinel" } } }, 400);
  const long = "z".repeat(1023) + "𐐀hidden-sentinel";
  await api("/observe", { ...event, eventId: "bounded-body", hookType: "stop", data: { response: long } }, 201);
  const { sessionIds } = await api("/replay/import-jsonl", {}, 202);
  const [inbox, receipt] = receipts(session)[0];
  receipt.id = receipt.payload.eventId = "receipt-text";
  receipt.payload.data.prompt = "Recovered excerpt";
  await seedState(server, [[inbox, receipt]]);
  await server.restart(next);
  assert.equal((await api("/capture/retry", { eventId: receipt.id })).waiting, 1);
  assert.doesNotMatch(JSON.stringify(await api("/capture")), /Recovered excerpt/);
  await server.restart(next, { captureText: true, captureCodex: true });
  assert.equal((await api("/capture/retry", { eventId: receipt.id })).recovered, 1);
  assert.equal((await api("/observe", event)).status, "duplicate");
  for (const phase of ["final_answer", "commentary"]) {
    const data = { turn_id: "codex", phase, last_assistant_message: phase === "commentary" ? "hidden-sentinel" : "Finished testing" };
    await api("/codex/observe", { ...event, hookType: "stop", eventId: "codex-" + phase, data }, 201);
  }
  const { timeline } = await api("/replay/load?sessionId=" + scope.sessionId);
  const bodies = timeline.events.map(e => e.body);
  assert(bodies.includes("Recovered excerpt") && bodies.includes("Finished testing") && bodies.includes(long.slice(0, 1023)));
  const imported = await api("/replay/load?sessionId=" + sessionIds[0]);
  assert.deepEqual(imported.timeline.events.map(e => e.body ?? e.toolOutput),
    ["Find the index.", undefined, "The index is ready.", "Done.", undefined]);
  assert((await api("/timeline", { anchor: "alabaster" })).entries.some(e => e.observation.id === observationId));
  assert((await api("/search", { project: scope.project, query: "alabaster" })).results.some(e => e.obsId === observationId));
  assert.doesNotMatch(JSON.stringify(await api("/export")), /hidden-sentinel/);
}

for (const [index, binary] of binaries.entries()) {
  const next = binaries[(index + 1) % binaries.length];
  await withServer(binary, async server => {
    const { api } = client(server);
    const sessionId = "history-owner";
    const scope = { sessionId, project: "history", agentId: "ada", cwd: "/tmp/history" };
    const repositoryId = "alias_" + "a".repeat(32);
    const { session } = await api("/session/start", { ...scope, repositoryId });
    const sha = "ABCDEF1234";
    assert.equal((await api("/session/commit", { sessionId, sha })).commit.sha, sha);
    const event = { ...scope, hookType: "stop", data: {}, eventId: "history-stop", timestamp: session.startedAt };
    await api("/observe", event, 201);
    assert.equal((await api("/replay/load?sessionId=" + sessionId)).timeline.events[0].kind, "response");

    // Simulate an interrupted write, a stale session incarnation and a mismatched repository.
    const pending = receipts(session).slice(0, 3);
    for (const [, row] of pending) row.payload.repositoryId = repositoryId;
    pending[1][1].startedAt = "2000-01-01T00:00:00Z";
    delete pending[2][1].payload.repositoryId;
    await seedState(server, pending);
    await api("/session/end", { sessionId });
    await server.restart(next);
    const linked = await api("/session/by-commit?sha=" + sha);
    assert.deepEqual(linked.sessions[0].commitShas, [sha]);
    await api("/session/by-commit?sha=" + sha + "&agentId=ben", undefined, 404);
    await api("/observe", pending[0][1].payload, 409);
    const drain = await api("/capture/drain", {});
    assert.equal(drain.delivered, 1);
    assert.equal(drain.remaining, 2);
    await api("/observe", { ...event, eventId: "history-late" }, 409);
    const { observations } = await api("/observations?sessionId=" + sessionId);
    assert.deepEqual(observations.map(o => o.id).sort(), ["obs_history-stop", "obs_inbox-event-0"]);
    assert.equal((await api("/capture/drain", {})).delivered, 0);
    assert.equal((await api("/sessions?project=history")).sessions[0].status, "completed");
    await importedHistory(api);
    await checkCaptureText(server, binary, next);
  }, { slots: true, replay: true });
  console.log("Native history checks passed", binary, "to", next);
}
