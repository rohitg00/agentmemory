import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parse, stringify } from "yaml";
import "tsx/esm";

const { renderWorkerCompose } = await import("../../src/cli/compose-project.ts");

export async function freePorts() {
  const sockets = Array.from({ length: 3 }, () => createServer());
  try {
    await Promise.all(sockets.map(s => once(s.listen(0, "127.0.0.1"), "listening")));
    return sockets.map(s => s.address().port);
  } finally {
    for (const socket of sockets) socket.close();
  }
}

// Detached groups miss terminal signals, and a signal exit skips async finally.
const ownedGroups = new Set();
const interrupts = ["SIGINT", "SIGTERM"];
function interrupt(signal) {
  for (const pid of ownedGroups) {
    try { process.kill(-pid, "SIGKILL"); } catch {}
  }
  process.exit(signal === "SIGINT" ? 130 : 143);
}

export function launch(cwd, env, command, args = []) {
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  if (child.pid) {
    if (!ownedGroups.size) for (const signal of interrupts) process.on(signal, interrupt);
    ownedGroups.add(child.pid);
    child.once("close", () => {
      ownedGroups.delete(child.pid);
      if (!ownedGroups.size) for (const signal of interrupts) process.off(signal, interrupt);
    });
  }
  let log = "";
  const record = data => { log = (log + data).slice(-2000); };
  child.stdout.on("data", record);
  child.stderr.on("data", record);
  child.on("error", record);
  const done = new Promise(resolve => child.once("close", resolve));
  async function waitFor(check, expected) {
    const deadline = Date.now() + 60_000;
    while (child.exitCode === null && !child.signalCode && Date.now() < deadline) {
      const result = await check();
      if (result) return result;
      await sleep(100);
    }
    // A failed adapter can include its connection string in the log.
    const detail = env.AGENTMEMORY_REDIS_URL ? "" : "\n" + log;
    throw new Error(`${command} failed to ${expected}${detail}`);
  }
  return {
    pid: child.pid,
    announced(marker) {
      return waitFor(() => log.split(/\r?\n/).slice(0, -1)
        .find(line => line === marker || line.startsWith(marker + " ")), "announce " + marker);
    },
    removed(url) {
      return waitFor(async () => {
        const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
        await response.body?.cancel();
        return response.status === 404;
      }, "unregister " + url);
    },
    ready(url, requireLive = false) {
      return waitFor(async () => {
        try {
          const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
          const body = await response.text();
          return !requireLive || (response.ok && JSON.parse(body).status === "ok");
        } catch { return false; }
      }, "serve " + url);
    },
    async stop() {
      if (child.pid && child.exitCode === null && !child.signalCode) {
        try { process.kill(-child.pid, "SIGKILL"); } catch (e) { if (e.code !== "ESRCH") throw e; }
      }
      await done;
    },
  };
}

function writeConfig(root, ports, namespace, redis = false) {
  const cfg = parse(renderWorkerCompose({
    ports, dataDir: root, homeDir: root,
    projectRoot: root, nodeBin: process.execPath, workerEnvironment: {},
    stateBackend: redis ? { kind: "redis", redisUrl: "${AGENTMEMORY_REDIS_URL}" } : undefined,
  }));
  // Keep the CLI's pinned workers. Only the native server should handle requests.
  delete cfg.containers.agentmemory;
  if (namespace) cfg.namespace = namespace;
  const file = join(root, "worker-compose.yaml");
  writeFileSync(file, stringify(cfg), { mode: 0o600, flag: namespace ? "w" : "wx" });
  return { cfg, file };
}

export async function createInstance(dir, initialize) {
  assert(dir, "Pass the path of a new, private state directory");
  const root = resolve(dir);
  const [restPort, enginePort, viewerPort] = await freePorts();
  mkdirSync(root, { mode: 0o700 });
  // Publish the launch configuration last, only after all state is in place.
  initialize?.(join(root, "state_store.db"));
  const { cfg, file } = writeConfig(root, { restPort, enginePort, viewerPort });
  return { file, namespace: cfg.namespace, engine: cfg.engine.url, restPort };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(await createInstance(process.argv[2]), null, 2));
}

export async function withServer(binary, fn, { cuda = false, ...features } = {}) {
  if ("redisUrl" in features) {
    assert(features.redisUrl && !features.saveCheckpoint && !features.initialize);
    assert(binary === "state-only" || binary === "node-reference");
  }
  const engine = process.env.AGENTMEMORY_GATE_ENGINE;
  assert(engine && isAbsolute(engine), "AGENTMEMORY_GATE_ENGINE must be an absolute path");
  const { AGENTMEMORY_CUDA_PYTHON: python, AGENTMEMORY_EMBED_DIR: model, CUDA_VISIBLE_DEVICES } = process.env;
  if (cuda) {
    assert(python && isAbsolute(python), "AGENTMEMORY_CUDA_PYTHON must be an absolute path");
    assert(model && isAbsolute(model), "AGENTMEMORY_EMBED_DIR must be an absolute path");
  }
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(execFileSync(engine, ["--version"], { encoding: "utf8" }).trim(), pkg.dependencies["iii-sdk"]);
  const secret = randomUUID();
  const root = mkdtempSync(join(tmpdir(), "agentmemory-native-"));
  const env = {
    HOME: root, TMPDIR: root, PATH: "/usr/local/bin:/usr/bin:/bin", CI: "1",
    III_TELEMETRY_ENABLED: "false", OTEL_ENABLED: "false",
    AGENTMEMORY_DATA_DIR: root, AGENTMEMORY_RUNTIME_DIR: root,
  };
  if (features.mesh) {
    env.AGENTMEMORY_NATIVE_MESH_PROJECT = features.mesh.project;
    env.AGENTMEMORY_NATIVE_MESH_ORIGIN = features.mesh.origin;
  }
  if (features.redisUrl) {
    env.AGENTMEMORY_STATE_BACKEND = "redis";
    env.AGENTMEMORY_REDIS_URL = features.redisUrl;
  }
  let compose, worker, embeddings, cudaInfo, base, interval;
  function startServer(env, command, args = []) {
    // Keep the measuring client outside the server's optional Linux CPU set.
    return features.serverCpus
      ? launch(root, env, "taskset", ["-c", features.serverCpus, command, ...args])
      : launch(root, env, command, args);
  }
  try {
    async function startEmbeddings() {
      assert(cuda && !embeddings);
      const script = fileURLToPath(new URL("../../examples/workers/python/embed_cuda.py", import.meta.url));
      embeddings = launch(root, {
        ...env, AGENTMEMORY_III_URL: env.III_ENGINE_URL, AGENTMEMORY_III_NAMESPACE: env.III_NAMESPACE,
        AGENTMEMORY_EMBED_DIR: model, CUDA_VISIBLE_DEVICES,
      }, python, ["-B", "-u", script]);
      cudaInfo = await embeddings.announced("CUDA_READY");
    }
    async function stopEmbeddings() {
      await embeddings?.stop();
      embeddings = undefined;
    }
    async function restart(next = binary, { cold = false, embeddingFixture = false, slots = features.slots, team = features.team, agentId = features.agentId, captureText = false, captureCodex = false } = {}) {
      await worker?.stop();
      // iii drops the worker connection before its HTTP routes disappear.
      if (worker && !cold) await compose.removed(base + "/livez");
      if (!compose || cold) {
        // Allocate fresh listeners before shutting down the old ones. Linux can
        // keep a previous port unavailable while its TCP connections close.
        const [restPort, enginePort, viewerPort] = await freePorts();
        if (compose) {
          await stopEmbeddings();
          if (!features.redisUrl) {
            assert(interval > 0);
            await sleep(interval * 2);
          }
          await compose.stop();
        }
        const { cfg, file } = writeConfig(root, { restPort, enginePort, viewerPort }, env.III_NAMESPACE, Boolean(features.redisUrl));
        interval = cfg.containers.state.config_override.adapter.config.save_interval_ms;
        env.III_NAMESPACE = cfg.namespace;
        env.III_ENGINE_URL = cfg.engine.url;
        env.III_REST_PORT = String(restPort);
        env.III_VIEWER_PORT = String(viewerPort);
        base = `http://127.0.0.1:${restPort}/agentmemory`;
        compose = startServer(env, engine, ["compose", "--namespace", cfg.namespace, "--up", "--file", file]);
        await compose.ready(new URL("/", base));
        if (cuda) await startEmbeddings();
      }
      if (next === "state-only") return;
      const config = { ...env, AGENTMEMORY_SECRET: secret };
      if (cuda || embeddingFixture) {
        config.EMBEDDING_PROVIDER = "cuda";
        if (next === "node-reference") {
          config.AGENTMEMORY_VECTOR_BACKEND = "cuda";
          config.AGENTMEMORY_VECTOR_BACKFILL = "all";
          config.CUDA_VISIBLE_DEVICES = CUDA_VISIBLE_DEVICES;
        }
      }
      if (features.files && existsSync(join(root, "files"))) {
        config.AGENTMEMORY_NATIVE_FILES = realpathSync(join(root, "files"));
        config.AGENTMEMORY_NATIVE_PROJECT = "native-files";
        const graph = join(root, "files", "graph.json");
        if (existsSync(graph)) config.AGENTMEMORY_NATIVE_GRAPH_SHA256 = createHash("sha256").update(readFileSync(graph)).digest("hex");
        const source = join(root, "files", "NOTES.md");
        if (existsSync(source)) config.AGENTMEMORY_NATIVE_MARKDOWN_SHA256 = createHash("sha256").update(readFileSync(source)).digest("hex");
      }
      if (features.replay) {
        const source = join(root, "replay.jsonl");
        if (existsSync(source)) {
          config.AGENTMEMORY_REPLAY_FILE = source;
          config.AGENTMEMORY_REPLAY_SHA256 = createHash("sha256").update(readFileSync(source)).digest("hex");
        }
      }
      if (agentId !== undefined) {
        config.AGENTMEMORY_AGENT_SCOPE = "isolated";
        config.AGENT_ID = agentId;
      }
      if (captureText) config.AGENTMEMORY_NATIVE_CAPTURE_TEXT = "true";
      if (captureCodex) {
        config.AGENTMEMORY_CODEX_TURNS = "true";
        config.AGENTMEMORY_RETAIN_TURN_TEXT = "true";
      }
      if (features.clip) config.AGENTMEMORY_IMAGE_EMBEDDINGS = "true";
      if (features.viewer) config.AGENTMEMORY_NATIVE_VIEWER_HTML = resolve("src/viewer/index.html");
      if (features.snapshots) config.SNAPSHOT_ENABLED = "true";
      if (slots) {
        config.AGENTMEMORY_SLOTS = "true";
        config.AGENTMEMORY_IMAGE_EMBEDDINGS = "true";
        config.AGENTMEMORY_NATIVE_CAPTURE_INBOX = "true";
        config.CONSOLIDATION_ENABLED = "true";
        config.AGENTMEMORY_REFLECT = "true";
      }
      if (team) {
        config.TEAM_ID = team.teamId;
        config.USER_ID = team.userId;
      }
      worker = next === "node-reference"
        ? startServer(config, process.execPath, [resolve("dist/index.mjs")])
        : startServer(config, resolve(next));
      await worker.ready(base + "/livez", true);
    }
    const database = join(root, "state_store.db");
    features.initialize?.(database);
    await restart();
    const result = await fn({
      get base() { return base; }, get engineUrl() { return env.III_ENGINE_URL; }, get namespace() { return env.III_NAMESPACE; }, secret, root, restart, get pid() { return worker.pid; },
      get cudaInfo() { return cudaInfo; }, startEmbeddings, stopEmbeddings,
    });
    if (features.saveCheckpoint) {
      await worker?.stop();
      // The file adapter checkpoints asynchronously, including direct state writes.
      assert(interval > 0);
      await sleep(interval * 2);
      await compose.stop();
      worker = compose = undefined;
      await features.saveCheckpoint(database);
    }
    return result;
  } finally {
    try {
      await Promise.all([worker?.stop(), embeddings?.stop(), compose?.stop()]);
    } finally {
      // A final state checkpoint can finish just after compose exits.
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}
