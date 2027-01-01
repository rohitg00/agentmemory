import assert from "node:assert/strict";
import { receipts } from "./capture.mjs";
import { withServer } from "./compose.mjs";
import { client } from "./http.mjs";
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
  }, { slots: true });
  console.log("Native history checks passed", binary, "to", next);
}
