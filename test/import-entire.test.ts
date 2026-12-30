import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkpointCommandEnv, runEntireImport } from "../src/cli/import-entire.js";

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
  const probe = vi.fn(async (url: string | Request | URL, _init?: RequestInit) =>
    String(url).endsWith("/livez")
      ? Response.json({ status: "ok", service: "agentmemory" })
      : Response.json({ flags: [], embeddingProvider: "none" }));
  const log = vi.fn();
  const error = vi.fn();
  const invoke = (args: string[], url = base, secret = "synthetic-credential") => runEntireImport({
    base: url, args, secret, run, log, error,
    request: (url, init) => init?.method === "POST" ? request(url, init) : probe(url, init),
  });
  return { run, request, probe, invoke, log, error };
}

describe("import entire", () => {
  beforeEach(() => { vi.stubEnv("AGENTMEMORY_PROJECT_NAME", "repo"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("accepts a global data directory without forwarding it to Entire", async () => {
    const f = fixture();
    expect(await f.invoke(["--dry-run", "--json", "--data-dir=state dir"])).toBe(0);
    expect(f.run).toHaveBeenCalledWith("entire", ["checkpoint", "explain", "--json", "--limit", "10"]);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.probe).not.toHaveBeenCalled();
  });

  it.each([
    { args: ["--data-dir="] },
    { args: ["--data-dir", ""] },
    { args: ["--data-dir", " \t "] },
    { args: ["--data-dir=", "--data-dir=state dir"] },
  ])("rejects a blank data directory before running Entire: $args", async ({ args }) => {
    const f = fixture();
    expect(await f.invoke(args)).toBe(1);
    expect(f.error).toHaveBeenCalledWith("Specify a non-empty value for --data-dir.");
    expect(f.run).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.probe).not.toHaveBeenCalled();
  });

  it("preserves the shell's Git trust file but excludes inline config and credentials", () => {
    const safe = {
      Path: "/bin", HOME: "/test", GIT_DIR: "repo.git", SystemRoot: "C:\\Windows",
      GIT_CONFIG_GLOBAL: "/test/runner gitconfig",
    };
    expect(checkpointCommandEnv({
      ...safe, AGENTMEMORY_SECRET: "daemon-marker", AGENTMEMORY_ENV_FILE: "/test/.env",
      OPENAI_API_KEY: "provider-marker", NODE_OPTIONS: "--inspect",
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: "auth-header",
      GIT_CONFIG_PARAMETERS: "inline-config",
    })).toEqual(safe);
  });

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

  it("matches whole Git trailers, including compact values and entries after a folded value", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "am-entire-"));
    const git = (...args: string[]) => execFileSync("git", [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
      "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args,
    ], { cwd, encoding: "utf8" });
    const other = "b11122223333";
    try {
      git("init", "-q");
      git("commit", "-qm", "Older reference", "--allow-empty", "-m", "Entire-Checkpoint: " + id);
      git("commit", "-qm", subject, "--allow-empty", "-m", "Entire-Checkpoint:" + id);
      const sha = git("rev-parse", "HEAD").trim();
      git("commit", "-qm", "Second checkpoint", "--allow-empty", "-m", [
        "Entire-Checkpoint: " + id, "  additional text", "Entire-Checkpoint: " + id + ",invalid",
        "Entire-Checkpoint: " + other,
      ].join("\n"));

      const f = fixture();
      f.run.mockImplementation(async (file, args) => {
        if (file === "git") return git(...args);
        if (args.includes("--limit")) return JSON.stringify([{ checkpoint_id: id }, { checkpoint_id: other }]);
        return JSON.stringify({ checkpoint_id: args[args.indexOf("--checkpoint") + 1], session_count: 0, sessions: [] });
      });
      expect(await f.invoke(["--dry-run", "--json"])).toBe(0);
      expect(JSON.parse(f.log.mock.calls[0][0]).memories).toMatchObject([
        { title: subject, content: expect.stringContaining(sha) },
        { title: "Second checkpoint", content: expect.stringContaining(git("rev-parse", "HEAD").trim()) },
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 15_000);

  it.each(["p".repeat(257), "token=refresh"])("preserves existing Entire project labels", async project => {
    const f = fixture();
    expect(await f.invoke(["--project", project, "--dry-run", "--json"])).toBe(0);
    expect(JSON.parse(f.log.mock.calls[0][0])).toMatchObject({ project, memories: [{ project }] });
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
    expect(f.probe).not.toHaveBeenCalled();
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

  it("requires a local credential before contacting a listener", async () => {
    const f = fixture();
    expect(await f.invoke([], base, "")).toBe(1);
    expect(f.probe).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each([200, 401, 403])("withholds credentials and content when liveness fails with HTTP %i", async status => {
    const f = fixture();
    f.probe.mockResolvedValueOnce(Response.json({ status: "ok", service: "other" }, { status }));
    expect(await f.invoke([])).toBe(1);
    if (status !== 200) expect(f.error.mock.calls[0][0]).toContain("REST port");
    expect(f.probe).toHaveBeenCalledTimes(1);
    const [url, init] = f.probe.mock.calls[0];
    expect(url).toBe(base + "/agentmemory/livez");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    expect(init?.body).toBeUndefined();
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each([
    Response.json({ error: "server-canary" }, { status: 401 }),
    Response.json({ flags: [] }),
    Response.redirect("https://example.invalid"),
  ])("withholds checkpoint text when configuration cannot be verified (%#)", async response => {
    const f = fixture();
    f.probe.mockResolvedValueOnce(Response.json({ status: "ok", service: "agentmemory" }))
      .mockResolvedValueOnce(response);
    expect(await f.invoke([])).toBe(1);
    const [url, init] = f.probe.mock.calls[1];
    expect(url).toBe(base + "/agentmemory/config/flags");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic-credential");
    expect(init?.body).toBeUndefined();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.error.mock.calls[0][0]).not.toMatch(/canary|synthetic-credential|already be saved/);
  });

  it.each(["none", "local (384 dims)", "openai (1536 dims)"])("checks the worker mode for %s", async embeddingProvider => {
    const f = fixture();
    f.probe.mockResolvedValueOnce(Response.json({ status: "ok", service: "agentmemory" }))
      .mockResolvedValueOnce(Response.json({ flags: [], embeddingProvider, supportsImportEmbeddingCheck: true }));
    if (embeddingProvider.startsWith("openai")) {
      expect(await f.invoke(["--require-on-device"])).toBe(1);
      expect(f.request).not.toHaveBeenCalled();
      return;
    }
    expect(await f.invoke(["--require-on-device"])).toBe(0);
    expect(JSON.parse(String(f.request.mock.calls[0][1]?.body)).expectedEmbeddingProvider).toBe(embeddingProvider);
  });

  it("requires server support for on-device enforcement", async () => {
    const f = fixture();
    expect(await f.invoke(["--require-on-device"])).toBe(1);
    expect(f.request).not.toHaveBeenCalled();
  });

  it("reports a rejected provider change without retrying", async () => {
    const f = fixture();
    f.request.mockResolvedValueOnce(Response.json({ success: false, error: "embedding_provider_changed" }));
    expect(await f.invoke([])).toBe(1);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.error.mock.calls[0][0]).toContain("provider changed");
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
      expect(body.expectedEmbeddingProvider).toBe("none");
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

  it("does not retry or claim nothing was saved after a timeout", async () => {
    const f = fixture();
    f.request.mockRejectedValueOnce(new DOMException("server-canary", "TimeoutError"));
    expect(await f.invoke(["--checkpoint", id])).toBe(1);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.log).not.toHaveBeenCalled();
    expect(f.error.mock.calls[0][0]).toContain("may already be saved");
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
