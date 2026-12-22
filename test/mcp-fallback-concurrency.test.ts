import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { InMemoryKV, siblingTempPath, type SyncTransactionKV } from "../src/mcp/in-memory-kv.js";
import { resetHandleForTests, setLivezProbe } from "../src/mcp/rest-proxy.js";

const originalWorkspaceToken = process.env["AGENTMEMORY_WORKSPACE_TOKEN"];
let handleToolCall!: typeof import("../src/mcp/standalone.js").handleToolCall;

beforeAll(async () => {
  delete process.env["AGENTMEMORY_WORKSPACE_TOKEN"];
  ({ handleToolCall } = await import("../src/mcp/standalone.js"));
});

afterAll(() => {
  if (originalWorkspaceToken === undefined) delete process.env["AGENTMEMORY_WORKSPACE_TOKEN"];
  else process.env["AGENTMEMORY_WORKSPACE_TOKEN"] = originalWorkspaceToken;
});

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "am-fallback-concurrency-"));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.stubEnv("AGENTMEMORY_FORCE_PROXY", "");
  resetHandleForTests();
  setLivezProbe(async () => ({ ok: false, status: 0, statusText: "forced local fallback" }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  setLivezProbe();
  resetHandleForTests();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function readStoreExists(path: string): boolean {
  return existsSync(path);
}

function readStore(path: string): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
}

describe("MCP local fallback concurrency", () => {
  it("does not rewrite or create the snapshot when nothing is pending", () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const kv = new InMemoryKV(storePath);
    expect(kv.persist()).toBe(true);
    expect(readStoreExists(storePath)).toBe(false);
  });

  it("creates a missing nested parent before taking the fallback lock", async () => {
    const dir = tempDir();
    const storePath = join(dir, "missing", "nested", "standalone.json");
    const kv = new InMemoryKV(storePath);
    await kv.set("mem:memories", "mem_saved", { id: "mem_saved" });
    expect(kv.persist()).toBe(true);

    const reopened = new InMemoryKV(storePath);
    expect(await reopened.get("mem:memories", "mem_saved")).toEqual({ id: "mem_saved" });
  });

  it("persists and transacts snapshots with a 220-byte basename", async () => {
    const dir = tempDir();
    const basename = `${"a".repeat(215)}.json`;
    expect(Buffer.byteLength(basename)).toBe(220);
    const storePath = join(dir, basename);
    const kv = new InMemoryKV(storePath);

    await kv.set("mem:memories", "mem_long_persist", { id: "mem_long_persist" });
    expect(kv.persist()).toBe(true);

    const txResult = await kv.transact(async (tx) => {
      await tx.set("mem:memories", "mem_long_tx", { id: "mem_long_tx" });
      return true;
    });
    expect(txResult).toEqual({ committed: true, result: true });

    const reopened = new InMemoryKV(storePath);
    expect(await reopened.get("mem:memories", "mem_long_persist")).toEqual({ id: "mem_long_persist" });
    expect(await reopened.get("mem:memories", "mem_long_tx")).toEqual({ id: "mem_long_tx" });
    expect(readdirSync(dir)).toEqual([basename]);
  });

  it("does not rewrite the snapshot when a transaction makes no changes", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const kv = new InMemoryKV(storePath);
    await kv.set("mem:memories", "mem_saved", { id: "mem_saved" });
    expect(kv.persist()).toBe(true);
    const before = statSync(storePath);

    const result = await kv.transact(async (tx) => tx.get("mem:memories", "mem_saved"));
    expect(result.committed).toBe(true);
    const after = statSync(storePath);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it("rolls back failed memory-only transactions", async () => {
    const kv = new InMemoryKV();
    await kv.set("scope", "key", { value: "kept" });

    const result = await kv.transact(async (tx) => {
      await tx.delete("scope", "key");
      throw new Error("transaction failed");
    });

    expect(result.committed).toBe(false);
    expect(await kv.get("scope", "key")).toEqual({ value: "kept" });
  });

  it("commits memory-only transactions without losing concurrent writes", async () => {
    const kv = new InMemoryKV();
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const transaction = kv.transact(async (tx) => {
      markEntered();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await tx.set("scope", "transactional", { value: "transaction" });
      return true;
    });

    await entered;
    await kv.set("scope", "ordinary", { value: "ordinary" });
    expect((await transaction).committed).toBe(true);
    expect(await kv.get("scope", "transactional")).toEqual({ value: "transaction" });
    expect(await kv.get("scope", "ordinary")).toEqual({ value: "ordinary" });
  });

  it("aborts memory-only transactions when a concurrent direct write changes a staged set key", async () => {
    const kv = new InMemoryKV();
    await kv.set("scope", "k", { value: "initial" });
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const transaction = kv.transact(async (tx) => {
      await tx.set("scope", "k", { value: "transaction" });
      await tx.set("scope", "sibling", { value: "should-rollback" });
      markEntered();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return true;
    });

    await entered;
    await kv.set("scope", "k", { value: "direct" });
    expect((await transaction).committed).toBe(false);
    expect(await kv.get("scope", "k")).toEqual({ value: "direct" });
    expect(await kv.get("scope", "sibling")).toBeNull();
  });

  it("aborts memory-only transactions when a concurrent direct write changes a staged delete key", async () => {
    const kv = new InMemoryKV();
    await kv.set("scope", "k", { value: "initial" });
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const transaction = kv.transact(async (tx) => {
      await tx.delete("scope", "k");
      await tx.set("scope", "sibling", { value: "should-rollback" });
      markEntered();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return true;
    });

    await entered;
    await kv.set("scope", "k", { value: "direct" });
    expect((await transaction).committed).toBe(false);
    expect(await kv.get("scope", "k")).toEqual({ value: "direct" });
    expect(await kv.get("scope", "sibling")).toBeNull();
  });

  it("aborts memory-only transactions on concurrent direct delete or ABA rewrite of a staged key", async () => {
    const kvDelete = new InMemoryKV();
    await kvDelete.set("scope", "k", { value: "initial" });
    let enteredDelete!: () => void;
    const deleteReady = new Promise<void>((resolve) => {
      enteredDelete = resolve;
    });
    const deleteTx = kvDelete.transact(async (tx) => {
      await tx.set("scope", "k", { value: "transaction" });
      enteredDelete();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return true;
    });
    await deleteReady;
    expect(await kvDelete.delete("scope", "k")).toBe(true);
    expect((await deleteTx).committed).toBe(false);
    expect(await kvDelete.get("scope", "k")).toBeNull();

    const kvAba = new InMemoryKV();
    const initial = { value: "initial" };
    await kvAba.set("scope", "k", initial);
    let enteredAba!: () => void;
    const abaReady = new Promise<void>((resolve) => {
      enteredAba = resolve;
    });
    const abaTx = kvAba.transact(async (tx) => {
      await tx.set("scope", "k", { value: "transaction" });
      enteredAba();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return true;
    });
    await abaReady;
    await kvAba.set("scope", "k", { value: "intermediate" });
    await kvAba.set("scope", "k", initial);
    expect((await abaTx).committed).toBe(false);
    expect(await kvAba.get("scope", "k")).toBe(initial);
  });

  it("preserves deferred work registered during successful transactions", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const kv = new InMemoryKV(storePath);
    const mutation = (key: string) => ({
      scope: "deferred",
      key,
      condition: (value: unknown) => value === null,
      apply: (tx: SyncTransactionKV) => tx.set("deferred", key, { key }),
    });
    kv.deferMutation(mutation("evaluated"));

    const result = await kv.transact(async () => {
      kv.deferMutation(mutation("registered-during-transaction"));
      return true;
    });

    expect(result.committed).toBe(true);
    let saved = readStore(storePath);
    expect(saved["deferred"]?.["evaluated"]).toEqual({ key: "evaluated" });
    expect(saved["deferred"]?.["registered-during-transaction"]).toBeUndefined();
    expect(kv.persist()).toBe(true);
    saved = readStore(storePath);
    expect(saved["deferred"]?.["registered-during-transaction"]).toEqual({ key: "registered-during-transaction" });
  });

  it("preserves deferred work registered during failed transactions", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const kv = new InMemoryKV(storePath);
    const mutation = (key: string) => ({
      scope: "deferred",
      key,
      condition: (value: unknown) => value === null,
      apply: (tx: SyncTransactionKV) => tx.set("deferred", key, { key }),
    });
    kv.deferMutation(mutation("evaluated-before-failure"));

    const result = await kv.transact(async () => {
      kv.deferMutation(mutation("registered-before-failure"));
      throw new Error("transaction failed");
    });

    expect(result.committed).toBe(false);
    expect(kv.persist()).toBe(true);
    const saved = readStore(storePath);
    expect(saved["deferred"]?.["evaluated-before-failure"]).toEqual({ key: "evaluated-before-failure" });
    expect(saved["deferred"]?.["registered-before-failure"]).toEqual({ key: "registered-before-failure" });
  });

  it("discards partial changes when a deferred mutation throws", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const kv = new InMemoryKV(storePath);
    await kv.set("scope", "target", { value: "kept" });
    expect(kv.persist()).toBe(true);
    let shouldThrow = true;
    kv.deferMutation({
      scope: "scope",
      key: "target",
      condition: (value) => value !== null,
      apply: (tx) => {
        tx.delete("scope", "target");
        if (shouldThrow) throw new Error("audit write failed");
      },
    });

    expect(kv.persist()).toBe(true);
    expect(readStore(storePath)["scope"]?.["target"]).toEqual({ value: "kept" });
    shouldThrow = false;
    expect(kv.persist()).toBe(true);
    expect(readStore(storePath)["scope"]?.["target"]).toBeUndefined();
  });

  it("rolls back scopes created by a deferred mutation that throws", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const kv = new InMemoryKV(storePath);
    await kv.set("scope", "target", { value: "kept" });
    expect(kv.persist()).toBe(true);
    let shouldThrow = true;
    kv.deferMutation({
      scope: "scope",
      key: "target",
      condition: (value) => value !== null,
      apply: (tx) => {
        tx.set("brand-new-scope", "audit", { id: "audit" });
        if (shouldThrow) throw new Error("audit write failed");
      },
    });

    expect(kv.persist()).toBe(true);
    expect(readStore(storePath)["brand-new-scope"]).toBeUndefined();
    shouldThrow = false;
    expect(kv.persist()).toBe(true);
    expect(readStore(storePath)["brand-new-scope"]?.["audit"]).toEqual({ id: "audit" });
  });

  it("replays many deferred mutations correctly", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const kv = new InMemoryKV(storePath);
    for (let i = 0; i < 5000; i++) await kv.set("mem:memories", `live_${i}`, { id: `live_${i}` });
    for (let i = 0; i < 500; i++) await kv.set("mem:memories", `expired_${i}`, { id: `expired_${i}` });
    expect(kv.persist()).toBe(true);

    let evaluations = 0;
    for (let i = 0; i < 500; i++) {
      const key = `expired_${i}`;
      kv.deferMutation({
        scope: "mem:memories",
        key,
        condition: (value) => {
          evaluations++;
          return value !== null;
        },
        apply: (tx) => {
          tx.delete("mem:memories", key);
          tx.set("mem:audit:2026-12", `audit_${key}`, { id: `audit_${key}` });
        },
      });
    }

    expect(kv.persist()).toBe(true);
    expect(evaluations).toBe(500);
    expect(kv.persist()).toBe(true);
    expect(evaluations).toBe(500);
    const saved = readStore(storePath);
    expect(Object.keys(saved["mem:memories"])).toHaveLength(5000);
    expect(Object.keys(saved["mem:audit:2026-12"] ?? {})).toHaveLength(500);
  });

  it("keeps the first of two equivalent deferred mutations and a replacement queued during replay", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const kv = new InMemoryKV(storePath);
    await kv.set("mem:memories", "mem_a", { id: "mem_a" });
    expect(kv.persist()).toBe(true);

    const seen: string[] = [];
    const deferred = (name: string, apply: (tx: SyncTransactionKV) => void = () => {}) => ({
      scope: "mem:memories",
      key: "mem_a",
      condition: () => {
        seen.push(name);
        return true;
      },
      apply,
      isEquivalentTo: () => name === "second",
    });
    kv.deferMutation(deferred("first", () => kv.deferMutation(deferred("replacement"))));
    kv.deferMutation(deferred("second"));

    expect(kv.persist()).toBe(true);
    expect(seen).toEqual(["first"]);
    expect(kv.persist()).toBe(true);
    expect(seen).toEqual(["first", "replacement"]);
    expect(kv.persist()).toBe(true);
    expect(seen).toEqual(["first", "replacement"]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails the save instead of replacing a snapshot it cannot read",
    async () => {
      const dir = tempDir();
      const locked = join(dir, "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "standalone.json"), JSON.stringify({ "mem:memories": { mem_old: { id: "mem_old" } } }));
      const storePath = join(dir, "standalone.json");
      symlinkSync(join(locked, "standalone.json"), storePath);
      chmodSync(locked, 0o000);
      try {
        const kv = new InMemoryKV(storePath);
        await kv.set("mem:memories", "mem_new", { id: "mem_new" });
        expect(kv.persist()).toBe(false);
        expect(lstatSync(storePath).isSymbolicLink()).toBe(true);
      } finally {
        chmodSync(locked, 0o700);
      }
      expect(readStore(storePath)["mem:memories"]).toEqual({ mem_old: { id: "mem_old" } });
    },
  );

  it("merges independent writes from two fallback hosts", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const first = new InMemoryKV(storePath);
    const second = new InMemoryKV(storePath);

    await first.set("mem:memories", "mem_base", { id: "mem_base" });
    expect(first.persist()).toBe(true);
    expect(await second.get("mem:memories", "mem_base")).toEqual({ id: "mem_base" });

    await first.set("mem:memories", "mem_first", { id: "mem_first" });
    await second.set("mem:memories", "mem_second", { id: "mem_second" });
    expect(first.persist()).toBe(true);
    expect(second.persist()).toBe(true);

    const saved = readStore(storePath);
    expect(Object.keys(saved["mem:memories"]).sort()).toEqual(["mem_base", "mem_first", "mem_second"]);
  });

  it("keeps writes that arrive while a transaction is committing", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const kv = new InMemoryKV(storePath);
    await kv.set("mem:memories", "mem_base", { id: "mem_base" });
    expect(kv.persist()).toBe(true);

    const transaction = kv.transact(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      void kv.set("mem:memories", "mem_late", { id: "mem_late" });
      return true;
    });
    expect((await transaction).committed).toBe(true);

    expect(await kv.get("mem:memories", "mem_late")).toEqual({ id: "mem_late" });
    expect(readStore(storePath)["mem:memories"]["mem_late"]).toBeUndefined();
    expect(kv.persist()).toBe(true);
    expect(readStore(storePath)["mem:memories"]["mem_late"]).toEqual({ id: "mem_late" });
  });

  it("sees atomically replaced snapshots without dropping pending writes", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const writer = new InMemoryKV(storePath);
    await writer.set("mem:memories", "mem_disk", { id: "mem_disk", version: 1 });
    expect(writer.persist()).toBe(true);

    const reader = new InMemoryKV(storePath);
    expect(await reader.get("mem:memories", "mem_disk")).toEqual({ id: "mem_disk", version: 1 });

    await writer.set("mem:memories", "mem_disk", { id: "mem_disk", version: 2 });
    expect(writer.persist()).toBe(true);
    expect(await reader.get("mem:memories", "mem_disk")).toEqual({ id: "mem_disk", version: 2 });

    await reader.set("mem:memories", "mem_pending", { id: "mem_pending" });
    const otherWriter = new InMemoryKV(storePath);
    await otherWriter.set("mem:memories", "mem_other", { id: "mem_other" });
    expect(otherWriter.persist()).toBe(true);

    expect(await reader.get("mem:memories", "mem_pending")).toEqual({ id: "mem_pending" });
    expect(await reader.get("mem:memories", "mem_other")).toEqual({ id: "mem_other" });
    expect(readStore(storePath)["mem:memories"]["mem_pending"]).toBeUndefined();
  });

  it("queues expiry cleanup when the fallback lock blocks the scan transaction", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const seed = new InMemoryKV(storePath);
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const memory = {
      id: "mem_expired_locked",
      type: "fact",
      title: "locked expired needle",
      content: "locked expired needle",
      createdAt: expiredAt,
      updatedAt: expiredAt,
      strength: 7,
      version: 1,
      isLatest: true,
      sessionIds: [],
      forgetAfter: expiredAt,
    };
    await seed.set("mem:memories", memory.id, memory);
    expect(seed.persist()).toBe(true);

    writeFileSync(`${storePath}.lock`, "other-process\n", { encoding: "utf-8", flag: "wx" });
    const kv = new InMemoryKV(storePath);
    const recalled = JSON.parse((await handleToolCall("memory_recall", { query: "needle" }, kv)).content[0].text);
    expect(JSON.stringify(recalled)).not.toContain("locked expired needle");
    expect(recalled.pruningDeferred).toBe(true);
    expect(recalled.warning).toContain("deferred");

    const tightText = (await handleToolCall("memory_recall", { query: "needle", format: "evidence", token_budget: 48 }, kv)).content[0].text;
    expect(Buffer.byteLength(tightText)).toBeLessThanOrEqual(48);
    expect(JSON.parse(tightText)).toEqual({ evidence: [], pruningDeferred: true });

    const tightCappedText = (await handleToolCall("memory_recall", { query: "needle", format: "evidence", token_budget: 48, limit: 500 }, kv)).content[0].text;
    expect(Buffer.byteLength(tightCappedText)).toBeLessThanOrEqual(48);
    expect(JSON.parse(tightCappedText)).toEqual({ evidence: [], pruningDeferred: true });

    const roomyText = (await handleToolCall("memory_recall", { query: "needle", format: "evidence", token_budget: 200 }, kv)).content[0].text;
    expect(Buffer.byteLength(roomyText)).toBeLessThanOrEqual(200);
    const roomy = JSON.parse(roomyText);
    expect(roomy.pruningDeferred).toBe(true);
    expect(roomy.warning).toContain("deferred");

    rmSync(`${storePath}.lock`, { force: true });

    const saved = JSON.parse((await handleToolCall("memory_save", { content: "after lock" }, kv)).content[0].text);
    expect(saved.storage).toBe("local");
    const cleanText = (await handleToolCall("memory_recall", { query: "needle", format: "evidence", token_budget: 48 }, kv)).content[0].text;
    expect(JSON.parse(cleanText)).toEqual({ evidence: [] });
    const persisted = readStore(storePath);
    expect(persisted["mem:memories"]?.[memory.id]).toBeUndefined();
    const auditEntries = Object.entries(persisted)
      .filter(([scope]) => /^mem:audit:\d{4}-\d{2}$/.test(scope))
      .flatMap(([, entries]) => Object.values(entries))
      .filter((entry) => {
        const audit = entry as { functionId?: string; targetIds?: unknown };
        return audit.functionId === "mem::auto-forget" && Array.isArray(audit.targetIds) && audit.targetIds.includes(memory.id);
      });
    expect(auditEntries).toHaveLength(1);
  });

  it("drops queued expiry cleanup when another host removes the memory first", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const seed = new InMemoryKV(storePath);
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const memory = {
      id: "mem_expired_superseded",
      type: "fact",
      title: "superseded expired needle",
      content: "superseded expired needle",
      createdAt: expiredAt,
      updatedAt: expiredAt,
      strength: 7,
      version: 1,
      isLatest: true,
      sessionIds: [],
      forgetAfter: expiredAt,
    };
    await seed.set("mem:memories", memory.id, memory);
    expect(seed.persist()).toBe(true);

    writeFileSync(`${storePath}.lock`, "other-process\n", { encoding: "utf-8", flag: "wx" });
    const first = new InMemoryKV(storePath);
    await handleToolCall("memory_recall", { query: "needle" }, first);
    rmSync(`${storePath}.lock`, { force: true });

    const second = new InMemoryKV(storePath);
    await second.delete("mem:memories", memory.id);
    expect(second.persist()).toBe(true);
    const saved = JSON.parse((await handleToolCall("memory_save", { content: "after superseded expiry" }, first)).content[0].text);
    expect(saved.storage).toBe("local");

    const persisted = readStore(storePath);
    expect(persisted["mem:memories"]?.[memory.id]).toBeUndefined();
    const auditEntries = Object.entries(persisted)
      .filter(([scope]) => /^mem:audit:\d{4}-\d{2}$/.test(scope))
      .flatMap(([, entries]) => Object.values(entries))
      .filter((entry) => {
        const audit = entry as { functionId?: string; targetIds?: unknown };
        return audit.functionId === "mem::auto-forget" && Array.isArray(audit.targetIds) && audit.targetIds.includes(memory.id);
      });
    expect(auditEntries).toHaveLength(0);
  });

  it("warns against deleting a JSON store occupying the derived lock path", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    writeFileSync(`${storePath}.lock`, JSON.stringify({ "mem:memories": {} }), "utf-8");
    const kv = new InMemoryKV(storePath);
    await kv.set("mem:memories", "m1", { id: "m1" });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let output = "";
    try {
      expect(kv.persist()).toBe(false);
      output = stderr.mock.calls.map((c) => String(c[0])).join("");
    } finally {
      stderr.mockRestore();
    }
    expect(output).toContain("Do not delete it");
    expect(output).toContain("STANDALONE_PERSIST_PATH");
  });

  it("recovers expiry cleanup when the audit month index is malformed", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const memory = {
      id: "mem_expired_bad_index",
      type: "fact",
      title: "bad index expired needle",
      content: "bad index expired needle",
      createdAt: expiredAt,
      updatedAt: expiredAt,
      strength: 7,
      version: 1,
      isLatest: true,
      sessionIds: [],
      forgetAfter: expiredAt,
    };
    writeFileSync(storePath, JSON.stringify({
      "mem:memories": { [memory.id]: memory },
      "mem:audit:months": { index: { months: 42 } },
    }), { encoding: "utf-8", mode: 0o600 });

    const kv = new InMemoryKV(storePath);
    await handleToolCall("memory_recall", { query: "needle" }, kv);
    const persisted = readStore(storePath);
    expect(persisted["mem:memories"]?.[memory.id]).toBeUndefined();
    const index = persisted["mem:audit:months"]?.["index"] as { months?: unknown } | undefined;
    expect(Array.isArray(index?.months)).toBe(true);
    expect(index?.months as string[]).toHaveLength(1);
  });

  it("records one auto-forget audit entry when two hosts expire the same memory", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const seed = new InMemoryKV(storePath);
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const memory = {
      id: "mem_expired",
      type: "fact",
      title: "expired needle",
      content: "expired needle",
      createdAt: expiredAt,
      updatedAt: expiredAt,
      strength: 7,
      version: 1,
      isLatest: true,
      sessionIds: [],
      forgetAfter: expiredAt,
    };
    await seed.set("mem:memories", memory.id, memory);
    expect(seed.persist()).toBe(true);

    const first = new InMemoryKV(storePath);
    const second = new InMemoryKV(storePath);
    expect(await first.get("mem:memories", memory.id)).toMatchObject({ id: memory.id });
    expect(await second.get("mem:memories", memory.id)).toMatchObject({ id: memory.id });

    await Promise.all([
      handleToolCall("memory_recall", { query: "needle" }, first),
      handleToolCall("memory_recall", { query: "needle" }, second),
    ]);

    const saved = readStore(storePath);
    expect(saved["mem:memories"]?.[memory.id]).toBeUndefined();
    const auditEntries = Object.entries(saved)
      .filter(([scope]) => /^mem:audit:\d{4}-\d{2}$/.test(scope))
      .flatMap(([, entries]) => Object.values(entries))
      .filter((entry) => {
        const audit = entry as { functionId?: string; targetIds?: unknown };
        return audit.functionId === "mem::auto-forget" && Array.isArray(audit.targetIds) && audit.targetIds.includes(memory.id);
      });
    expect(auditEntries).toHaveLength(1);
  });

  it("retains pending writes queued during a deferred mutation callback in persist()", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    const kv = new InMemoryKV(storePath);
    await kv.set("scope", "target", { v: 1 });
    expect(kv.persist()).toBe(true);

    kv.deferMutation({
      scope: "scope",
      key: "target",
      condition: (value) => (value as { v?: number } | null)?.v === 1,
      apply: (tx) => {
        tx.set("scope", "target", { v: 2 });
        void kv.set("scope", "reentrant", { v: 3 });
      },
    });

    expect(kv.persist()).toBe(true);
    expect(kv.persist()).toBe(true);

    const saved = readStore(storePath);
    expect(saved.scope?.target).toEqual({ v: 2 });
    expect(saved.scope?.reentrant).toEqual({ v: 3 });
  });

  it("logs unreadable fallback snapshots once on refresh without spamming repeated reads", async () => {
    const dir = tempDir();
    const storePath = join(dir, "standalone.json");
    writeFileSync(storePath, "{broken", "utf8");

    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const kv = new InMemoryKV(storePath);
      expect(await kv.get("scope", "missing")).toBeNull();
      expect(await kv.get("scope", "missing")).toBeNull();
      const messages = stderrSpy.mock.calls.map(([chunk]) => String(chunk));
      expect(messages.filter((line) => line.includes("Refresh failed:"))).toHaveLength(1);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("stages atomic temp files in the real parent directory when persistPath has .. after a symlink", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const root = tempDir();
    const realParent = join(root, "real-parent");
    const releases = join(realParent, "releases");
    const linkParent = join(root, "link-parent");
    mkdirSync(releases, { recursive: true });
    mkdirSync(linkParent, { recursive: true });
    const link = join(linkParent, "current");
    symlinkSync(releases, link);

    // Make the lexical parent read-only so staging into linkParent instead of realParent fails EACCES.
    chmodSync(linkParent, 0o555);
    try {
      const storePath = `${link}/../standalone.json`;
      const kv = new InMemoryKV(storePath);
      await kv.set("scope", "k", { ok: true });
      expect(kv.persist()).toBe(true);
      expect(readStore(join(realParent, "standalone.json"))).toEqual({ scope: { k: { ok: true } } });
    } finally {
      chmodSync(linkParent, 0o755);
    }
  });

  it("preserves Windows drive-relative prefixes and POSIX backslashes in siblingTempPath", () => {
    const driveRelative = siblingTempPath("D:standalone.json", win32);
    expect(driveRelative.startsWith(`D:.agentmemory.${process.pid}.`)).toBe(true);
    expect(win32.dirname(driveRelative)).toBe("D:");

    const forwardSlashWin = siblingTempPath("/tmp/test-kv.json", win32);
    expect(win32.dirname(forwardSlashWin)).toBe(win32.dirname("/tmp/test-kv.json"));

    const posixBackslash = `/tmp/${"界".repeat(72)}\\store.json`;
    const staged = siblingTempPath(posixBackslash, posix);
    expect(posix.dirname(staged)).toBe("/tmp");
    expect(Buffer.byteLength(posix.basename(staged))).toBeLessThanOrEqual(255);
  });

  it("persists a POSIX snapshot with a backslash late in a long multibyte basename", async () => {
    if (process.platform === "win32") return;
    const dir = tempDir();
    const fileName = `${"界".repeat(72)}\\store.json`;
    expect(Buffer.byteLength(fileName)).toBeLessThan(240);
    const storePath = join(dir, fileName);
    const kv = new InMemoryKV(storePath);

    await kv.set("scope", "k", { ok: true });
    expect(kv.persist()).toBe(true);

    const reopened = new InMemoryKV(storePath);
    expect(await reopened.get("scope", "k")).toEqual({ ok: true });
  });
});
