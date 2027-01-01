import { createHash } from "node:crypto";
import { withServer } from "./compose.mjs";

function connection() {
  const value = process.env.AGENTMEMORY_REDIS_URL;
  const url = value && URL.canParse(value) && new URL(value);
  if (!url || url.protocol !== "redis:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
      url.href !== value || /[\x00-\x20\x7f?#]/.test(value) || !/^\/?\d*$/.test(url.pathname)) {
    throw new Error("Set AGENTMEMORY_REDIS_URL to a loopback Redis backup.");
  }
  return value;
}

// Redis hash iteration is unordered. Hash complete key/value pairs in a
// deterministic order, keeping one key list and a bounded page of values.
async function scan(kv, selected, target) {
  const hash = createHash("sha256");
  const all = await kv.listGroups();
  if (all.some(scope => scope.startsWith("mem:native:"))) throw new Error("Already native");
  const scopes = all.filter(selected).sort();
  if (!scopes.length) throw new Error("No compatible Redis scopes");
  for (const scope of scopes) {
    const keys = (await kv.listKeys(scope)).sort();
    if (!keys.length) throw new Error("Missing Redis scope");
    for (let i = 0; i < keys.length; i += 32) {
      const page = keys.slice(i, i + 32);
      const values = await kv.getMany(scope, page);
      for (const [j, key] of page.entries()) {
        const value = values[j];
        if (value == null || keys[i + j - 1] === key) throw new Error("Unstable source");
        hash.update(JSON.stringify([scope, key, value])).update("\n");
      }
      if (target) await Promise.all(page.map((key, j) => target.set(scope, key, values[j])));
    }
  }
  return { digest: hash.digest("hex"), unselected: all.length - scopes.length };
}

export async function withRedisSnapshot(isSelectedScope, migrate, state) {
  const redisUrl = connection();
  let report;
  let unselected;
  await withServer("state-only", async stage => {
    // Never run application startup or repair functions on the source.
    const snapshot = await withServer("state-only", source => state(source, async input => {
      const before = await state(stage, output => scan(input, isSelectedScope, output));
      await stage.restart("state-only", { cold: true });
      const saved = await state(stage, kv => scan(kv, isSelectedScope));
      if (saved.digest !== before.digest) throw new Error("Redis checkpoint verification failed");
      const after = await scan(input, isSelectedScope);
      if (before.digest !== after.digest) throw new Error("Source changed during migration");
      return before;
    }, "redis"), { redisUrl }).catch(() => {
      // Adapter errors can contain connection strings or record text.
      throw new Error("Cannot read a stable Redis snapshot. Check the database, credentials and paused writers.");
    });
    unselected = snapshot.unselected;
  }, {
    async saveCheckpoint(db) {
      report = await migrate(db);
    },
  });
  return { ...report, otherSourceScopes: unselected };
}
