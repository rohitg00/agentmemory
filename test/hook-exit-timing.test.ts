import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { readHookInput } from "../src/hooks/_input.js";

function capture(hook: string, input: Record<string, unknown> | string = {}, inject = false) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hook-request-")));
  const result = join(dir, "requests.json");
  try {
    const stdout = execFileSync(process.execPath, [
      "--import", pathToFileURL(resolve("test/fixtures/pending-hook.mjs")).href,
      resolve("plugin/scripts", hook + ".mjs"),
    ], {
      input: typeof input === "string" ? input : JSON.stringify({ session_id: "test-session", cwd: dir, ...input }),
      cwd: dir,
      env: {
        PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, RESULT_FILE: result,
        GIT_CEILING_DIRECTORIES: dirname(dir),
        AGENTMEMORY_SECRET: randomUUID(),
        CLAUDE_MEMORY_BRIDGE: String(hook === "session-end"), CONSOLIDATION_ENABLED: "true",
        AGENTMEMORY_URL: "http://127.0.0.1:3111", AGENTMEMORY_INJECT_CONTEXT: String(inject),
      },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(stdout).toBe("");
    return { ...JSON.parse(readFileSync(result, "utf8")), project: basename(dir) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function pending(hook: string, input = {}, inject = false) {
  const { requests, caps, project } = capture(hook, input, inject);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    authenticated: true, redirect: "error", body: { sessionId: "test-session", project },
  });
  expect(requests[0].deadline).toBeGreaterThan(0);
  return { ...requests[0], caps };
}

describe("installed hooks", () => {
  it("does not re-enter summarization from an SDK child", () => {
    expect(capture("stop", { entrypoint: "sdk-ts" }).requests).toEqual([]);
  });

  it("does not capture its own MCP tool calls", () => {
    expect(capture("post-tool-use", { tool_name: "mcp__agentmemory__memory_save" }).requests).toEqual([]);
  });

  it.each(["null", "[]", "42", "{"])("ignores a malformed hook input %s without sending a capture", async (raw) => {
    expect(await readHookInput(Readable.from([raw]))).toBeNull();
    expect(capture("prompt-submit", raw).requests).toEqual([]);
  });

  it("keeps a UTF-8 character split between input chunks intact for capture and handoff", async () => {
    const input = JSON.stringify({ prompt: "保存" });
    const bytes = Buffer.from(input);
    const split = bytes.indexOf("保") + 1;
    const stream = Readable.from([bytes.subarray(0, split), bytes.subarray(split)]);
    expect(await readHookInput(stream)).toEqual({ input, data: { prompt: "保存" } });
  });

  it("captures Copilot subagents and redacts their replies", () => {
    const { body } = pending("subagent-stop", {
      agentId: "sub-1", agentDisplayName: "Planner", response: "done <private>secret",
    });
    expect(body.data).toMatchObject({ agent_id: "sub-1", agent_type: "Planner" });
    expect(body.data.last_message).toContain("done");
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  it("ends a session once and leaves consolidation to the worker", () => {
    const { requests } = capture("session-end");
    expect(requests).toEqual([
      expect.objectContaining({ path: "/agentmemory/session/end", method: "POST", body: expect.objectContaining({ final: true }) }),
      expect.objectContaining({ path: "/agentmemory/claude-bridge/sync", method: "POST" }),
    ]);
  });

  it.each([
    "notification", "post-tool-failure", "post-tool-use", "prompt-submit",
    "stop", "subagent-start", "subagent-stop", "task-completed",
  ])("%s leaves time for an observation and spool write before exit", (hook) => {
    const request = pending(hook, {
      notification_type: "permission_prompt", prompt: "hello", task_id: "task", agent_id: "worker",
      tool_name: "Bash", tool_input: { command: "pwd" }, tool_response: "current", tool_output: "legacy",
      last_assistant_message: "answer", error: "detail".repeat(1000),
    });
    expect(request.path).toBe("/agentmemory/observe");
    expect(request.caps).toHaveLength(1);
    expect(request.caps[0]).toBeGreaterThan(request.deadline);
    expect(request.caps[0]).toBeLessThanOrEqual(5000);
    if (hook === "subagent-start") expect(request.deadline).toBeLessThanOrEqual(1000);
    if (hook === "post-tool-failure") {
      expect(request.body.data.error).toMatch(/^detail/);
      expect(request.body.data.error.length).toBeLessThanOrEqual(4000);
    }
    if (hook === "post-tool-use") expect(request.body.data.tool_output).toBe("current");
  });

  it.each([false, true])("bounds session startup with context injection set to %s", (inject) => {
    const request = pending("session-start", {}, inject);
    expect(request.path).toBe("/agentmemory/session/start");
    expect(request.deadline).toBeLessThanOrEqual(inject ? 1500 : 1000);
  });

  it("finalizes a stop without a reply even if the server is busy", () => {
    const request = pending("stop");
    expect(request.path).toBe("/agentmemory/session/end");
    expect(request.body.final).toBe(false);
    expect(request.caps[0]).toBeLessThanOrEqual(1500);
  });
});
