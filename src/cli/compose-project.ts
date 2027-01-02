import { chmodSync, existsSync, readFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { parse, stringify } from "yaml";
import { MAX_STARTUP_TIMEOUT_MS } from "./readiness.js";
import { claudeConfigDirValue, getStateSaveIntervalMs } from "../config.js";
import { parseOriginList } from "../auth.js";

export interface EngineRuntimePorts {
  restPort: number;
  viewerPort: number;
  enginePort: number;
}

export interface StateBackendOptions {
  kind: "file" | "redis";
  redisUrl?: string;
}

/** Registry versions are pinned here so every generated project uses one reviewed set. */
export const COMPOSE_WORKER_VERSIONS = {
  state: "0.22.22",
  http: "0.22.8",
} as const;

export const COMPOSE_STOP_TIMEOUT_SECONDS = 20;
const COMPOSE_CONTAINER_COUNT = Object.keys(COMPOSE_WORKER_VERSIONS).length + 1;

export function composeDownTimeoutMs(): number {
  return (COMPOSE_STOP_TIMEOUT_SECONDS * COMPOSE_CONTAINER_COUNT + 30) * 1000;
}

export function composeNamespace(restPort: number): string {
  // A distinct namespace per REST port prevents two separately managed engine
  // daemons from competing for the SDK/default namespace during overlap.
  return `agentmemory-${restPort}`;
}

export function composeProjectPaths(dataDir: string): {
  directory: string;
  file: string;
  stateDir: string;
  logFile: string;
  configDir: string;
} {
  const directory = join(dataDir, "compose");
  return {
    directory,
    file: join(directory, "worker-compose.yaml"),
    stateDir: join(dataDir, "compose-state"),
    logFile: join(directory, "compose-daemon.log"),
    configDir: join(directory, "config"),
  };
}

const AGENTMEMORY_WORKER_ENV_ALLOWLIST = new Set([
  "EMBEDDING_PROVIDER", "AGENTMEMORY_LLM_PROVIDER", "OPENAI_API_KEY", "OPENAI_BASE_URL",
  "OPENAI_MODEL", "OPENAI_EMBEDDING_API_KEY", "OPENAI_EMBEDDING_BASE_URL",
  "OPENAI_EMBEDDING_MODEL", "OPENAI_EMBEDDING_DIMENSIONS", "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "GEMINI_API_KEY", "GEMINI_MODEL",
  "GOOGLE_API_KEY", "VOYAGE_API_KEY", "VOYAGE_MODEL", "COHERE_API_KEY",
  "COHERE_MODEL", "OPENROUTER_API_KEY", "OPENROUTER_MODEL", "OPENROUTER_RETRY_INCOMPLETE",
  "OPENROUTER_REASONING_EFFORT", "OPENROUTER_INCLUDE_REASONING", "MINIMAX_API_KEY",
  "MINIMAX_MODEL", "OLLAMA_HOST", "LLM_PROVIDER", "BM25_WEIGHT", "VECTOR_WEIGHT",
  "AGENTMEMORY_CODEX_TURNS", "AGENTMEMORY_RETAIN_TURN_TEXT",
  "MAX_TOKENS", "TOKEN_BUDGET", "MAX_OBS_PER_SESSION", "CONSOLIDATION_ENABLED",
  "GRAPH_EXTRACTION_ENABLED", "AGENTMEMORY_GRAPH_AUTO_EXTRACT", "AGENTMEMORY_AUTO_COMPRESS", "AGENTMEMORY_INJECT_CONTEXT",
  "AGENTMEMORY_ALLOW_AGENT_SDK", "AGENTMEMORY_SESSION_SWEEP_ENABLED",
  "AGENTMEMORY_SESSION_SWEEP_STALE_HOURS", "AGENTMEMORY_FINALIZE_IDLE_MS",
  "AGENTMEMORY_GRAPH_PROVENANCE", "AGENTMEMORY_GRAPH_SCOPE",
  "AGENTMEMORY_GRAPH_COMPACT_ON_BOOT", "AGENTMEMORY_DROP_STALE_INDEX",
  "AGENTMEMORY_AUDIT_RETENTION_MONTHS", "AGENTMEMORY_AUDIT_MIGRATE_MAX_BYTES",
  "AGENTMEMORY_STATE_SAVE_INTERVAL_MS", "AGENTMEMORY_TOOLS", "AGENTMEMORY_VIEWER_HOST",
  "VIEWER_ALLOWED_HOSTS", "VIEWER_ALLOWED_ORIGINS", "AGENTMEMORY_SECRET", "AGENT_ID", "TEAM_ID",
  "TEAM_MODE", "USER_ID", "AGENTMEMORY_AGENT_SCOPE", "SNAPSHOT_DIR", "SNAPSHOT_ENABLED",
  "SNAPSHOT_INTERVAL", "STANDALONE_PERSIST_PATH", "CLAUDE_MEMORY_BRIDGE",
  "CLAUDE_MEMORY_LINE_BUDGET", "CLAUDE_PROJECT_PATH", "CLAUDE_CONFIG_DIR", "AGENTMEMORY_SUPPRESS_COST_WARNING",
  "FALLBACK_PROVIDERS", "OPENAI_API_VERSION", "OPENAI_REASONING_EFFORT", "OPENAI_TIMEOUT_MS",
  "MINIMAX_BASE_URL", "OPENROUTER_EMBEDDING_MODEL", "OPENROUTER_EMBEDDING_DIMENSIONS",
  "AGENTMEMORY_LLM_TIMEOUT_MS", "AGENTMEMORY_MAX_PROVIDER_CONCURRENCY",
  "AGENTMEMORY_CAPTURE_MAX_ATTEMPTS", "AGENTMEMORY_RELEASE_GATE_FAIL_OBSERVE__",
  "AGENTMEMORY_CAPTURE_RETRY_INTERVAL_MS", "AGENTMEMORY_CAPTURE_DEDUP_HOURS",
  "AGENTMEMORY_CAPTURE_INBOX_MAX", "AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES",
  "AGENTMEMORY_CAPTURE_DEAD_MAX", "AGENTMEMORY_CAPTURE_EVENTS_MAX",
  "AGENTMEMORY_CAPTURE_SPOOL", "AGENTMEMORY_CAPTURE_SPOOL_DIR",
  "AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "AGENTMEMORY_CAPTURE_SPOOL_MAX_AGE_HOURS",
  "AGENTMEMORY_IMPORT_ROOT", "AGENTMEMORY_EXPORT_ROOT", "AGENTMEMORY_GRAPH_WEIGHT", "AGENTMEMORY_GRAPH_BUDGET_MS",
  "SUMMARIZE_CHUNK_SIZE", "SUMMARIZE_CHUNK_CONCURRENCY", "AGENTMEMORY_SUMMARY_TIMEOUT_MS", "AGENTMEMORY_COMPRESS_TIMEOUT_MS", "AGENTMEMORY_COMPRESS_CONCURRENCY",
  "CONSOLIDATION_DECAY_DAYS", "AGENTMEMORY_EXTRACT_CACHE",
  "CONSOLIDATION_INTERVAL_MS", "AGENTMEMORY_CONSOLIDATION_COOLDOWN_MS",
  "AGENTMEMORY_FOLLOWUP_WINDOW_SECONDS", "GRAPH_EXTRACTION_BATCH_SIZE", "AGENTMEMORY_LLM_NOTHINK",
  "AGENTMEMORY_REFLECT", "AGENTMEMORY_REFLECT_BUDGET_MS", "AGENTMEMORY_IMAGE_EMBEDDINGS", "AGENTMEMORY_IMAGE_STORE_MAX_BYTES",
  "AGENTMEMORY_AUDIT_INDEX_PERSIST", "AGENTMEMORY_INDEX_SAVE_INTERVAL_MS",
  "CUDA_VISIBLE_DEVICES", "AGENTMEMORY_VECTOR_BACKEND", "AGENTMEMORY_VECTOR_BUCKET_SIZE", "AGENTMEMORY_VECTOR_BACKFILL_MAX",
  "AGENTMEMORY_VECTOR_BACKFILL", "AGENTMEMORY_SLOTS", "AGENTMEMORY_PROVIDER", "AGENTMEMORY_VERBOSE",
  "OBSIDIAN_AUTO_EXPORT", "AUTO_FORGET_ENABLED", "AUTO_FORGET_INTERVAL_MS", "LESSON_DECAY_ENABLED",
  "INSIGHT_DECAY_ENABLED", "REBUILD_EMBED_BATCH_SIZE", "RERANK_ENABLED", "RERANK_BASE_URL",
  "RERANK_API_KEY", "RERANK_MODEL", "RERANK_TIMEOUT_MS",
  "AGENTMEMORY_LOCAL_DISPATCH", "AGENTMEMORY_EVIDENCE_TOKENIZER_DIR",
]);

const COMPOSE_RESERVED_ENV = new Set([
  "III_URL",
  "III_ENGINE_URL",
  "III_ENGINE_PORT",
  "III_REST_PORT",
  "III_VIEWER_PORT",
  "III_NAMESPACE",
  "III_COMPOSE_NAMESPACE",
  "III_COMPOSE_FILE",
  "III_COMPOSE_DIR",
  "III_CONFIG_NAME",
  "III_WORKER_NAME",
]);

function stateSaveInterval(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return getStateSaveIntervalMs();
  if (!/^\d+$/.test(value.trim())) throw new Error("AGENTMEMORY_STATE_SAVE_INTERVAL_MS must be an integer between 100 and 3600000.");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 100 || parsed > 3_600_000) {
    throw new Error("AGENTMEMORY_STATE_SAVE_INTERVAL_MS must be an integer between 100 and 3600000.");
  }
  return parsed;
}

function restartPolicyLines(indent: string, enabled: boolean): string[] {
  if (!enabled) return [`${indent}restart: no`];
  return [
    `${indent}restart:`,
    `${indent}  condition: on-failure`,
    `${indent}  delay: 500ms`,
    `${indent}  max_delay: 30s`,
    `${indent}  max_attempts: 5`,
    `${indent}  window: 60s`,
  ];
}

export function shellQuote(value: string): string {
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error("A shell command argument contains an unsupported control character.");
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function shellCommand(program: string, args: string[]): string {
  return [program, ...args].map((part) => shellQuote(part)).join(" ");
}

const WINDOWS_RUN_SAFE = /^[A-Za-z0-9._:\\/-]+$/;
const WINDOWS_EXE_SAFE = /^[A-Za-z0-9._-]+$/;

function windowsWorkerScript(script: string): string {
  if (!WINDOWS_RUN_SAFE.test(script)) {
    throw new Error(`On Windows, AGENTMEMORY_WORKER_BIN_DIR must be a path without spaces or cmd metacharacters; got ${JSON.stringify(script)}.`);
  }
  return script;
}

function windowsNodeRun(nodeBin: string, heapFlag?: string): string {
  const base = win32.basename(nodeBin);
  if (!WINDOWS_EXE_SAFE.test(base)) {
    throw new Error(`The Node executable name must not contain spaces or cmd metacharacters on Windows; got ${JSON.stringify(nodeBin)}.`);
  }
  return [base, heapFlag, "dist/index.mjs"].filter(Boolean).join(" ");
}

function windowsWorkerPath(nodeBin: string, inherited: string | undefined): string {
  const entries = [win32.dirname(nodeBin), ...(inherited ?? "").split(";")]
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = entry.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).join(";");
}

function yamlString(value: string): string {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    throw new Error("A Compose path or configuration value contains an unsupported control character.");
  }
  if (/[\r\n\u0080-\u009f\u2028\u2029]/.test(value)) {
    return JSON.stringify(value).replace(/[\u0080-\u009f\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  }
  return `'${value.replace(/'/g, "''")}'`;
}

function localWorkerDirectory(value: string, cwd: string, projectRoot: string): string {
  if (isAbsolute(value)) return resolve(value);
  const fromCwd = resolve(cwd, value);
  const fromProject = resolve(projectRoot, value);
  if (fromCwd === fromProject) return fromCwd;
  if (!fromCwd.startsWith(`${resolve(projectRoot)}/`)) return fromCwd;
  return fromProject;
}

function localWorkerProjectDir(paths: ReturnType<typeof composeProjectPaths>, name: string): string {
  return join(paths.directory, "local-workers", name);
}

function ensureEngineTraceStorageConfig(configDir: string, dataDir: string): void {
  const configFile = join(configDir, "iii-observability.yaml");
  const traceDirectory = resolve(dataDir, "observability", "traces");
  const defaultTraceDirectory = "./data/observability/traces";
  let entry: Record<string, unknown>;
  if (existsSync(configFile)) {
    const parsed: unknown = parse(readFileSync(configFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid persisted iii-observability configuration at ${configFile}.`);
    }
    entry = parsed as Record<string, unknown>;
    if (entry.id !== "iii-observability") {
      throw new Error(`Unexpected configuration id in ${configFile}; refusing to replace it.`);
    }
  } else {
    entry = {
      id: "iii-observability", name: "Observability", description: "", schema: {},
      value: { sampling_ratio: 0.1, logs_console_output: false },
    };
  }

  const value = entry.value && typeof entry.value === "object" && !Array.isArray(entry.value)
    ? entry.value as Record<string, unknown>
    : {};
  let changed = false;
  if (value.sampling_ratio === undefined) { value.sampling_ratio = 0.1; changed = true; }
  if (value.logs_console_output === undefined) { value.logs_console_output = false; changed = true; }
  const existingStorage = value.trace_storage;
  const storage = existingStorage && typeof existingStorage === "object" && !Array.isArray(existingStorage)
    ? existingStorage as Record<string, unknown>
    : {};
  const existingDirectory = storage.directory;
  if (typeof existingDirectory === "string" && existingDirectory.trim() !== "" && existingDirectory !== defaultTraceDirectory) {
    if (!changed) return;
  } else {
    storage.directory = traceDirectory;
    changed = true;
  }
  if (!changed) return;
  if (existingDirectory === undefined || existingDirectory === defaultTraceDirectory || existingDirectory === "") value.trace_storage = storage;
  entry.value = value;
  const temporaryFile = `${configFile}.tmp`;
  writeFileSync(temporaryFile, stringify(entry), { encoding: "utf8", mode: 0o600 });
  chmodSync(temporaryFile, 0o600);
  renameSync(temporaryFile, configFile);
  chmodSync(configFile, 0o600);
}

function stripEnvInlineComment(line: string): string {
  const match = line.match(/^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/);
  if (!match) return line;
  const equals = line.indexOf("=");
  const rawValue = line.slice(equals + 1);
  const leading = rawValue.match(/^\s*/)![0];
  const value = rawValue.slice(leading.length);
  const quote = value[0] === "'" || value[0] === '"' ? value[0] : "";
  let kept = value;
  if (quote) {
    for (let index = 1; index < value.length; index++) {
      if (value[index] !== quote) continue;
      if (quote === '"') {
        let slashes = 0;
        for (let cursor = index - 1; cursor >= 0 && value[cursor] === "\\"; cursor--) slashes++;
        if (slashes % 2 === 1) continue;
      }
      if (/^\s*(?:#.*)?$/.test(value.slice(index + 1))) {
        kept = value.slice(0, index + 1);
        break;
      }
    }
  } else {
    if (leading.length > 0 && value.startsWith("#")) {
      kept = "";
    } else {
      const comment = value.search(/\s#/);
      if (comment !== -1) kept = value.slice(0, comment);
      kept = kept.trimEnd();
    }
  }
  return kept ? `${line.slice(0, equals + 1)}${leading}${kept}` : line.slice(0, equals + 1);
}

export interface ComposeProjectOptions {
  ports: EngineRuntimePorts;
  dataDir: string;
  projectRoot: string;
  nodeBin: string;
  homeDir: string;
  envFile?: string;
  workerBinDir?: string;
  workerBinDirIsAbsolute?: boolean;
  redisUrl?: string;
  workerEnvironment?: NodeJS.ProcessEnv;
  workerEnvironmentOverrides?: NodeJS.ProcessEnv;
  cwd?: string;
  stateBackend?: StateBackendOptions;
  startupTimeoutMs?: number;
  linux?: boolean;
  disableRestartPolicy?: boolean;
  windows?: boolean;
  legacySpoolDir?: string;
}

function corsAllowedOrigins(restPort: number, viewerPort: number, env: NodeJS.ProcessEnv): string[] {
  return [...new Set([
    `http://localhost:${restPort}`,
    `http://localhost:${viewerPort}`,
    `http://127.0.0.1:${restPort}`,
    `http://127.0.0.1:${viewerPort}`,
    ...parseOriginList(env["VIEWER_ALLOWED_ORIGINS"]),
  ])];
}

function assertAbsoluteDataDir(dataDir: string, windows: boolean): void {
  if (windows ? win32.isAbsolute(dataDir) : isAbsolute(dataDir)) return;
  throw new Error(`The agentmemory data directory must be an absolute path so the engine state store does not depend on the working directory; got ${JSON.stringify(dataDir)}.`);
}

export function renderWorkerCompose(options: ComposeProjectOptions): string {
  const { restPort, viewerPort, enginePort } = options.ports;
  const paths = composeProjectPaths(options.dataDir);
  const namespace = composeNamespace(restPort);
  const windows = options.windows ?? process.platform === "win32";
  assertAbsoluteDataDir(options.dataDir, windows);
  const workerBinDir = options.workerBinDir
    ? options.workerBinDirIsAbsolute
      ? (windows ? win32.resolve(options.workerBinDir) : resolve(options.workerBinDir))
      : localWorkerDirectory(options.workerBinDir, options.cwd ?? process.cwd(), options.projectRoot)
    : null;
  const startupSeconds = Math.ceil((options.startupTimeoutMs ?? 300_000) / 1000);
  const restartEnabled = !options.disableRestartPolicy;
  if (!Number.isSafeInteger(startupSeconds) || startupSeconds < 1 || startupSeconds * 1000 > MAX_STARTUP_TIMEOUT_MS + 999) {
    throw new Error("Compose worker startup timeout must be between 1 and 3600000 milliseconds.");
  }

  const workerSource = (name: keyof typeof COMPOSE_WORKER_VERSIONS): string =>
    workerBinDir
      ? `path://${localWorkerProjectDir(paths, name)}`
      : `package://api.workers.iii.dev/${name}`;
  const workerScript = (name: keyof typeof COMPOSE_WORKER_VERSIONS): string =>
    workerBinDir ? (windows ? win32.join(workerBinDir, name) : join(workerBinDir, name)) : "";
  const filteredEnvFile = options.envFile
    ? join(paths.directory, ".agentmemory-filtered.env")
    : undefined;
  const lines = [
    `namespace: ${namespace}`,
    "startup_timeout: 60s",
    `stop_timeout: ${COMPOSE_STOP_TIMEOUT_SECONDS}s`,
    "required_default: true",
    "engine:",
    `  url: ws://127.0.0.1:${enginePort}`,
    "  workers:",
    "    configuration:",
    "      adapter:",
    "        name: fs",
    "        config:",
    `          directory: ${yamlString(paths.configDir)}`,
    "    iii-worker-manager:",
    "      host: 127.0.0.1",
    `      port: ${enginePort}`,
    "containers:",
  ];

  const stateScript = workerScript("state");
  lines.push(
    "  state:",
    `    worker: ${yamlString(workerSource("state"))}`,
    ...(!workerBinDir ? [`    version: ${yamlString(COMPOSE_WORKER_VERSIONS.state)}`] : []),
    "    config_name: state",
    // The pinned 0.22 registry workers' telemetry client resets against the
    // 0.25 engine's /otel endpoint and retries every metrics tick (#2061).
    // Disable OTel export for the bundled workers only; the agentmemory
    // worker keeps its own OTel connection.
    "    environment:",
    "      OTEL_ENABLED: 'false'",
    ...restartPolicyLines("    ", restartEnabled),
    ...(workerBinDir ? [`    scripts:`, `      run: ${yamlString(windows ? windowsWorkerScript(stateScript) : shellCommand(stateScript, []))}`] : []),
    "    config_override:",
    "      adapter:",
    "        name: kv",
    "        config:",
  );
  if (options.stateBackend?.kind === "redis") {
    const redisUrl = options.redisUrl ?? options.stateBackend.redisUrl;
    if (!redisUrl) {
      throw new Error("AGENTMEMORY_STATE_BACKEND=redis requires AGENTMEMORY_REDIS_URL to be set (e.g. redis://localhost:6379).");
    }
    if (/[\u0000-\u001f\u007f]/.test(redisUrl)) {
      throw new Error("AGENTMEMORY_REDIS_URL contains a control character; percent-encode it before using Redis.");
    }
    lines.splice(lines.length - 2, 2, "        name: redis", "        config:", `          redis_url: ${yamlString(redisUrl)}`);
  } else {
    lines.push(
      "          store_method: file_based",
      `          file_path: ${yamlString(join(options.dataDir, "state_store.db"))}`,
      `          save_interval_ms: ${stateSaveInterval(options.workerEnvironment?.AGENTMEMORY_STATE_SAVE_INTERVAL_MS)}`,
    );
  }

  const httpScript = workerScript("http");
  lines.push(
    "  http:",
    `    worker: ${yamlString(workerSource("http"))}`,
    ...(!workerBinDir ? [`    version: ${yamlString(COMPOSE_WORKER_VERSIONS.http)}`] : []),
    "    config_name: http",
    "    environment:",
    "      OTEL_ENABLED: 'false'",
    ...restartPolicyLines("    ", restartEnabled),
    ...(workerBinDir ? [`    scripts:`, `      run: ${yamlString(windows ? windowsWorkerScript(httpScript) : shellCommand(httpScript, []))}`] : []),
    "    config_override:",
    "      host: 127.0.0.1",
    `      port: ${restPort}`,
    "      default_timeout: 180000",
    "      cors:",
    "        allowed_origins:",
    ...corsAllowedOrigins(restPort, viewerPort, options.workerEnvironment ?? process.env)
      .map((origin) => `          - ${yamlString(origin)}`),
    "        allowed_methods: [GET, POST, PUT, DELETE, OPTIONS]",
  );

  const heapMiB = (options.workerEnvironment ?? process.env).AGENTMEMORY_WORKER_HEAP_MIB;
  if (heapMiB !== undefined && (!/^[1-9]\d*$/.test(heapMiB) || !Number.isSafeInteger(Number(heapMiB)))) {
    throw new Error("AGENTMEMORY_WORKER_HEAP_MIB must be a positive integer.");
  }
  const heapFlag = heapMiB ? "--max-old-space-size=" + heapMiB : undefined;
  const workerCommand = windows
    ? windowsNodeRun(options.nodeBin, heapFlag)
    : shellCommand(options.nodeBin, [...(heapFlag ? [heapFlag] : []), "dist/index.mjs"]);
  lines.push(
    "  agentmemory:",
    `    worker: ${yamlString(`path://${options.projectRoot}`)}`,
    "    start_after: [state, http]",
    `    startup_timeout: ${startupSeconds}s`,
    "    config_name: agentmemory",
    ...restartPolicyLines("    ", restartEnabled),
    "    scripts:",
    `      run: ${yamlString(workerCommand)}`,
  );
  if (filteredEnvFile) lines.push(`    env_file: [${yamlString(filteredEnvFile)}]`);
  const overrides = options.workerEnvironmentOverrides;
  const workerEnv = options.workerEnvironment ?? {};
  // The worker can start in a different directory from the CLI that selected the profile.
  const profile = (overrides && claudeConfigDirValue(overrides, windows)) ?? claudeConfigDirValue(workerEnv, windows);
  const explicitWorkerEnvironment = Object.entries({
    ...(overrides ?? workerEnv),
    CLAUDE_CONFIG_DIR: profile?.trim() ? (windows ? win32.resolve : resolve)(options.cwd ?? process.cwd(), profile) : profile,
  })
    .filter(([key, value]) => value !== undefined && AGENTMEMORY_WORKER_ENV_ALLOWLIST.has(key) && !COMPOSE_RESERVED_ENV.has(key))
    .sort(([left], [right]) => left.localeCompare(right));
  const dataRootKey = windows ? "APPDATA" : "XDG_DATA_HOME";
  const dataRoot = (options.workerEnvironment ?? process.env)[dataRootKey];
  lines.push(
    "    environment:",
    ...explicitWorkerEnvironment.map(([key, value]) => `      ${key}: ${yamlString(value!)}`),
    ...(dataRoot ? [`      ${dataRootKey}: ${yamlString(dataRoot)}`] : []),
    ...(windows ? [`      NoDefaultCurrentDirectoryInExePath: ${yamlString("1")}`] : []),
    `      HOME: ${yamlString(options.homeDir)}`,
    `      PATH: ${yamlString(windows ? windowsWorkerPath(options.nodeBin, options.workerEnvironment?.PATH ?? process.env.PATH) : `${dirname(options.nodeBin)}:/usr/local/bin:/usr/bin:/bin`)}`,
    `      AGENTMEMORY_DATA_DIR: ${yamlString(options.dataDir)}`,
    `      AGENTMEMORY_RUNTIME_DIR: ${yamlString(options.dataDir)}`,
    ...(options.legacySpoolDir ? [`      AGENTMEMORY_LEGACY_CAPTURE_SPOOL_DIR__: ${yamlString(options.legacySpoolDir)}`] : []),
    ...(filteredEnvFile ? [`      AGENTMEMORY_ENV_FILE: ${yamlString(filteredEnvFile)}`] : []),
    ...(options.stateBackend?.kind === "redis" && options.redisUrl ? [`      AGENTMEMORY_REDIS_URL: ${yamlString(options.redisUrl)}`, "      AGENTMEMORY_STATE_BACKEND: 'redis'"] : []),
    `      III_ENGINE_PORT: ${yamlString(String(enginePort))}`,
    `      III_REST_PORT: ${yamlString(String(restPort))}`,
    `      III_VIEWER_PORT: ${yamlString(String(viewerPort))}`,
    "      III_TELEMETRY_ENABLED: 'false'",
    ...(options.linux ?? process.platform === "linux" ? ["      MALLOC_ARENA_MAX: '2'"] : []),
    "",
  );
  return lines.join("\n");
}

export function writeWorkerCompose(options: ComposeProjectOptions): { file: string; stateDir: string; logFile: string; text: string } {
  assertAbsoluteDataDir(options.dataDir, options.windows ?? process.platform === "win32");
  const paths = composeProjectPaths(options.dataDir);
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  ensureEngineTraceStorageConfig(paths.configDir, options.dataDir);
  mkdirSync(join(options.dataDir, "observability", "traces"), { recursive: true, mode: 0o700 });
  if (options.workerBinDir) {
    const binDir = options.workerBinDirIsAbsolute
      ? resolve(options.workerBinDir)
      : localWorkerDirectory(options.workerBinDir, options.cwd ?? process.cwd(), options.projectRoot);
    for (const name of Object.keys(COMPOSE_WORKER_VERSIONS) as Array<keyof typeof COMPOSE_WORKER_VERSIONS>) {
      const projectDir = localWorkerProjectDir(paths, name);
      mkdirSync(projectDir, { recursive: true, mode: 0o700 });
      const manifest = [
        "iii: v1",
        `name: ${name}`,
        "language: rust",
        "scripts:",
        `  start: ${yamlString(join(binDir, name))}`,
        "",
      ].join("\n");
      writeFileSync(join(projectDir, "iii.worker.yaml"), manifest, { encoding: "utf8", mode: 0o600 });
      chmodSync(join(projectDir, "iii.worker.yaml"), 0o600);
    }
  }
  const text = renderWorkerCompose(options);
  if (options.envFile) {
    const filteredPath = join(paths.directory, ".agentmemory-filtered.env");
    const entries = readFileSync(options.envFile, "utf8").split(/\r?\n/).filter((line) => {
      const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
      return !match || !COMPOSE_RESERVED_ENV.has(match[1]!);
    }).map(stripEnvInlineComment);
    writeFileSync(filteredPath, `${entries.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(filteredPath, 0o600);
  }
  writeFileSync(paths.file, text, { encoding: "utf8", mode: 0o600 });
  chmodSync(paths.file, 0o600);
  return { file: paths.file, stateDir: paths.stateDir, logFile: paths.logFile, text };
}
