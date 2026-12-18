#!/usr/bin/env node
// Runs the packed extension in the current Pi release. Nothing here needs a model.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

assert(process.argv[2], "Pass the packed Pi tarball");
const root = mkdtempSync(join(tmpdir(), "agentmemory-pi-gate-"));
const home = join(root, "home");
mkdirSync(home);
const env = { PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8", npm_config_cache: join(root, "cache"), PI_OFFLINE: "1", AGENTMEMORY_SECRET: "release-gate-fixture" };
const received = [];
const server = createServer((request, response) => {
  received.push({ url: request.url, authorization: request.headers.authorization });
  request.resume();
  response.writeHead(200, { "content-type": "application/json" });
  response.end('{"status":"healthy"}');
});
function runPi(url) {
  return new Promise((done) => {
    const child = execFile(join(root, "node_modules/.bin/pi"), ["--mode", "rpc", "--no-session", "--extension", join(root, "node_modules/@agentmemory/pi")], {
      cwd: home,
      env: { ...env, AGENTMEMORY_URL: url },
      timeout: 60_000,
      killSignal: "SIGKILL",
    }, (error, stdout, stderr) => done({ code: error ? error.code : 0, stdout, stderr }));
    child.stdin.on("error", () => {}); // Pi exits without reading when an extension fails to load.
    child.stdin.end('{"type":"get_commands"}\n');
  });
}
try {
  // The extension lists Pi as a peer, so npm installs the current Pi next to it.
  execFileSync("npm", ["install", "--prefix", root, "--ignore-scripts", "--package-lock=false", "--no-audit", "--no-fund", resolve(process.argv[2])], { env, stdio: "inherit", timeout: 300_000 });
  await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  const { port } = server.address();

  const local = await runPi(`http://127.0.0.1:${port}`);
  assert.equal(local.code, 0, `Pi failed with the installed extension: ${local.stderr}`);
  const reply = local.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((message) => message.command === "get_commands");
  const commands = reply.data.commands.map((command) => command.name);
  for (const name of ["agentmemory-status", "skill:remember", "skill:recall"]) assert(commands.includes(name), `Pi does not list ${name}`);
  assert(received.some((request) => request.url === "/agentmemory/session/start"), "The installed extension did not report the session");
  assert(received.every((request) => request.authorization === "Bearer release-gate-fixture"), "A request had no credentials");

  received.length = 0;
  const remote = await runPi(`http://0.0.0.0:${port}`); // This server too, but not a loopback address.
  assert(remote.code > 0, "Pi did not refuse a remote HTTP server"); // A timeout has no exit code.
  assert.match(remote.stderr, /agentmemory: .*Use HTTPS/);
  assert.deepEqual(received, [], "The extension contacted a remote HTTP server");
  console.log("PASS packaged Pi extension: command, skills, session, credentials, HTTPS");
} finally {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(root, { recursive: true, force: true });
}
