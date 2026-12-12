import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import { parse } from "yaml";

const spawnCalls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (command: string, args: string[], options: Record<string, unknown>) => {
      spawnCalls.push({ command, args, options });
      return { pid: 4242, unref: () => {}, on: () => {}, once: () => {} };
    },
  };
});

const { startComposeDaemon } = await import("../src/cli/compose-control.js");
const { renderWorkerCompose, writeWorkerCompose } = await import("../src/cli/compose-project.js");
const { isFullyQualifiedWindowsPath, resolveDataDir } = await import("../src/cli-data-dir.js");
const { inspectStateStore, stateStoreFix } = await import("../src/cli/state-store-check.js");
const { buildDiagnostics, DIAGNOSTIC_IDS } = await import("../src/cli/doctor-diagnostics.js");

const root = mkdtempSync(join(tmpdir(), "am-913-"));
const absolute = (path: string) => (process.platform === "win32" ? win32.isAbsolute(path) : isAbsolute(path));

afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => { spawnCalls.length = 0; });

function runtime(dataDir: string) {
  return {
    ports: { restPort: 3711, viewerPort: 3713, enginePort: 49734 },
    dataDir,
    projectRoot: join(root, "pkg"),
    nodeBin: process.execPath,
    homeDir: join(root, "home"),
    stateDir: join(dataDir, "compose-state"),
    logFile: join(root, "home", ".agentmemory", "compose-3711.log"),
    iiiBin: join(root, "home", ".agentmemory", "bin", process.platform === "win32" ? "iii.exe" : "iii"),
    env: { PATH: process.env.PATH, HOME: join(root, "home") },
  };
}

describe("engine state store paths (#913)", () => {
  it("spawns Worker Compose from the package root with an absolute file_path inside the data dir", () => {
    const dataDir = join(root, "data");
    const started = startComposeDaemon(runtime(dataDir));
    expect(spawnCalls).toHaveLength(1);
    const call = spawnCalls[0]!;
    expect(call.options.cwd).toBe(join(root, "pkg"));
    expect(absolute(String(call.options.cwd))).toBe(true);
    expect(call.options.detached).toBe(true);
    const fileArg = call.args[call.args.indexOf("--file") + 1]!;
    expect(fileArg).toBe(join(dataDir, "compose", "worker-compose.yaml"));
    expect(absolute(fileArg)).toBe(true);
    expect(started.file).toBe(fileArg);

    const compose = parse(readFileSync(fileArg, "utf8")) as {
      engine: { workers: { configuration: { adapter: { config: { directory: string } } } } };
      containers: { state: { config_override: { adapter: { name: string; config: Record<string, unknown> } } }; agentmemory: { environment: Record<string, string> } };
    };
    const adapter = compose.containers.state.config_override.adapter;
    expect(adapter.name).toBe("kv");
    expect(adapter.config.store_method).toBe("file_based");
    expect(adapter.config.file_path).toBe(join(dataDir, "state_store.db"));
    expect(absolute(String(adapter.config.file_path))).toBe(true);
    expect(absolute(compose.engine.workers.configuration.adapter.config.directory)).toBe(true);
    expect(compose.containers.agentmemory.environment.AGENTMEMORY_DATA_DIR).toBe(dataDir);
    expect(call.options.env).toMatchObject({ III_COMPOSE_STATE_DIR: join(dataDir, "compose-state") });

    const traces = parse(readFileSync(join(dataDir, "compose", "config", "iii-observability.yaml"), "utf8")) as { value: { trace_storage: { directory: string } } };
    expect(absolute(traces.value.trace_storage.directory)).toBe(true);
    expect(readFileSync(fileArg, "utf8")).not.toMatch(/\.\/data\//);
  });

  it("refuses a relative data dir before writing anything", () => {
    const relative = join("relative-913", "data");
    expect(() => renderWorkerCompose({ ...runtime(relative), windows: false })).toThrow(/must be an absolute path/);
    expect(() => renderWorkerCompose({ ...runtime("data"), windows: true })).toThrow(/must be an absolute path/);
    expect(() => writeWorkerCompose(runtime(relative))).toThrow(/must be an absolute path/);
    expect(existsSync("relative-913")).toBe(false);
    expect(spawnCalls).toHaveLength(0);
  });

  it.runIf(process.platform === "win32")("qualifies a root-relative --data-dir with the drive of the working directory", () => {
    const cwd = "D:\\work";
    const resolved = resolveDataDir({ args: ["--data-dir", "\\agentmemory"], env: {}, cwd, home: "C:\\Users\\dave", platform: "win32" });
    expect(resolved.dataDir).toBe("D:\\agentmemory");
  });

  it("renders a drive-qualified Windows data dir from any host", () => {
    expect(() => renderWorkerCompose({ ...runtime("C:\\agentmemory"), nodeBin: "C:\\nodejs\\node.exe", windows: true })).not.toThrow();
  });

  it("resolves the Windows default data dir to an absolute path from any working directory", () => {
    const home = "C:\\Users\\dave";
    const fromSystem32 = resolveDataDir({ args: [], env: { APPDATA: "C:\\Users\\dave\\AppData\\Roaming" }, cwd: "C:\\Windows\\System32", home, platform: "win32" });
    expect(win32.isAbsolute(fromSystem32.dataDir)).toBe(true);
    expect(fromSystem32.dataDir.replace(/\//g, "\\")).toBe("C:\\Users\\dave\\AppData\\Roaming\\agentmemory");
    const rootRelativeAppData = resolveDataDir({ args: [], env: { APPDATA: "\\Users\\dave\\AppData\\Roaming" }, cwd: "C:\\Windows\\System32", home, platform: "win32" });
    expect(rootRelativeAppData.dataDir.replace(/\//g, "\\")).toBe("C:\\Users\\dave\\.agentmemory");
    const relativeAppData = resolveDataDir({ args: [], env: { APPDATA: "AppData\\Roaming" }, cwd: "C:\\Windows\\System32", home, platform: "win32" });
    expect(relativeAppData.dataDir.replace(/\//g, "\\")).toBe("C:\\Users\\dave\\.agentmemory");
  });
});

describe("isFullyQualifiedWindowsPath (#913)", () => {
  it("accepts drive and UNC paths on Windows and rejects drive- or root-relative ones", () => {
    for (const path of ["C:\\data", "c:/data", "\\\\server\\share\\data", "\\\\?\\C:\\data"]) expect(isFullyQualifiedWindowsPath(path)).toBe(true);
    for (const path of ["\\data\\state_store.db", "/data", "C:data", "data", ""]) expect(isFullyQualifiedWindowsPath(path)).toBe(false);
  });
});

describe("inspectStateStore (#913)", () => {
  const dataDir = join(root, "inspect");
  const composeText = renderWorkerCompose({ ...runtime(dataDir), windows: process.platform === "win32" });
  const storePath = join(dataDir, "state_store.db");

  it("reports the absolute store path once the engine has flushed", () => {
    const check = inspectStateStore(composeText, { workerUptimeMs: 60_000, exists: (path) => path === storePath });
    expect(check).toEqual({ ok: true, kind: "file", path: storePath, flushed: true });
  });

  it("does not alarm before the first flush window has passed", () => {
    expect(inspectStateStore(composeText, { workerUptimeMs: 1000, exists: () => false })).toEqual({ ok: true, kind: "file", path: storePath, flushed: false });
  });

  it("fails loudly when the worker has run past the flush window but nothing reached disk", () => {
    const check = inspectStateStore(composeText, { workerUptimeMs: 60_000, exists: () => false });
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.path).toBe(storePath);
    expect(check.problem).toMatch(/in-memory store/);
    const fix = stateStoreFix(check, { baseUrl: "http://localhost:3711", targetArgs: " --instance 2", startCommand: "agentmemory --instance 2" });
    expect(fix).toContain("http://localhost:3711/agentmemory/export");
    expect(fix).toContain("agentmemory stop --instance 2");
    expect(fix).toContain("start again with: agentmemory --instance 2,");
    expect(fix).toContain("POST http://localhost:3711/agentmemory/import");
    expect(fix).toContain('"merge" for ordinary backups');
    expect(fix).toContain('"skip" for Codex lifecycle backups');
    expect(fix).toContain("codexNativeCapture");
    expect(fix).toContain("codexCaptureExclusions");
    expect(fix).toContain("ordinary summaries separately");
    expect(fix).toContain("mixed stores");
    expect(fix).toContain("sessions and summaries together without collection limits");
    expect(fix).toContain("Export other collections separately");
    expect(fix).toContain("docs/reliability/state-storage.md");
  });

  it("fails on a relative file_path, an in-memory adapter, or a missing adapter", () => {
    const relative = composeText.replace(/file_path: .*/, "file_path: ./data/state_store.db");
    const relativeCheck = inspectStateStore(relative, { workerUptimeMs: 0, exists: () => true, platform: "win32" });
    expect(relativeCheck.ok).toBe(false);
    if (!relativeCheck.ok) expect(relativeCheck.problem).toMatch(/relative/);
    const memory = composeText.replace("store_method: file_based", "store_method: in_memory");
    expect(inspectStateStore(memory, { workerUptimeMs: 0, exists: () => true }).ok).toBe(false);
    expect(inspectStateStore("containers: {}\n", { workerUptimeMs: 0, exists: () => true }).ok).toBe(false);
  });

  it("accepts a Redis state backend", () => {
    const redis = renderWorkerCompose({ ...runtime(dataDir), stateBackend: { kind: "redis", redisUrl: "redis://localhost:6379" } });
    expect(inspectStateStore(redis, { workerUptimeMs: 60_000, exists: () => false })).toEqual({ ok: true, kind: "redis" });
  });
});

describe("doctor state-store-not-persistent (#913)", () => {
  const effects = (stateStore: () => Promise<unknown>) => ({
    envFileExists: () => true,
    readEnvFile: () => ({}),
    processEnv: () => ({}),
    pidfileExists: () => false,
    pidfilePidIsAlive: () => null,
    findIiiBinary: () => null,
    localBinIiiPath: () => "",
    iiiBinaryVersion: () => null,
    externalEngineRunning: async () => false,
    workerConnection: async () => "connected" as const,
    stateStore: stateStore as never,
    viewerReachable: async () => true,
    runInit: async () => ({ ok: true }),
    openEditor: async () => ({ ok: true }),
    runIiiInstaller: async () => ({ ok: true }),
    runStop: async () => ({ ok: true }),
    runStart: async () => ({ ok: true }),
    clearEnginePidAndState: () => {},
  });
  const ctx = { baseUrl: "http://localhost:3111", viewerUrl: "", envPath: "", pidfilePath: "", enginePath: "", pinnedVersion: "" };
  const diagnostic = (stateStore: () => Promise<unknown>) =>
    buildDiagnostics(effects(stateStore)).find((d) => d.id === "state-store-not-persistent")!;

  it("is part of the catalog", () => {
    expect(DIAGNOSTIC_IDS).toContain("state-store-not-persistent");
  });

  it("fails with a manual fix when the store is in memory", async () => {
    const status = await diagnostic(async () => ({ ok: false, path: "/x/state_store.db", problem: "the engine is running on an in-memory store" })).check(ctx);
    expect(status.ok).toBe(false);
    expect(status.manualFix).toContain("/x/state_store.db");
  });

  it("keeps the inspected instance in the recovery commands", async () => {
    const status = await diagnostic(async () => ({ ok: false, problem: "in memory" })).check({ ...ctx, targetArgs: " --port 4111", startCommand: "npx -y @agentmemory/agentmemory@latest --port 4111" });
    expect(status.manualFix).toContain("agentmemory stop --port 4111,");
    expect(status.manualFix).toContain("start again with: npx -y @agentmemory/agentmemory@latest --port 4111,");
  });

  it("passes and names the path when the store is on disk, and skips unmanaged engines", async () => {
    expect(await diagnostic(async () => ({ ok: true, kind: "file", path: "/x/state_store.db", flushed: true })).check(ctx)).toEqual({ ok: true, detail: "/x/state_store.db" });
    expect((await diagnostic(async () => null).check(ctx)).ok).toBe(true);
    expect(await diagnostic(async () => ({ ok: true, kind: "unverified", reason: "could not read x" })).check(ctx)).toEqual({ ok: true, detail: "unverified (could not read x)" });
  });
});
