import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { client } from "./http.mjs";

export async function checkHooks(server, routes, captureText = false) {
  const { api } = client(server, routes);
  const { origin, hostname } = new URL(server.base);
  assert.equal(hostname, "127.0.0.1");
  const project = "hook-project";
  const sessionId = "hook-case";
  const agentId = "ada";
  const cwd = mkdtempSync(join(tmpdir(), "agentmemory-hooks-"));
  try {
    const env = {
      HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TEMP: cwd, TMP: cwd,
      AGENTMEMORY_DATA_DIR: cwd, AGENTMEMORY_ENV_FILE: join(cwd, ".env"),
      AGENTMEMORY_CREDENTIAL_MODE: "explicit", AGENTMEMORY_SECRET: server.secret,
      AGENTMEMORY_URL: origin, AGENTMEMORY_PROJECT_NAME: project, AGENT_ID: agentId,
      AGENTMEMORY_CAPTURE_SPOOL: "false", AGENTMEMORY_SESSION_END_WORKER: "1",
    };
    const exercised = [];
    function run(name, hook_event_name, data = {}) {
      const path = fileURLToPath(new URL("../../dist/hooks/" + name.replaceAll("_", "-") + ".mjs", import.meta.url));
      const input = JSON.stringify({ session_id: sessionId, cwd, hook_event_name, ...data });
      const stdout = execFileSync(process.execPath, [path], { cwd, env, input, encoding: "utf8", timeout: 7000 });
      if (name === "pre_tool_use") assert.match(JSON.parse(stdout).hookSpecificOutput.additionalContext, /cobalt contract/);
      else if (name === "pre_compact") assert.match(stdout, /cobalt contract/);
      else assert.equal(stdout, "", name + " produced unexpected output");
      exercised.push(name);
    }
    async function getSession() {
      const { sessions } = await api(`/sessions?project=${project}&agentId=${agentId}`);
      assert.deepEqual(sessions.map(s => s.id), [sessionId]);
      return sessions[0];
    }

    // Telemetry hooks exit successfully even when delivery fails. Read the stored records.
    run("session_start", "SessionStart");
    const started = await getSession();
    assert.equal(started.status, "active");
    assert.equal(started.cwd, cwd);
    assert.equal(started.project, project);
    assert.equal(started.agentId, agentId);
    // The production SessionStart hook sends project and cwd. Explicit repository
    // identities are a separate API input and must survive a round trip.
    const repositoryId = "alias_" + "1".repeat(32);
    const scoped = { sessionId: "repo-check", project: "repo-check", agentId, cwd, repositoryId };
    assert.equal((await api("/session/start", scoped)).session.repositoryId, repositoryId);
    await api("/session/start", { ...scoped, repositoryId: "alias_" + "2".repeat(32) }, 409);
    await api("/session/end", { project: scoped.project, sessionId: scoped.sessionId, agentId });
    run("post_tool_use", "PostToolUse", {
      tool_use_id: "read", tool_name: "Read", tool_input: { file_path: "src/hook.ts" },
      tool_response: captureText ? "Graphite tests passed" : "private-output",
    });
    run("post_tool_failure", "PostToolUseFailure", {
      tool_use_id: "write", tool_name: "Write", tool_input: { file_path: "src/failed.ts", content: "private-input" },
      error: captureText ? "The folder is read-only" : "private-error",
    });
    await api("/observe", {
      sessionId, project, agentId, cwd, repositoryId: "alias_" + "0".repeat(32),
      hookType: "post_tool_use", timestamp: new Date().toISOString(), data: { tool_name: "Read", tool_input: {} },
    }, 409);
    run("notification", "Notification", { notification_type: "permission_prompt", message: "private-message" });
    run("prompt_submit", "UserPromptSubmit", { prompt: captureText ? "What changed in Graphite?" : "private-question" });
    run("subagent_start", "SubagentStart", { agent_id: "child" });
    run("subagent_stop", "SubagentStop", { agent_id: "child", last_assistant_message: "private-child" });
    run("task_completed", "TaskCompleted", { task_id: "task1", task_subject: "private-subject" });
    run("stop", "Stop", { last_assistant_message: captureText ? "Graphite now supports retry." : "private-assistant" });
    assert.equal((await getSession()).status, "active");
    const files = ["src/hook.ts"];
    for (const [owner, name] of [[agentId, "cobalt contract"], ["other", "hidden"]]) {
      await api("/remember", { project, agentId: owner, content: name, files }, 201);
    }
    const args = { sessionId, project };
    const enriched = await api("/enrich", { ...args, files });
    assert.match(enriched.context, /cobalt contract/);
    assert.doesNotMatch(enriched.context, /hidden/);
    assert.equal((await api("/enrich", { ...args, files: ["other.ts"] })).context, "");
    await api("/enrich", { ...args, files: [] }, 400);
    await api("/context", { ...args, project: "foreign" }, 409);
    const result = await api("/context", { ...args, budget: 500 });
    assert.match(result.context, /cobalt contract/);
    assert.doesNotMatch(result.context, /hidden/);
    assert.equal((await api("/context", { ...args, budget: 1 })).context, "");
    env.AGENTMEMORY_INJECT_CONTEXT = "true";
    run("pre_tool_use", "PreToolUse", { tool_name: "Read", tool_input: { file_path: files[0] } });
    run("pre_compact", "PreCompact");
    run("session_end", "SessionEnd");
    const { summary } = await api("/summarize", { sessionId });
    assert.equal(summary.observationCount, 8);
    assert.match(summary.narrative, /Read src\/hook.ts/);
    assert.doesNotMatch(summary.narrative, /private-/);
    const ended = await getSession();
    assert.equal(ended.status, "completed");
    assert(Number.isFinite(Date.parse(ended.endedAt)));
    assert.equal(ended.observationCount, 8);
    const { observations } = await api("/observations?sessionId=" + sessionId);
    assert.equal(observations.length, 8);
    assert.doesNotMatch(JSON.stringify(observations), /private-/);
    if (captureText) {
      const { timeline } = await api("/replay/load?sessionId=" + sessionId);
      const byKind = kind => timeline.events.find(e => e.kind === kind);
      assert.equal(byKind("prompt")?.body, "What changed in Graphite?");
      assert.equal(byKind("response")?.body, "Graphite now supports retry.");
      assert(timeline.events.some(e => e.toolOutput === "Graphite tests passed"));
      assert.equal(byKind("tool_error")?.toolOutput, "The folder is read-only");
    }
    for (const title of ["Permission requested", "Prompt submitted", "Assistant response", "Subagent started", "Subagent stopped", "Task completed"]) {
      assert.deepEqual(observations.find(row => row.title === title)?.files, [], title);
    }
    for (const [type, file] of [["file_read", "src/hook.ts"], ["error", "src/failed.ts"]]) {
      const row = observations.find(r => r.type === type);
      assert(row, "Missing " + type + " from compiled hook");
      assert.match(row.id, /^obs_evh_[0-9a-f]{32}$/);
      assert.equal(row.sessionId, sessionId);
      assert.equal(row.agentId, agentId);
      assert.equal(row.captureProject, project);
      assert.deepEqual(row.files, [file]);
    }
    return exercised;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
