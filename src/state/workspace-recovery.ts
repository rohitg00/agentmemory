import { createHash } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { agentmemoryHomeDir } from "../secret-store.js";
import { collectAll, type StateKV } from "./kv.js";

type Row = { id: string };
type Entry<T extends Row> = { scope: string; value: T; checksum: string };

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

// A warm claim already lists every job through iii. Remember only digests so
// it need not open every recovery file again. A changed or missing KV row
// always goes back to disk. Workspace scopes have one writer.
const verified = new Map<string, string>();

function remember(path: string, row: Row) {
  if (verified.size >= 4096 && !verified.has(path)) verified.delete(verified.keys().next().value!);
  verified.set(path, hash(JSON.stringify(row)));
}

function directory(scope: string) {
  return join(agentmemoryHomeDir(), "state_store.db", ".workspace-recovery", hash(scope));
}

function keyFile(id: string) {
  return hash(id) + ".json";
}

async function syncDirectory(path: string) {
  if (process.platform === "win32") return;
  const dir = await open(path, "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

// The file worker acknowledges in-memory writes before its next snapshot.
// Replace the previous recovery entry under the same workspace lock as the KV write.
async function commit(scope: string, value: Row) {
  const dir = directory(scope);
  const created = await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, keyFile(value.id));
  // The scope lock permits one staging file. A later write clears an
  // interrupted staging write, including any superseded private text.
  const temporary = join(dir, ".pending");
  const file = await open(temporary, "wx", 0o600).catch(async error => {
    if (error.code !== "EEXIST") throw error;
    await unlink(temporary);
    return open(temporary, "wx", 0o600);
  });
  try {
    try {
      const checksum = hash(JSON.stringify([scope, value]));
      await file.writeFile(JSON.stringify({ scope, value, checksum }));
      await file.sync();
    } finally {
      await file.close();
    }
    verified.delete(path);
    await rename(temporary, path);
    await syncDirectory(dir);
    if (created) {
      await syncDirectory(join(dir, ".."));
      await syncDirectory(join(dir, "../.."));
    }
    remember(path, value);
  } catch (cause) {
    await unlink(temporary).catch(() => {});
    throw cause;
  }
}

function absent(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function read<T extends Row>(scope: string, key: string): Promise<T> {
  const data = await readFile(join(directory(scope), key), "utf8");
  const entry: Entry<T> = JSON.parse(data);
  if (entry.scope !== scope || keyFile(entry.value.id) !== key ||
      hash(JSON.stringify([scope, entry.value])) !== entry.checksum) {
    throw new Error("Invalid workspace recovery entry");
  }
  return entry.value;
}

export class WorkspaceStorageError extends Error {
  constructor(cause: unknown) {
    super("Workspace storage unavailable", { cause });
  }
}

async function guarded<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (cause) {
    throw new WorkspaceStorageError(cause);
  }
}

export async function writeWorkspaceRow<T extends Row>(kv: StateKV, scope: string, row: T) {
  await guarded(async () => {
    if (kv.backend === "file") await commit(scope, row);
    await kv.set(scope, row.id, row);
  });
}

// A state worker can restart independently of AgentMemory. Reconcile on access
// so even a live worker sees the most recent lease, completion or tombstone.
async function restore<T extends Row>(kv: StateKV, scope: string, row: T, current: T | null) {
  if (current && isDeepStrictEqual(current, row)) return current;
  // A newer deletion or terminal state from an older writer must never be
  // undone by an old backup. Keep the content-free version in both places.
  if (current && ("forgottenAt" in current || "completedAt" in current || "cancelledAt" in current)) {
    await commit(scope, current);
    return current;
  }
  await kv.set(scope, row.id, row);
  return row;
}

export async function getWorkspaceRow<T extends Row>(kv: StateKV, scope: string, id: string) {
  return guarded(async () => {
    const current = await kv.get<T>(scope, id);
    if (kv.backend !== "file") return current;
    const row = await read<T>(scope, keyFile(id)).catch(error => {
      if (absent(error)) return null;
      throw error;
    });
    return row ? restore(kv, scope, row, current) : current;
  });
}

export async function listWorkspaceRows<T extends Row>(kv: StateKV, scope: string) {
  return guarded(async () => {
    const rows = await collectAll<T>(kv, scope);
    if (kv.backend !== "file") return rows;
    const dir = directory(scope);
    const names = await readdir(dir).catch(error => {
      if (absent(error)) return [];
      throw error;
    });
    if (!names.length) return rows;
    const records = new Map(rows.map(row => [row.id, row]));
    const pending = new Set(names.filter(name => name.endsWith(".json")));
    for (const row of rows) {
      const name = keyFile(row.id);
      if (pending.has(name) && verified.get(join(dir, name)) === hash(JSON.stringify(row))) pending.delete(name);
    }
    for (const name of pending) {
      const row = await read<T>(scope, name);
      const current = records.get(row.id) ?? null;
      const restored = await restore(kv, scope, row, current);
      records.set(row.id, restored);
      remember(join(dir, name), restored);
    }
    return [...records.values()];
  });
}
