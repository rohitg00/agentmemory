import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withServer } from "./compose.mjs";
import { client } from "./http.mjs";
import { migrate } from "./migrate.mjs";
import { seedState } from "./versions.mjs";

const binaries = process.argv.slice(2);
assert.equal(binaries.length, 2, "Pass the Rust and Blood executables");
const root = mkdtempSync(join(tmpdir(), "agentmemory-migration-"));
const source = join(root, "state_store.db");
const scope = { project: "north", agentId: "ada" };
const sessionId = "migration-session";
const sha = "d3adbeef1234";
const privateText = "private-trigger-payload";
const atLimit = "café ok".repeat(8_192);
const checksum = () => readdirSync(source).sort().map(file =>
  [file, createHash("sha256").update(readFileSync(join(source, file))).digest("hex")]);

async function fixture(server) {
  const { api } = client(server);
  const session = { ...scope, sessionId, cwd: "/tmp/migration-fixture" };
  await api("/session/start", session);
  const { observationId } = await api("/observe", {
    ...session, timestamp: new Date().toISOString(), eventId: "migration-observe", hookType: "post_tool_use",
    data: { tool_name: "Read", tool_input: { file_path: "lib/example.ts", extra: privateText } },
  }, 201);
  await api("/session/commit", { sessionId, sha, message: privateText });
  const { memory: old } = await api("/remember", { ...scope, content: "Oldmarker decision" }, 201);
  const { memory } = await api("/evolve", { memoryId: old.id, newContent: "Newmarker decision" });
  await api("/facets", { targetId: memory.id, targetType: "memory", dimension: "area", value: "lake" });
  const lesson = { project: scope.project, content: "Review retry windows.", tags: "migration,release" };
  const { lesson: learned } = await api("/lessons", lesson, 201);
  const { memory: other } = await api("/remember", { ...scope, agentId: "ben", content: "Newmarker secret" }, 201);
  // Cross both the archive byte limit and the per-request row limit.
  const padding = Array.from({ length: 140 }, (_, i) => ["mem:memories", {
    ...other, id: "mem_page_" + i, content: i === 0 ? atLimit : ("padding" + i + " ").repeat(1000), title: "padding",
  }]);
  await seedState(server, [...padding, ["mem:config", {
    id: "eviction", maxObservationsPerProject: 0, privateText,
  }], ["mem:config", { id: "unrelated", privateText }], ["mem:memories", {
    ...other, id: "mem_expired", content: privateText, forgetAfter: "2001-01-01T00:00:00Z",
  }]]);
  await server.restart("node-reference", { cold: true });
  return { old, memory, other, observationId, learned };
}

async function verify(server, { old, memory, other, observationId, learned }) {
  const { api } = client(server);
  const query = { ...scope, query: "newmarker", format: "compact" };
  const ids = async options => (await api("/search", { ...query, ...options })).results.map(r => r.obsId);
  assert.deepEqual(await ids(), [memory.id]);
  assert.deepEqual(await ids({ query: "oldmarker" }), []);
  assert.deepEqual(await ids({ agentId: "ben" }), [other.id]);
  assert.deepEqual(await ids({ project: "south" }), []);
  assert.equal((await api("/memories/" + old.id)).memory.isLatest, false);
  assert.equal((await api("/memories/" + memory.id)).memory.parentId, old.id);
  assert.equal((await api("/memories/mem_page_0")).memory.content, atLimit);
  assert.equal((await api("/memories/mem_page_139")).memory.content, "padding139 ".repeat(1000));
  const { sessions } = await api("/session/by-commit?sha=" + sha);
  assert.deepEqual(sessions.map(s => [s.id, s.observationCount]), [[sessionId, 1]]);
  const { observations } = await api("/export?collections=sessions");
  assert.deepEqual(observations[sessionId].map(o => o.id), [observationId]);
  assert(!JSON.stringify(observations).includes(privateText));
  const history = await api("/file-context", { project: scope.project, files: ["/tmp/migration-fixture/lib/example.ts"] });
  assert.deepEqual(history.files[0].observations.map(o => o.obsId), [observationId]);
  assert(!JSON.stringify(history).includes("fileCwd"));
  const facet = await api("/facets?targetId=" + memory.id);
  assert(JSON.stringify(facet).includes("lake"));
  const key = { project: scope.project, lessonId: learned.id };
  assert.equal((await api("/lessons/get", key)).lesson.content, learned.content);
  assert.equal((await api("/evict", { dryRun: true })).capEvictions, 1);
  assert.equal((await api("/evict", {})).capEvictions, 1);
  assert.equal((await api("/evict", { dryRun: true })).capEvictions, 0);
}

try {
  const ids = await withServer("node-reference", fixture, {
    saveCheckpoint: dir => cpSync(dir, source, { recursive: true }),
  });
  const before = checksum();
  const bad = join(root, "bad");
  mkdirSync(bad);
  symlinkSync(join(source, before[0][0]), join(bad, "mem%3Amemories.bin"));
  await assert.rejects(migrate(binaries[0], bad), /symlink/);
  const corrupted = join(root, "damaged");
  const rejected = join(root, "rejected");
  cpSync(source, corrupted, { recursive: true });
  writeFileSync(join(corrupted, "mem%3Amemories.bin"), "damaged");
  await assert.rejects(migrate(binaries[0], corrupted, rejected), /scope failed to load/);
  const unsafe = join(root, "unsafe");
  await withServer("node-reference", server => seedState(server, [["mem:memories", {
    ...ids.other, sourceObservationIds: ["<private>" + privateText + "</private>"],
  }]]), { saveCheckpoint: db => cpSync(db, unsafe, { recursive: true }) });
  await assert.rejects(migrate(binaries[0], unsafe, rejected), /Unsafe memory reference/);
  assert(!existsSync(rejected));
  const oversized = join(root, "oversized");
  await withServer("node-reference", server => client(server).api("/remember", { ...scope, content: atLimit + "x" }, 201),
    { saveCheckpoint: db => cpSync(db, oversized, { recursive: true }) });
  await assert.rejects(migrate(binaries[0], oversized, rejected), /native limit of 65536 UTF-8 bytes/);
  assert(!existsSync(rejected));
  await assert.rejects(migrate(binaries[0], source, join(source, "inside")), /separate directory/);
  for (const [i, binary] of binaries.entries()) {
    const destination = join(root, "worker-" + i);
    const report = await migrate(binary, source, destination);
    assert.deepEqual(report.migrated, { memories: 143, sessions: 1, observations: 1, lessons: 1, commits: 1, facets: 1, config: 1 });
    assert.equal(report.metadataOnly, 1);
    assert.equal(report.expired, 1);
    assert.deepEqual(report.skipped, {});
    assert(existsSync(report.instance.file));
    assert.equal(statSync(destination).mode & 0o777, 0o700);
    await assert.rejects(migrate(binary, source, destination), /separate directory/);
    const db = join(destination, "state_store.db");
    for (const filename of readdirSync(db)) {
      assert(decodeURIComponent(filename).startsWith("mem:native:"));
      assert(!readFileSync(join(db, filename)).includes(privateText));
    }
    await withServer(binaries[1 - i], server => verify(server, ids), {
      initialize: dir => cpSync(db, dir, { recursive: true }),
    });
    assert.deepEqual(checksum(), before);
    console.log(binary, "migrated a Node checkpoint and verified it in", binaries[1 - i]);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
