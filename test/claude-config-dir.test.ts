import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { registerReplayFunctions } from "../src/functions/replay.js";

type ImportResult = { success: boolean; sessionIds?: string[]; error?: string };

let base: string;
let home: string;
let custom: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "am-claude-config-"));
  home = join(base, "home");
  custom = join(base, "xdg config", "claude");
  mkdirSync(home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

function writeTranscript(configDir: string, sessionId: string): void {
  const dir = join(configDir, "projects", "-work-app");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.jsonl`), JSON.stringify({
    type: "user",
    uuid: `${sessionId}-1`,
    sessionId,
    timestamp: "2026-07-23T10:00:00.000Z",
    cwd: "/work/app",
    message: { role: "user", content: [{ type: "text", text: "hello" }] },
  }) + "\n");
}

async function importJsonl(payload: { path?: string } = {}): Promise<ImportResult> {
  const store = new Map<string, Map<string, unknown>>();
  const kv = {
    get: async (scope: string, key: string) => store.get(scope)?.get(key) ?? null,
    set: async (scope: string, key: string, value: unknown) => {
      if (!store.has(scope)) store.set(scope, new Map());
      store.get(scope)!.set(key, value);
      return value;
    },
    delete: async (scope: string, key: string) => { store.get(scope)?.delete(key); },
    list: async (scope: string) => Array.from(store.get(scope)?.values() ?? []),
  };
  const functions = new Map<string, (data: unknown) => Promise<ImportResult>>();
  const sdk = {
    registerFunction: (id: string, handler: (data: unknown) => Promise<ImportResult>) => functions.set(id, handler),
    registerTrigger: () => {},
    trigger: async () => ({ success: true }),
  };
  registerReplayFunctions(sdk as never, kv as never);
  return functions.get("mem::replay::import-jsonl")!(payload);
}

describe("mem::replay::import-jsonl with CLAUDE_CONFIG_DIR", () => {
  beforeEach(() => {
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("AGENTMEMORY_IMPORT_ROOT", undefined);
    vi.stubEnv("CLAUDE_CONFIG_DIR", custom);
  });

  it("imports from the relocated projects directory by default", async () => {
    writeTranscript(join(home, ".claude"), "from-home");
    writeTranscript(custom, "from-custom");
    expect(await importJsonl()).toMatchObject({ success: true, sessionIds: ["from-custom"] });
  });

  it("confines a relative profile to its resolved projects directory", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", relative(process.cwd(), custom));
    writeTranscript(custom, "relative");
    expect(await importJsonl()).toMatchObject({ success: true, sessionIds: ["relative"] });
    expect((await importJsonl({ path: custom })).error).toContain("outside the allowed roots");
  });

  it("rejects a symlink at the configured projects directory", async () => {
    const other = join(base, "other");
    writeTranscript(other, "elsewhere");
    mkdirSync(custom, { recursive: true });
    symlinkSync(join(other, "projects"), join(custom, "projects"), process.platform === "win32" ? "junction" : "dir");
    expect(await importJsonl()).toMatchObject({ success: false, error: "symlinks are not supported" });
  });

  it("lets an explicitly blank shell profile override a configured env file", async () => {
    const file = join(base, ".env");
    writeFileSync(file, `CLAUDE_CONFIG_DIR="${custom}"\n`);
    vi.stubEnv("AGENTMEMORY_ENV_FILE", file);
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    vi.resetModules();
    const { claudeConfigDir } = await import("../src/config.js");
    expect(claudeConfigDir()).toBe(custom);
    vi.stubEnv("CLAUDE_CONFIG_DIR", "   ");
    expect(claudeConfigDir()).toBe(join(home, ".claude"));
  });

  it("accepts an explicit path inside the relocated projects directory", async () => {
    writeTranscript(custom, "from-custom");
    expect(await importJsonl({ path: join(custom, "projects", "-work-app") }))
      .toMatchObject({ success: true, sessionIds: ["from-custom"] });
  });

  it("still accepts an explicit path inside ~/.claude/projects", async () => {
    writeTranscript(join(home, ".claude"), "from-home");
    expect(await importJsonl({ path: "~/.claude/projects" }))
      .toMatchObject({ success: true, sessionIds: ["from-home"] });
  });

  it("keeps the rest of the relocated profile off limits", async () => {
    writeTranscript(custom, "from-custom");
    const result = await importJsonl({ path: custom });
    expect(result.success).toBe(false);
    expect(result.error).toContain("outside the allowed roots");
  });

  it.each([undefined, "", " \t "])("imports from ~/.claude/projects when the value is %j", async (value) => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", value);
    writeTranscript(join(home, ".claude"), "from-home");
    expect(await importJsonl()).toMatchObject({ success: true, sessionIds: ["from-home"] });
  });
});

describe("CLI with CLAUDE_CONFIG_DIR", () => {
  const token = randomUUID();
  let server: Server;
  let imports: unknown[];
  let result: Record<string, unknown>;
  let lookups: unknown[];
  let lookupStatus: number;
  let lookupPath: string;
  let supportsProfileRebind: unknown;

  beforeEach(async () => {
    imports = [];
    lookups = [];
    lookupStatus = 200;
    lookupPath = join(custom, "projects");
    supportsProfileRebind = undefined;
    result = { success: true, imported: 0, discovered: 1001, truncated: true, maxFilesUpperBound: 1000 };
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/agentmemory/replay/import-source") {
          lookups.push({
            method: req.method,
            authenticated: req.headers.authorization === `Bearer ${token}`,
            source: req.headers["x-agentmemory-source"],
          });
          res.statusCode = lookupStatus;
          res.end(JSON.stringify({ path: lookupPath, supportsProfileRebind }));
          return;
        }
        if (req.url === "/agentmemory/replay/import-jsonl") imports.push(JSON.parse(body));
        res.end(JSON.stringify(req.url === "/agentmemory/livez" ? { ok: true } : result));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  });

  afterEach(() => new Promise<void>((done) => { server.close(() => done()); }));

  async function runCli(args: string[], env: NodeJS.ProcessEnv = {}, expectedCode = 0): Promise<string> {
    const { code, output } = await new Promise<{ code: number | null; output: string }>((done, reject) => {
      const child = spawn(process.execPath, [resolve("dist/cli.mjs"), ...args], {
        cwd: base,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          TMPDIR: home,
          III_REST_PORT: String((server.address() as AddressInfo).port),
          NO_COLOR: "1",
          CI: "1",
          ...env,
        },
        timeout: 30000,
      });
      let output = "";
      child.stdout.on("data", (data) => { output += data; });
      child.stderr.on("data", (data) => { output += data; });
      child.on("error", reject);
      child.on("close", (code) => done({ code, output }));
    });
    expect(code, output).toBe(expectedCode);
    return output;
  }

  it("asks the daemon to import the relocated projects directory and names it in the output", async () => {
    const output = await runCli(["import-jsonl"], { CLAUDE_CONFIG_DIR: custom, AGENTMEMORY_SECRET: token });
    expect(lookups).toEqual([]);
    expect(imports, output).toEqual([{ path: join(custom, "projects") }]);
    expect(output).toContain(`Importing JSONL from ${join(custom, "projects")}`);
    expect(output).not.toContain("~/.claude/projects");
  }, 30000);

  it("pins the daemon's selected profile before importing and names it in batching advice", async () => {
    const output = await runCli(["import-jsonl"], { AGENTMEMORY_SECRET: token });
    expect(lookups).toEqual([{ method: "GET", authenticated: true, source: "cli" }]);
    expect(imports, output).toEqual([{ path: lookupPath }]);
    expect(output).toContain(`Importing JSONL from ${lookupPath}`);
    expect(output).toContain(`under ${lookupPath}`);
    expect(output).not.toContain(token);
  }, 30000);

  it("leaves selection to an older daemon with no source lookup endpoint", async () => {
    lookupStatus = 404;
    const output = await runCli(["import-jsonl"], { AGENTMEMORY_SECRET: token });
    expect(lookups).toHaveLength(1);
    expect(imports, output).toEqual([{}]);
    expect(output).toContain("Importing JSONL from the daemon's Claude Code projects directory");
    expect(output).toContain("under the daemon's Claude Code projects directory");
    expect(output).not.toContain("~/.claude/projects");
  }, 30000);

  it.each([401, 503, 200])("does not import after a failed or invalid lookup (HTTP %i)", async status => {
    lookupStatus = status;
    lookupPath = "relative/projects";
    await runCli(["import-jsonl"], { AGENTMEMORY_SECRET: token }, 1);
    expect(lookups).toHaveLength(1);
    expect(imports).toEqual([]);
  }, 30000);

  it("uses the explicit path for both the import and batching advice on a selected instance", async () => {
    const path = join(home, ".claude", "projects");
    const port = String((server.address() as AddressInfo).port);
    const output = await runCli(["import-jsonl", "--instance", "1", "--port", port, path], { CLAUDE_CONFIG_DIR: custom });
    expect(imports, output).toEqual([{ path }]);
    expect(output).toContain(`Importing JSONL from ${path}`);
    expect(output).toContain(`under ${path}`);
    expect(output).not.toContain(join(custom, "projects"));
  }, 30000);

  it("forwards the native hook identity without overriding the daemon's profile", async () => {
    await runCli(["import-jsonl"], { AGENT_ID: "fallback", CLAUDE_PLUGIN_OPTION_AGENT_ID: " agent-a " });
    expect(imports).toEqual([{ agentId: "agent-a" }]);
  }, 30000);

  it("checks daemon support before requesting a profile change for the named transcript", async () => {
    const path = join(custom, "projects", "-work-app", "moved.jsonl");
    supportsProfileRebind = true;
    result = { success: true, imported: 1, observations: 2, sessionIds: ["moved"] };
    await runCli(["import-jsonl", "--rebind-profile", path], { AGENTMEMORY_SECRET: token, CLAUDE_CONFIG_DIR: custom });
    expect(lookups).toEqual([{ method: "GET", authenticated: true, source: "cli" }]);
    expect(imports).toEqual([{ path, rebindProfile: true }]);
  }, 30000);

  const movedSessionId = "sess_0123456789abcdef";
  it("forwards the original generated ID for a named transcript without an embedded ID", async () => {
    const path = join(custom, "projects", "-work-app", "moved.jsonl");
    supportsProfileRebind = true;
    result = { success: true, imported: 1, observations: 2, sessionIds: [movedSessionId] };
    await runCli(["import-jsonl", "--rebind-session", movedSessionId, path, "--rebind-profile"], { AGENTMEMORY_SECRET: token });
    expect(lookups).toEqual([{ method: "GET", authenticated: true, source: "cli" }]);
    expect(imports).toEqual([{ path, rebindProfile: true, rebindSessionId: movedSessionId }]);
  }, 30000);

  it.each([
    ["moved.jsonl", "--rebind-session", movedSessionId],
    ["--rebind-profile", "--rebind-session", movedSessionId],
    ["moved.jsonl", "--rebind-profile", "--rebind-session"],
    ["moved.jsonl", "--rebind-profile", "--rebind-session=sess_0123456789ABCDEF"],
    ["moved.jsonl", "--rebind-profile", "--rebind-session", movedSessionId, `--rebind-session=${movedSessionId}`],
    ["moved.jsonl", "--rebind-profile", "--rebind-profile"],
  ])("rejects invalid or duplicate rebinding options before lookup (case %#)", async (...args) => {
    supportsProfileRebind = true;
    const output = await runCli(["import-jsonl", ...args], { AGENTMEMORY_SECRET: token }, 1);
    expect(output).toMatch(/--rebind-(session|profile)/);
    expect(lookups).toEqual([]);
    expect(imports).toEqual([]);
  }, 30000);

  it.each([
    { status: 404, support: undefined },
    { status: 405, support: undefined },
    { status: 200, support: undefined },
    { status: 200, support: false },
    { status: 200, support: "true" },
  ])("never falls back to ordinary import when rebind support is unconfirmed (%j)", async ({ status, support }) => {
    lookupStatus = status;
    supportsProfileRebind = support;
    const output = await runCli(["import-jsonl", "moved.jsonl", "--rebind-profile"], { AGENTMEMORY_SECRET: token }, 1);
    expect(output).toContain("--rebind-profile requires an authenticated daemon");
    expect(lookups).toHaveLength(1);
    expect(imports).toEqual([]);
  }, 30000);

  it("refuses rebinding without credentials before sending an import", async () => {
    supportsProfileRebind = true;
    const output = await runCli(["import-jsonl", "--rebind-profile", "moved.jsonl"], {}, 1);
    expect(output).toContain("AGENTMEMORY_SECRET");
    expect(lookups).toEqual([]);
    expect(imports).toEqual([]);
  }, 30000);

  it.each([[], ["projects"], ["a.jsonl", "b.jsonl"]])(
    "rejects a profile change without exactly one explicit transcript (case %#)",
    async (...paths) => {
      const output = await runCli(["import-jsonl", "--rebind-profile", ...paths], { CLAUDE_CONFIG_DIR: custom }, 1);
      expect(output).toContain("--rebind-profile requires one explicit .jsonl file");
      expect(imports).toEqual([]);
    },
    30000,
  );

  it("reports partial imports and fails automation without counting conflicts as scan skips", async () => {
    result = {
      success: true, imported: 1, observations: 3, sessionIds: ["saved"], conflicts: 2,
      discovered: 7, maxFiles: 4, truncated: true,
    };
    const output = await runCli(["import-jsonl", "--max-files=4"], {}, 1);
    expect(imports).toEqual([{ maxFiles: 4 }]);
    expect(output).toContain("imported 1 file(s), 3 observation(s)");
    expect(output).toContain("Skipped 2 file(s) due to session conflicts");
    expect(output).toContain("--rebind-profile");
    expect(output).toContain("3 of 7 discovered file(s) were skipped by the cap");
  }, 30000);

  it("reports all-conflict results without suggesting expired logs or an exhausted file limit", async () => {
    result = {
      success: false, error: "Session belongs to another profile.", imported: 0, observations: 0,
      conflicts: 1, discovered: 1, truncated: true, traversalCapped: true,
    };
    const output = await runCli(["import-jsonl"], {}, 1);
    expect(output).toContain("imported 0 file(s), 0 observation(s)");
    expect(output).toContain("Skipped 1 file(s) due to session conflicts");
    expect(output).toContain("Session belongs to another profile.");
    expect(output).toContain("Traversal stopped at the safety cap");
    expect(output).not.toMatch(/cleanupPeriodDays|scan cap|exceeds the server's --max-files limit/);
  }, 30000);
});
