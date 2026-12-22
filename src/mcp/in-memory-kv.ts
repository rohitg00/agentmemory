import { existsSync, readFileSync, readSync, writeFileSync, mkdirSync, renameSync, rmSync, openSync, closeSync, statSync, fstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";

type Store = Map<string, Map<string, unknown>>;
type Mutation = { kind: "set"; value: unknown } | { kind: "delete" };
type Pending = Map<string, Map<string, Mutation>>;
type Snapshot = { store: Store; stamp: string };

type TransactionKV = {
  get<T = unknown>(scope: string, key: string): Promise<T | null>;
  set<T = unknown>(scope: string, key: string, data: T): Promise<T>;
  delete(scope: string, key: string): Promise<boolean>;
  list<T = unknown>(scope: string): Promise<T[]>;
};

export type SyncTransactionKV = {
  get<T = unknown>(scope: string, key: string): T | null;
  set<T = unknown>(scope: string, key: string, data: T): void;
  delete(scope: string, key: string): boolean;
  list<T = unknown>(scope: string): T[];
};

export type DeferredMutation = {
  scope: string;
  key: string;
  revision?: unknown;
  condition: (value: unknown) => boolean;
  apply: (tx: SyncTransactionKV) => void;
  onCommitted?: () => void;
  isEquivalentTo?: (existing: DeferredMutation) => boolean;
};

type DeferredOutcome = {
  evaluated: DeferredMutation[];
  retainOnFailure: DeferredMutation[];
  retainOnSuccess: DeferredMutation[];
  postCommit: Array<() => void>;
  changed: boolean;
};

type TransactionResult<T> =
  | { committed: true; result: T }
  | { committed: false };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseStore(data: unknown): Store {
  if (!isRecord(data)) throw new Error("Fallback store must contain a JSON object");
  const store: Store = new Map();
  for (const [scope, entries] of Object.entries(data)) {
    if (!isRecord(entries)) throw new Error(`Fallback scope ${scope} must contain a JSON object`);
    store.set(scope, new Map(Object.entries(entries)));
  }
  return store;
}

function fileStamp(stat: { dev: number; ino: number; mtimeMs: number; ctimeMs: number; size: number }): string {
  return [stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(":");
}

function readStoreSnapshot(path: string): Snapshot {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { store: new Map(), stamp: "missing" };
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    const data: unknown = JSON.parse(readFileSync(fd, "utf-8"));
    return { store: parseStore(data), stamp: fileStamp(stat) };
  } finally {
    closeSync(fd);
  }
}

function deferredId(mutation: DeferredMutation): string {
  return JSON.stringify([mutation.scope, mutation.key]);
}

function cloneStore(store: Store): Store {
  return new Map([...store].map(([scope, entries]) => [scope, new Map(entries)]));
}

function clonePending(pending: Pending): Pending {
  return new Map([...pending].map(([scope, changes]) => [scope, new Map(changes)]));
}

function applyPendingChanges(store: Store, pending: Pending): void {
  for (const [scope, changes] of pending) {
    if (!store.has(scope)) store.set(scope, new Map());
    const entries = store.get(scope)!;
    for (const [key, change] of changes) {
      if (change.kind === "delete") entries.delete(key);
      else entries.set(key, change.value);
    }
  }
}

function clearCommittedPending(pending: Pending, committed: Pending): void {
  for (const [scope, changes] of committed) {
    const current = pending.get(scope);
    if (!current) continue;
    for (const [key, change] of changes) {
      if (current.get(key) === change) current.delete(key);
    }
    if (current.size === 0) pending.delete(scope);
  }
}

export function siblingTempPath(
  path: string,
  pathOps: Pick<typeof import("node:path"), "basename" | "dirname" | "join"> = { basename, dirname, join },
): string {
  const name = `.agentmemory.${process.pid}.${randomUUID()}.tmp`;
  const file = pathOps.basename(path);
  if (file && path.endsWith(file)) {
    return `${path.slice(0, path.length - file.length)}${name}`;
  }
  return pathOps.join(pathOps.dirname(path), name);
}

function writeStoreAtomic(path: string, store: Store): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const data = Object.fromEntries([...store].map(([scope, entries]) => [scope, Object.fromEntries(entries)]));
  const tmpPath = siblingTempPath(path);
  try {
    writeFileSync(tmpPath, JSON.stringify(data), { encoding: "utf-8", mode: 0o600, flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      try { rmSync(tmpPath, { force: true }); } catch {}
    }
    throw err;
  }
  try {
    renameSync(tmpPath, path);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

function syncTransactionKV(store: Store): SyncTransactionKV {
  const entriesFor = (scope: string): Map<string, unknown> => {
    if (!store.has(scope)) store.set(scope, new Map());
    return store.get(scope)!;
  };
  return {
    get<T = unknown>(scope: string, key: string): T | null {
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    set<T = unknown>(scope: string, key: string, data: T): void {
      entriesFor(scope).set(key, data);
    },
    delete(scope: string, key: string): boolean {
      return store.get(scope)?.delete(key) ?? false;
    },
    list<T = unknown>(scope: string): T[] {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

function undoableSyncTransactionKV(store: Store): { tx: SyncTransactionKV; rollback: () => void } {
  type Prior = { existed: boolean; value?: unknown };
  const priors = new Map<string, Map<string, Prior>>();
  const createdScopes = new Set<string>();
  const capture = (scope: string, key: string): void => {
    let keys = priors.get(scope);
    if (!keys) {
      keys = new Map();
      priors.set(scope, keys);
    }
    if (keys.has(key)) return;
    const entries = store.get(scope);
    keys.set(key, entries?.has(key) ? { existed: true, value: entries.get(key) } : { existed: false });
  };
  const entriesFor = (scope: string): Map<string, unknown> => {
    if (!store.has(scope)) {
      store.set(scope, new Map());
      createdScopes.add(scope);
    }
    return store.get(scope)!;
  };
  const tx: SyncTransactionKV = {
    get<T = unknown>(scope: string, key: string): T | null {
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    set<T = unknown>(scope: string, key: string, data: T): void {
      capture(scope, key);
      entriesFor(scope).set(key, data);
    },
    delete(scope: string, key: string): boolean {
      capture(scope, key);
      return store.get(scope)?.delete(key) ?? false;
    },
    list<T = unknown>(scope: string): T[] {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
  const rollback = (): void => {
    for (const scope of createdScopes) store.delete(scope);
    for (const [scope, keys] of priors) {
      if (createdScopes.has(scope)) continue;
      const entries = store.get(scope);
      for (const [key, prior] of keys) {
        if (prior.existed) entries?.set(key, prior.value);
        else entries?.delete(key);
      }
    }
  };
  return { tx, rollback };
}

function transactionKV(store: Store): TransactionKV {
  const entriesFor = (scope: string): Map<string, unknown> => {
    if (!store.has(scope)) store.set(scope, new Map());
    return store.get(scope)!;
  };
  return {
    async get<T = unknown>(scope: string, key: string): Promise<T | null> {
      return (store.get(scope)?.get(key) as T) ?? null;
    },
    async set<T = unknown>(scope: string, key: string, data: T): Promise<T> {
      entriesFor(scope).set(key, data);
      return data;
    },
    async delete(scope: string, key: string): Promise<boolean> {
      return store.get(scope)?.delete(key) ?? false;
    },
    async list<T = unknown>(scope: string): Promise<T[]> {
      const entries = store.get(scope);
      return entries ? (Array.from(entries.values()) as T[]) : [];
    },
  };
}

export class InMemoryKV {
  private store: Store = new Map();
  private diskStore: Store = new Map();
  private diskStamp: string | null = null;
  private diskLoaded = false;
  private pending: Pending = new Map();
  private deferredMutations = new Map<string, DeferredMutation>();
  private memoryTransactionTail: Promise<void> = Promise.resolve();
  private activeMemoryTxWrites: Map<string, Set<string>> | null = null;
  private lastRefreshError: string | null = null;

  constructor(private persistPath?: string) {
    this.refresh();
  }

  private applyPending(store: Store): void {
    applyPendingChanges(store, this.pending);
  }

  private refresh(): void {
    if (!this.persistPath) return;
    try {
      const currentStamp = existsSync(this.persistPath) ? fileStamp(statSync(this.persistPath)) : "missing";
      if (this.diskLoaded && currentStamp === this.diskStamp) return;
      const latest = readStoreSnapshot(this.persistPath);
      this.diskStore = latest.store;
      this.diskStamp = latest.stamp;
      this.diskLoaded = true;
      this.lastRefreshError = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== this.lastRefreshError) {
        this.lastRefreshError = msg;
        process.stderr.write(`[@agentmemory/mcp] Refresh failed: ${msg}\n`);
      }
    }
  }

  private record(scope: string, key: string, change: Mutation): void {
    if (!this.persistPath) return;
    if (!this.pending.has(scope)) this.pending.set(scope, new Map());
    this.pending.get(scope)!.set(key, change);
  }

  private logicalEntries(scope: string): Map<string, unknown> {
    if (!this.persistPath) {
      if (!this.store.has(scope)) this.store.set(scope, new Map());
      return this.store.get(scope)!;
    }
    this.refresh();
    const base = this.diskStore.get(scope);
    const changes = this.pending.get(scope);
    if (!changes) return base ?? new Map();
    const merged = new Map(base);
    for (const [key, change] of changes) {
      if (change.kind === "delete") merged.delete(key);
      else merged.set(key, change.value);
    }
    return merged;
  }

  async get<T = unknown>(scope: string, key: string): Promise<T | null> {
    if (this.persistPath) {
      this.refresh();
      const change = this.pending.get(scope)?.get(key);
      if (change) return change.kind === "delete" ? null : ((change.value as T) ?? null);
      return (this.diskStore.get(scope)?.get(key) as T) ?? null;
    }
    return (this.store.get(scope)?.get(key) as T) ?? null;
  }

  private noteMemoryWrite(scope: string, key: string): void {
    if (!this.activeMemoryTxWrites) return;
    let keys = this.activeMemoryTxWrites.get(scope);
    if (!keys) {
      keys = new Set();
      this.activeMemoryTxWrites.set(scope, keys);
    }
    keys.add(key);
  }

  async set<T = unknown>(scope: string, key: string, data: T): Promise<T> {
    if (!this.persistPath) {
      if (!this.store.has(scope)) this.store.set(scope, new Map());
      this.store.get(scope)!.set(key, data);
      this.noteMemoryWrite(scope, key);
      return data;
    }
    this.record(scope, key, { kind: "set", value: data });
    return data;
  }

  async delete(scope: string, key: string): Promise<boolean> {
    if (!this.persistPath) {
      const deleted = this.store.get(scope)?.delete(key) ?? false;
      if (deleted) this.noteMemoryWrite(scope, key);
      return deleted;
    }
    this.refresh();
    const change = this.pending.get(scope)?.get(key);
    const existed = change ? change.kind !== "delete" : this.diskStore.get(scope)?.has(key) ?? false;
    this.record(scope, key, { kind: "delete" });
    return existed;
  }

  async list<T = unknown>(scope: string): Promise<T[]> {
    const entries = this.logicalEntries(scope);
    return Array.from(entries.values()) as T[];
  }

  private ensureLockParent(lockPath: string): void {
    const dir = dirname(lockPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  private applyDeferredMutations(store: Store): DeferredOutcome {
    const outcome: DeferredOutcome = {
      evaluated: [...this.deferredMutations.values()],
      retainOnFailure: [],
      retainOnSuccess: [],
      postCommit: [],
      changed: false,
    };
    if (outcome.evaluated.length === 0) return outcome;
    const tx = syncTransactionKV(store);
    for (const mutation of outcome.evaluated) {
      let isolated: ReturnType<typeof undoableSyncTransactionKV> | undefined;
      try {
        if (!mutation.condition(tx.get(mutation.scope, mutation.key))) continue;
        isolated = undoableSyncTransactionKV(store);
        mutation.apply(isolated.tx);
        outcome.changed = true;
        outcome.retainOnFailure.push(mutation);
        if (mutation.onCommitted) outcome.postCommit.push(mutation.onCommitted);
      } catch (err) {
        isolated?.rollback();
        process.stderr.write(
          `[@agentmemory/mcp] Deferred mutation failed (${mutation.scope}/${mutation.key}): ${err instanceof Error ? err.message : String(err)}\n`,
        );
        outcome.retainOnFailure.push(mutation);
        outcome.retainOnSuccess.push(mutation);
      }
    }
    return outcome;
  }

  private reconcileDeferredMutations(outcome: DeferredOutcome, retained: DeferredMutation[]): void {
    const keep = new Set(retained);
    for (const mutation of outcome.evaluated) {
      if (keep.has(mutation)) continue;
      const id = deferredId(mutation);
      if (this.deferredMutations.get(id) === mutation) this.deferredMutations.delete(id);
    }
  }

  private runDeferredCommitHooks(outcome: DeferredOutcome): void {
    for (const hook of outcome.postCommit) {
      try {
        hook();
      } catch (err) {
        process.stderr.write(`[@agentmemory/mcp] Deferred commit hook failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  }

  deferMutation(mutation: DeferredMutation): void {
    if (!this.persistPath) return;
    const id = deferredId(mutation);
    const existing = this.deferredMutations.get(id);
    if (existing && mutation.isEquivalentTo?.(existing)) return;
    this.deferredMutations.delete(id);
    this.deferredMutations.set(id, mutation);
  }

  private busyLockError(lockPath: string): Error {
    try {
      const stat = statSync(lockPath);
      if (stat.isDirectory()) {
        return new Error(`Fallback store lock path ${lockPath} is a directory. Do not delete store data; configure a separate STANDALONE_PERSIST_PATH.`);
      }
      if (stat.isFile()) {
        const fd = openSync(lockPath, "r");
        let content: string;
        try {
          const buf = Buffer.alloc(64);
          const n = readSync(fd, buf, 0, buf.length, 0);
          content = buf.toString("utf-8", 0, n).trim();
        } finally {
          closeSync(fd);
        }
        if (content.startsWith("{")) {
          return new Error(`Fallback store lock path ${lockPath} looks like a JSON store, not a lock file. Do not delete it; configure a separate STANDALONE_PERSIST_PATH.`);
        }
        if (content.length === 0 || /^\d+$/.test(content)) {
          return new Error(`Fallback store is busy. Retry the save. If the lock is orphaned, stop all affected MCP hosts before removing only ${lockPath}`);
        }
      }
    } catch {}
    return new Error(`Fallback store is busy (lock path ${lockPath} is occupied). Stop all affected MCP hosts and confirm ${lockPath} is not another store before removing it.`);
  }

  private acquireLock(lockPath: string): number {
    this.ensureLockParent(lockPath);
    let lockFd: number | undefined;
    for (let attempt = 0; attempt <= 50; attempt++) {
      try {
        lockFd = openSync(lockPath, "wx", 0o600);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        if (attempt < 50) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    if (lockFd === undefined) {
      throw this.busyLockError(lockPath);
    }
    try {
      writeFileSync(lockFd, `${process.pid}\n`, "utf-8");
    } catch (err) {
      try { closeSync(lockFd); } catch {}
      try { rmSync(lockPath, { force: true }); } catch {}
      throw err;
    }
    return lockFd;
  }

  private async acquireLockAsync(lockPath: string): Promise<number> {
    this.ensureLockParent(lockPath);
    let lockFd: number | undefined;
    for (let attempt = 0; attempt <= 50; attempt++) {
      try {
        lockFd = openSync(lockPath, "wx", 0o600);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        if (attempt < 50) await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    if (lockFd === undefined) {
      throw this.busyLockError(lockPath);
    }
    try {
      writeFileSync(lockFd, `${process.pid}\n`, "utf-8");
    } catch (err) {
      try { closeSync(lockFd); } catch {}
      try { rmSync(lockPath, { force: true }); } catch {}
      throw err;
    }
    return lockFd;
  }

  private releaseLock(lockPath: string, lockFd: number): void {
    let sameFile = true;
    try {
      const fdStat = fstatSync(lockFd);
      const pathStat = statSync(lockPath);
      sameFile = fdStat.dev === pathStat.dev && fdStat.ino === pathStat.ino;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") sameFile = false;
    }
    try { closeSync(lockFd); } catch {}
    if (!sameFile) return;
    try { rmSync(lockPath, { force: true }); } catch (err) {
      process.stderr.write(`[@agentmemory/mcp] Could not release fallback lock: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  private noteWrittenSnapshot(store: Store, committedPending?: Pending): void {
    this.diskStore = store;
    if (committedPending) clearCommittedPending(this.pending, committedPending);
    else this.pending.clear();
    if (!this.persistPath) return;
    try {
      this.diskStamp = fileStamp(statSync(this.persistPath));
      this.diskLoaded = true;
    } catch {
      this.diskStamp = null;
      this.diskLoaded = false;
    }
  }

  persist(): boolean {
    if (!this.persistPath) return false;
    if (this.pending.size === 0 && this.deferredMutations.size === 0) return true;
    const lockPath = `${this.persistPath}.lock`;
    let lockFd: number | undefined;
    let deferredOutcome: DeferredOutcome | undefined;
    try {
      lockFd = this.acquireLock(lockPath);
      const latest = readStoreSnapshot(this.persistPath).store;
      const committedPending = clonePending(this.pending);
      this.applyPending(latest);
      deferredOutcome = this.applyDeferredMutations(latest);
      writeStoreAtomic(this.persistPath, latest);
      this.noteWrittenSnapshot(latest, committedPending);
      this.reconcileDeferredMutations(deferredOutcome, deferredOutcome.retainOnSuccess);
      this.runDeferredCommitHooks(deferredOutcome);
      return true;
    } catch (err) {
      if (deferredOutcome) this.reconcileDeferredMutations(deferredOutcome, deferredOutcome.retainOnFailure);
      process.stderr.write(
        `[@agentmemory/mcp] Persist failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return false;
    } finally {
      if (lockFd !== undefined) this.releaseLock(lockPath, lockFd);
    }
  }

  async transact<T>(fn: (tx: TransactionKV) => Promise<T>): Promise<TransactionResult<T>> {
    if (!this.persistPath) {
      const run = this.memoryTransactionTail.then(async (): Promise<TransactionResult<T>> => {
        const staged = cloneStore(this.store);
        const changes: Pending = new Map();
        const tx = transactionKV(staged);
        const trackedTx: TransactionKV = {
          get: (scope, key) => tx.get(scope, key),
          set: (scope, key, data) => {
            if (!changes.has(scope)) changes.set(scope, new Map());
            changes.get(scope)!.set(key, { kind: "set", value: data });
            return tx.set(scope, key, data);
          },
          delete: async (scope, key) => {
            const deleted = await tx.delete(scope, key);
            if (deleted) {
              if (!changes.has(scope)) changes.set(scope, new Map());
              changes.get(scope)!.set(key, { kind: "delete" });
            }
            return deleted;
          },
          list: (scope) => tx.list(scope),
        };
        const concurrentWrites = new Map<string, Set<string>>();
        this.activeMemoryTxWrites = concurrentWrites;
        try {
          const result = await fn(trackedTx);
          for (const [scope, scopeChanges] of changes) {
            const modified = concurrentWrites.get(scope);
            if (!modified) continue;
            for (const key of scopeChanges.keys()) {
              if (modified.has(key)) return { committed: false };
            }
          }
          applyPendingChanges(this.store, changes);
          return { committed: true, result };
        } catch {
          return { committed: false };
        } finally {
          if (this.activeMemoryTxWrites === concurrentWrites) {
            this.activeMemoryTxWrites = null;
          }
        }
      });
      this.memoryTransactionTail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    }

    const lockPath = `${this.persistPath}.lock`;
    let lockFd: number | undefined;
    let deferredOutcome: DeferredOutcome | undefined;
    try {
      lockFd = await this.acquireLockAsync(lockPath);
      const snapshot = readStoreSnapshot(this.persistPath);
      const latest = snapshot.store;
      const committedPending = clonePending(this.pending);
      this.applyPending(latest);
      deferredOutcome = this.applyDeferredMutations(latest);
      const tx = transactionKV(latest);
      let mutated = false;
      const trackedTx: TransactionKV = {
        get: (scope, key) => tx.get(scope, key),
        set: (scope, key, data) => {
          mutated = true;
          return tx.set(scope, key, data);
        },
        delete: async (scope, key) => {
          const deleted = await tx.delete(scope, key);
          if (deleted) mutated = true;
          return deleted;
        },
        list: (scope) => tx.list(scope),
      };
      const result = await fn(trackedTx);
      if (mutated || deferredOutcome.changed || committedPending.size > 0) {
        writeStoreAtomic(this.persistPath, latest);
        this.noteWrittenSnapshot(latest, committedPending);
      } else {
        this.diskStore = latest;
        this.diskStamp = snapshot.stamp;
        this.diskLoaded = true;
      }
      this.reconcileDeferredMutations(deferredOutcome, deferredOutcome.retainOnSuccess);
      this.runDeferredCommitHooks(deferredOutcome);
      return { committed: true, result };
    } catch (err) {
      if (deferredOutcome) this.reconcileDeferredMutations(deferredOutcome, deferredOutcome.retainOnFailure);
      process.stderr.write(
        `[@agentmemory/mcp] Persist failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return { committed: false };
    } finally {
      if (lockFd !== undefined) this.releaseLock(lockPath, lockFd);
    }
  }
}
