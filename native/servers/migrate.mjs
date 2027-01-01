import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { registerWorker } from "iii-sdk";
import { createInstance, withServer } from "./compose.mjs";
import { extraRecord, label, timestamp } from "./migration-extra.mjs";
import "tsx/esm";

const { KV } = await import("../../src/state/schema.ts");
const { StateKV } = await import("../../src/state/kv.ts");
const { scrubImportText } = await import("../../src/functions/privacy.ts");
const { normalizeFileCwd } = await import("../../src/functions/observation-source.ts");
const native = kind => "mem:native:" + kind;
const extras = ["lessons", "commits", "facets"];
const kinds = ["memories", "sessions", "observations", ...extras];
const sourceScopes = new Set([KV.memories, KV.sessions, ...extras.map(kind => KV[kind])]);

class MigrationError extends Error {}
function requireValid(ok, reason) {
  if (!ok) throw new MigrationError(reason);
}

// Only the pinned iii state worker decodes or writes database records.
function files(root) {
  requireValid(lstatSync(root).isDirectory(), "Expected a stopped state_store.db directory");
  const scopes = new Map();
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const stat = lstatSync(path, { bigint: true });
    requireValid(stat.isFile() && name.endsWith(".bin"), "Unexpected state file or symlink");
    const scope = decodeURIComponent(name.slice(0, -4));
    requireValid(!scopes.has(scope), "Duplicate state scope");
    scopes.set(scope, { path, name, stamp: [stat.ino, stat.size, stat.ctimeNs].join(":") });
  }
  return scopes;
}

function copy(scopes, target) {
  mkdirSync(target, { mode: 0o700 });
  for (const { name, path } of scopes) {
    copyFileSync(path, join(target, name), constants.COPYFILE_EXCL);
  }
}

function select(row, fields) {
  const item = {};
  for (const key of fields) {
    if (!Object.hasOwn(row, key)) continue;
    const value = row[key];
    if (["id", "sessionId", "project", "agentId", "parentId", "repositoryId", "cwd"].includes(key)) {
      requireValid(label(value) && value !== "*", "Unsafe identifier or owner");
    }
    if (key.endsWith("At") || key === "timestamp" || key === "forgetAfter") {
      requireValid(timestamp(value), "Invalid timestamp");
    }
    item[key] = value;
  }
  return item;
}

function textList(value) {
  requireValid(Array.isArray(value) && value.every(v => typeof v === "string"), "Invalid text array");
  return value.map(scrubImportText);
}

function memory(row) {
  requireValid(typeof row.title === "string" && typeof row.content === "string", "Invalid memory text");
  const item = select(row, ["id", "project", "agentId", "type", "strength", "version", "isLatest",
    "createdAt", "updatedAt", "forgetAfter", "parentId", "tier"]);
  item.title = scrubImportText(row.title);
  item.content = scrubImportText(row.content);
  item.files = textList(row.files);
  item.concepts = textList(row.concepts);
  for (const key of ["sessionIds", "relatedIds", "sourceObservationIds", "supersedes"]) {
    if (key === "relatedIds" && row[key] === undefined) continue;
    const ids = row[key] === undefined ? [] : row[key];
    requireValid(Array.isArray(ids) && ids.every(id => label(id, 512)), "Unsafe memory reference");
    item[key] = ids;
  }
  requireValid(Number.isSafeInteger(item.version) && item.version > 0, "Invalid memory version");
  if (row.origin) {
    requireValid(["user", "agent", "tool", "import", "shared"].includes(row.origin.channel) &&
      timestamp(row.origin.capturedAt), "Invalid memory origin");
    item.origin = select(row.origin, ["channel", "capturedAt"]);
  }
  return item;
}

function session(row) {
  const item = select(row, ["id", "project", "agentId", "cwd", "repositoryId", "startedAt",
    "firstStartedAt", "endedAt", "status"]);
  if (item.status === "abandoned") item.status = "completed";
  // Each native worker reconstructs counts and commit links from their records.
  item.observationCount = 0;
  return item;
}

function observation(row, owner, stableCwd) {
  requireValid(row.sessionId === owner.id && row.agentId === owner.agentId &&
    (row.captureProject === undefined || row.captureProject === owner.project), "Observation owner changed");
  requireValid(typeof row.type === "string" && /^[a-z_]{1,32}$/.test(row.type) &&
    Number.isFinite(row.importance), "Invalid observation metadata");
  const item = select(row, ["id", "sessionId", "agentId", "timestamp", "type", "importance"]);
  item.captureProject = owner.project;
  // Uncompressed fallback narratives can contain the entire tool input or turn.
  const compressed = row.compression?.status === "complete" && row.type !== "conversation" &&
    !row.codexTurn && !row.turnText && !row.source?.userPrompt && !row.source?.assistantResponse;
  item.title = compressed ? scrubImportText(row.title) : row.type;
  item.narrative = compressed ? scrubImportText(row.narrative) : "";
  item.facts = compressed ? textList(row.facts) : [];
  item.concepts = compressed ? textList(row.concepts) : [];
  item.files = textList(row.files);
  // Explicit null means the original directory is unknown, even on a stable session.
  const { fileCwd = row.source?.fileCwd ?? stableCwd } = row;
  if (item.files.length && normalizeFileCwd(fileCwd) && label(fileCwd)) item.fileCwd = fileCwd;
  return item;
}

async function state(server, fn) {
  const worker = registerWorker(server.engineUrl, {
    namespace: server.namespace, workerName: "native-migration", enableMetricsReporting: false, otel: { enabled: false },
  });
  try { return await fn(new StateKV(worker)); }
  finally { await worker.shutdown(); }
}

async function* records(kv, scope) {
  const keys = await kv.listKeys(scope);
  for (let i = 0; i < keys.length; i += 32) {
    const part = keys.slice(i, i + 32);
    const rows = await kv.getMany(scope, part);
    for (const [j, key] of part.entries()) {
      requireValid(rows[j] && typeof rows[j] === "object", "Missing database record");
      yield [key, rows[j]];
    }
  }
}

function digest(row) {
  const encoded = JSON.stringify(row, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value);
  return createHash("sha256").update(encoded).digest("hex");
}

async function send(server, memories, owner, rows) {
  const exportData = { version: "native-v1", memories, summaries: [],
    sessions: owner ? [owner] : [], observations: owner ? { [owner.id]: rows } : {} };
  const response = await fetch(server.base + "/import", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(180000),
    headers: { authorization: "Bearer " + server.secret, "content-type": "application/json" },
    body: JSON.stringify({ exportData, strategy: "skip" }),
  });
  const result = await response.json();
  requireValid(response.ok && result.success && result.memories === memories.length &&
    result.observations === rows.length, "Native worker rejected a migration batch");
}

async function transfer(server, kv, scopes, expected, report) {
  function track(kind, key, item) {
    requireValid(!expected[kind].has(key), "Duplicate record identifier");
    expected[kind].set(key, digest(item));
  }

  async function batch(scope, owner, stableCwd) {
    const kind = owner ? "observations" : "memories";
    let rows = [], bytes = 0;
    const flush = () => owner ? send(server, [], owner, rows) : send(server, rows, null, []);
    for await (const [id, row] of records(kv, scope)) {
      requireValid(row.id === id, "Record identifier mismatch");
      if (!owner && timestamp(row.forgetAfter) && Date.parse(row.forgetAfter) <= Date.now()) {
        report.expired++;
        continue;
      }
      const item = owner ? observation(row, owner, stableCwd) : memory(row);
      if (owner && !item.narrative) report.metadataOnly++;
      const size = Buffer.byteLength(JSON.stringify(item));
      if (rows.length && (bytes + size > 768 * 1024 || rows.length === 128)) {
        await flush();
        rows = [];
        bytes = 0;
      }
      track(kind, id, item);
      rows.push(item);
      bytes += size;
    }
    if (rows.length || owner) await flush();
  }

  await batch(KV.memories);
  for await (const [id, row] of records(kv, KV.sessions)) {
    requireValid(row.id === id, "Session identifier mismatch");
    const owner = session(row);
    track("sessions", id, owner);
    const stableCwd = !row.firstCwd || row.firstCwd === row.cwd ? row.cwd : undefined;
    await batch(KV.observations(id), owner, stableCwd);
    scopes.delete(KV.observations(id));
  }
  for (const scope of scopes) {
    if (scope.startsWith(KV.observations(""))) requireValid(await kv.count(scope) === 0, "Orphan observations");
  }
  const lookup = (kind, id) => kv.get(native(kind), id);
  for (const kind of extras) {
    for await (const [key, row] of records(kv, KV[kind])) {
      const item = await extraRecord(kind, key, row, lookup);
      if (!item) {
        report.skipped[kind] = (report.skipped[kind] ?? 0) + 1;
        continue;
      }
      track(kind, key, item);
      await kv.set(native(kind), key, item);
    }
  }
}

export async function migrate(binary, source, destination) {
  requireValid(binary !== "node-reference", "Pass a native executable");
  const input = files(source);
  requireValid(![...input.keys()].some(s => s.startsWith(native(""))), "Source already contains native data");
  if (destination) {
    const path = join(realpathSync(dirname(resolve(destination))), basename(resolve(destination)));
    requireValid(!existsSync(destination) && !path.startsWith(realpathSync(source) + sep), "Choose a new, separate directory");
  }
  const selected = [...input.keys()].filter(s => sourceScopes.has(s) || s.startsWith(KV.observations("")));
  const expected = Object.fromEntries(kinds.map(kind => [kind, new Map()]));
  const report = { migrated: {}, skipped: {}, expired: 0, metadataOnly: 0, otherSourceScopes: input.size - selected.length };
  await withServer(binary, async server => {
    await state(server, async kv => {
      const groups = new Set(await kv.listGroups());
      requireValid(selected.every(s => groups.has(s)), "Source scope failed to load");
      await transfer(server, kv, groups, expected, report);
    });
    requireValid(kinds.some(k => expected[k].size), "No compatible records");
    await server.restart(binary, { cold: true });
    await state(server, async kv => {
      for (const kind of kinds) {
        const items = expected[kind];
        report.migrated[kind] = items.size;
        for await (const [key, row] of records(kv, native(kind))) {
          requireValid(items.get(key) === digest(row), "Persisted " + kind + " mismatch");
          items.delete(key);
        }
        requireValid(!items.size, "Missing persisted " + kind);
      }
    });
  }, {
    initialize: db => copy(selected.map(s => input.get(s)), db),
    async saveCheckpoint(db) {
      const final = files(source);
      requireValid(input.size === final.size && [...input].every(([s, f]) => f.stamp === final.get(s)?.stamp),
        "Source changed during migration");
      if (!destination) return;
      const output = files(db);
      const saved = [...kinds, "audit"].map(kind => output.get(native(kind))).filter(Boolean);
      for (const kind of kinds) {
        requireValid(!report.migrated[kind] || output.has(native(kind)), "Missing checkpoint");
      }
      report.instance = await createInstance(destination, target => copy(saved, target));
    },
  });
  return report;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [binary, source, mode, destination] = process.argv.slice(2);
  // Keep the report on stdout machine-readable when the SDK logs connections.
  console.debug = console.error;
  try {
    requireValid(binary && source && ((mode === "--dry-run" && process.argv.length === 5) ||
      (mode === "--apply" && destination && process.argv.length === 6)),
      "Usage: node native/servers/migrate.mjs WORKER STATE_STORE_DIR (--dry-run | --apply NEW_DIRECTORY)");
    console.log(JSON.stringify(await migrate(binary, source, destination), null, 2));
  } catch (error) {
    // A worker exception can include its log tail or the offending record.
    console.error("Migration failed.", error instanceof MigrationError ? error.message :
      "Check the worker, the pinned iii binary, directory permissions and source data.");
    process.exitCode = 1;
  }
}
