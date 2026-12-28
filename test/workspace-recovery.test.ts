import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerWorkspaceFunction, workspaceRequest } from "../src/functions/workspace.js";
import type { StateBackend, StateKV } from "../src/state/kv.js";
import type { JobCheckpoint, WorkspaceRecord } from "../src/types.js";

const token = randomBytes(32).toString("hex");
const auth = "Bearer " + token;
const schedule = { op: "schedule", eventId: "build", content: "Check <private>raw</private>", runAt: 100, expiresAt: 100_000 };
const save = { op: "save", eventId: "decision", messages: [{ role: "user", content: "Use Quartz on Friday" }] };
const claim = { op: "claim", leaseSeconds: 5 };
let dir: string;
let root: string;
let disk: Map<string, Map<string, unknown>>;
let call: (data: object, project?: string) => Promise<{ status_code: number; body: WorkspaceReply }>;

type WorkspaceReply = {
  id?: string;
  job?: { id: string; receipt?: string; attempt: number; step: number; leaseUntil: number; checkpoint?: JobCheckpoint } | null;
  results?: { sourceId: string }[];
  records?: WorkspaceRecord[];
  state?: string;
  step?: number;
  replay?: boolean;
  error?: string;
};

async function claimJob(project?: string) {
  const { status_code, body: { job } } = await call(claim, project);
  expect(status_code).toBe(200);
  if (!job?.receipt) throw new Error("Expected a job with a lease receipt");
  return { ...job, receipt: job.receipt };
}

function start(backend: StateBackend = "file") {
  const kv = {
    backend,
    async get(scope: string, id: string) { return disk.get(scope)?.get(id) ?? null; },
    async list(scope: string) { return [...(disk.get(scope)?.values() ?? [])]; },
    async set(scope: string, id: string, row: unknown) {
      if (!disk.has(scope)) disk.set(scope, new Map());
      disk.get(scope)!.set(id, structuredClone(row));
    },
  };
  registerWorkspaceFunction({
    registerFunction(_: string, fn: (input: unknown) => ReturnType<typeof call>) {
      call = (data, project = "demo") => fn(workspaceRequest(auth, { project, ...data }));
    },
  } as never, kv as unknown as StateKV);
}

async function entryFiles() {
  return (await readdir(root, { recursive: true })).filter(f => f.endsWith(".json")).map(f => join(root, f));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "am-recovery-"));
  root = join(dir, "state_store.db", ".workspace-recovery");
  vi.stubEnv("AGENTMEMORY_DATA_DIR", dir);
  vi.spyOn(Date, "now").mockReturnValue(1_000);
  const tokenSha256 = createHash("sha256").update(token).digest("hex");
  await writeFile(join(dir, "workspaces.json"), JSON.stringify({ principals: [{ id: "worker", tokenSha256 }] }));
  disk = new Map();
  start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe("workspace recovery after a lost state snapshot", () => {
  it("redelivers pending jobs in their own scope without repeating an enqueue", async () => {
    const { id } = (await call(schedule)).body;
    const [file] = await entryFiles();
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain("raw");
    expect(raw).not.toContain(token);
    disk.clear();
    start();
    expect((await call(claim, "other")).body.job).toBeNull();
    expect((await call(claim)).body.job).toMatchObject({ id, attempt: 1, content: "Check [REDACTED]" });
    disk.clear();
    expect((await call(schedule)).body).toEqual({ id, replay: true, state: "leased" });
    expect((await call({ ...schedule, content: "changed" })).status_code).toBe(409);
    expect((await call(claim)).body.job).toBeNull();
  });

  it("repairs a live rollback of a renewed lease, steering and checkpoint before a takeover", async () => {
    await call(schedule);
    const stale = structuredClone(disk);
    const { id, receipt } = await claimJob();
    const lease = { id, receipt, revision: 1 };
    await call({ ...lease, op: "renew", leaseSeconds: 10 });
    await call({ op: "steer", id, revision: 1, content: "Verify again" });
    const checkpoint = { op: "checkpoint", ...lease, revision: 2, step: 0, progress: "Done", next: "Report", checks: [] };
    expect((await call(checkpoint)).body.step).toBe(1);
    disk = stale;
    vi.mocked(Date.now).mockReturnValue(7_000);
    expect((await call(claim)).body.job).toBeNull();
    expect((await call({ op: "check", id, receipt })).body.job).toMatchObject({
      revision: 2, leaseUntil: 11_000, content: "Verify again", checkpoint: { step: 1 },
    });
    vi.mocked(Date.now).mockReturnValue(11_001);
    const next = await claimJob();
    expect(next).toMatchObject({ attempt: 2, checkpoint: { step: 1 } });
    expect(next.receipt).not.toEqual(receipt);
    disk.clear();
    expect((await call({ op: "check", id, receipt })).status_code).toBe(409);
  });

  it.each(["ack", "cancel"])("keeps %s final across restart and discards instruction and evidence", async op => {
    await call(schedule);
    const stale = structuredClone(disk);
    const { id, receipt } = await claimJob();
    const lease = { id, receipt, revision: 1 };
    await call({ ...lease, op: "checkpoint", step: 0, progress: "sensitive", next: "Report", checks: [] });
    const finish = op === "ack" ? { op, ...lease, step: 1 } : { op, id };
    expect((await call(finish)).status_code).toBe(200);
    const files = await entryFiles();
    expect(files).toHaveLength(1);
    expect(await readFile(files[0], "utf8")).not.toMatch(/sensitive|Check|Report/);
    disk = stale;
    start();
    expect((await call(claim)).body.job).toBeNull();
    expect((await call(finish)).body.replay).toBe(true);
    expect((await call({ op: "status", id })).body).toMatchObject({
      state: op === "ack" ? "completed" : "cancelled", attempts: 1, step: 1,
    });
  });

  it("recovers a saved decision and never resurrects the text of a forgotten record", async () => {
    const { id } = (await call(save)).body;
    const stale = structuredClone(disk);
    disk.clear();
    start();
    expect((await call({ op: "search", query: "Quartz" })).body.results?.[0]?.sourceId).toBe(id);
    expect((await call({ op: "forget", id })).status_code).toBe(200);
    expect(await readFile((await entryFiles())[0], "utf8")).not.toContain("Quartz");
    disk = stale;
    start();
    expect((await call(save)).status_code).toBe(410);
    expect((await call({ op: "export" })).body.records).toEqual([]);
  });

  it("fails closed on a corrupt journal and does not expose paths or content", async () => {
    const { id } = (await call(schedule)).body;
    const [path] = await entryFiles();
    await writeFile(path, (await readFile(path, "utf8")).replace("Check", "altered"));
    disk.clear();
    const status = await call({ op: "status", id });
    expect(status).toEqual({ status_code: 503, body: { error: "Workspace storage unavailable" } });
    expect((await call(claim)).status_code).toBe(503);
    expect(disk.size).toBe(0);
  });

  it("does not acknowledge a transition when its recovery file cannot be committed", async () => {
    await mkdir(join(dir, "state_store.db"));
    await writeFile(root, "blocked");
    expect((await call({ ...save, eventId: undefined })).status_code).toBe(503);
    expect(disk.size).toBe(0);
  });

  it("ignores a torn staging write and replaces it on the next transition", async () => {
    const { id } = (await call(schedule)).body;
    const [file] = await entryFiles();
    const pending = join(dirname(file), ".pending");
    await writeFile(pending, '{"partial":');
    disk.clear();
    expect((await claimJob()).id).toBe(id);
    await expect(stat(pending)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never reopens an already closed job if a pre-journal writer finished it", async () => {
    const { id } = (await call(schedule)).body;
    const [file] = await entryFiles();
    const stale = await readFile(file);
    await call({ op: "cancel", id });
    await writeFile(file, stale);
    expect((await call({ op: "status", id })).body.state).toBe("cancelled");
    disk.clear();
    expect((await call(claim)).body.job).toBeNull();
  });

  it("preserves the last synced lease across short headers, partial UTF-8 and a missing commit marker", async () => {
    await call(schedule);
    const { id, receipt } = await claimJob();
    const [path] = await entryFiles();
    const leased = await readFile(path);
    const request = { op: "checkpoint", id, receipt, revision: 1, step: 0,
      progress: "Reviewed 東京", next: "Report", checks: [] };
    expect((await call(request)).body.step).toBe(1);
    const completed = await readFile(path);
    expect(completed.subarray(0, leased.length)).toEqual(leased);
    const firstByte = completed.indexOf("東京");
    expect(firstByte).toBeGreaterThan(leased.length);
    for (const end of [leased.length + 1, leased.length + 8, firstByte + 1, completed.length - 1]) {
      await writeFile(path, completed.subarray(0, end));
      disk.clear();
      start();
      expect((await call({ op: "check", id, receipt })).body.job?.step).toBe(0);
      expect((await call(claim)).body.job).toBeNull();
      expect((await call(request)).body.step).toBe(1);
      disk.clear();
      expect((await call({ op: "check", id, receipt })).body.job?.checkpoint?.progress).toBe("Reviewed 東京");
    }
  });

  it("rejects damaged complete frames instead of falling back to an older lease", async () => {
    await call(schedule);
    const { id, receipt } = await claimJob();
    const [path] = await entryFiles();
    const data = await readFile(path, "utf8");
    for (const broken of [data.replace(receipt, "X".repeat(receipt.length)), data.replace(/\n[0-9a-f]{8}/, "\n00000010")]) {
      expect(broken).not.toBe(data);
      await writeFile(path, broken);
      disk.clear();
      expect((await call({ op: "status", id })).status_code).toBe(503);
      expect((await call(claim)).status_code).toBe(503);
      expect(disk.size).toBe(0);
    }
  });

  it("does not publish a lease when the append sync fails", async () => {
    await call({ ...schedule, content: "Check 東京" });
    const [path] = await entryFiles();
    const before = await readFile(path);
    const handle = await open(path, "r");
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const sync = vi.spyOn(prototype, "sync").mockRejectedValueOnce(new Error("sync failed"));
    expect((await call(claim)).status_code).toBe(503);
    expect(await readFile(path)).toEqual(before);
    const stored = [...disk.values()][0].values().next().value;
    expect(stored).toMatchObject({ attempts: 0 });
    expect(stored).not.toHaveProperty("lease");
    sync.mockRestore();
    disk.clear();
    expect((await claimJob()).attempt).toBe(1);
  });

  it("bounds renewals and replaces the entire log on steering, new evidence and closure", async () => {
    await call(schedule);
    const { id, receipt } = await claimJob();
    const [path] = await entryFiles();
    const lease = { id, receipt, revision: 1 };
    for (let i = 0; i < 12; i++) {
      expect((await call({ op: "renew", ...lease, leaseSeconds: 10 + i })).status_code).toBe(200);
      expect((await readFile(path, "utf8")).trimEnd().split("\n").length).toBeLessThanOrEqual(8);
    }
    disk.clear();
    expect((await call({ op: "check", id, receipt })).body.job?.leaseUntil).toBe(22_000);
    await call({ op: "steer", id, revision: 1, content: "Changed instructions" });
    expect(await readFile(path, "utf8")).not.toContain("Check [REDACTED]");
    const checkpoint = { op: "checkpoint", id, receipt, revision: 2, step: 0,
      progress: "Private note", next: "Report", checks: [] };
    await call(checkpoint);
    await call({ ...checkpoint, step: 1, progress: "Verified" });
    expect(await readFile(path, "utf8")).not.toContain("Private note");
    await call({ op: "cancel", id });
    expect(await readFile(path, "utf8")).not.toMatch(/Changed instructions|Verified|Report/);
  });

  it("upgrades an old single-image file and creates a missing file for a legacy job", async () => {
    const seen = new Set<string>();
    for (const project of ["old", "missing"]) {
      await call(schedule, project);
      const files = await entryFiles();
      const path = files.find(file => !seen.has(file))!;
      seen.add(path);
      if (project === "old") await writeFile(path, (await readFile(path, "utf8")).trimEnd());
      else await rm(path);
      const { id, receipt } = await claimJob(project);
      disk.clear();
      expect((await call({ op: "check", id, receipt }, project)).body.job?.attempt).toBe(1);
    }
  });

  it("leaves Redis on its configured persistence path", async () => {
    start("redis");
    const { id } = (await call(schedule)).body;
    expect((await claimJob()).id).toBe(id);
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
