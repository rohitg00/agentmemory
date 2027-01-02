import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withServer } from "./compose.mjs";
import { migrate } from "./migrate.mjs";
import { createWorkspaceFixture, verifyWorkspaceFixture } from "./migration-workspace-fixture.mjs";
import { isWorkspaceScope, workspaceScopes } from "./migration-workspace.mjs";

const binaries = process.argv.slice(2);
assert.equal(binaries.length, 2, "Pass Rust and Blood executables");
const root = mkdtempSync(join(tmpdir(), "agentmemory-workspace-"));
const source = join(root, "source");
try {
  let stale;
  const fixture = await withServer("node-reference", server => createWorkspaceFixture(server, id => {
    const name = createHash("sha256").update(id).digest("hex") + ".json";
    const files = workspaceScopes(join(server.root, "state_store.db"));
    const [key, entry] = [...files].find(([, file]) => file.name === name);
    stale = { key, data: readFileSync(entry.path) };
  }), {
    saveCheckpoint: db => cpSync(db, source, { recursive: true }),
  });
  const images = workspaceScopes(source);
  assert.equal(images.size, 6);
  const path = images.get(stale.key).path;
  const tombstone = readFileSync(path);
  const groups = readdirSync(source).filter(file => file.endsWith(".bin") &&
    isWorkspaceScope(decodeURIComponent(file.slice(0, -4))));
  assert.equal(groups.length, 3);
  for (const [i, binary] of binaries.entries()) {
    // A stale image must lose to a newer deletion. Conversely, after an engine
    // crash even an entire scope may exist only in committed recovery images.
    writeFileSync(path, i ? tombstone : stale.data);
    if (i) for (const file of groups) rmSync(join(source, file));
    const before = workspaceScopes(source);
    const dest = join(root, "native-" + i);
    const result = await migrate(binary, source, dest);
    assert.equal(result.migrated.workspaceRecords, 4);
    assert.equal(result.migrated.workspaceJobs, 2);
    assert(!existsSync(join(dest, "workspaces.json")));
    const checkpoint = join(dest, "state_store.db");
    for (const file of readdirSync(checkpoint)) {
      const bytes = readFileSync(join(checkpoint, file));
      for (const secret of [fixture.handle.receipt, "deleted payload", "cancelled payload"]) assert(!bytes.includes(secret));
    }
    await withServer(binaries[1 - i], server => verifyWorkspaceFixture(server, fixture), {
      initialize: db => cpSync(checkpoint, db, { recursive: true }),
    });
    assert.deepEqual(workspaceScopes(source), before);
  }
  const image = images.values().next().value.path;
  const dest = join(root, "invalid");
  appendFileSync(image, "\ncorrupt\n");
  await assert.rejects(migrate(binaries[0], source, dest), /Invalid workspace/);
  assert(!existsSync(dest));
  rmSync(image);
  if (process.platform !== "win32") {
    symlinkSync(source, image);
    assert.throws(() => workspaceScopes(source), /Invalid workspace/);
  }
  console.log("Workspace migration passed for both workers and cold cross-language restarts");
} finally {
  rmSync(root, { recursive: true, force: true });
}
