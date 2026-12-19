import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runEntireImport } from "../src/cli/import-entire.js";

const base = "http://127.0.0.1:3111";
const id = "a11122223333";
const date = "2026-12-15T12:01:00Z";
const subject = "Bound the retry budget";
const commit = ["a".repeat(40), date, subject, id].join("\0") + "\n";
const detail = {
  checkpoint_id: id,
  branch: "main",
  session_count: 1,
  files_touched: ["retry.ts"],
  sessions: [{
    index: 0,
    session_id: "session-1",
    created_at: date,
    agent: "Claude Code",
    summary: {
      intent: "Limit retries. <private>private-canary</private>",
      outcome: "Capped retries at three attempts. token=fake-credential-canary-for-tests",
    },
    transcript: "transcript-canary",
  }],
  tasks: [{ task_description: "task-canary" }],
};

function fixture(checkpoint = JSON.stringify(detail), history = commit) {
  const run = vi.fn(async (file: string, args: string[]) => {
    if (file === "git" && args[0] === "log") return history;
    if (file === "entire" && args.includes("--limit")) {
      return JSON.stringify([{ checkpoint_id: id, date, message: "list-prompt-canary", is_logs_only: true }]);
    }
    if (file === "entire" && args.includes("--checkpoint")) return checkpoint;
    throw new Error(`Unexpected command: ${file} ${args.join(" ")}`);
  });
  const request = vi.fn(async (_url: string | Request | URL, _init?: RequestInit) =>
    Response.json({ success: true, memories: 1, skipped: 0 }));
  const log = vi.fn();
  const error = vi.fn();
  const invoke = (args: string[], url = base) => runEntireImport({
    base: url, args, secret: "synthetic-credential", run, request, log, error,
  });
  return { run, request, invoke, log, error };
}

describe("import entire", () => {
  beforeEach(() => { vi.stubEnv("AGENTMEMORY_PROJECT_NAME", "repo"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("keeps untrusted paths, list prompts and unmatched commit metadata out of the fallback", async () => {
    const f = fixture(JSON.stringify({
      checkpoint_id: id, session_count: 1, sessions: [{ index: 0 }],
      files_touched: ["src/status.ts", "../canary", "/canary", "C:\\canary", "src/status.ts"],
    }), commit.replace(id, "b11122223333"));
    expect(await f.invoke(["--dry-run", "--json", "--project", "payments"])).toBe(0);
    const output = f.log.mock.calls[0][0];
    expect(JSON.parse(output).memories[0]).toMatchObject({ project: "payments", files: ["src/status.ts"] });
    expect(output).not.toMatch(/canary|Bound the retry/);
  });

  it("uses the latest exact Git trailer even when a newer commit mentions the ID", async () => {
    const mention = ["b".repeat(40), date, "Mention " + id, ""].join("\0") + "\n";
    const malformed = commit.replace(subject, "Malformed").replace(id, id + ",invalid");
    const multiple = commit.replace(id, "c11122223333\0" + id);
    const older = commit.replace(subject, "Older reference");
    const f = fixture(
      JSON.stringify({ checkpoint_id: id, session_count: 0, sessions: [] }),
      mention + malformed + multiple + older,
    );
    expect(await f.invoke(["--checkpoint", id, "--dry-run", "--json"])).toBe(0);
    const [, gitArgs] = f.run.mock.calls.find(([file]) => file === "git")!;
    expect(gitArgs).toContain("--grep=" + id);
    expect(gitArgs).not.toContain("-1");
    expect(JSON.parse(f.log.mock.calls[0][0]).memories[0]).toMatchObject({
      title: subject,
      content: expect.stringContaining("a".repeat(40)),
    });
  });

  it("deduplicates a list before import and keeps one memory per checkpoint", async () => {
    const f = fixture();
    f.run.mockResolvedValueOnce(JSON.stringify([{ checkpoint_id: id }, { checkpoint_id: id }]));
    expect(await f.invoke([])).toBe(0);
    expect(JSON.parse(String(f.request.mock.calls[0][1]?.body)).exportData.memories).toHaveLength(1);
  });

  it("previews scrubbed checkpoint metadata from the current repository without writing", async () => {
    const f = fixture();
    expect(await f.invoke(["--dry-run", "--json"])).toBe(0);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.run).toHaveBeenCalledWith("entire", ["checkpoint", "explain", "--json", "--limit", "10"]);
    expect(f.run).toHaveBeenCalledWith("entire", ["checkpoint", "explain", "--checkpoint", id, "--json"]);
    const output = f.log.mock.calls[0][0];
    expect(JSON.parse(output)).toMatchObject({
      project: "repo",
      memories: [{
        project: "repo",
        files: ["retry.ts"],
        content: expect.stringContaining("Capped retries at three attempts."),
      }],
    });
    expect(output).toContain(id);
    expect(output).not.toMatch(/canary|synthetic-credential/);
  });

  it("imports one checkpoint with authentication and a stable ID so a repeat can be skipped", async () => {
    const f = fixture();
    const args = ["--checkpoint", id];
    expect(await f.invoke(args)).toBe(0);
    f.request.mockResolvedValueOnce(Response.json({ success: true, memories: 0, skipped: 1 }));
    expect(await f.invoke(args)).toBe(0);
    expect(f.request).toHaveBeenCalledTimes(2);
    const ids = f.request.mock.calls.map(([url, init]) => {
      expect(url).toBe(`${base}/agentmemory/import`);
      expect(init?.method).toBe("POST");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-credential");
      expect(String(init?.body)).not.toContain("canary");
      const body = JSON.parse(String(init?.body));
      expect(body.strategy).toBe("skip");
      expect(body.exportData.memories).toHaveLength(1);
      return body.exportData.memories[0].id;
    });
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
    expect(f.run.mock.calls.some(([, args]) => args.includes("--limit"))).toBe(false);
  });

  it.each(["1", "50"])("passes the boundary limit %s to Entire", async (limit) => {
    const f = fixture();
    expect(await f.invoke(["--limit", limit, "--dry-run"])).toBe(0);
    expect(f.run).toHaveBeenCalledWith("entire", ["checkpoint", "explain", "--json", "--limit", limit]);
  });

  it.each([
    ["--port", "0", "--port", "3211"], ["--port=3111", "--port", "3211"],
    ["--instance", "1", "--instance=2"], ["--port=0"], ["--port", "65536"],
    ["--limit", "0"], ["--limit", "51"], ["--limit", "1.5"], ["--limit", "3x"],
    ["--checkpoint", "--generate"], ["--checkpoint", "../../repo"], ["--transcript"], ["--generate"],
  ])("rejects invalid options before running commands: %s %s", async (...args: string[]) => {
    const f = fixture();
    expect(await f.invoke(args)).not.toBe(0);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each([
    ["malformed", "{"],
    ["partial", JSON.stringify({ ...detail, partial: true })],
    ["mismatched", JSON.stringify({ ...detail, checkpoint_id: "b11122223333" })],
  ])("rejects %s checkpoint data before writing", async (_, data) => {
    const f = fixture(data);
    expect(await f.invoke(["--checkpoint", id])).not.toBe(0);
    expect(f.request).not.toHaveBeenCalled();
  });

  it("skips a checkpoint with no summary, touched files or matching commit", async () => {
    const f = fixture(JSON.stringify({ checkpoint_id: id, session_count: 1, sessions: [{ index: 0, session_id: "session-1" }] }), "");
    expect(await f.invoke(["--checkpoint", id])).toBe(0);
    expect(f.request).not.toHaveBeenCalled();
  });

  it("refuses to send repository data to a remote server", async () => {
    const f = fixture();
    expect(await f.invoke([], "https://example.invalid")).not.toBe(0);
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each([
    { success: false, error: "server-canary" },
    { success: true, memories: 0, skipped: 0 },
  ])("checks the server result even for HTTP 200", async result => {
    const f = fixture();
    f.request.mockResolvedValueOnce(Response.json(result));
    expect(await f.invoke(["--checkpoint", id])).not.toBe(0);
    expect(f.error.mock.calls[0][0]).not.toContain("canary");
  });

  it("reports a failed import without exposing server output", async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce(new Response("server-canary", { status: 403 }));
    expect(await f.invoke(["--checkpoint", id])).not.toBe(0);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect([...f.log.mock.calls, ...f.error.mock.calls].flat().join(" ")).not.toMatch(/canary|synthetic-credential/);
  });
});
