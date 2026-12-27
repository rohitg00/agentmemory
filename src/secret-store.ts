import {
  chmodSync,
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveDataDir } from "./cli-data-dir.js";

const SECRET_KEY = "AGENTMEMORY_SECRET";

export function agentmemoryHomeDir(): string {
  return process.env["AGENTMEMORY_DATA_DIR"] || join(homedir(), ".agentmemory");
}

export function secretFilePath(): string {
  return join(agentmemoryHomeDir(), "secret");
}

function usable(value: string | undefined): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("${") && trimmed.endsWith("}")) return "";
  return trimmed;
}

function unquote(value: string): string {
  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.length > 1) {
    const close = value.indexOf(quote, 1);
    if (close !== -1) return value.slice(1, close);
  }
  const hash = value.indexOf(" #");
  return hash === -1 ? value : value.slice(0, hash).trim();
}

function readEnvFile(path = process.env["AGENTMEMORY_ENV_FILE"]): string {
  try {
    const content = readFileSync(path || join(homedir(), ".agentmemory", ".env"), "utf-8");
    return typeof content === "string" ? content : "";
  } catch {
    return "";
  }
}

export function readEnvFileValue(name: string, content = readEnvFile()): string {
  let found = "";
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).replace(/^export\s+/, "").trim();
    if (key !== name) continue;
    found = unquote(trimmed.slice(eq + 1).trim());
  }
  return found;
}

export function readClientFileSettings(path?: string) {
  // Keep the URL and credential from the same snapshot during file rotation.
  const content = readEnvFile(path);
  return {
    url: usable(readEnvFileValue("AGENTMEMORY_URL", content)),
    secret: usable(readEnvFileValue(SECRET_KEY, content)),
  };
}

export function readEnvFileSecret(): string {
  return usable(readEnvFileValue(SECRET_KEY));
}

function readSecretFile(path: string): string {
  try {
    return usable(readFileSync(path, "utf-8"));
  } catch {
    return "";
  }
}

function legacyDataDirSecretPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const dataDir = env["AGENTMEMORY_DATA_DIR"];
  if (!dataDir) return [];
  const paths = [join(dataDir, "secret"), join(dataDir, ".hmac"), join(dataDir, "..", ".hmac")];
  return [...new Set(paths.filter((path) => path !== secretFilePath()))];
}

export function readStoredSecret(env: NodeJS.ProcessEnv = process.env): string {
  const canonicalPath = canonicalSecretPath();
  const localPath = secretFilePath();
  const legacyPaths = legacyDataDirSecretPaths(env);
  return readSecretFile(canonicalPath) ||
    (localPath === canonicalPath ? "" : readSecretFile(localPath)) ||
    legacyPaths.map(readSecretFile).find(Boolean) || "";
}

export function explicitSecret(env: NodeJS.ProcessEnv = process.env): string {
  return usable(env[SECRET_KEY]) || readEnvFileSecret();
}

export function isLoopbackUrl(url: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  const bare = hostname.replace(/^\[|\]$/g, "");
  return bare === "localhost" || bare === "::1" || /^127(?:\.\d{1,3}){3}$/.test(bare);
}

export function secretTransportAllowed(url: string): boolean {
  try {
    const parsed = new URL(url);
    return !parsed.username && !parsed.password &&
      (parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopbackUrl(url)));
  } catch {
    return false;
  }
}

export class InsecureSecretTransportError extends Error {
  constructor(url: string) {
    let target = "AGENTMEMORY_URL";
    try {
      target = new URL(url).origin;
    } catch {}
    super(
      `Refusing to send memory data or credentials over plain HTTP to ${target}. ` +
        "Use an https:// AGENTMEMORY_URL, or reach the server through a loopback address " +
        "(for example an SSH tunnel to http://localhost:3111).",
    );
    this.name = "InsecureSecretTransportError";
  }
}

function localEndpoint(url: string | undefined): string {
  if (!url || !isLoopbackUrl(url)) return "";
  // IPv4 and IPv6 loopback listeners can serve different daemons on the same port.
  return new URL(url).href.replace(/\/+$/, "");
}

export function cliClientEnv(baseUrl: string, shellEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const target = localEndpoint(baseUrl);
  if (!target) return process.env;
  const fileUrl = readEnvFileValue("AGENTMEMORY_URL");
  if (![process.env.AGENTMEMORY_URL, fileUrl].some(url => url && localEndpoint(url) !== target)) return process.env;

  // Keep each credential paired with its URL when a local override changes the destination.
  let secret = localEndpoint(shellEnv.AGENTMEMORY_URL) === target ? usable(shellEnv[SECRET_KEY]) : "";
  if (!secret && process.env.AGENTMEMORY_CREDENTIAL_MODE !== "explicit") {
    secret = (localEndpoint(fileUrl) === target && readEnvFileSecret()) || readStoredSecret();
  }
  return { AGENTMEMORY_CREDENTIAL_MODE: "explicit", [SECRET_KEY]: secret };
}

export function resolveClientSecret(
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  file?: ReturnType<typeof readClientFileSettings>,
): string {
  if (!secretTransportAllowed(baseUrl)) throw new InsecureSecretTransportError(baseUrl);
  const fromEnv = usable(env[SECRET_KEY]);
  if (fromEnv) return fromEnv;
  if (env.AGENTMEMORY_CREDENTIAL_MODE === "explicit") return "";
  if (!isLoopbackUrl(baseUrl)) return "";
  if (file) {
    const matches = !file.url || localEndpoint(file.url) === localEndpoint(baseUrl);
    return (matches && file.secret) || readStoredSecret(env);
  }
  return readEnvFileSecret() || readStoredSecret(env);
}

function canonicalSecretPath(): string {
  return join(homedir(), ".agentmemory", "secret");
}

// Managed Compose binds REST to IPv4 loopback. Other listeners on the same
// port, including IPv6, must not receive the generated credential.
export function managedDaemonSecret(url: string): string {
  const restPort = Number(/^http:\/\/127\.0\.0\.1:(\d+)\/*$/i.exec(url)?.[1]);
  if (!restPort || restPort > 65535) return "";
  const dirs = [join(homedir(), ".agentmemory")];
  // Only the CLI's standard --instance port identifies a named runtime directory.
  const instance = (restPort - 3111) / 100;
  if (Number.isInteger(instance) && instance >= 1 && instance <= 50) {
    const { APPDATA, XDG_DATA_HOME } = process.env;
    dirs.push(resolveDataDir({
      args: ["--instance", String(instance)],
      env: { APPDATA, XDG_DATA_HOME },
    }).dataDir);
  }
  for (const dir of dirs) {
    try {
      const state = JSON.parse(readFileSync(join(dir, "engine-state.json"), "utf8"));
      const { composePid } = state;
      if (state.kind !== "compose" || state.restPort !== restPort || state.namespace !== `agentmemory-${restPort}` ||
          !Number.isSafeInteger(composePid) || composePid <= 0) continue;
      process.kill(composePid, 0);
      return readSecretFile(canonicalSecretPath());
    } catch {
      // Missing, unreadable or stale metadata cannot authorize this endpoint.
    }
  }
  return "";
}

function writeSecretFile(path: string, secret: string): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const staging = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(staging, "wx", 0o600);
  try {
    writeSync(fd, `${secret}\n`);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(staging, 0o600);
    renameSync(staging, path);
    chmodSync(path, 0o600);
  } finally {
    try { unlinkSync(staging); } catch {}
  }
}

function writeSecretIfAbsent(path: string, secret: string): string {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const staging = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(staging, "wx", 0o600);
  try {
    writeSync(fd, `${secret}\n`);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(staging, 0o600);
    linkSync(staging, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    try { unlinkSync(staging); } catch {}
  }
  const stored = readSecretFile(path);
  if (!stored) throw new Error(`Could not read stored API secret at ${path}.`);
  return stored;
}

export function ensureServerSecret(env: NodeJS.ProcessEnv = process.env): {
  secret: string;
  source: "env" | "file" | "generated";
} {
  const configured = explicitSecret(env);
  if (configured) return { secret: configured, source: "env" };

  const localPath = secretFilePath();
  const canonicalPath = canonicalSecretPath();
  const canonical = localPath === canonicalPath ? "" : readSecretFile(canonicalPath);
  if (canonical) {
    if (localPath !== canonicalPath && readSecretFile(localPath) !== canonical) {
      writeSecretFile(localPath, canonical);
    }
    return { secret: canonical, source: "file" };
  }

  const legacy = readSecretFile(localPath) || legacyDataDirSecretPaths(env).map(readSecretFile).find(Boolean) || "";
  const candidate = legacy || randomBytes(32).toString("hex");
  const localSecret = writeSecretIfAbsent(localPath, candidate);
  const secret = localPath === canonicalPath
    ? localSecret
    : writeSecretIfAbsent(canonicalPath, localSecret);
  if (localPath !== canonicalPath && localSecret !== secret) writeSecretFile(localPath, secret);
  return { secret, source: legacy ? "file" : "generated" };
}

export function bearerHeaders(
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const secret = resolveClientSecret(baseUrl, env);
  return secret ? { Authorization: `Bearer ${secret}` } : {};
}
