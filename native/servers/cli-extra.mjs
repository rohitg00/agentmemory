import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { client } from "./http.mjs";

export async function checkExtra(server) {
  const { api } = client(server);
  const { hostname, protocol, port } = new URL(server.base);
  assert(hostname === "127.0.0.1" && protocol === "http:" && port);
  const cwd = mkdtempSync(join(server.root, "cli-extra-"));
  const env = {
    HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TEMP: cwd, TMP: cwd,
    APPDATA: cwd, LOCALAPPDATA: cwd, NODE_OPTIONS: "--dns-result-order=ipv4first",
    PATH: "/usr/bin:/bin", NO_COLOR: "1", CI: "1",
    AGENTMEMORY_DATA_DIR: cwd, AGENTMEMORY_RUNTIME_DIR: cwd, AGENT_ID: "archive-test",
    AGENTMEMORY_URL: "http://localhost:" + port, III_REST_PORT: port,
    AGENTMEMORY_CREDENTIAL_MODE: "explicit", AGENTMEMORY_SECRET: server.secret,
    AGENTMEMORY_FORCE_PROXY: "1", AGENTMEMORY_VIEWER_URL: server.base + "/viewer",
  };
  const run = (...args) => {
    const result = spawnSync(process.execPath, [resolve("dist/cli.mjs"), ...args], {
      cwd, env, encoding: "utf8", timeout: 30000,
    });
    assert.equal(result.status, 0, args[0] + " failed");
    return result.stdout;
  };
  try {
    const doctor = run("doctor", "--dry-run");
    for (const check of ["Server reachable", "Health status", "Knowledge graph"]) {
      assert(doctor.includes("✓ " + check), check);
    }
    assert(run("console").includes(env.AGENTMEMORY_VIEWER_URL));

    // Replay the exact fixture approved for the worker by checkReplay.
    const replay = run("import-jsonl", join(server.root, "replay.jsonl"), "--max-files", "1");
    assert(replay.includes("imported 0 file(s), 0 observation(s) across 1 session(s)"));

    const content = "Kestrel cache is enabled.";
    writeFileSync(join(cwd, "fixture.md"), content + "\n");
    const args = ["import", "markdown", "fixture.md", "--project", "cli-import", "--json"];
    const preview = JSON.parse(run(...args, "--dry-run"));
    assert.equal(preview.selected, 1);
    assert.equal(preview.imported, 0);
    assert(preview.previewId);
    assert.equal(JSON.parse(run(...args, "--expect-preview", preview.previewId)).imported, 1);
    assert.equal(JSON.parse(run(...args)).skipped, 1);
    const { memories } = await api("/memories?project=cli-import&agentId=archive-test");
    assert.deepEqual(memories.map(m => m.content), [content]);

    // Demo exits zero even when search times out. Verify the seeded scope and actual hits.
    const demo = run("demo");
    assert(demo.includes("agentmemory is working"));
    const project = demo.match(/Project:\s+(\S+)/)?.[1];
    assert(project);
    const { sessions } = await api("/sessions?project=" + encodeURIComponent(project));
    assert.equal(sessions.length, 3);
    for (const query of ["jwt middleware", "prisma", "rate limiting"]) {
      const { results } = await api("/smart-search", { project, query });
      assert(results.some(r => sessions.some(s => s.id === r.sessionId)), query);
    }

    mkdirSync(join(cwd, ".cursor"));
    const config = join(cwd, ".cursor", "mcp.json");
    const connect = () => run("connect", "cursor", "--no-guidelines");
    connect();
    const first = readFileSync(config, "utf8");
    assert(!first.includes(server.secret));
    assert(JSON.parse(first).mcpServers.agentmemory.args.includes("@agentmemory/mcp"));
    connect();
    assert.equal(readFileSync(config, "utf8"), first);

    run("init");
    const path = join(cwd, ".agentmemory", ".env");
    assert(readFileSync(path, "utf8").includes("AGENTMEMORY_LLM_PROVIDER"));
    writeFileSync(path, "# local settings\n");
    run("init");
    assert.equal(readFileSync(path, "utf8"), "# local settings\n");
    return ["doctor", "console", "import-jsonl", "import", "demo", "connect", "init"];
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
