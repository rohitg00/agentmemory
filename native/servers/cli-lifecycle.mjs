import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { client } from "./http.mjs";

async function run(home, port, command, { status = 0, prompts = [] } = {}) {
  // Deny child processes and limit writes to this invocation's disposable home.
  const supported = process.allowedNodeEnvironmentFlags;
  const flags = [
    supported.has("--permission") ? "--permission" : "--experimental-permission",
    "--allow-fs-read=" + resolve("."), "--allow-fs-read=" + home, "--allow-fs-write=" + home,
  ];
  if (command !== "stop" && supported.has("--no-experimental-fetch")) flags.push("--no-experimental-fetch");
  const child = spawn(process.execPath, [
    ...flags, resolve("dist/cli.mjs"), command, "--port", String(port),
    ...(command === "remove" ? ["--keep-data"] : []),
  ], {
    cwd: home, timeout: 15_000, killSignal: "SIGKILL",
    env: {
      HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      TMPDIR: home, TEMP: home, TMP: home, PATH: join(home, "empty"), CI: "1", NO_COLOR: "1",
      AGENTMEMORY_DATA_DIR: join(home, "data"),
    },
  });
  let output = "", answered = 0;
  child.stdout.on("data", chunk => {
    output += chunk;
    const next = prompts[answered];
    if (next && output.includes(next[0])) {
      child.stdin.write(next[1]);
      if (++answered === prompts.length) child.stdin.end();
    }
  });
  child.stderr.on("data", chunk => { output += chunk; });
  if (!prompts.length) child.stdin.end();
  const [code, signal] = await once(child, "close");
  assert.equal(code, status, command + " " + (signal ?? "") + "\n" + output);
  assert.equal(answered, prompts.length, output);
  return output;
}

export async function checkLifecycle(server) {
  const { api } = client(server);
  const { hostname, protocol, port } = new URL(server.base);
  assert(hostname === "127.0.0.1" && protocol === "http:" && port);
  const home = realpathSync(mkdtempSync(join(server.root, "cli-lifecycle-")));
  const state = join(home, ".agentmemory", "engine-state.json");
  const config = join(home, "data", "iii-config.runtime.yaml");
  const record = join(home, "data", "retained.txt");
  const offline = createServer(socket => socket.destroy());
  try {
    mkdirSync(join(home, ".agentmemory"));
    mkdirSync(join(home, "data"));
    writeFileSync(config, "fixture");
    writeFileSync(record, "retained");

    // No owner PID. A live REST endpoint must prevent cleanup, even with the right port.
    const saved = JSON.stringify({ kind: "compose", restPort: Number(port) });
    writeFileSync(state, saved);
    assert.match(await run(home, port, "stop", { status: 1 }), /REST endpoint is responding/);
    assert.match(await run(home, port, "remove", { status: 1 }), /Stop the Worker Compose project/);
    assert.equal(readFileSync(state, "utf8"), saved);
    assert.equal(readFileSync(config, "utf8"), "fixture");

    // Reserve a non-HTTP port ourselves so no other daemon can acquire it.
    await once(offline.listen(0, "127.0.0.1"), "listening");
    const restPort = offline.address().port;
    writeFileSync(state, JSON.stringify({ kind: "compose", restPort }));
    assert.match(await run(home, restPort, "stop"), /Data was preserved/);
    assert(!existsSync(state));
    assert.equal(readFileSync(config, "utf8"), "fixture");
    const remove = await run(home, restPort, "remove", {
      prompts: [["Proceed with these deletions?", "y"], ["This is irreversible. Continue?", "y"]],
    });
    assert.match(remove, /cleanly removed/);
    assert(!existsSync(config));
    const upgrade = await run(home, restPort, "upgrade", {
      prompts: [["Re-run the iii-engine install script", "n"]],
    });
    assert.match(upgrade, /No package.json.*Skipping JS dependency upgrade/);
    assert.match(upgrade, /Skipped iii-engine installer/);
    assert.match(upgrade, /Upgrade flow completed/);
    assert.equal(readFileSync(record, "utf8"), "retained");
    assert.equal((await api("/health")).status, "healthy");
    return {
      stop: "Refuse an unowned live endpoint and clear stale Compose state",
      remove: "Preserve Compose ownership, then confirm --keep-data removal",
      upgrade: "Skip dependency refresh outside a project and decline engine installation",
    };
  } finally {
    offline.close();
    rmSync(home, { recursive: true, force: true });
  }
}
