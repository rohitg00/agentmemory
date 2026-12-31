import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runJob } from "../src/functions/workspace-jobs.js";
import type { JobRequest } from "../src/functions/workspace-schema.js";
import type { StateKV } from "../src/state/kv.js";
import type { WorkspaceJob } from "../src/types.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "am-queue-"));
  vi.stubEnv("AGENTMEMORY_DATA_DIR", home);
  vi.spyOn(Date, "now").mockReturnValue(1000);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function queue(backend = "file") {
  const rows = new Map<string, WorkspaceJob>();
  const list = vi.fn(async () => [...rows.values()]);
  const get = vi.fn(async (_scope: string, id: string) => rows.get(id) ?? null);
  const set = vi.fn(async (scope: string, id: string, row: WorkspaceJob) => {
    if (scope === "jobs") rows.set(id, row);
  });
  const kv = { backend, list, get, set } as unknown as StateKV;
  const send = (req: JobRequest) => runJob(kv, "jobs", "worker", req);
  const schedule = (eventId: string, runAt: number) => send({ project: "q", op: "schedule",
    eventId, runAt, expiresAt: 50_000, content: "Run " + eventId, requirements: [] });
  const claim = async (scope = "jobs") => {
    const result = await runJob(kv, scope, "worker", { project: "q", op: "claim", leaseSeconds: 2 });
    expect(result.status_code).toBe(200);
    if (!("job" in result.body)) throw new Error("Expected a claim result");
    return result.body.job;
  };
  return { kv, rows, list, get, set, send, schedule, claim };
}

function row(id: string, runAt: number): WorkspaceJob {
  return { id, runAt, attempts: 0, expiresAt: 50_000, createdAt: new Date(0).toISOString(),
    content: "legacy", author: "app", requirements: [], revision: 1, fingerprint: id };
}

it("keeps idle claims independent of completed history and wakes on earlier work", async () => {
  const q = queue();
  for (let i = 0; i < 10_000; i++) {
    const job = row(String(i), 100);
    q.rows.set(job.id, { ...job, completedAt: 500 });
  }
  expect(await q.claim()).toBeNull();
  await q.schedule("later", 5000);
  q.get.mockClear();
  for (let i = 0; i < 100; i++) expect(await q.claim()).toBeNull();
  expect(q.list).toHaveBeenCalledTimes(1);
  expect(q.get).not.toHaveBeenCalled();
  await q.schedule("early", 1000);
  q.rows.clear();
  expect(await q.claim()).toMatchObject({ content: "Run early", attempt: 1 });
  expect(await q.claim()).toBeNull();
  vi.mocked(Date.now).mockReturnValue(5000);
  expect(await q.claim()).toMatchObject({ content: "Run early", attempt: 2 });
  expect(await q.claim()).toMatchObject({ content: "Run later", attempt: 1 });
  expect(q.list).toHaveBeenCalledTimes(1);
});

it("drops the hint if a synced schedule fails to reach iii", async () => {
  const q = queue();
  expect(await q.claim()).toBeNull();
  q.set.mockRejectedValueOnce(new Error("state stopped"));
  await expect(q.schedule("retry", 500)).rejects.toThrow("Workspace storage unavailable");
  expect(await q.claim()).toMatchObject({ content: "Run retry" });
  expect(q.list).toHaveBeenCalledTimes(2);
});

it("uses durable state after a failed acknowledgement and a live rollback", async () => {
  const q = queue();
  await q.schedule("once", 1);
  const job = await q.claim();
  if (!job || !("receipt" in job)) throw new Error("Expected lease");
  q.set.mockRejectedValueOnce(new Error("state stopped"));
  await expect(q.send({ op: "ack", project: "q", id: job.id, receipt: job.receipt,
    revision: 1, step: 0 })).rejects.toThrow("Workspace storage unavailable");
  vi.mocked(Date.now).mockReturnValue(4000);
  expect(await q.claim()).toBeNull();
  expect(q.rows.get(job.id)?.completedAt).toBe(1000);
});

it("rejects a renewal when its lease expires during persistence", async () => {
  const q = queue();
  await q.schedule("slow-renewal", 1000);
  const job = await q.claim();
  if (!job || !("receipt" in job)) throw new Error("Expected lease");
  const { id, receipt, revision } = job;
  vi.mocked(Date.now).mockReturnValue(2000);
  q.set.mockImplementationOnce(async (_scope, id, row) => {
    vi.mocked(Date.now).mockReturnValue(5000);
    q.rows.set(id, row);
  });

  const renewed = await q.send({ op: "renew", project: "q", id, receipt, revision, leaseSeconds: 2 });
  expect(renewed).toEqual({ status_code: 409, body: { error: "Lease expired during delivery" } });
  expect(await q.send({ op: "check", project: "q", id, receipt })).toEqual({
    status_code: 409, body: { error: "Lease no longer active" },
  });
});

it("rescans at the earliest omitted deadline and preserves tie order", async () => {
  const q = queue();
  for (let i = 0; i < 4096; i++) q.rows.set(String(i), row(String(i), 4000));
  q.rows.set("b", row("b", 2000));
  q.rows.set("a", row("a", 2000));
  expect(await q.claim()).toBeNull();
  expect(await q.claim()).toBeNull();
  expect(q.list).toHaveBeenCalledTimes(1);
  vi.mocked(Date.now).mockReturnValue(2000);
  expect(await q.claim()).toMatchObject({ id: "a" });
  expect(await q.claim()).toMatchObject({ id: "b" });
});

it("rebuilds after clock reversal or scope eviction without crossing stores", async () => {
  const q = queue();
  q.rows.set("x", { ...row("x", 10), expiresAt: 900 });
  expect(await q.claim()).toBeNull();
  vi.mocked(Date.now).mockReturnValue(800);
  expect(await q.claim()).toMatchObject({ id: "x" });
  for (let i = 0; i < 16; i++) expect(await q.claim("idle-" + i)).toBeNull();
  expect(await q.claim()).toBeNull();
  expect(q.list).toHaveBeenCalledTimes(19);
  const other = queue();
  expect(await other.claim()).toBeNull();
  expect(other.list).toHaveBeenCalledTimes(1);
});

it("continues to discover externally queued Redis jobs", async () => {
  const q = queue("redis");
  expect(await q.claim()).toBeNull();
  q.rows.set("y", row("y", 150));
  expect(await q.claim()).toMatchObject({ id: "y" });
});

it("reconciles terminal state, missing rows and legacy jobs across page boundaries", async () => {
  const q = queue();
  await q.schedule("finished", 1);
  const stale = [...q.rows.values()][0];
  const job = await q.claim();
  if (!job || !("receipt" in job)) throw new Error("Expected lease");
  await q.send({ op: "ack", project: "q", id: job.id, receipt: job.receipt, revision: 1, step: 0 });
  await q.schedule("missing", 3);

  const restarted = queue();
  restarted.rows.set("legacy", row("legacy", 4));
  restarted.kv.iterate = async function* <T>() {
    yield [stale as T];
    yield [restarted.rows.get("legacy") as T];
  };
  expect(await restarted.claim()).toMatchObject({ content: "Run missing" });
  expect(restarted.rows.get(job.id)?.completedAt).toBe(1000);
  expect(await restarted.claim()).toMatchObject({ id: "legacy" });
  expect(await restarted.claim()).toBeNull();
});

it("refuses a partial scan when the next iii page fails, then rebuilds", async () => {
  const q = queue();
  await q.schedule("new", 5);
  let failures = 1;
  q.kv.iterate = async function* <T>() {
    yield [...q.rows.values()] as T[];
    if (failures-- > 0) throw new Error("storage interrupted");
    yield [row("earlier", 1) as T];
  };
  await expect(q.claim()).rejects.toThrow("Workspace storage unavailable");
  expect(await q.claim()).toMatchObject({ id: "earlier" });
});
