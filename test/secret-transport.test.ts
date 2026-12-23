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
import { appendSpool, retainSent, spoolSummary } from "../src/capture/spool.js";
import { runCaptureCommand } from "../src/cli/capture.js";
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
    expect(init?.redirect).toBe("error");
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
    expect(bearerHeaders(HTTPS, {})).toEqual({});
    expect(() => bearerHeaders(LAN, {})).toThrow(InsecureSecretTransportError);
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

  it("refuses remote HTTP even without a secret", async () => {
    const calls = recordFetch();
    vi.stubEnv("AGENTMEMORY_URL", LAN);
    await expect(resolveHandle()).rejects.toThrow(InsecureSecretTransportError);
    expect(calls).toEqual([]);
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

  it("refuses remote HTTP even without a secret", () => {
    const calls = recordFetch();
    vi.stubEnv("AGENTMEMORY_URL", LAN);
    expect(() => createPluginBridge()).toThrow(InsecureSecretTransportError);
    expect(calls).toEqual([]);
  });
});

describe("HTTP spool migration", () => {
  const args = ["--drain", "--from-url", LAN, "--json"];

  it.each([HTTPS, LOOPBACK])("replays only the selected queue to %s", async base => {
    vi.stubEnv("AGENTMEMORY_URL", base);
    const other = "http://other.example:3111";
    for (const url of [LAN, other]) {
      appendSpool(url, "evt-00000001", { sessionId: "s", data: { id: "fixture" } }, "unreachable", { dir: home });
    }
    const calls = recordFetch();
    const options = { base, secret: BEARER, dirs: [home], log: vi.fn() };
    expect(await runCaptureCommand({ ...options, args: ["--from-url", LAN] })).toBe(0);
    expect(spoolSummary(LAN, { dir: home }).records).toBe(1);
    expect(await runCaptureCommand({ ...options, args })).toBe(0);
    expect(calls.map(c => c.url)).toEqual([
      base + "/agentmemory/capture?limit=20", base + "/agentmemory/observe", base + "/agentmemory/capture?limit=20",
    ]);
    expect(calls.every(c => c.auth === "Bearer " + BEARER)).toBe(true);
    expect(spoolSummary(LAN, { dir: home }).records).toBe(0);
    expect(spoolSummary(other, { dir: home }).records).toBe(1);
  });

  it("migrates a full queue on the same host and port without growing it or replaying the new boot's copies", async () => {
    const base = LAN.replace("http:", "https:");
    vi.stubEnv("AGENTMEMORY_URL", base);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
    const ids = ["evt-first", "evt-second", "evt-third", "evt-fourth"];
    for (const eventId of ids) {
      const body = { pad: "" };
      const line = { v: 1, eventId, spooledAt: new Date().toISOString(), reason: "unreachable", attempts: 0, body };
      body.pad = "x".repeat(16384 - Buffer.byteLength(JSON.stringify(line)) - 1);
      expect(appendSpool(LAN, eventId, body, line.reason, { dir: home }).spooled).toBe(true);
    }
    expect(spoolSummary(LAN, { dir: home }).bytes).toBe(65536);
    const mark = { bootId: "currentBoot", durableAfterMs: 60000 };
    const sent: string[] = [];
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (target: string, init: RequestInit) => {
      requests.push(target);
      if (!init.body) return Response.json({ capture: { durability: mark } });
      sent.push(JSON.parse(String(init.body)).eventId);
      return Response.json(mark, { status: 202 });
    });
    const options = { base, dirs: [home], args, log: vi.fn() };
    await runCaptureCommand(options);
    await runCaptureCommand(options);
    expect(sent).toEqual(ids);
    expect(requests.every(target => new URL(target).origin === base)).toBe(true);
    const summary = spoolSummary(base, { dir: home });
    expect(summary).toMatchObject({ records: 0, retained: 4 });
    expect(summary.retainedBytes).toBeLessThanOrEqual(65536);
  });

  it("keeps the record limit on same-file migrations when the new server lacks boot status", async () => {
    const base = LAN.replace("http:", "https:");
    vi.stubEnv("AGENTMEMORY_URL", base);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "131072");
    const mark = { bootId: "oldServer", durableAfterMs: 60000 };
    retainSent(LAN, "evt-large", { data: "x".repeat(20000) }, mark, { dir: home });
    retainSent(LAN, "evt-small", {}, mark, { dir: home });
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
    const calls = recordFetch();
    await runCaptureCommand({ base, dirs: [home], args, log: vi.fn() });
    expect(calls.filter(c => c.url.endsWith("/observe")).map(c => c.url)).toEqual([base + "/agentmemory/observe"]);
    expect(spoolSummary(LAN, { dir: home }).records).toBe(1);
  });

  it("moves retained copies from both spool folders using their original IDs only on explicit drain", async () => {
    vi.stubEnv("AGENTMEMORY_URL", HTTPS);
    const dirs = [home, join(home, "legacy")];
    const options = { base: HTTPS, secret: BEARER, dirs, log: vi.fn() };
    for (const [i, dir] of dirs.entries()) {
      expect(retainSent(LAN, `evt-retained-${i}`, { sessionId: "s" },
        { bootId: "oldServer", durableAfterMs: 60000 }, { dir })).toBe(true);
    }
    const requests: string[] = [];
    const ids: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push(url);
      if (!init.body) return Response.json({});
      ids.push(JSON.parse(String(init.body)).eventId);
      return Response.json({ bootId: "newServer", durableAfterMs: 60000 }, { status: 202 });
    });
    await runCaptureCommand({ ...options, args: ["--from-url", LAN] });
    expect(ids).toEqual([]);
    for (const dir of dirs) expect(spoolSummary(LAN, { dir }).retained).toBe(1);
    await runCaptureCommand({ ...options, args });
    await runCaptureCommand({ ...options, args });
    expect(ids).toEqual(["evt-retained-0", "evt-retained-1"]);
    expect(requests.every(url => new URL(url).origin === HTTPS)).toBe(true);
    for (const dir of dirs) expect(spoolSummary(LAN, { dir })).toMatchObject({ retained: 0, records: 0 });
    expect(spoolSummary(HTTPS, { dir: home }).retained).toBe(2);
  });

  it("keeps a recoverable copy if the destination refuses a migration", async () => {
    vi.stubEnv("AGENTMEMORY_URL", HTTPS);
    retainSent(LAN, "evt-retry", {}, { bootId: "oldServer", durableAfterMs: 5000 }, { dir: home });
    vi.stubGlobal("fetch", async () => new Response(null, { status: 401 }));
    await runCaptureCommand({ base: HTTPS, dirs: [home], args, log: vi.fn() });
    expect(spoolSummary(LAN, { dir: home })).toMatchObject({ records: 1, retained: 0 });
  });

  it("leaves the old queue untouched while recovery storage is disabled", async () => {
    vi.stubEnv("AGENTMEMORY_URL", HTTPS);
    const calls = recordFetch();
    appendSpool(LAN, "evt-old", {}, "unreachable", { dir: home });
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL", "false");
    expect(await runCaptureCommand({ base: HTTPS, args, dirs: [home], log: vi.fn() })).toBe(1);
    expect(calls).toEqual([]);
    expect(spoolSummary(LAN, { dir: home }).records).toBe(1);
  });

  it("defers oversized recovery copies without blocking the rest of a migration", async () => {
    vi.stubEnv("AGENTMEMORY_URL", HTTPS);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "1048576");
    const mark = { bootId: "oldServer", durableAfterMs: 5000 };
    expect(retainSent(LAN, "evt-large", { data: "x".repeat(20000) }, mark, { dir: home })).toBe(true);
    expect(retainSent(LAN, "evt-small", {}, mark, { dir: home })).toBe(true);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
    const ids: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (init.body) ids.push(JSON.parse(String(init.body)).eventId);
      return Response.json({ ...mark, bootId: "newServer" }, { status: 202 });
    });
    const options = { base: HTTPS, dirs: [home], args, log: vi.fn() };
    await runCaptureCommand(options);
    expect(spoolSummary(LAN, { dir: home }).records).toBe(1);
    expect(ids).toEqual(["evt-small"]);
    expect(JSON.parse(options.log.mock.calls[0][0]).drain.error).toContain("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES");
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "1048576");
    await runCaptureCommand(options);
    expect(spoolSummary(LAN, { dir: home }).records).toBe(0);
    expect(ids).toEqual(["evt-small", "evt-large"]);
    expect(spoolSummary(HTTPS, { dir: home }).retained).toBe(2);
  });

  it("requires an explicit secure destination and rejects malformed selectors without logging them", async () => {
    const calls = recordFetch();
    const log = vi.fn();
    for (const [base, configured, source] of [
      [HTTPS, "", LAN], [LAN, LAN, LAN], [HTTPS, HTTPS, "http://private-value@example.test"],
      [HTTPS, HTTPS, ""], [HTTPS, HTTPS, "http://localhost:3111"],
    ]) {
      vi.stubEnv("AGENTMEMORY_URL", configured);
      expect(await runCaptureCommand({ base, args: ["--drain", "--from-url", source], log })).toBe(1);
    }
    expect(calls).toEqual([]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-value");
  });
});

describe("filesystem watcher", () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const event = { hookType: "post_tool_use", sessionId: "s", data: {} };

  it.each(["", BEARER])("redacts malformed watcher URLs (secret %s)", secret => {
    const bad = "http://user:private-value@[bad";
    const create = () => new FilesystemWatcher({ baseUrl: bad, secret, logger });
    expect(create).toThrow("invalid or insecure URL");
    expect(create).not.toThrow("private-value");
  });

  it("refuses to start with a secret and a plain-HTTP LAN URL", () => {
    const calls = recordFetch();
    expect(() => new FilesystemWatcher({ roots: [home], baseUrl: LAN, secret: BEARER, logger })).toThrow(
      "invalid or insecure URL",
    );
    expect(calls).toEqual([]);
  });

  it.each([HTTPS, LOOPBACK])("authenticates to %s", async (url) => {
    const calls = recordFetch();
    await new FilesystemWatcher({ roots: [home], baseUrl: url, secret: BEARER, logger }).emit(event);
    expect(calls.map((c) => c.auth)).toEqual([`Bearer ${BEARER}`]);
  });

  it("refuses remote HTTP even without a secret", () => {
    const calls = recordFetch();
    expect(() => new FilesystemWatcher({ roots: [home], baseUrl: LAN, logger })).toThrow("https://");
    expect(calls).toEqual([]);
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
    expect(messages.some((m) => m.includes("Refusing to send memory data or credentials over plain HTTP to http://192.168.1.231:47311."))).toBe(true);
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

  it("refuses remote HTTP even without a secret", async () => {
    const { calls } = await sessionCreated(LAN, "");
    expect(calls).toEqual([]);
  });
});

describe("CLI", () => {
  async function status(host: string, bearer: string, command: string[] = ["status"], redirect = false) {
    const auth: Array<string | undefined> = [];
    const paths: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      auth.push(req.headers.authorization);
      paths.push(req.url);
      if (redirect && req.url !== "/redirect-target") res.writeHead(307, { Location: "/redirect-target" });
      else res.setHeader("Content-Type", "application/json");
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
      return { ...result, auth, paths };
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
      expect(output).not.toContain("Refusing to send memory data or credentials");
    } finally {
      const exited = new Promise((done) => child.once("exit", done));
      child.kill();
      await exited;
    }
  }, 20000);

  it("exits with an actionable error and sends nothing when the secret would cross plain HTTP", async () => {
    const result = await status("0.0.0.0", BEARER);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain("Refusing to send memory data or credentials over plain HTTP");
    expect(result.output).toContain("Use an https:// AGENTMEMORY_URL");
    expect(result.auth).toEqual([]);
  }, 20000);

  it("doctor refuses up front instead of running repairs against a refused target", async () => {
    const result = await status("0.0.0.0", BEARER, ["doctor", "--all"]);
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain("Refusing to send memory data or credentials over plain HTTP");
    expect(result.auth).toEqual([]);
  }, 60000);

  it("identifies refused worker redirects without contacting their target", async () => {
    const result = await status("127.0.0.1", BEARER, ["status"], true);
    expect(result.code).toBe(1);
    expect(result.output).toMatch(/refused a redirect/i);
    expect(result.output).toContain("AGENTMEMORY_URL");
    expect(result.paths.sort()).toEqual(["/", "/agentmemory/health", "/agentmemory/livez"]);
  }, 20000);

  it("authenticates every request to a loopback URL", async () => {
    const result = await status("127.0.0.1", BEARER);
    const sent = result.auth.filter(Boolean);
    expect(sent.length, result.output).toBeGreaterThan(0);
    expect(sent.every((value) => value === `Bearer ${BEARER}`)).toBe(true);
  }, 20000);

  it("blocks remote HTTP without a credential", async () => {
    writeFileSync(join(home, ".agentmemory", "secret"), "stored-value-must-stay-local\n");
    const result = await status("0.0.0.0", "");
    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain("https://");
    expect(result.auth).toEqual([]);
  }, 20000);
});
