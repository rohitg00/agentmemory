import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { composeNamespace } from "../../src/cli/compose-project.js";
import { III_PINNED_VERSION } from "../../src/version.js";
import { repositoryRoot } from "./fingerprint.js";
import { startSandbox, type LocalSandbox } from "./sandbox.js";

const exec = promisify(execFile);
const examples = join(repositoryRoot, "examples");
const source = join(examples, "workers");

type Operation = "record" | "find" | "read";
type Workers = Record<Operation, [string, ...string[]]>;

function build(directory: string): Workers {
  const python = join(directory, "venv/bin/python");
  const go = join(directory, "handoff-find");
  const rust = join(directory, "rust");
  const options = { cwd: directory, stdio: "inherit" } as const;
  execFileSync("uv", ["venv", "--python", "3.12", "venv"], options);
  execFileSync("uv", ["pip", "install", "--python", python, "iii-sdk==" + III_PINNED_VERSION], options);
  execFileSync("go", ["build", "-mod=readonly", "-o", go, "."], {
    ...options, cwd: join(source, "go"), env: { ...process.env, GOWORK: "off" },
  });
  // Keep Cargo.lock and all build output inside the throwaway directory.
  mkdirSync(join(rust, "src"), { recursive: true });
  for (const file of ["Cargo.toml", "src/main.rs"]) copyFileSync(join(source, "rust", file), join(rust, file));
  execFileSync("cargo", ["build", "--quiet", "--jobs", "4", "--target-dir", "target"], { ...options, cwd: rust });
  return {
    record: [python, join(source, "python/record.py")],
    find: [go],
    read: [join(rust, "target/debug/agentmemory-handoff")],
  };
}

async function verify(server: LocalSandbox, workers: Workers, signal: AbortSignal): Promise<void> {
  const port = Number(new URL(server.baseUrl).port);
  const url = "ws://127.0.0.1:" + (port + 46023);
  const namespace = composeNamespace(port);
  const options = {
    cwd: server.directory,
    env: {
      PATH: process.env.PATH, HOME: server.home, USERPROFILE: server.home,
      NO_COLOR: "1", OTEL_ENABLED: "false", PYTHONDONTWRITEBYTECODE: "1",
      AGENTMEMORY_III_URL: url, AGENTMEMORY_III_NAMESPACE: namespace,
    },
  };

  async function call(operation: Operation, payload: object) {
    const args = [
      "trigger", "--engine", url, "-n", namespace,
      "example::handoff::" + operation, "--json", JSON.stringify(payload),
    ];
    const { stdout } = await exec(join(server.home, ".agentmemory/bin/iii"), args, { ...options, signal, timeout: 15_000 });
    return JSON.parse(stdout);
  }

  const stops: Array<() => Promise<void>> = [];
  async function start(operation: Operation): Promise<void> {
    const [command, ...args] = workers[operation];
    const child = spawn(command, args, { ...options, stdio: ["ignore", "ignore", "inherit"] });
    let failure: Error | undefined;
    child.once("error", (error) => { failure = error; });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    stops.push(async () => {
      child.kill("SIGINT");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await closed;
      clearTimeout(timer);
    });

    // Probe with an invalid request. Never retry a write on a slow response.
    const deadline = Date.now() + 15_000;
    while (true) {
      signal.throwIfAborted();
      if (failure) throw failure;
      if (child.exitCode !== null || child.signalCode) throw new Error(operation + " exited before registration");
      try {
        assert.match((await call(operation, {})).error, /required/);
        return;
      } catch (error) {
        if (Date.now() >= deadline || !String(error).includes("function_not_found")) throw error;
        await sleep(100, undefined, { signal });
      }
    }
  }

  async function stopWorkers(): Promise<void> {
    await Promise.all(stops.splice(0).map((stop) => stop()));
  }

  const project = "atlas";
  const query = "Zephyr";
  const decision = "Use Zephyr for durable order handoffs so queued orders survive the nightly database restart.";
  const next = "Test a cold restart in Zürich.\nVerify that each order appears exactly once.";
  try {
    await start("record");
    assert.ok((await call("record", { project, decision: "two\nlines", next })).error);
    for (const step of ["test", "</private>\nNext step: test"]) {
      const rejected = await call("record", { project, decision: "<private>secret", next: step });
      assert.match(rejected.error, /privacy redaction/);
    }
    const { id } = await call("record", { project, decision: decision + " <private>draft</private>", next });
    assert.match(id, /^mem_/);
    const rest = await server.request("/smart-search", { project, query, targetLayer: "memory" });
    assert.equal(rest.results[0].obsId, id);
    assert.equal(rest.results[0].agentId, "handoff-demo");
    const other = await server.request("/remember", { project, agentId: "other", content: "Zephyr staging runbook" });
    console.log("Python saved a decision and authenticated REST found the same ID.");
    await stopWorkers();
    await server.restart();

    await start("find");
    const { matches } = await call("find", { project, query });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].obsId, id);
    assert.equal(matches[0].title, rest.results[0].title);
    assert.ok(matches[0].title.length > 0 && matches[0].title.length < decision.length);
    assert.ok(matches[0].score > 0);
    assert.deepEqual(await call("find", { project: "elsewhere", query }), { matches: [] });
    console.log("Go found the original ID after restart and excluded other agents and projects.");

    await start("read");
    assert.deepEqual(await call("read", { project, id: matches[0].obsId }), {
      found: true, id, decision: decision + " [REDACTED]", next,
    });
    assert.deepEqual(await call("read", { project: "elsewhere", id }), { found: false });
    assert.deepEqual(await call("read", { project, id: other.memory.id }), { found: false });
    console.log("Rust recovered the complete decision and multiline next step from the compact result.");
    assert.equal((await server.request("/forget", { memoryId: id })).deleted, 1);
    assert.deepEqual(await call("find", { project, query }), { matches: [] });
    assert.deepEqual(await call("read", { project, id }), { found: false });
    const remaining = await server.request("/smart-search", { project, query, agentId: "other" });
    assert.equal(remaining.results[0].obsId, other.memory.id);
    console.log("Deletion cleared Go search and Rust expansion while preserving the other agent's note.");

    const python = workers.record[0];
    const run = (file: string) => exec(python, [join(examples, "python", file)], { ...options, signal, timeout: 30_000 });
    assert.match((await run("quickstart.py")).stdout, /mem_\S+ Service uses HMAC/);
    const { stdout } = await run("observe_and_recall.py");
    assert.match(stdout, /Rendered context \([1-9]\d* tokens\)/);
    assert.match(stdout, /refactor auth middleware to use HMAC/);
    console.log("Both standalone Python examples returned real memory and previous-session context.");
  } finally {
    await stopWorkers();
  }
}

const owner = new AbortController();
const interrupt = () => owner.abort();
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
const directory = mkdtempSync(join(tmpdir(), "agentmemory-workers-"));
try {
  const workers = build(directory);
  const server = await startSandbox(owner.signal);
  try {
    await verify(server, workers, owner.signal);
  } finally {
    await server.close();
  }
} finally {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
  rmSync(directory, { recursive: true, force: true });
}
