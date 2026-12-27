import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

type Call = { path: string; body: Record<string, unknown>; authenticated: boolean };

it.skipIf(process.platform === "win32")("never treats the checkout as a private home when HOME is blank or relative", async () => {
  for (const home of ["", "."]) {
    const calls: string[] = [];
    const respond = ({ path }: Call) => calls.push(path);
    await expect(cli(["status"], respond, home)).rejects.toMatchObject({
      code: 1, stderr: expect.stringMatching(/absolute home directory/i),
    });
    expect(calls).toEqual([]);
    const { output } = await cli(["--version"], respond, home);
    expect(output.trim()).toMatch(/^\d+\.\d+\.\d+/);
  }
}, 20_000);

async function cli(args: string[], respond: (call: Call) => unknown, userHome?: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cli-contract-")));
  const secret = randomUUID();
  const calls: Call[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const call = {
      path: req.url!,
      body: text ? JSON.parse(text) : {},
      authenticated: req.headers.authorization === `Bearer ${secret}`,
    };
    calls.push(call);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(call.path === "/agentmemory/livez" ? { viewerSkipped: true } : respond(call)));
  });
  try {
    server.listen(0, "localhost");
    await once(server, "listening");
    const port = String((server.address() as AddressInfo).port);
    const bin = resolve("dist/cli.mjs");
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [bin, ...args, "--port", port], {
      cwd: home, timeout: 15_000,
      env: { PATH: process.env.PATH, HOME: userHome ?? home, USERPROFILE: userHome ?? home, AGENTMEMORY_SECRET: secret, NO_COLOR: "1" },
    });
    expect(stdout + stderr).not.toContain(secret);
    return { calls, home, output: stdout + stderr };
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    rmSync(home, { recursive: true, force: true });
  }
}

it("keeps flags out of the import path and warns about an empty import", async () => {
  const { calls, home, output } = await cli(
    ["import-jsonl", "--data-dir", "state", "--max-files", "2", "sessions"],
    () => ({ success: true, imported: 0, observations: 0, sessionIds: [] }),
  );
  const imports = calls.filter(c => c.path === "/agentmemory/replay/import-jsonl");
  expect(imports).toHaveLength(1);
  expect(imports[0].authenticated).toBe(true);
  expect(imports[0].body).toEqual({ path: join(home, "sessions"), maxFiles: 2 });
  expect(output).toMatch(/no valid JSONL/i);
}, 20_000);

it("treats a 200 response without a success flag as a failed import", async () => {
  await expect(cli(["import-jsonl", "--max-files=5"], () => ({ imported: 4 })))
    .rejects.toMatchObject({ code: 1, stdout: expect.stringMatching(/missing success/i) });
}, 20_000);

it.each([["--max-files=2oops"], ["--max-files", "1.5"], ["--max-files"]])(
  "rejects an invalid import limit before scanning (case %#)",
  async (...flags) => {
    const requests: string[] = [];
    await expect(cli(["import-jsonl", ...flags], call => requests.push(call.path)))
      .rejects.toMatchObject({ code: 1, stdout: expect.stringMatching(/--max-files.*positive integer/i) });
    expect(requests).toEqual([]);
  },
  20_000,
);

it("keeps the demo in one project and waits for its own sessions to become searchable", async () => {
  let sessionId: unknown;
  let searches = 0;
  const { calls } = await cli(["demo"], ({ path, body }) => {
    if (path === "/agentmemory/session/start") sessionId = body.sessionId;
    if (path === "/agentmemory/smart-search") {
      return { results: ++searches === 1 ? [] : [{ sessionId, title: "demo" }] };
    }
    return { success: true };
  });
  const start = calls.find(c => c.path === "/agentmemory/session/start")!;
  const { project } = start.body;
  expect(project).toMatch(/\S/);
  const writes = calls.filter(c => c.path === "/agentmemory/observe");
  expect(writes.length).toBeGreaterThan(0);
  for (const call of writes) expect(call).toMatchObject({ authenticated: true, body: { project, cwd: project } });
  const queries = calls.filter(c => c.path === "/agentmemory/smart-search");
  expect(queries[0].body.project).toBe(project);
  expect(queries.slice(1).some(q => q.body.query === queries[0].body.query)).toBe(true);
}, 20_000);
