import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { client } from "./http.mjs";

export async function checkCli(server) {
  const { api } = client(server);
  const cli = resolve("dist/cli.mjs");
  const cwd = mkdtempSync(join(tmpdir(), "am-cli-"));
  const env = {
    HOME: cwd, TMPDIR: cwd, PATH: "/usr/local/bin:/usr/bin:/bin", NO_COLOR: "1", CI: "1",
    AGENTMEMORY_CREDENTIAL_MODE: "explicit", AGENTMEMORY_DATA_DIR: cwd,
    AGENTMEMORY_URL: new URL(server.base).origin, AGENTMEMORY_SECRET: server.secret,
    AGENTMEMORY_FORCE_PROXY: "1", AGENT_ID: "ada",
  };
  const mcp = new Client({ name: "native-cli-test", version: "1" });
  try {
    const scope = { project: "cli-test", agentId: "ada" };
    const { memory } = await api("/remember", { ...scope, content: "Amber ticket deployment." }, 201);
    const { counts } = await api("/counts");
    assert(counts.latestMemories > 0);
    assert.deepEqual(await api("/memories?count=true&project=cli-test&agentId=ada"), { total: 1, latestCount: 1 });
    assert.deepEqual(await api("/memories?count=true&project=cli-test&agentId=ben"), { total: 0, latestCount: 0 });
    const status = execFileSync(process.execPath, [cli, "status"], { cwd, env, encoding: "utf8", timeout: 15000 });
    assert(status.includes("Connected") && status.includes(env.AGENTMEMORY_URL));
    assert.equal(Number(status.match(/Memories:\s+(\d+)/)?.[1]), counts.latestMemories);
    assert.equal(Number(status.match(/Sessions:\s+(\d+)/)?.[1]), counts.sessions);
    await mcp.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, "mcp"], cwd, env, stderr: "ignore",
    }));
    const { tools } = await mcp.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), (await api("/mcp/tools")).tools.map(t => t.name).sort());
    const recall = await mcp.callTool({ name: "memory_recall", arguments: { ...scope, query: "amber" } });
    assert(!recall.isError);
    assert(recall.content[0].text.includes(memory.id));
    const cliJson = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8", timeout: 15000 }));
    const proof = cliJson("connect", "setup", "--create-check");
    const verified = cliJson("connect", "setup", "--verify", proof.receipt);
    assert(proof.verified && verified.verified && verified.receipt === proof.receipt);
    const check = await mcp.callTool({
      name: "memory_smart_search", arguments: { query: proof.marker, project: "agentmemory-setup", targetLayer: "memory" },
    });
    assert(!check.isError);
    assert(JSON.parse(check.content[0].text).results.some(r => r.obsId === proof.id && r.title === proof.marker));
    const { state } = cliJson("graph-index", "status", "--json");
    assert(state && state === (await api("/graph/index")).state);
    assert.equal(cliJson("capture", "--json").server.capture.inbox.pending, 0);
    const compressed = cliJson("compression", "--project", "hook-project", "--json");
    assert.equal(compressed.scannedObservations, 8);
    assert.equal(compressed.dryRun, true);
    return ["status", "mcp", "graph-index", "capture", "compression"];
  } finally {
    await mcp.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}
