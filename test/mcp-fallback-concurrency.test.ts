import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryKV } from "../src/mcp/in-memory-kv.js";
import { handleToolCall } from "../src/mcp/standalone.js";
import { resetHandleForTests, setLivezProbe } from "../src/mcp/rest-proxy.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "am-fallback-concurrency-"));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  resetHandleForTests();
  setLivezProbe(async () => ({ ok: false, status: 0, statusText: "forced local fallback" }));
});

afterEach(() => {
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
    rmSync(`${storePath}.lock`, { force: true });

    const saved = JSON.parse((await handleToolCall("memory_save", { content: "after lock" }, kv)).content[0].text);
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
    expect(auditEntries).toHaveLength(1);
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
});
