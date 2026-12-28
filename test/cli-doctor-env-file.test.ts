import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "doctor-env-file-"));
  mkdirSync(join(home, ".agentmemory"));
  writeFileSync(join(home, ".agentmemory", ".env"), "AGENTMEMORY_LLM_PROVIDER=anthropic\n");
  writeFileSync(join(home, "custom.env"), "AGENTMEMORY_LLM_PROVIDER=anthropic\nANTHROPIC_API_KEY=sk-ant-real-key-value\n");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function doctorDryRun(extraEnv: Record<string, string>, args: string[] = ["--dry-run"]): Promise<string> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [resolve("dist/cli.mjs"), "doctor", ...args], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        TMPDIR: home,
        AGENTMEMORY_URL: "http://127.0.0.1:1",
        NO_COLOR: "1",
        CI: "1",
        ...extraEnv,
      },
      timeout: 30000,
    });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { output += data; });
    child.on("error", reject);
    child.on("close", () => done(output));
  });
}

it("reads provider keys from AGENTMEMORY_ENV_FILE, the file the daemon loads", async () => {
  rmSync(join(home, ".agentmemory", ".env"));
  const output = await doctorDryRun({ AGENTMEMORY_ENV_FILE: join(home, "custom.env") });
  expect(output).toContain("Dry-run complete");
  expect(output).not.toContain("[env-missing]");
  expect(output).not.toContain("[no-llm-provider-key]");
});

it("never shows the Fix/Skip prompt when CI is set", async () => {
  rmSync(join(home, ".agentmemory", ".env"));
  const output = await doctorDryRun({}, []);
  expect(output).toContain("env-missing");
  expect(output).not.toContain("Fix");
  expect(output).toContain("agentmemory doctor --all");
});

it("reports a chosen provider without its key when only the default env file is read", async () => {
  const output = await doctorDryRun({});
  expect(output).toContain("Dry-run complete");
  expect(output).toContain("[no-llm-provider-key]");
});

it("calls a feature off only when the server says so", async () => {
  let flags: object | null = { provider: "noop", flags: [] };
  const server = createServer((request, response) => {
    const body = { "/agentmemory/health": { status: "healthy" }, "/agentmemory/graph/stats": { totalNodes: 1 }, "/agentmemory/config/flags": flags }[request.url!];
    response.writeHead(body ? 200 : 503, { "content-type": "application/json" });
    response.end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const env = { AGENTMEMORY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  try {
    const answered = await doctorDryRun(env);
    expect(answered).toContain("server: no problems");
    expect(answered).toMatch(/Optional, and off:[\s\S]*○ LLM provider[\s\S]*○ Embedding provider/);
    flags = null;
    const silent = await doctorDryRun(env);
    expect(silent).toContain("server: 1 problem");
    expect(silent).toContain("✗ Optional features");
    expect(silent).not.toContain("Optional, and off:");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it("R17 C4 rejects a missing project value before any doctor requests", async () => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "healthy", flags: [] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    for (const args of [["--dry-run", "--project"], ["--project", "--dry-run"]]) {
      const output = await doctorDryRun({ AGENTMEMORY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, args);
      expect.soft(output).toContain("--project requires a value");
    }
    expect(requests).toEqual([]);
  } finally { server.closeAllConnections(); server.close(); }
}, 30000);

it("passes the selected graph project to the diagnostic endpoint", async () => {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url!);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "healthy", totalNodes: 1, flags: [] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    await doctorDryRun({ AGENTMEMORY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
      ["--dry-run", "--project", "a & b"]);
    expect(paths).toContain("/agentmemory/graph/stats?project=a%20%26%20b");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
