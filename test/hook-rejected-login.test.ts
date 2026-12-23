import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const scriptsDir = join(__dirname, "..", "plugin", "scripts");
const cases: Array<[string, Record<string, string>, number]> = [
  ["session-start", {}, 1],
  ["session-start", { AGENTMEMORY_INJECT_CONTEXT: "true" }, 1],
  ["pre-tool-use", { AGENTMEMORY_INJECT_CONTEXT: "true" }, 1],
  ["pre-compact", { AGENTMEMORY_INJECT_CONTEXT: "true" }, 1],
  ["pre-compact", { CLAUDE_MEMORY_BRIDGE: "true" }, 1],
  ["pre-compact", { CLAUDE_MEMORY_BRIDGE: "true", AGENTMEMORY_INJECT_CONTEXT: "true" }, 2],
  ["post-tool-use", {}, 1],
];

let server: Server;
let home: string;
let status: number;
let requests: number;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "agentmemory-login-"));
  requests = 0;
  server = createServer((req, res) => {
    requests++;
    req.resume();
    req.on("end", () => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function runHook(hook: string, extra: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(AGENTMEMORY_|CLAUDE_|XDG_)/i.test(key)),
  );
  const child = spawn(process.execPath, [join(scriptsDir, `${hook}.mjs`)], {
    cwd: home,
    env: {
      ...env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      AGENTMEMORY_DATA_DIR: join(home, ".agentmemory"),
      AGENTMEMORY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      ...extra,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(JSON.stringify({
    session_id: "ses_login",
    cwd: home,
    tool_name: "Read",
    tool_input: { file_path: join(home, "a.ts") },
    tool_response: "ok",
  }));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("hooks report a rejected login (#1331)", () => {
  it.each(cases)("%s %o names the secret once and still exits 0", async (hook, extra, expected) => {
    status = 401;
    const { code, stdout, stderr } = await runHook(hook, extra);
    expect(requests).toBe(expected);
    expect(code).toBe(0);
    expect(stdout).toBe("");
    expect(stderr.match(/HTTP 401.*AGENTMEMORY_SECRET/g)).toHaveLength(1);
  });

  it.each(cases)("%s %o stays quiet when the server accepts the request", async (hook, extra, expected) => {
    status = 201;
    const { code, stdout, stderr } = await runHook(hook, extra);
    expect(requests).toBe(expected);
    expect(code).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });
});
