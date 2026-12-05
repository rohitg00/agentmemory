import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  InsecureSecretTransportError,
  bearerHeaders,
  resolveClientSecret,
  secretTransportAllowed,
} from "../src/secret-store.js";
import { hookAuthHeaders, resolveHookEndpoint } from "../src/hooks/_endpoint.js";
import { resetHandleForTests, resolveHandle } from "../src/mcp/rest-proxy.js";
import { createPluginBridge } from "../src/mcp/plugin-bridge.js";
import { FilesystemWatcher, secretTransportAllowed as watcherTransportAllowed } from "../integrations/filesystem-watcher/watcher.mjs";

const LAN = "http://192.168.1.231:47311";
const HTTPS = "https://memory.example.com";
const LOOPBACK = "http://127.0.0.1:3111";
const BEARER = "synthetic-transport-fixture";

let home: string;

function authOf(init?: RequestInit): string | null {
  return new Headers(init?.headers).get("authorization");
}

function recordFetch() {
  const calls: Array<{ url: string; auth: string | null }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), auth: authOf(init) });
    return new Response(JSON.stringify({ tools: [] }), { headers: { "content-type": "application/json" } });
  }));
  return calls;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "am-secret-transport-"));
  mkdirSync(join(home, ".agentmemory"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("AGENTMEMORY_ENV_FILE", join(home, ".agentmemory", ".env"));
  vi.stubEnv("AGENTMEMORY_SECRET", "");
  vi.stubEnv("AGENTMEMORY_URL", "");
  vi.stubEnv("AGENTMEMORY_FORCE_PROXY", "");
  vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL", undefined);
  vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_SECRET", undefined);
  resetHandleForTests();
});

afterEach(() => {
  resetHandleForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("shared secret transport rule", () => {
  it.each([
    [HTTPS, true],
    ["https://192.168.1.231", true],
    [LOOPBACK, true],
    ["http://127.8.9.10:3111", true],
    ["http://localhost:3111", true],
    ["http://[::1]:3111", true],
    [LAN, false],
    ["http://10.0.0.42:3111", false],
    ["http://agentmemory:3111", false],
    ["http://localhost.:3111", false],
    ["http://localhost.evil.com", false],
    ["not a url", false],
  ])("%s allowed=%s in the core and the standalone watcher", (url, allowed) => {
    expect(secretTransportAllowed(url)).toBe(allowed);
    expect(watcherTransportAllowed(url)).toBe(allowed);
  });

  it("refuses an explicit secret for plain HTTP to a LAN host with an actionable message", () => {
    expect(() => resolveClientSecret(LAN, { AGENTMEMORY_SECRET: BEARER })).toThrow(InsecureSecretTransportError);
    expect(() => bearerHeaders(LAN, { AGENTMEMORY_SECRET: BEARER })).toThrow(
      /plain HTTP to http:\/\/192\.168\.1\.231:47311\. Use an https:\/\/ AGENTMEMORY_URL, or reach the server through a loopback address/,
    );
  });

  it("never echoes an unparseable URL, which may hold credentials", () => {
    const error = new InsecureSecretTransportError("http://user:url-password@[bad");
    expect(error.message).not.toContain("url-password");
    expect(error.message).toContain("plain HTTP to AGENTMEMORY_URL.");
  });

  it("keeps the secret for HTTPS and loopback, and sends nothing without a secret", () => {
    expect(bearerHeaders(HTTPS, { AGENTMEMORY_SECRET: BEARER })).toEqual({ Authorization: `Bearer ${BEARER}` });
    expect(bearerHeaders(LOOPBACK, { AGENTMEMORY_SECRET: BEARER })).toEqual({ Authorization: `Bearer ${BEARER}` });
    expect(bearerHeaders(LAN, {})).toEqual({});
  });
});

describe("hooks", () => {
  it("block a plain-HTTP LAN URL without resolving or sending the secret", () => {
    const endpoint = resolveHookEndpoint({ AGENTMEMORY_URL: LAN, AGENTMEMORY_SECRET: BEARER });
    expect(endpoint).toMatchObject({ url: LAN, secret: "", blocked: true });
    expect(hookAuthHeaders(endpoint)).not.toHaveProperty("Authorization");
  });

  it("send the secret to HTTPS and loopback", () => {
    for (const url of [HTTPS, LOOPBACK]) {
      const endpoint = resolveHookEndpoint({ AGENTMEMORY_URL: url, AGENTMEMORY_SECRET: BEARER });
      expect(hookAuthHeaders(endpoint)["Authorization"]).toBe(`Bearer ${BEARER}`);
    }
  });
});

describe("MCP rest proxy", () => {
  it("fails before any request when the secret would cross plain HTTP to a LAN host", async () => {
    const calls = recordFetch();
    vi.stubEnv("AGENTMEMORY_URL", LAN);
    vi.stubEnv("AGENTMEMORY_SECRET", BEARER);
    await expect(resolveHandle()).rejects.toThrow(InsecureSecretTransportError);
    vi.stubEnv("AGENTMEMORY_FORCE_PROXY", "1");
    const handle = await resolveHandle();
    if (handle.mode !== "proxy") throw new Error("expected proxy mode");
    await expect(handle.call("/agentmemory/sessions")).rejects.toThrow(InsecureSecretTransportError);
    expect(calls).toEqual([]);
  });

  it.each([HTTPS, LOOPBACK])("still authenticates to %s", async (url) => {
    const calls = recordFetch();
    vi.stubEnv("AGENTMEMORY_URL", url);
    vi.stubEnv("AGENTMEMORY_SECRET", BEARER);
    const handle = await resolveHandle();
    if (handle.mode !== "proxy") throw new Error("expected proxy mode");
    await handle.call("/agentmemory/sessions");
    expect(calls.map((c) => c.auth)).toEqual([`Bearer ${BEARER}`, `Bearer ${BEARER}`]);
  });

  it("keeps a no-secret LAN server working", async () => {
    const calls = recordFetch();
    vi.stubEnv("AGENTMEMORY_URL", LAN);
    const handle = await resolveHandle();
    if (handle.mode !== "proxy") throw new Error("expected proxy mode");
    await handle.call("/agentmemory/sessions");
    expect(calls).toEqual([
      { url: `${LAN}/agentmemory/livez`, auth: null },
      { url: `${LAN}/agentmemory/sessions`, auth: null },
    ]);
  });
});

describe("plugin bridge", () => {
  it("refuses to start with a secret and a plain-HTTP LAN URL", () => {
    const calls = recordFetch();
    vi.stubEnv("AGENTMEMORY_URL", LAN);
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENTMEMORY_SECRET", BEARER);
    expect(() => createPluginBridge()).toThrow(InsecureSecretTransportError);
    expect(calls).toEqual([]);
  });

  it.each([HTTPS, LOOPBACK])("authenticates to %s", async (url) => {
    const calls = recordFetch();
    vi.stubEnv("AGENTMEMORY_URL", url);
    vi.stubEnv("AGENTMEMORY_SECRET", BEARER);
    await createPluginBridge()("tools/list", {});
    expect(calls.map((c) => c.auth)).toEqual([`Bearer ${BEARER}`]);
  });

  it("keeps a no-secret LAN server working", async () => {
    const calls = recordFetch();
    vi.stubEnv("AGENTMEMORY_URL", LAN);
    await createPluginBridge()("tools/list", {});
    expect(calls).toEqual([{ url: `${LAN}/agentmemory/mcp/tools`, auth: null }]);
  });
});

describe("filesystem watcher", () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const event = { hookType: "post_tool_use", sessionId: "s", data: {} };

  it("refuses to start with a secret and a plain-HTTP LAN URL", () => {
    const calls = recordFetch();
    expect(() => new FilesystemWatcher({ roots: [home], baseUrl: LAN, secret: BEARER, logger })).toThrow(
      /Refusing to send AGENTMEMORY_SECRET over plain HTTP to http:\/\/192\.168\.1\.231:47311/,
    );
    expect(calls).toEqual([]);
  });

  it.each([HTTPS, LOOPBACK])("authenticates to %s", async (url) => {
    const calls = recordFetch();
    await new FilesystemWatcher({ roots: [home], baseUrl: url, secret: BEARER, logger }).emit(event);
    expect(calls.map((c) => c.auth)).toEqual([`Bearer ${BEARER}`]);
  });

  it("keeps a no-secret LAN server working", async () => {
    const calls = recordFetch();
    await new FilesystemWatcher({ roots: [home], baseUrl: LAN, logger }).emit(event);
    expect(calls).toEqual([{ url: `${LAN}/agentmemory/observe`, auth: null }]);
  });
});

describe("OpenCode capture plugin", () => {
  async function sessionCreated(url: string, bearer: string) {
    vi.stubEnv("AGENTMEMORY_URL", url);
    vi.stubEnv("AGENTMEMORY_SECRET", bearer);
    const calls = recordFetch();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.resetModules();
    const { AgentmemoryCapturePlugin } = await import("../plugin/opencode/agentmemory-capture.js");
    const hooks = await AgentmemoryCapturePlugin({ worktree: home } as never);
    await hooks.event?.({ event: { type: "session.created", properties: { info: { id: "ses_transport", directory: home } } } } as never);
    const messages = error.mock.calls.map((args) => String(args[0]));
    error.mockRestore();
    return { calls, messages };
  }

  it("sends nothing and says why when the secret would cross plain HTTP to a LAN host", async () => {
    const { calls, messages } = await sessionCreated(LAN, BEARER);
    expect(calls).toEqual([]);
    expect(messages.some((m) => m.includes("Refusing to send AGENTMEMORY_SECRET over plain HTTP to http://192.168.1.231:47311."))).toBe(true);
  });

  it("does not log URL credentials in the refusal", async () => {
    const { messages } = await sessionCreated("http://user:url-password@192.168.1.231:47311/base?q=1", BEARER);
    expect(messages.join("\n")).not.toMatch(/user|url-password|base|q=1/);
  });

  it.each([HTTPS, LOOPBACK])("authenticates to %s", async (url) => {
    const { calls } = await sessionCreated(url, BEARER);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.auth === `Bearer ${BEARER}`)).toBe(true);
  });

  it("keeps a no-secret LAN server working", async () => {
    const { calls } = await sessionCreated(LAN, "");
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.url.startsWith(LAN) && c.auth === null)).toBe(true);
  });
});

describe("CLI", () => {
  async function status(host: string, bearer: string, command: string[] = ["status"]) {
    const auth: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      auth.push(req.headers.authorization);
      res.setHeader("Content-Type", "application/json");
      res.end("{}");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as { port: number }).port;
    try {
      const result = await new Promise<{ code: number | null; output: string }>((done, reject) => {
        const child = spawn(process.execPath, [resolve("dist/cli.mjs"), ...command], {
          env: {
            PATH: process.env.PATH, HOME: home, USERPROFILE: home, NO_COLOR: "1", CI: "1",
            AGENTMEMORY_URL: `http://${host}:${port}`, AGENTMEMORY_SECRET: bearer,
          },
          timeout: 45000,
        });
        let output = "";
        child.stdout.on("data", (data) => { output += data; });
        child.stderr.on("data", (data) => { output += data; });
        child.on("error", reject);
        child.on("close", (code) => done({ code, output }));
      });
      return { ...result, auth };
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }

  it.each([
    { AGENTMEMORY_URL: "${AGENTMEMORY_URL}" },
    { AGENTMEMORY_URL: LAN, CLAUDE_PLUGIN_OPTION_AGENTMEMORY_URL: HTTPS },
  ])("leaves the mcp command to the proxy's own URL resolution: %o", async (urls) => {
    const child = spawn(process.execPath, [resolve("dist/cli.mjs"), "mcp"], {
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NO_COLOR: "1", AGENTMEMORY_SECRET: BEARER, ...urls },
    });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { output += data; });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`);
    try {
      await vi.waitFor(() => expect(output).toContain('"id":1'), { timeout: 15000, interval: 100 });
      expect(output).not.toContain("Refusing to send AGENTMEMORY_SECRET");
    } finally {
      const exited = new Promise((done) => child.once("exit", done));
      child.kill();
      await exited;
    }
  }, 20000);

  it("exits with an actionable error and sends nothing when the secret would cross plain HTTP", async () => {
    const result = await status("0.0.0.0", BEARER);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain("Refusing to send AGENTMEMORY_SECRET over plain HTTP");
    expect(result.output).toContain("Use an https:// AGENTMEMORY_URL");
    expect(result.auth).toEqual([]);
  }, 20000);

  it("doctor reports the refusal and still runs its local diagnostics", async () => {
    const result = await status("0.0.0.0", BEARER, ["doctor", "--dry-run"]);
    expect(result.output).toContain("Secret transport");
    expect(result.output).toContain("Refusing to send AGENTMEMORY_SECRET over plain HTTP");
    expect(result.output).toContain("[env-missing]");
    expect(result.auth.filter(Boolean)).toEqual([]);
  }, 60000);

  it("authenticates every request to a loopback URL", async () => {
    const result = await status("127.0.0.1", BEARER);
    const sent = result.auth.filter(Boolean);
    expect(sent.length, result.output).toBeGreaterThan(0);
    expect(sent.every((value) => value === `Bearer ${BEARER}`)).toBe(true);
  }, 20000);

  it.skipIf(process.platform === "win32")("keeps a no-secret non-loopback server working", async () => {
    writeFileSync(join(home, ".agentmemory", "secret"), "stored-value-must-stay-local\n");
    const result = await status("0.0.0.0", "");
    expect(result.auth.length, result.output).toBeGreaterThan(0);
    expect(result.auth.every((value) => value === undefined)).toBe(true);
  }, 20000);
});
