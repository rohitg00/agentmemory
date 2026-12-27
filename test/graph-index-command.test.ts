import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runGraphIndexCommand } from "../src/cli/graph-index.js";

afterEach(() => vi.unstubAllGlobals());

describe("graph-index CLI", () => {
  it.each([[], ["status"], ["status", "--json"]].map((args) => ({ args })))("reads status without starting a server or migration ($args)", async ({ args }) => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ state: "needs-migration", action: "migrate" })));
    vi.stubGlobal("fetch", fetch);
    const log = vi.fn();
    expect(await runGraphIndexCommand({ base: "http://127.0.0.1:3211", secret: "private-profile", args, log })).toBe(0);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:3211/agentmemory/graph/index", expect.objectContaining({
      method: "GET", headers: expect.objectContaining({ Authorization: "Bearer private-profile" }),
    }));
    if (args.includes("--json")) expect(JSON.parse(log.mock.calls[0][0])).toHaveProperty("state", "needs-migration");
  });

  it.each([["migrate"], ["migrate", "--allow-legacy-scan=false"], ["status", "--allow-legacy-scan"], ["delete"], ["resume", "--wat"]].map((args) => ({ args })))("rejects unsafe or unknown arguments before any network call ($args)", async ({ args }) => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    expect(await runGraphIndexCommand({ base: "http://localhost:3111", args, log: vi.fn() })).toBe(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requests a read-only page using the selected server and cursor", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ records: [], scanned: 2, nextCursor: null })));
    vi.stubGlobal("fetch", fetch);
    const log = vi.fn();
    expect(await runGraphIndexCommand({ base: "https://example.test", secret: "private-profile",
      args: ["incomplete", "--limit", "2", "--cursor", "a.b.c@5", "--json"], log })).toBe(0);
    expect(fetch).toHaveBeenCalledWith("https://example.test/agentmemory/graph/index/incomplete?limit=2&cursor=a.b.c%405",
      expect.objectContaining({ method: "GET", headers: { Authorization: "Bearer private-profile", Accept: "application/json" } }));
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ records: [], scanned: 2 });
  });

  it.each([
    { flags: ["--instance", "2"], expected: "--instance 2" },
    { flags: ["--port=4111"], expected: "--port 4111" },
    { flags: ["--port", "5111", "--instance=2"], expected: "--port 5111 --instance 2" },
    { flags: ["--instance", "2", "--port=5111"], expected: "--instance 2 --port 5111" },
  ])("keeps endpoint selection and page size in the continuation ($flags)", async ({ flags, expected }) => {
    const data = { scanned: 3, records: [], incompleteRecords: 1, nextCursor: "edges:legacy:b.1" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(data))));
    const log = vi.fn();
    await runGraphIndexCommand({ base: "http://localhost", args: ["incomplete", "--limit", "3", ...flags], log });
    expect(log).toHaveBeenLastCalledWith("Next page: agentmemory graph-index incomplete " + expected + " --limit 3 --cursor edges:legacy:b.1");
  });

  it.each([
    ["--data-dir", "private dir $(unsafe)", "incomplete"],
    ["incomplete", "--cursor", "nodes:legacy:b.1", "--data-dir=private dir $(unsafe)"],
  ].map(args => ({ args })))("keeps credential context without printing a path or a misleading command ($args)", async ({ args }) => {
    const data = { scanned: 1, records: [], incompleteRecords: 1, nextCursor: "edges:legacy:b.1" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(data))));
    const log = vi.fn();
    expect(await runGraphIndexCommand({ base: "http://localhost", args, log })).toBe(0);
    expect(log.mock.calls.at(-1)?.[0]).toMatch(/same --data-dir.*--cursor edges:legacy:b\.1$/);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private dir|unsafe|agentmemory graph-index/);
  });

  it.each([
    { action: [], path: "", method: "GET" },
    { action: ["status"], path: "", method: "GET" },
    { action: ["migrate", "--allow-legacy-scan"], path: "/migrate", method: "POST" },
    { action: ["resume"], path: "/resume", method: "POST" },
  ])("uses the already selected daemon for maintenance with repeated wrapper flags ($action)", async ({ action, path, method }) => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ state: "ready" })));
    vi.stubGlobal("fetch", fetch);
    const args = ["--port", "3111", "--instance=2", ...action, "--port=4111", "--instance", "1"];
    expect(await runGraphIndexCommand({ base: "http://localhost:4111", args, log: vi.fn() })).toBe(0);
    expect(fetch).toHaveBeenCalledWith("http://localhost:4111/agentmemory/graph/index" + path, expect.objectContaining({ method }));
  });

  it("keeps a data directory supplied through the environment in the paging instructions", async () => {
    const home = mkdtempSync(join(tmpdir(), "graph-index-env-"));
    const data = join(home, "private profile");
    const secret = randomUUID();
    const server = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer " + secret) {
        res.writeHead(401).end(JSON.stringify({ error: "missing credential" }));
        return;
      }
      res.end(JSON.stringify({ records: [], scanned: 1, incompleteRecords: 1, nextCursor: "edges:legacy:b.1" }));
    });
    try {
      mkdirSync(data);
      writeFileSync(join(data, "secret"), secret);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const port = (server.address() as { port: number }).port;
      const { stdout } = await promisify(execFile)(process.execPath, [resolve("dist/cli.mjs"), "graph-index", "incomplete", "--port", String(port)], {
        env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, AGENTMEMORY_DATA_DIR: data },
        timeout: 15000,
      });
      expect(stdout).toMatch(/same environment.*--cursor edges:legacy:b\.1/);
      expect(stdout).not.toMatch(/private profile|agentmemory graph-index/);
      expect(stdout).not.toContain(secret);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20000);

  it("flushes an entire JSON page to a pipe before exiting", async () => {
    const home = mkdtempSync(join(tmpdir(), "graph-index-pipe-"));
    const records = Array.from({ length: 100 }, (_, n) => ({ id: String(n) + "\u0001".repeat(1000), reasons: ["name"] }));
    const server = createServer((_, res) => res.end(JSON.stringify({ records })));
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const port = (server.address() as { port: number }).port;
      const { stdout } = await promisify(execFile)(process.execPath, [resolve("dist/cli.mjs"), "graph-index", "incomplete", "--json"], {
        env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, AGENTMEMORY_URL: "http://127.0.0.1:" + port },
        timeout: 15000,
      });
      expect(JSON.parse(stdout).records).toEqual(records);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 20000);

  it.each([["incomplete", "--limit", "0"], ["incomplete", "--limit", "101"], ["incomplete", "--allow-legacy-scan"],
    ["resume", "--cursor", "page"], ["status", "--limit", "4"], ["incomplete", "--cursor"], ["incomplete", "--port", "abc"],
    ["incomplete", "--instance=2", "--instance", "3"], ["--port=3111", "--port", "3211", "incomplete"]].map(args => ({ args })))(
    "rejects invalid diagnostic arguments ($args)", async ({ args }) => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      expect(await runGraphIndexCommand({ base: "http://localhost", args, log: vi.fn() })).toBe(2);
      expect(fetch).not.toHaveBeenCalled();
    });

  it("forwards only explicit discovery consent and preserves the selected endpoint", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ state: "discovering", jobId: "job" }), { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    expect(await runGraphIndexCommand({ base: "https://example.test/memory", secret: "remote", args: ["migrate", "--json", "--allow-legacy-scan", "--instance", "2"], log: vi.fn() })).toBe(0);
    expect(fetch).toHaveBeenCalledWith("https://example.test/memory/agentmemory/graph/index/migrate", expect.objectContaining({
      method: "POST", body: '{"allowLegacyScan":true}',
    }));
  });

  it("resumes sealed work without authorizing a new legacy scan", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ state: "building" }), { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    expect(await runGraphIndexCommand({ base: "http://localhost:3111", args: ["resume"], log: vi.fn() })).toBe(0);
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: "POST", body: '{"allowLegacyScan":false}' });
  });

  it.each([401, 409, 500])("returns nonzero for HTTP %i and JSON diagnostics", async (status) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "refused" }), { status })));
    const log = vi.fn();
    expect(await runGraphIndexCommand({ base: "http://localhost:3111", args: ["status", "--json"], log })).toBe(1);
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ error: "refused", httpStatus: status });
  });

  it("returns machine-readable connection errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const log = vi.fn();
    expect(await runGraphIndexCommand({ base: "http://localhost:3111", args: ["status", "--json"], log })).toBe(1);
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({ error: "offline" });
  });
});
