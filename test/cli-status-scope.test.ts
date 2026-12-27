import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WebSocketServer } from "ws";
import { expect, it } from "vitest";

it.each([
  { reported: 8123, expected: 8123 },
  { reported: undefined, expected: 8192 },
  { reported: 0, expected: 8192 },
  { reported: 65536, expected: 8192 },
])("uses the remote status and a usable viewer URL when health reports $reported", async ({ reported, expected }) => {
  const home = mkdtempSync(join(tmpdir(), "status-scope-"));
  const secret = randomUUID();
  const authenticated = new Set<string>();
  const server = createServer((req, res) => {
    if (req.headers.authorization === `Bearer ${secret}`) authenticated.add(req.url!);
    res.setHeader("Content-Type", "application/json");
    const body = {
      "/agentmemory/health": { status: "healthy", version: "remote-fixture", viewerPort: reported },
      "/agentmemory/graph/stats": { totalNodes: 17, totalEdges: 34 },
      "/agentmemory/sessions": { sessions: [{ observationCount: 4 }, { observationCount: 5 }] },
    }[req.url!];
    res.end(JSON.stringify(body ?? {}));
  });
  const ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let localConnections = 0;
  ws.on("connection", socket => { localConnections++; socket.close(); });
  try {
    await Promise.all([
      new Promise<void>(done => server.listen(0, "127.0.0.1", done)),
      new Promise<void>(done => ws.on("listening", done)),
    ]);
    const port = (server.address() as { port: number }).port;
    mkdirSync(join(home, ".agentmemory"));
    writeFileSync(join(home, ".agentmemory/engine-state.json"), JSON.stringify({
      kind: "compose", restPort: port, engineUrl: `ws://127.0.0.1:${(ws.address() as { port: number }).port}`,
      namespace: "local-fixture", file: join(home, "local.yaml"), binPath: "/fixture/iii", logFile: join(home, "local.log"),
    }));
    const result = await new Promise<{ code: number | null; output: string }>((done, reject) => {
      const child = spawn(process.execPath, [resolve("dist/cli.mjs"), "status"], {
        env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, AGENTMEMORY_URL: `http://127.0.0.1:${port}`, AGENTMEMORY_SECRET: secret, III_VIEWER_PORT: "8192", NO_COLOR: "1" },
        timeout: 15000,
      });
      let output = "";
      child.stdout.on("data", data => { output += data; });
      child.stderr.on("data", data => { output += data; });
      child.on("error", reject);
      child.on("close", code => done({ code, output }));
    });
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain("remote-fixture");
    expect(result.output).toContain("17 nodes, 34 edges");
    expect(result.output).toMatch(/Sessions:\s+2\b/);
    expect(result.output).toMatch(/Observations:\s+9\b/);
    expect(authenticated).toContain("/agentmemory/health");
    expect(authenticated).toContain("/agentmemory/sessions");
    expect(result.output).not.toContain(secret);
    expect(result.output).toContain(`http://127.0.0.1:${expected}`);
    expect(localConnections).toBe(0);
    expect(result.output).not.toContain("Compose");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    for (const socket of ws.clients) socket.terminate();
    await new Promise<void>(done => ws.close(() => done()));
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);
