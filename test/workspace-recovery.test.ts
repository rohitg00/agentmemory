import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerWorkspaceFunction, workspaceRequest } from "../src/functions/workspace.js";
import type { StateBackend, StateKV } from "../src/state/kv.js";

const token = randomBytes(32).toString("hex");
const auth = "Bearer " + token;
const schedule = { op: "schedule", eventId: "build", content: "Check <private>raw</private>", runAt: 100, expiresAt: 100_000 };
const save = { op: "save", eventId: "decision", messages: [{ role: "user", content: "Use Quartz on Friday" }] };
const claim = { op: "claim", leaseSeconds: 5 };
let dir: string;
let root: string;
let disk: Map<string, Map<string, any>>;
let call: (data: object, project?: string) => Promise<{status_code: number; body: any}>;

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
    const { id, receipt } = (await call(claim)).body.job;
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
    const next = (await call(claim)).body.job;
    expect(next).toMatchObject({ attempt: 2, checkpoint: { step: 1 } });
    expect(next.receipt).not.toEqual(receipt);
    disk.clear();
    expect((await call({ op: "check", id, receipt })).status_code).toBe(409);
  });

  it.each(["ack", "cancel"])("keeps %s final across restart and discards instruction and evidence", async op => {
    await call(schedule);
    const stale = structuredClone(disk);
    const { id, receipt } = (await call(claim)).body.job;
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
    expect((await call({ op: "search", query: "Quartz" })).body.results[0].sourceId).toBe(id);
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
    expect((await call(claim)).body.job.id).toBe(id);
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

  it("leaves Redis on its configured persistence path", async () => {
    start("redis");
    const { id } = (await call(schedule)).body;
    expect((await call(claim)).body.job.id).toBe(id);
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
