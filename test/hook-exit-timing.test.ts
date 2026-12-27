import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { readHookInput } from "../src/hooks/_input.js";

function capture(
  hook: string, input: Record<string, unknown> | string = {}, inject = false,
  scenario: "pending" | "offline" | "blocked" = "pending",
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hook-request-")));
  const result = join(dir, "requests.json");
  const spool = join(dir, "spool");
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
        AGENTMEMORY_URL: scenario === "blocked" ? "http://memory.invalid" : "http://127.0.0.1:3111",
        AGENTMEMORY_INJECT_CONTEXT: String(inject), AGENTMEMORY_CAPTURE_SPOOL_DIR: spool,
        TEST_FETCH: scenario,
      },
      encoding: "utf8", stdio: "pipe",
      timeout: 5000,
    });
    expect(stdout).toBe("");
    const records = existsSync(spool) ? readdirSync(spool, { recursive: true, encoding: "utf8" })
      .filter(file => file.endsWith(".jsonl"))
      .flatMap(file => readFileSync(join(spool, file), "utf8").trim().split("\n").map(line => JSON.parse(line))) : [];
    return { ...JSON.parse(readFileSync(result, "utf8")), project: basename(dir), records };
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
  const hostCases = [
    { hook: "session-start", input: {}, route: "session/start", body: { cwd: expect.any(String) } },
    { hook: "pre-tool-use", input: { tool_name: "Read", tool_input: { file_path: "a.ts" } }, route: "enrich",
      body: { files: ["a.ts"], toolName: "Read" } },
    { hook: "prompt-submit", input: { prompt: "question" }, route: "observe",
      body: { hookType: "prompt_submit", data: { prompt: "question" } } },
    { hook: "post-tool-use", input: { tool_name: "Read", tool_response: "text" }, route: "observe",
      body: { hookType: "post_tool_use", data: { tool_name: "Read", tool_output: "text" } } },
    { hook: "stop", input: { last_assistant_message: "answer" }, route: "observe",
      body: { hookType: "stop", data: { last_assistant_message: "answer" } } },
  ];

  describe.each(hostCases)("$hook", ({ hook, input, route, body }) => {
    it("exits cleanly when offline and queues only replayable observations", () => {
      const { requests, records, project } = capture(hook, input, true, "offline");
      const path = "/agentmemory/" + route;
      expect(requests.map((r: { path: string }) => r.path)).toEqual(
        hook === "stop" ? [path, "/agentmemory/session/end"] : [path],
      );
      const [first] = requests;
      expect(first).toMatchObject({
        method: "POST", authenticated: true, redirect: "error", body: { sessionId: "test-session", project, ...body },
      });
      expect(first.deadline).toBeGreaterThan(0);
      expect(first.deadline).toBeLessThanOrEqual(3000);
      if (route === "observe") {
        expect(first.body.eventId).toBeTruthy();
        expect(records).toMatchObject([{ eventId: first.body.eventId, body: first.body }]);
      } else {
        expect(records).toEqual([]);
      }
    });

    it("ignores malformed stdin without sending or spooling", () => {
      expect(capture(hook, "{", true)).toMatchObject({ requests: [], records: [] });
    });

    it("never sends or spools over non-loopback HTTP", () => {
      expect(capture(hook, input, true, "blocked")).toMatchObject({ requests: [], records: [] });
    });
  });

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
