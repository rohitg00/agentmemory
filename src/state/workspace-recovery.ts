import { createHash } from "node:crypto";
import { constants } from "node:fs";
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

// Reuse verified images on a full rebuild only when the iii row still
// matches. Workspace scopes have one writer.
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

// A replacement is a single JSON image. For a growing job, append a line
// with a length prefix and commit marker. Only an unfinished tail can be
// ignored. A complete line with a bad length or checksum must fail closed.
const MAX_APPEND_BYTES = 128 * 1024;
const MAX_IMAGES = 8;

function decode<T extends Row>(scope: string, key: string, data: string) {
  const lines = data.split("\n");
  let value = validate<T>(scope, key, lines[0]);
  if (lines.length === 1) return { value, canAppend: false };
  const tail = lines.pop()!;
  if (lines.length > MAX_IMAGES || !partialFrame(tail)) {
    throw new Error("Invalid workspace recovery tail");
  }
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const image = line.slice(8);
    if (line.slice(0, 8) !== prefix(image)) throw new Error("Invalid workspace recovery length");
    value = validate<T>(scope, key, image);
  }
  return { value, canAppend: !tail && lines.length < MAX_IMAGES };
}

function partialFrame(tail: string) {
  if (tail.length < 8) return /^[0-9a-f]*$/.test(tail);
  const header = tail.slice(0, 8);
  const size = Number.parseInt(header, 16);
  return /^[0-9a-f]{8}$/.test(header) && size > 0 && size <= MAX_APPEND_BYTES &&
    (tail.length === 8 || tail[8] === "{") && Buffer.byteLength(tail.slice(8)) <= size;
}

function prefix(image: string) {
  return Buffer.byteLength(image).toString(16).padStart(8, "0");
}

async function appendImage(scope: string, key: string, path: string, image: string) {
  // Windows append-only handles cannot truncate a failed write. Under the
  // scope lock, readFile leaves the writable handle at EOF for writeFile.
  const append = process.platform === "win32" ? 0 : constants.O_APPEND;
  const flags = constants.O_RDWR | append | (constants.O_NOFOLLOW ?? 0);
  const file = await open(path, flags).catch(error => {
    if (absent(error)) return null;
    throw error;
  });
  if (!file) return false;
  try {
    const data = await file.readFile("utf8");
    const frame = prefix(image) + image + "\n";
    const decoded = decode(scope, key, data);
    if (!decoded.canAppend || Buffer.byteLength(data) + Buffer.byteLength(frame) > MAX_APPEND_BYTES) return false;
    verified.delete(path);
    try {
      await file.writeFile(frame);
      await file.sync();
    } catch (cause) {
      // Do not let a failed sync appear as a successful retry in this process.
      await file.truncate(Buffer.byteLength(data));
      await file.sync();
      throw cause;
    }
    return true;
  } finally {
    await file.close();
  }
}

// The scope lock serializes recovery writes with the iii state mutation.
async function commit(scope: string, value: Row, append = false) {
  const dir = directory(scope);
  const key = keyFile(value.id);
  const path = join(dir, key);
  const temporary = join(dir, ".pending");
  const checksum = hash(JSON.stringify([scope, value]));
  const image = JSON.stringify({ scope, value, checksum });
  if (append) {
    await unlink(temporary).catch(error => { if (!absent(error)) throw error; });
    if (await appendImage(scope, key, path, image)) {
      remember(path, value);
      return;
    }
  }
  const created = await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = await open(temporary, "wx", 0o600).catch(async error => {
    if (error.code !== "EEXIST") throw error;
    await unlink(temporary);
    return open(temporary, "wx", 0o600);
  });
  try {
    try {
      await file.writeFile(image + "\n");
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

function validate<T extends Row>(scope: string, key: string, data: string): T {
  const entry: Entry<T> = JSON.parse(data);
  if (entry.scope !== scope || keyFile(entry.value.id) !== key ||
      hash(JSON.stringify([scope, entry.value])) !== entry.checksum) {
    throw new Error("Invalid workspace recovery entry");
  }
  return entry.value;
}

async function read<T extends Row>(scope: string, key: string, dir = directory(scope)) {
  const path = join(dir, key);
  try {
    return decode<T>(scope, key, await readFile(path, "utf8")).value;
  } catch (error) {
    verified.delete(path);
    throw error;
  }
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

export async function writeWorkspaceRow<T extends Row>(kv: StateKV, scope: string, row: T, append = false) {
  await guarded(async () => {
    if (kv.backend === "file") await commit(scope, row, append);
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
    if (kv.backend !== "file") return kv.get<T>(scope, id);
    const [current, row] = await Promise.all([
      kv.get<T>(scope, id),
      read<T>(scope, keyFile(id)).catch(error => {
        if (absent(error)) return null;
        throw error;
      }),
    ]);
    return row ? restore(kv, scope, row, current) : current;
  });
}

export async function listWorkspaceRows<T extends Row>(
  kv: StateKV, scope: string, include?: (row: T) => boolean,
) {
  return guarded(async () => {
    if (kv.backend !== "file") {
      const rows = await collectAll<T>(kv, scope);
      return include ? rows.filter(include) : rows;
    }
    const dir = directory(scope);
    const names = await readdir(dir).catch(error => {
      if (absent(error)) return [];
      throw error;
    });
    if (!names.length && !include) return collectAll<T>(kv, scope);
    const pending = new Set(names.filter(name => name.endsWith(".json")));
    const records = new Map<string, T>();
    const selected: T[] = [];
    const drain = () => {
      for (const row of records.values()) if (!include || include(row)) selected.push(row);
      records.clear();
    };

    // Bound disk reads. Repairs stay ordered under the scope lock.
    async function verifyPage(keys: string[]) {
      for (let i = 0; i < keys.length; i += 16) {
        const batch = await Promise.all(keys.slice(i, i + 16).map(key => read<T>(scope, key, dir)));
        for (const row of batch) {
          const restored = await restore(kv, scope, row, records.get(row.id) ?? null);
          records.set(row.id, restored);
          remember(join(dir, keyFile(row.id)), restored);
        }
      }
      drain();
    }

    async function* pages() {
      if (typeof kv.iterate === "function") yield* kv.iterate<T>(scope, { pageSize: 256, concurrency: 32 });
      else yield await kv.list<T>(scope);
    }
    // Fetch one page ahead while verifying the preceding page. Join the
    // outstanding read before releasing the scope lock even on failure.
    const iterator = pages();
    let current = await iterator.next();
    while (!current.done) {
      const page = current.value;
      const keys = [];
      for (const row of page) {
        records.set(row.id, row);
        const name = keyFile(row.id);
        if (!pending.delete(name)) continue;
        const known = verified.get(join(dir, name));
        if (!known || known !== hash(JSON.stringify(row))) keys.push(name);
      }
      const [next, checked] = await Promise.allSettled([iterator.next(), verifyPage(keys)]);
      if (checked.status === "rejected") throw checked.reason;
      if (next.status === "rejected") throw next.reason;
      current = next.value;
    }
    const missing = [...pending];
    for (let i = 0; i < missing.length; i += 256) await verifyPage(missing.slice(i, i + 256));
    return selected;
  });
}
