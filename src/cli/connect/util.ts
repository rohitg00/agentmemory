import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import * as p from "@clack/prompts";

const MCP_COMMAND =
  process.platform === "win32"
    ? { command: "cmd", args: ["/c", "npx", "-y", "@agentmemory/mcp"] }
    : { command: "npx", args: ["-y", "@agentmemory/mcp"] };

export const AGENTMEMORY_MCP_BLOCK = {
  ...MCP_COMMAND,
  env: {
    AGENTMEMORY_URL: "${AGENTMEMORY_URL:-}",
    AGENTMEMORY_SECRET: "${AGENTMEMORY_SECRET:-}",
    AGENTMEMORY_TOOLS: "${AGENTMEMORY_TOOLS:-all}",
  },
};

const COPILOT_MCP_COMMAND =
  process.platform === "win32"
    ? {
        command: process.env["ComSpec"] || process.env["COMSPEC"] || "cmd.exe",
        args: ["/d", "/s", "/c", "npx", "-y", "@agentmemory/mcp"],
      }
    : {
        command: "npx",
        args: ["-y", "@agentmemory/mcp"],
      };

export const AGENTMEMORY_COPILOT_MCP_BLOCK = {
  type: "local" as const,
  ...COPILOT_MCP_COMMAND,
  env: {
    AGENTMEMORY_URL: "${AGENTMEMORY_URL:-}",
    AGENTMEMORY_SECRET: "${AGENTMEMORY_SECRET:-}",
    AGENTMEMORY_TOOLS: "${AGENTMEMORY_TOOLS:-all}",
  },
  tools: ["*"],
};

export function isAgentmemoryMcpEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const e = entry as Record<string, unknown>;
  if (e["command"] !== AGENTMEMORY_MCP_BLOCK.command) return false;
  const args = Array.isArray(e["args"]) ? (e["args"] as string[]) : [];
  return args.includes("@agentmemory/mcp");
}

export function isLegacyMcpCommand(command: unknown, args: unknown): boolean {
  return (
    AGENTMEMORY_MCP_BLOCK.command !== "npx" &&
    command === "npx" &&
    Array.isArray(args) &&
    args.includes("@agentmemory/mcp")
  );
}

export function toCommandPath(path: string): string {
  return process.platform === "win32" ? path.replace(/\\/g, "/") : path;
}

export function resolveZedConfigDir(home: string = homedir()): string {
  if (process.platform !== "win32") return join(home, ".config", "zed");
  return join(process.env["APPDATA"] || join(home, "AppData", "Roaming"), "Zed");
}

// A home directory an environment variable can move, with a leading ~ read as the user's home.
function resolveHomeOverride(override: string | undefined, fallback: string, home: string): string {
  const value = override?.trim() ? override : fallback;
  if (value === "~") return resolve(home);
  if (value.startsWith("~/") || value.startsWith("~\\")) return resolve(join(home, value.slice(2)));
  return resolve(value);
}

export function resolveDshHome(home: string = homedir()): string {
  return resolveHomeOverride(process.env["DSH_HOME"], join(home, ".dsh"), home);
}

// T3 Code's data directory. `t3 --base-dir` and T3CODE_HOME move it; settings live in `userdata` under it.
// T3 Code trims the value before it reads it, so a padded one must name the same directory here.
export function resolveT3Home(home: string = homedir()): string {
  return resolveHomeOverride(process.env["T3CODE_HOME"]?.trim(), join(home, ".t3"), home);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// A server someone set up: a remote one has a `url`, a local one a `command`. Any other value
// under a server's name starts nothing.
export function isServerEntry(entry: unknown): entry is Record<string, unknown> {
  return isRecord(entry) && (typeof entry["url"] === "string" || typeof entry["command"] === "string");
}

// The value under a chain of keys, or undefined as soon as one step is not an object.
export function valueAt(root: unknown, keys: readonly string[]): unknown {
  return keys.reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), root);
}

export function backupsDir(): string {
  return join(homedir(), ".agentmemory", "backups");
}

export function ensureBackupsDir(): string {
  const dir = backupsDir();
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function timestampSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

export function backupFile(
  sourcePath: string,
  agent: string,
  ext = "json",
): string {
  ensureBackupsDir();
  const content = readFileSync(sourcePath);
  const stem = join(backupsDir(), `${agent}-${timestampSlug()}`);
  // Settings can hold tokens, and their own folder may be what kept other accounts out, so the copy is created for its
  // owner only, never opened up first. It is created only when the name is free: two runs in one millisecond each get
  // their own file, and neither can remove the other's.
  for (let n = 0; ; n++) {
    const target = `${stem}${n === 0 ? "" : `-${n}`}.${ext}`;
    try {
      writeFileSync(target, content, { mode: 0o600, flag: "wx" });
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}

function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) throw new SyntaxError("unterminated block comment");
      i = end + 1;
      out += " ";
    } else {
      out += ch;
    }
  }
  return out;
}

function closesAfter(text: string, from: number): boolean {
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") continue;
    return ch === "}" || ch === "]";
  }
  return false;
}

function stripTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  let last = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === "," && last !== "[" && last !== "{" && last !== "," && closesAfter(text, i + 1)) continue;
    if (ch === '"') inString = true;
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") last = ch;
    out += ch;
  }
  return out;
}

export function parseJsonLenient<T = unknown>(text: string): T {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return JSON.parse(body) as T;
  } catch {
    return JSON.parse(stripTrailingCommas(stripJsonComments(body))) as T;
  }
}

// The text of a file, or null when it is not there. A connector reads it twice to see whether
// the host saved the file while the command ran.
export function readText(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf-8") : null;
}

export function readJsonSafe<T = unknown>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return parseJsonLenient<T>(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

// A connector that compares the file again before it writes gives the text of its first read
// here, so that the update is built from the text the comparison checks. A second read can
// land in the middle of the host's own save and see an empty file.
export function parseJsonForUpdate<T = unknown>(path: string, text: string | null): T | null {
  if (!text?.trim()) return null;
  try {
    return parseJsonLenient<T>(text);
  } catch {
    throw new Error(
      `${path} is not valid JSON, so it was left unchanged. Fix the file, then run the command again.`,
    );
  }
}

export function readJsonForUpdate<T = unknown>(path: string): T | null {
  return parseJsonForUpdate<T>(path, readText(path));
}

export function tryReadJsonForUpdate<T = unknown>(
  path: string,
): { ok: true; value: T | null } | { ok: false; reason: string } {
  try {
    return { ok: true, value: readJsonForUpdate<T>(path) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export function writeJsonAtomic(path: string, value: unknown): void {
  writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

// The file a path stands for. A settings file can be a link into a dotfiles folder, even before that file exists.
function linkTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Not there yet, or a link to a file that is not there yet.
  }
  try {
    return resolve(dirname(path), readlinkSync(path));
  } catch {
    return path;
  }
}

export function writeTextAtomic(path: string, content: string): void {
  const target = linkTarget(path);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  // Settings can hold tokens, so the new file is never readable for more people than the old one.
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : undefined;
  writeFileSync(tmp, content, { encoding: "utf-8", mode });
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, target);
}

export function logInstalled(label: string, target: string): void {
  p.log.success(`${label} → wired into ${target}`);
}

export function logAlreadyWired(label: string, target: string): void {
  p.log.info(`${label} already wired in ${target} (use --force to re-install)`);
}

export function logBackup(target: string): void {
  p.log.info(`Backup: ${target}`);
}
