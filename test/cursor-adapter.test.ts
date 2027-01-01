import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { HOOK_MAP, delegateHook, isCursorHookKey } from "../src/hooks/cursor/delegate.js";

// What the Cursor adapter is responsible for is narrow and testable without a
// daemon: pick the right canonical hook, tell it which project this is, hand
// it the payload, and report what happened. These tests cover exactly that.
//
// They deliberately do not use spawnSync. spawnSync blocks the calling
// process's event loop, so an in-process HTTP server cannot accept the very
// connection the child is making -- the requests arrive only after the child
// has exited, which reads as "the hook sent nothing" and sends you hunting a
// bug that is not there.

const REPO_ROOT = join(import.meta.dirname, "..");
const CURSOR_SCRIPTS = join(REPO_ROOT, "plugin", "scripts", "cursor");
const OFFICIAL_SCRIPTS = join(REPO_ROOT, "plugin", "scripts");

const uniqueId = (prefix: string): string =>
  `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

interface Capture {
  url: string;
  body: unknown;
}

function startCaptureServer(): Promise<{ url: string; captures: Capture[]; close: () => void }> {
  const captures: Capture[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body: unknown = raw;
      try {
        body = JSON.parse(raw);
      } catch {}
      captures.push({ url: req.url ?? "", body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, sessions: [] }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        captures,
        close: () => server.close(),
      });
    });
  });
}

function runShim(
  script: string,
  args: string[],
  payload: unknown,
  env: Record<string, string>,
  nodeArgs: string[] = [],
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...nodeArgs, join(CURSOR_SCRIPTS, script), ...args], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    child.stdout.resume();
    child.stdin.end(JSON.stringify(payload));
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitForCapture(
  captures: Capture[],
  predicate: (c: Capture) => boolean,
  timeoutMs = 15000,
): Promise<Capture | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = captures.find(predicate);
    if (hit) return hit;
    await sleep(50);
  }
  return null;
}

describe("cursor hook map", () => {
  // The map is the only thing standing between a Cursor lifecycle event and
  // the hook that handles it, and its values are bare strings. A typo here
  // does not throw: the hook silently stops recording and nothing reports it.
  it("every Cursor event maps to a canonical hook that exists", () => {
    const missing = Object.entries(HOOK_MAP).filter(
      ([, script]) => !existsSync(join(OFFICIAL_SCRIPTS, script)),
    );
    expect(missing).toEqual([]);
  });

  it("covers the events plugin/cursor/hooks.json declares", () => {
    const config = JSON.parse(
      readFileSync(join(REPO_ROOT, "plugin", "cursor", "hooks.json"), "utf-8"),
    ) as { hooks: Record<string, unknown> };
    for (const event of Object.keys(config.hooks)) {
      expect(isCursorHookKey(event), `plugin/cursor/hooks.json declares "${event}"`).toBe(true);
    }
  });
});

describe("delegateHook", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "am-cursor-delegate-"));
    // A stand-in for a canonical hook: records the environment and payload it
    // was handed so the adapter's contract with it can be asserted.
    writeFileSync(
      join(dir, "session-start.mjs"),
      [
        "let input = '';",
        "for await (const chunk of process.stdin) input += chunk;",
        "process.stdout.write(JSON.stringify({",
        "  project: process.env.AGENTMEMORY_PROJECT_NAME,",
        "  payload: JSON.parse(input || '{}'),",
        "}));",
      ].join("\n"),
    );
    writeFileSync(join(dir, "stop.mjs"), "process.exit(3);");
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("passes the resolved project through the environment and cwd through the payload", () => {
    const workspace = join(dir, "my-test-project");
    mkdirSync(workspace, { recursive: true });

    const chunks: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string) => {
      chunks.push(String(c));
      return true;
    }) as typeof process.stdout.write;
    try {
      delegateHook(
        "sessionStart",
        { session_id: uniqueId("delegate"), workspace_roots: [workspace] },
        { officialDir: dir },
      );
    } finally {
      process.stdout.write = write;
    }

    const seen = JSON.parse(chunks.join("")) as {
      project: string;
      payload: { cwd: string; session_id: string; project: string };
    };
    // resolveProject() in the canonical hooks reads AGENTMEMORY_PROJECT_NAME
    // before anything else; that is the whole delegation mechanism.
    expect(seen.project).toBe("my-test-project");
    expect(basename(seen.payload.cwd)).toBe("my-test-project");
    // pre-tool-use reads data.project directly to scope /enrich.
    expect(seen.payload.project).toBe("my-test-project");
    expect(seen.payload.session_id).toBeTruthy();
  });

  it("propagates a non-zero exit from the canonical hook", () => {
    expect(delegateHook("stop", { session_id: uniqueId("exit") }, { officialDir: dir })).toBe(3);
  });

  it("reports a hook that cannot be launched instead of returning success", () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    let status: number;
    try {
      status = delegateHook(
        "preToolUse", // pre-tool-use.mjs does not exist in the temp dir
        { session_id: uniqueId("missing") },
        { officialDir: join(dir, "does-not-exist") },
      );
    } finally {
      console.error = original;
    }
    // Fail open -- a memory hook must never block the editor -- but say so,
    // rather than reporting the silent loss as success. The message has to be
    // actionable: this is what a source checkout that never ran the build
    // hits, and a Node module-not-found stack would not explain it.
    expect(status).toBe(0);
    expect(errors.join("\n")).toMatch(/canonical hook not found/);
    expect(errors.join("\n")).toMatch(/npm run build/);
  });
});

describe("built shims against a local server", () => {
  let server: Awaited<ReturnType<typeof startCaptureServer>>;

  beforeAll(async () => {
    server = await startCaptureServer();
  });
  afterAll(() => server.close());

  const hookEnv = (): Record<string, string> => ({
    AGENTMEMORY_URL: server.url,
    AGENTMEMORY_SECRET: "test-secret",
  });

  it.each([null, [], true])("ignores malformed hook payload %j without blocking Cursor", async payload => {
    const before = server.captures.length;
    const result = await runShim("run-hook.mjs", ["sessionStart"], payload, hookEnv());
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(server.captures).toHaveLength(before);
  });

  it("run-hook delivers sessionStart with the resolved project", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "am-cursor-ws-"));
    const sessionId = uniqueId("shim-start");

    const { code } = await runShim(
      "run-hook.mjs",
      ["sessionStart"],
      { session_id: sessionId, workspace_roots: [workspace.replace(/\\/g, "/")] },
      hookEnv(),
    );
    expect(code).toBe(0);

    const hit = await waitForCapture(server.captures, (c) =>
      c.url.includes("/agentmemory/session/start"),
    );
    expect(hit, "no session/start request reached the server").not.toBeNull();
    const body = hit!.body as { sessionId: string; project: string; cwd: string };
    expect(body.sessionId).toBe(sessionId);
    expect(body.project).toBe(basename(workspace));
    rmSync(workspace, { recursive: true, force: true });
  }, 30000);

  it.each([
    {
      name: "Cursor summary and subagent type",
      fields: { subagent_type: "explore", summary: "Found authenticateUser in auth.ts" },
      expected: { agent_type: "explore", last_message: "Found authenticateUser in auth.ts" },
    },
    {
      name: "canonical fields when both forms are present",
      fields: {
        subagent_type: "explore",
        summary: "Cursor summary",
        agent_type: "Explore",
        last_assistant_message: "Canonical reply",
      },
      expected: { agent_type: "Explore", last_message: "Canonical reply" },
    },
    {
      name: "existing response and agentType aliases",
      fields: {
        subagent_type: "explore",
        summary: "Cursor summary",
        agentType: "Explore",
        response: "Existing reply",
      },
      expected: { agent_type: "Explore", last_message: "Existing reply" },
    },
    {
      name: "an existing response alongside a non-string summary",
      fields: { subagent_type: "explore", summary: { text: "Preview" }, response: "Existing reply" },
      expected: { agent_type: "explore", last_message: "Existing reply" },
    },
    {
      name: "an explicitly empty response alias",
      fields: { subagent_type: "explore", summary: "Cursor summary", response: "" },
      expected: { agent_type: "explore", last_message: "" },
    },
    {
      name: "the agentDisplayName fallback after empty type fields",
      fields: { subagent_type: "explore", agent_type: "", agentType: "", agentDisplayName: "Explorer" },
      expected: { agent_type: "Explorer", last_message: "" },
    },
    {
      name: "the agentName type fallback",
      fields: { subagent_type: "explore", agentName: "named-agent" },
      expected: { agent_type: "named-agent", last_message: "" },
    },
    {
      name: "an explicitly empty canonical reply",
      fields: { subagent_type: "explore", summary: "Cursor summary", last_assistant_message: "" },
      expected: { agent_type: "explore", last_message: "" },
    },
    {
      name: "a missing summary",
      fields: { subagent_type: "explore" },
      expected: { agent_type: "explore", last_message: "" },
    },
    {
      name: "a non-string summary",
      fields: { subagent_type: "explore", summary: { text: "Not a string" } },
      expected: { agent_type: "explore", last_message: "" },
    },
  ])("subagentStop preserves $name through the built adapter", async ({ fields, expected }) => {
    const workspace = mkdtempSync(join(tmpdir(), "am-cursor-subagent-")).replace(/\\/g, "/");
    const sessionId = uniqueId("shim-subagent");
    try {
      const { code, stderr } = await runShim(
        "run-hook.mjs",
        ["subagentStop"],
        { conversation_id: sessionId, workspace_roots: [workspace], status: "completed", ...fields },
        {
          ...hookEnv(),
          HOME: join(workspace, "home"),
          USERPROFILE: join(workspace, "home"),
          AGENTMEMORY_CAPTURE_SPOOL_DIR: join(workspace, "spool"),
        },
      );
      expect(code).toBe(0);
      expect(stderr).toBe("");
      const hits = server.captures.filter((c) =>
        (c.body as { sessionId?: string })?.sessionId === sessionId,
      );
      expect(hits).toHaveLength(1);
      expect(hits[0].url).toBe("/agentmemory/observe");
      expect(hits[0].body).toMatchObject({
        hookType: "subagent_stop",
        sessionId,
        project: basename(workspace),
        cwd: resolve(workspace),
        data: expected,
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 15000);

  it("subagentStop redacts the Cursor summary before truncating it", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "am-cursor-subagent-")).replace(/\\/g, "/");
    const sessionId = uniqueId("shim-private-summary");
    try {
      const { code } = await runShim(
        "run-hook.mjs",
        ["subagentStop"],
        {
          conversation_id: sessionId,
          workspace_roots: [workspace],
          subagent_type: "explore",
          summary: "A".repeat(3980) + "<private>fixture-private-value" + "x".repeat(100) + "</private>" + "B".repeat(100),
        },
        {
          ...hookEnv(),
          HOME: join(workspace, "home"),
          USERPROFILE: join(workspace, "home"),
          AGENTMEMORY_CAPTURE_SPOOL_DIR: join(workspace, "spool"),
        },
      );
      expect(code).toBe(0);
      const hit = server.captures.find((c) =>
        (c.body as { sessionId?: string })?.sessionId === sessionId,
      );
      expect(hit).toBeDefined();
      const body = hit!.body as { data: { agent_type: string; last_message: string } };
      expect(body.data.agent_type).toBe("explore");
      expect(body.data.last_message).toHaveLength(4000);
      expect(body.data.last_message.startsWith("A".repeat(3980))).toBe(true);
      expect(body.data.last_message).not.toContain("fixture-private-value");
      expect(body.data.last_message).not.toContain("<private>");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 15000);

  it.each([
    ["run-hook.mjs", "sessionStart", "/agentmemory/session/start"],
    ["run-detached.mjs", "stop", "/agentmemory/session/end"],
  ])("%s preserves a UTF-8 character split across stdin chunks", async (script, event, url) => {
    const sessionId = uniqueId("保存");
    const preload = `
      import { Readable } from "node:stream";
      import { buffer } from "node:stream/consumers";
      const bytes = await buffer(process.stdin);
      const split = bytes.indexOf("保") + 1;
      Object.defineProperty(process, "stdin", {
        value: Readable.from([bytes.subarray(0, split), bytes.subarray(split)], {
          objectMode: false, highWaterMark: 1,
        }),
      });
    `;
    const before = server.captures.length;
    const result = await runShim(script, [event], { session_id: sessionId }, hookEnv(), [
      "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
    ]);
    expect(result.code).toBe(0);
    const hit = await waitForCapture(server.captures, (c) =>
      server.captures.indexOf(c) >= before && c.url === url,
    );
    expect(hit?.body).toMatchObject({ sessionId });
  }, 30000);

  it("run-detached delivers a large payload through its background worker", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "am-cursor-ws-"));
    const sessionId = uniqueId("shim-stop");
    const before = server.captures.length;

    // The parent's exit says only that the worker was spawned. What matters
    // is that the detached worker -- which outlives a closing Cursor window --
    // actually reaches the daemon.
    const { code } = await runShim(
      "run-detached.mjs",
      ["stop"],
      { session_id: sessionId, workspace_roots: [workspace.replace(/\\/g, "/")], padding: "x".repeat(200000) },
      hookEnv(),
    );
    expect(code).toBe(0);

    const hit = await waitForCapture(
      server.captures,
      (c) =>
        server.captures.indexOf(c) >= before &&
        typeof c.body === "object" &&
        c.body !== null &&
        (c.body as { sessionId?: string }).sessionId === sessionId,
      30000,
    );
    expect(hit, "detached worker never reached the server").not.toBeNull();
    expect(hit!.url).toBe("/agentmemory/session/end");
    expect(hit!.body).toMatchObject({ sessionId, final: false });
    rmSync(workspace, { recursive: true, force: true });
  }, 45000);
});
