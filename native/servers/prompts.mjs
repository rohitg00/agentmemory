import assert from "node:assert/strict";
import { promptDefinitions } from "./inventory.mjs";

function promptReader(api, rpc, checked = new Set()) {
  return async function get(name, args) {
    const params = { name, arguments: args };
    const result = await rpc("prompts/get", params);
    assert.deepEqual(await api("/mcp/prompts/get", params), result);
    const [message] = result.messages;
    assert.equal(message.role, "user");
    assert.equal(message.content.type, "text");
    checked.add(name);
    return message.content.text;
  };
}

async function patterns(get, args) {
  const text = await get("detect_patterns", args);
  return JSON.parse(text.split("## Pattern Analysis\n")[1]);
}

async function recall(get, task) {
  const text = await get("recall_context", { task_description: task });
  const [past, recent] = text.split("## Past Observations\n")[1].split("\n\n## Relevant Memories\n");
  return { hits: JSON.parse(past).results, memories: JSON.parse(recent) };
}

export async function checkPrompts(api, rpc, session, memoryId) {
  const registry = { prompts: promptDefinitions() };
  assert.deepEqual(await rpc("prompts/list", {}), registry);
  assert.deepEqual(await api("/mcp/prompts"), registry);
  const checked = new Set();
  const get = promptReader(api, rpc, checked);
  const { hits, memories } = await recall(get, "quartz");
  assert(hits.some(hit => hit.obsId === memoryId));
  assert(memories.some(row => row.id === memoryId));
  const handoff = await get("session_handoff", { session_id: session.sessionId });
  const row = JSON.parse(handoff.split("### Session\n")[1].split("\n\n### Summary")[0]);
  assert.equal(row.id, session.sessionId);
  assert.equal(row.project, session.project);
  assert.equal(row.agentId, session.agentId);
  assert.equal(row.status, "completed");
  for (const [args, count] of [[{}, 1], [{ project: session.project }, 1], [{ project: "absent" }, 0]]) {
    const report = await patterns(get, args);
    assert.equal(report.sessionsInScope, count);
    assert.equal(report.sessionsProcessed, count);
    assert.equal(report.observationsScanned, 0);
    assert.deepEqual(report.patterns, []);
  }
  for (const params of [
    { name: "unknown" }, { name: "recall_context", arguments: { task_description: " " } },
    { name: "session_handoff" }, { name: "detect_patterns", arguments: { project: 42 } },
    { name: "detect_patterns", agentId: "unhandled" },
    { name: "recall_context", arguments: { task_description: "quartz", project: "absent" } },
  ]) await api("/mcp/prompts/get", params, 400);
  return [...checked];
}

export async function checkPatterns(api, rpc, tool) {
  const get = promptReader(api, rpc);
  const project = "pattern-fixture";
  const cwd = "/tmp/patterns";
  const sessions = ["run-1", "run-2", "run-3"];
  const files = ["src/a.ts", "src/b.ts"];
  const failures = [];
  for (const sessionId of sessions) {
    const session = { sessionId, project, cwd };
    await api("/session/start", session);
    for (const [index, file] of files.entries()) {
      const failed = index === 0 && sessionId !== sessions.at(-1);
      const event = await api("/observe", {
        ...session, timestamp: new Date().toISOString(), eventId: `pattern-${sessionId}-${index}`,
        hookType: failed ? "post_tool_failure" : "post_tool_use",
        data: { tool_name: "Read", tool_input: { file_path: file } },
      }, 201);
      if (failed) failures.push(event.observationId);
    }
  }
  const { hits } = await recall(get, "failed");
  assert.deepEqual(hits.filter(r => r.layer === "observation").map(r => r.obsId).sort(), failures.sort());
  const report = await patterns(get, { project });
  assert.deepEqual(await api("/patterns", { project }), report);
  assert.deepEqual(await tool("memory_patterns", { project }), report);
  assert.deepEqual(await api("/patterns", { project, limit: 500 }), { ...report, sessionLimit: 500 });
  const one = await api("/patterns", { project, limit: 1 });
  assert.equal(one.sessionsInScope, 1);
  assert.equal(one.observationsScanned, files.length);
  assert.deepEqual(one.patterns, []);
  await api("/patterns", { project, agentId: "unhandled" }, 400);
  await api("/patterns", { project, limit: 0 }, 400);
  assert.equal(report.observationsScanned, sessions.length * files.length);
  const [pair, error] = report.patterns;
  assert.equal(pair.type, "co_change");
  assert.deepEqual(pair.files, files);
  assert.equal(pair.frequency, sessions.length);
  assert.deepEqual(pair.sessions.toSorted(), sessions);
  assert.equal(error.type, "error_repeat");
  assert.equal(error.description, "Recurring error: read src/a.ts failed");
  assert.equal(error.frequency, 2);
  assert.deepEqual(error.sessions.toSorted(), sessions.slice(0, 2));
  assert.deepEqual((await patterns(get, { project: "absent" })).patterns, []);

  const { fingerprintId } = await import("../../src/state/schema.ts");
  const review = { project, review: true };
  const preview = await api("/generate-rules", review);
  assert.deepEqual(await tool("memory_patterns", review), preview);
  assert.deepEqual(await tool("memory_patterns", { project, review: false }), report);
  assert.equal(preview.preview, true);
  assert.equal(preview.truncated, false);
  assert.equal(preview.sessionsInScope, sessions.length);
  assert.equal(preview.sessionsProcessed, sessions.length);
  assert.equal(preview.observationsScanned, report.observationsScanned);
  assert.equal(preview.patterns.length, 1);
  const [proposal] = preview.patterns;
  const description = "Read src/a.ts failed";
  assert.equal(proposal.id, fingerprintId("review", JSON.stringify([project, null, "error_repeat", description])));
  assert.equal(proposal.description, description);
  assert.equal(proposal.proposal, "test");
  assert.equal(proposal.frequency, 2);
  assert.deepEqual(proposal.sessions.toSorted(), sessions.slice(0, 2));
  assert.deepEqual(proposal.sourceIds.toSorted(), failures);
  const limited = await api("/generate-rules", { ...review, limit: 1 });
  assert.equal(limited.sessionsProcessed, 1);
  assert.equal(limited.truncated, true);
  assert.deepEqual(limited.patterns, []);
  for (const bad of [{ review: "true" }, { limit: 0 }, { limit: 21 }, { project: "*" },
    { project: "absent" }, { agentId: "*" }, { agentId: " ada" }, { agentId: "ada", review: false }]) {
    await api("/generate-rules", { ...review, ...bad }, 400);
  }
  assert.deepEqual((await api("/lessons?project=" + project)).lessons, []);
  const { lesson } = await api("/lessons", { project, content: description }, 201);
  assert.equal((await tool("memory_patterns", review)).patterns[0].lessonId, lesson.id);
  await api("/lessons/delete", { project, lessonId: lesson.id });
  assert.deepEqual((await api("/generate-rules", review)).patterns, []);

  // The oldest match crosses the first word of the native session bitset.
  for (let i = sessions.length; i < 65; i++) {
    await api("/session/start", { sessionId: `zz-pad-${i}`, project, cwd });
  }
  assert.deepEqual((await api("/patterns", { project, limit: 64 })).patterns, []);
  const full = await api("/patterns", { project, limit: 65 });
  assert.equal(full.sessionsInScope, 65);
  assert.deepEqual(full.patterns, report.patterns);

  const agentId = "ada";
  const scoped = { ...review, agentId };
  const evidence = [];
  for (const sessionId of ["ada-1", "ada-2"]) {
    const session = { project, cwd, agentId, sessionId };
    await api("/session/start", session);
    for (const file of ["shared.ts", "password.txt", sessionId, sessionId]) {
      const event = await api("/observe", {
        ...session, hookType: "post_tool_failure", timestamp: new Date().toISOString(),
        data: { tool_name: "Read", tool_input: { file_path: file } },
      }, 201);
      if (file === "shared.ts") evidence.push(event.observationId);
    }
  }
  const owned = await tool("memory_patterns", scoped);
  assert.deepEqual(owned, await api("/generate-rules", scoped));
  assert.equal(owned.agentId, agentId);
  assert.equal(owned.sessionsInScope, 2);
  assert.equal(owned.patterns.length, 1);
  assert.deepEqual(owned.patterns[0].sourceIds.toSorted(), evidence.toSorted());
  assert.equal((await tool("memory_patterns", review)).sessionsInScope, 65);
  assert.equal((await tool("memory_patterns", { ...review, agentId: "other" })).sessionsInScope, 0);
}
