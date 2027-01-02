import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { freePorts, launch, withServer } from "./compose.mjs";
import { client } from "./http.mjs";
import { state } from "./migrate.mjs";
import { withRedisSnapshot } from "./migration-redis.mjs";
import { createWorkspaceFixture, verifyWorkspaceFixture } from "./migration-workspace-fixture.mjs";
import { seedState } from "./versions.mjs";

const binaries = process.argv.slice(2);
assert.equal(binaries.length, 2, "Pass the Rust and Blood executables");
const root = mkdtempSync(join(tmpdir(), "agentmemory-redis-"));
const [port] = await freePorts();
const secret = randomUUID();
const url = (user, db = 2, password = secret) => `redis://${user}:${password}@127.0.0.1:${port}/${db}`;
const env = { PATH: process.env.PATH, HOME: root, AGENTMEMORY_GATE_ENGINE: process.env.AGENTMEMORY_GATE_ENGINE };
const config = join(root, "redis.conf");
writeFileSync(config, [
  "bind 127.0.0.1", "port " + port, 'save ""', "appendonly no",
  "user default on >" + secret + " ~* +@all",
  "user reader on >" + secret + " ~state:* +@read +ping +select +client",
].join("\n"), { mode: 0o600 });

function cli(...args) {
  return execFileSync("redis-cli", ["--raw", "-h", "127.0.0.1", "-p", port, "-n", "2", ...args], {
    env: { ...env, REDISCLI_AUTH: secret }, stdio: "pipe", timeout: 5000,
  });
}

function writes() {
  // With autosaving disabled this counts all mutations, even reverted ones.
  return Number(cli("INFO", "persistence").toString().match(/rdb_changes_since_last_save:(\d+)/)[1]);
}

function run(binary, redisUrl, dir, fail = false) {
  const options = dir ? ["--apply", dir] : ["--dry-run"];
  const result = spawnSync(process.execPath, ["native/servers/migrate.mjs", binary, "--redis", ...options], {
    env: { ...env, AGENTMEMORY_REDIS_URL: redisUrl }, encoding: "utf8", timeout: 120_000,
  });
  assert(!result.error && !result.signal, "migration timed out");
  const password = new URL(redisUrl).password;
  assert(!result.stdout.includes(password) && !result.stderr.includes(password), "Redis credentials logged");
  assert.equal(result.status, fail ? 1 : 0, result.stderr.slice(-420));
  if (fail) return assert(!existsSync(dir));
  return JSON.parse(result.stdout);
}

async function fixture(server) {
  const { api } = client(server);
  const { memory } = await api("/remember", { project: "north", content: "Zeppelin check" }, 201);
  await seedState(server, Array.from({ length: 34 }, (_, i) => ["mem:memories", {
    ...memory, id: "mem_padding_" + i, title: "padding", content: "padding" + i,
  }]));
  assert(!readFileSync(join(server.root, "worker-compose.yaml"), "utf8").includes(secret));
  return { memory, workspace: await createWorkspaceFixture(server) };
}

// Simulate a writer changing the backup after the first read, without timing races.
async function rejectChangedBackup() {
  let changed = false;
  process.env.AGENTMEMORY_REDIS_URL = url("reader");
  await assert.rejects(withRedisSnapshot(scope => scope === "mem:memories",
    () => assert.fail("Migrated a changing backup"), async (server, fn, backend) => {
      const result = await state(server, fn, backend);
      if (!changed && backend !== "redis") {
        changed = cli("HDEL", "state:mem:memories", "mem_padding_33").toString().trim() === "1";
      }
      return result;
    }), /Cannot read a stable Redis snapshot/);
  assert(changed);
}

const redis = launch(root, env, "redis-server", [config]);
try {
  for (let n = 0; n < 100; ++n) {
    try { if (cli("PING").toString().trim() === "PONG") break; } catch {}
    await sleep(50);
  }
  assert.equal(cli("PING").toString().trim(), "PONG");
  const ids = await withServer("node-reference", fixture, { redisUrl: url("default") });
  cli("SET", "unrelated", "untouched");
  cli("HSET", "state:other:project", "invalid", "not JSON");
  const before = writes();
  assert(before > 35);
  const rejected = join(root, "rejected");
  run(binaries[0], url("reader") + "?db=3", rejected, true);
  run(binaries[0], url("reader", 3), rejected, true);
  run(binaries[0], url("reader", 2, randomUUID()), rejected, true);
  const dry = run(binaries[0], url("reader"));
  assert.equal(dry.migrated.memories, 35);
  assert.equal(dry.migrated.workspaceRecords, 4);
  assert.equal(dry.migrated.workspaceJobs, 2);
  assert(dry.otherSourceScopes >= 1);
  assert(!dry.instance);
  const published = join(root, "published");
  const { instance, ...applied } = run(binaries[1], url("reader"), published);
  assert.deepEqual(applied, dry);
  assert(!readFileSync(instance.file, "utf8").includes(secret));
  await withServer(binaries[0], async server => {
    const { api } = client(server);
    const body = await api("/search", { query: "zeppelin", format: "compact", project: "north" });
    assert.deepEqual(body.results.map(r => r.obsId), [ids.memory.id]);
    assert.equal((await api("/memories/mem_padding_33")).memory.content, "padding33");
    await verifyWorkspaceFixture(server, ids.workspace);
  }, { initialize: db => cpSync(join(published, "state_store.db"), db, { recursive: true }) });
  assert.equal(writes(), before, "Redis changed during migration");
  await rejectChangedBackup();
  console.log("Authenticated Redis personal and workspace records verified in the other native worker");
} finally {
  await redis.stop();
  rmSync(root, { recursive: true, force: true });
}
