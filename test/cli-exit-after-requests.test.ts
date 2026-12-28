import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, expect, it } from "vitest";
import { appendSpool, spoolSummary } from "../src/capture/spool.js";

// On Windows, Node aborts when process.exit() follows several fetch() calls, which replaced these exit codes.
let home: string;
let server: Server | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cli-exit-"));
});

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  server = undefined;
  rmSync(home, { recursive: true, force: true });
});

async function serve(listener: RequestListener): Promise<string> {
  server = createServer(listener);
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function runCli(base: string, args: string[]): Promise<{ code: number | null; output: string }> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [resolve("dist/cli.mjs"), ...args], {
      env: {
        PATH: process.env.PATH, HOME: home, USERPROFILE: home, NO_COLOR: "1",
        AGENTMEMORY_URL: base, AGENTMEMORY_CAPTURE_SPOOL_DIR: join(home, "spool"),
      },
      timeout: 15000,
    });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { output += data; });
    child.on("error", reject);
    child.on("close", (code) => done({ code, output }));
  });
}

it.each([
  ["redirects", 302, "refused a redirect"],
  ["returns 404", 404, "returns 404 for /agentmemory/livez"],
])("status exits with 1 when the server %s", async (_name, status, message) => {
  const base = await serve((_req, res) => {
    res.writeHead(status, status === 302 ? { location: "http://127.0.0.1:9/" } : {});
    res.end();
  });
  const { code, output } = await runCli(base, ["status"]);
  expect(output).toContain(message);
  expect(code, output).toBe(1);
}, 20000);

it("capture --drain exits with 0 after it sends several records", async () => {
  const dir = join(home, "spool");
  const eventIds = ["event-0", "event-1", "event-2", "event-3"];
  const received: string[] = [];
  const base = await serve(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && req.url === "/agentmemory/observe") {
      received.push(await text(req));
      res.statusCode = 201;
      res.end(JSON.stringify({ status: "accepted", state: "completed" }));
      return;
    }
    res.end(JSON.stringify({ success: true, items: [] }));
  });
  for (const id of eventIds) {
    appendSpool(base, id, { sessionId: "s", hookType: "post_tool_use" }, "test", { dir });
  }
  const { code, output } = await runCli(base, ["capture", "--drain"]);
  expect(received.map(body => JSON.parse(body).eventId).sort(), output).toEqual(eventIds);
  expect(spoolSummary(base, { dir }).records).toBe(0);
  expect(output).toContain("Drained 4: 4 stored");
  expect(output).toContain("0 still waiting");
  expect(code, output).toBe(0);
}, 20000);
