import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Harness, loadConfig, vectorCheckpointBeforeKill } from "../benchmark/capture-costs.js";

const fake = vi.hoisted(() => ({ executable: "", ps: "", exit: 0 }));

vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: () => ({ pid: 900, exitCode: fake.exit, signalCode: null }),
  execFile: (program: string, _args: string[], _opts: unknown, done: (error: null, result: { stdout: string }) => void) => {
    if (program !== "ps") throw new Error("unexpected command");
    done(null, { stdout: fake.ps });
  },
}));
vi.mock("node:net", async (original) => ({
  ...await original<typeof import("node:net")>(),
  createConnection: () => {
    const socket = Object.assign(new EventEmitter(), { setTimeout: () => {} });
    queueMicrotask(() => socket.emit("error"));
    return socket;
  },
}));
vi.mock("../src/cli/compose-process.js", async (original) => ({
  ...await original<typeof import("../src/cli/compose-process.js")>(),
  readUnixProcessExecutable: () => fake.executable,
}));

describe("capture cost benchmark", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "capture-bench-"));
    vi.stubEnv("AGENTMEMORY_BENCH_III", process.execPath);
    vi.stubEnv("BENCH_PROFILES", "keyless,embed,embed-llm");
    vi.stubEnv("BENCH_READY_TIMEOUT_MS", "1000");
    vi.stubGlobal("fetch", async () => new Response("{}"));
    vi.spyOn(process, "kill").mockReturnValue(true);
    fake.exit = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function fixture() {
    const cfg = loadConfig();
    const h = new Harness(cfg, cfg.profiles[0]!, root);
    const runtime = join(h.home, ".agentmemory");
    mkdirSync(join(runtime, "bin"), { recursive: true });
    const binPath = join(runtime, "bin", "iii");
    writeFileSync(binPath, "");
    const file = join(h.dataDir, "compose", "worker-compose.yaml");
    const namespace = `agentmemory-${cfg.restPort}`;
    writeFileSync(join(runtime, "engine-state.json"), JSON.stringify({
      kind: "compose", composePid: 901, restPort: cfg.restPort, enginePort: cfg.enginePort, namespace, file, binPath,
    }));
    fake.executable = binPath;
    fake.ps = [
      `901 1 20 00:00:03 iii ${binPath} compose --namespace ${namespace} --up --file ${file}`,
      "902 901 30 00:00:01 iii iii --config engine-config.yaml",
      "903 902 50 00:00:01 node node dist/index.mjs",
      "904 1 20 00:00:01 iii iii compose --namespace unrelated",
    ].join("\n");
    return h;
  }

  it("opts into only the requested loopback providers", () => {
    vi.stubEnv("OPENAI_API_KEY", "unrelated");
    vi.stubEnv("EMBEDDING_PROVIDER", "local");
    const cfg = loadConfig();
    const [keyless, embed, chat] = cfg.profiles.map((profile) => new Harness(cfg, profile, root).env());
    expect(keyless!.OPENAI_API_KEY).toBeUndefined();
    expect(keyless!.EMBEDDING_PROVIDER).toBeUndefined();
    expect(embed!.AGENTMEMORY_LLM_PROVIDER).toBeUndefined();
    expect(chat!.AGENTMEMORY_LLM_PROVIDER).toBe("openai");
    for (const env of [embed, chat]) {
      expect(env!.EMBEDDING_PROVIDER).toBe("openai");
      expect(env!.OPENAI_BASE_URL).toBe(`http://127.0.0.1:${cfg.fakePort}`);
      expect(env!.OPENAI_API_KEY).toBe("bench-fake-key");
    }
  });

  it("resolves relative worker paths before starting the CLI in a temporary directory", () => {
    vi.stubEnv("AGENTMEMORY_WORKER_BIN_DIR", "./local-workers/bin");
    const h = fixture();
    expect(h.cwd).not.toBe(process.cwd());
    expect(h.env().AGENTMEMORY_WORKER_BIN_DIR).toBe(join(process.cwd(), "local-workers", "bin"));
  });

  it("tracks only the verified detached Compose tree after launcher exit", async () => {
    const h = fixture();
    await h.start("cold");
    expect((await h.sampler.sampleOnce()).totalKiB).toBe(100);
    await h.forceKill();
    expect(vi.mocked(process.kill).mock.calls).toEqual([[901, "SIGKILL"], [902, "SIGKILL"], [903, "SIGKILL"]]);
    expect(h.roots()).toEqual([]);
  });

  it("rejects a failed launcher even if the port answers", async () => {
    fake.exit = 1;
    await expect(fixture().start("cold")).rejects.toThrow("cli exited with 1");
  });

  it("refuses to signal an owner whose executable changed", async () => {
    const h = fixture();
    await h.start("cold");
    fake.executable = process.execPath;
    await expect(h.forceKill()).rejects.toThrow("Cannot verify");
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("separates unacknowledged captures from retained receipts until recovery", () => {
    const h = fixture();
    const dir = join(h.home, "capture-spool");
    mkdirSync(dir);
    writeFileSync(join(dir, "local-4900.jsonl"), "{}\n{}\n");
    writeFileSync(join(dir, "local-4900.sent-12345678-1000.jsonl"), "{}\n");
    expect(h.spoolRecords(false)).toBe(2);
    expect(h.spoolRecords()).toBe(3);
  });

  it("requires acknowledged pending vectors, even when boot already saved metadata", () => {
    const pending = {
      buckets: 0, firstCheckpointPending: true, saving: false, saveIntervalMs: 600000,
      pendingChanges: 9, pendingLog: 9, pendingLogAcknowledged: 9, pendingLogError: null,
      vectorCountShortfall: null,
      vector: {
        lastSavedAt: "2026-12-14T12:00:00Z", dirtySince: "2026-12-14T12:00:01Z",
        lastError: null, lastErrorAt: null,
      },
    };
    expect(vectorCheckpointBeforeKill(pending)).toBe(0);
    expect(vectorCheckpointBeforeKill({ ...pending, hasVectorCheckpoint: false })).toBe(0);
    const allocated = { ...pending, buckets: 1 };
    expect(vectorCheckpointBeforeKill(allocated)).toBeNull();
    expect(vectorCheckpointBeforeKill({ ...allocated, hasVectorCheckpoint: false })).toBe(0);
    expect(vectorCheckpointBeforeKill({ ...allocated, hasVectorCheckpoint: false, saving: true })).toBeNull();
    expect(vectorCheckpointBeforeKill({
      ...allocated, hasVectorCheckpoint: true, firstCheckpointPending: false, pendingChanges: 0,
    })).toBe(1);
    expect(vectorCheckpointBeforeKill(null)).toBeNull();
    for (const invalid of [
      { firstCheckpointPending: false }, { saving: true }, { pendingChanges: 0 },
      { pendingLogAcknowledged: 0 }, { pendingLogError: "failed" }, { vector: null },
      { vector: { ...pending.vector, lastError: "write failed" } },
    ]) {
      expect(vectorCheckpointBeforeKill({ ...pending, ...invalid })).toBeNull();
    }
  });
});
