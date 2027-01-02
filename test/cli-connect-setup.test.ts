import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { expect, it, onTestFinished } from "vitest";

const nodeId = "mem_m7q2x0yw_a1b2c3d4e5f6";
const project = "agentmemory-setup";
const marker = "amsetup1234567890abcdef12345678";
const receipt = `${marker}:${nodeId}`;
const privateText = "unrelated private memory";

async function fixture(mode: "normal" | "mismatch" | "redirect" | "expired" | "missing-expiry" = "normal", id = nodeId) {
  const secret = randomUUID();
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  let saved = marker;
  const server = createServer(async (req, res) => {
    const body = JSON.parse((await text(req)) || "{}");
    requests.push({ path: `${req.method} ${req.url}`, body });
    res.setHeader("Content-Type", "application/json");
    if (mode === "redirect" && req.url === "/agentmemory/remember") {
      res.writeHead(307, { Location: "/other" }).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${secret}`) {
      res.writeHead(401).end(JSON.stringify({ error: privateText }));
      return;
    }
    if (req.method === "GET" && req.url === `/agentmemory/memories/${id}`) {
      const forgetAfter = mode === "missing-expiry" ? undefined
        : new Date(Date.now() + (mode === "expired" ? -1 : 86_400_000)).toISOString();
      res.end(JSON.stringify({ memory: { id, project, content: saved, forgetAfter } }));
      return;
    }
    if (req.method !== "POST") return res.writeHead(405).end();
    if (req.url === "/agentmemory/remember") {
      saved = body.content;
      res.writeHead(201).end(JSON.stringify({ success: true, memory: { id, project, content: saved }, similarTo: privateText }));
      return;
    }
    const exact = { obsId: id, layer: "memory", title: saved };
    const results = [{ ...exact, obsId: "mem_other" }, { ...exact, title: privateText }];
    results.push(mode === "mismatch" ? { ...exact, layer: "observation" } : exact);
    res.end(JSON.stringify({ results }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function run(args: string[], env: NodeJS.ProcessEnv = {}, settings = "") {
    const home = mkdtempSync(join(tmpdir(), "connect-setup-"));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, ".cursor"));
    mkdirSync(join(home, ".codex"));
    if (settings) {
      mkdirSync(join(home, ".agentmemory"));
      writeFileSync(join(home, ".agentmemory/.env"), settings);
    }
    writeFileSync(join(home, ".codex/config.toml"), "# keep me\n");
    const child = spawn(process.execPath, [resolve("dist/cli.mjs"), "connect", "setup", ...args], {
      cwd: home, timeout: 15000,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NO_COLOR: "1",
        AGENTMEMORY_URL: url, AGENTMEMORY_SECRET: secret, ...env },
    });
    const [[code], stdout, stderr] = await Promise.all([once(child, "close"), text(child.stdout), text(child.stderr)]);
    expect(code).not.toBeNull();
    expect(stdout + stderr).not.toContain(env.AGENTMEMORY_SECRET ?? secret);
    if (env.AGENTMEMORY_WORKSPACE_TOKEN) expect(stdout + stderr).not.toContain(env.AGENTMEMORY_WORKSPACE_TOKEN);
    expect(stdout + stderr).not.toContain(privateText);
    return { code, stdout, stderr, home };
  }
  return { requests, run, url, secret };
}

it("discovers installed clients without touching the daemon or their configuration", async () => {
  const { run, requests } = await fixture();
  const { code, stdout, home } = await run([], { CLAUDE_CONFIG_DIR: join(tmpdir(), randomUUID()) });
  expect(code).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ platform: process.platform, warnings: ["claude-code"], agents: expect.arrayContaining([
    expect.objectContaining({ name: "cursor", autoCapture: "plugin" }),
    expect.objectContaining({ name: "codex", autoCapture: "plugin-or-with-hooks" }),
  ]) });
  expect(requests).toEqual([]);
  expect(readdirSync(join(home, ".cursor"))).toEqual([]);
  expect(readdirSync(join(home, ".codex"))).toEqual(["config.toml"]);
  expect(readFileSync(join(home, ".codex/config.toml"), "utf8")).toBe("# keep me\n");
}, 20000);

it.each([
  nodeId,
  "mem_1798820000000_9f3b19e42d6a49c6be142e20a1462f33",
  "mem_1798820000000_9f3b19e4-2d6a-49c6-be14-2e20a1462f33",
])("saves once and verifies %s from a fresh home without another write", async id => {
  const { run, requests } = await fixture("normal", id);
  const created = await run(["--create-check"]);
  expect(created.code).toBe(0);
  const proof = JSON.parse(created.stdout);
  const content = requests[0].body.content;
  expect(content).toMatch(/^amsetup[0-9a-f]{24}$/);
  expect(proof).toMatchObject({ verified: true, receipt: `${content}:${id}` });
  expect(proof.continuation).toContain(proof.receipt);
  expect(proof.continuation).toContain(id === nodeId ? "raw.githubusercontent.com" : "node dist/cli.mjs");
  const peer = await run(["--verify", proof.receipt]);
  expect(peer.code).toBe(0);
  expect(JSON.parse(peer.stdout)).toMatchObject({ verified: true, receipt: proof.receipt });
  const search = { path: "POST /agentmemory/smart-search", body: { query: content, project, targetLayer: "memory", limit: 3, includeLessons: false } };
  const lookup = { path: `GET /agentmemory/memories/${id}`, body: {} };
  expect(requests).toEqual([
    { path: "POST /agentmemory/remember", body: { project, type: "fact", ttlDays: 1, content } },
    search, lookup, search, lookup,
  ]);
}, 35000);

it.each(["expired", "missing-expiry"] as const)("keeps a matching hit pending when the stored check is %s", async mode => {
  const { run, requests } = await fixture(mode);
  const { code, stderr } = await run(["--verify", receipt]);
  expect(code).toBe(1);
  expect(JSON.parse(stderr)).toMatchObject({ verified: false, receipt });
  expect(requests.map(r => r.path)).toEqual(["POST /agentmemory/smart-search", `GET /agentmemory/memories/${nodeId}`]);
}, 20000);

it("requires the correct ID, marker and memory layer on a single search hit", async () => {
  const { run, requests } = await fixture("mismatch");
  expect((await run(["--verify", receipt])).code).not.toBe(0);
  expect(requests).toMatchObject([{ path: "POST /agentmemory/smart-search", body: { query: marker } }]);
}, 20000);

it("returns a receipt for read-only recovery if the save succeeds but search fails", async () => {
  const { run, requests } = await fixture("mismatch");
  const { code, stderr } = await run(["--create-check"]);
  expect(code).toBe(1);
  expect(JSON.parse(stderr).receipt).toBe(`${requests[0].body.content}:${nodeId}`);
  expect(requests).toHaveLength(2);
}, 20000);

it("does not follow a redirect with the check or its credentials", async () => {
  const { run, requests } = await fixture("redirect");
  expect((await run(["--create-check"])).code).toBe(1);
  expect(requests).toHaveLength(1);
}, 20000);

it("never pairs a custom endpoint and a credential from different sources", async () => {
  const { run, requests, url, secret } = await fixture();
  const args = ["--create-check"];
  expect((await run(args, { AGENTMEMORY_SECRET: undefined }, `AGENTMEMORY_SECRET=${secret}`)).code).toBe(1);
  expect((await run(args, { AGENTMEMORY_URL: undefined }, `AGENTMEMORY_URL=${url}`)).code).toBe(1);
  expect(requests).toEqual([]);
}, 35000);

it("fails without printing the server response or retrying a rejected write", async () => {
  const { run, requests } = await fixture();
  expect((await run(["--create-check"], { AGENTMEMORY_SECRET: randomUUID() })).code).not.toBe(0);
  expect(requests).toMatchObject([{ path: "POST /agentmemory/remember" }]);
}, 20000);

it.each([
  { args: ["--verify", "not-a-receipt"] },
  { args: ["--verify", `${marker}:mem_1798820000000_9f3b19e4-2d6a49c6-be14-2e20a1462f33`] },
  { args: ["--verify", `${marker}:mem_1798820000000_9f3b19e42d6a19c6be142e20a1462f33`] },
  { args: ["--verify", `${marker}:mem_1798820000000_9f3b19e42d6a49c6be142e20a1462f33/extra`] },
  { args: ["--create-check", "--verify", receipt] },
  { args: ["--create-check", "--all"] },
  { args: ["--create-check"], env: { AGENTMEMORY_WORKSPACE_TOKEN: "" } },
  { args: ["--verify", receipt], env: { AGENTMEMORY_WORKSPACE_TOKEN: randomUUID() } },
])("rejects unsafe setup arguments or scope before any request ($args)", async ({ args, env }) => {
  const { run, requests } = await fixture();
  expect((await run(args, env)).code).not.toBe(0);
  expect(requests).toEqual([]);
}, 20000);
