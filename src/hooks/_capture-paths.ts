import { opendirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readEnvFileValue } from "../secret-store.js";
import { hookCwd, sessionStartDir } from "./_project.js";

const SEPARATORS = process.platform === "win32" ? /[\\/]+/ : /\/+/;
const LAST_COMPONENT = process.platform === "win32" ? /[^\\/]*$/ : /[^/]*$/;
const IGNORES_CASE = process.platform === "win32" || process.platform === "darwin";

function normalizePath(path: string): string {
  const slashed = process.platform === "win32" ? path.replace(/\\/g, "/") : path;
  const trimmed = slashed.replace(/\/+$/, "");
  return IGNORES_CASE ? trimmed.toLowerCase() : trimmed;
}

function missingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

// /tmp is a link to /private/tmp on macOS, and Windows can report 8.3 short names.
// A run can delete its own folder before the last hooks fire, so a missing path resolves through its nearest existing parent.
export function physicalPath(path: string, strict = false): string {
  if (!isAbsolute(path)) return path;
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (strict && !missingPath(error)) throw error;
    const parent = dirname(path);
    return parent === path ? path : join(physicalPath(parent, strict), basename(path));
  }
}

function expandHome(pattern: string): string {
  return /^~(?=$|[\\/])/.test(pattern) ? homedir() + pattern.slice(1) : pattern;
}

// Stands for a star that is part of a real folder name, so it is not read as a wildcard.
const LITERAL_STAR = "\0";
const hideStars = (path: string): string => path.replaceAll("*", LITERAL_STAR);

// Relative entries start at the session folder, because the hook's own directory can follow the agent's cd.
function patternForms(pattern: string, sessionDir: string): string[] {
  const named = expandHome(pattern);
  const expanded = isAbsolute(named) || named.startsWith("**") ? named : resolve(hideStars(sessionDir), named);
  const star = expanded.indexOf("*");
  const fixed = star === -1 ? expanded : expanded.slice(0, star).replace(LAST_COMPONENT, "");
  if (!fixed) return [expanded];
  const rest = expanded.slice(fixed.length);
  const physical = hideStars(physicalPath(fixed.replaceAll(LITERAL_STAR, "*"), true));
  return [expanded, rest ? `${physical.replace(/[\\/]+$/, "")}/${rest}` : physical];
}

function folderRegExp(pattern: string): RegExp {
  const folder = normalizePath(pattern).replace(/(\/\*\*)+$/, "");
  const source = folder
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*+/g, (glob) => (glob === "**/" ? "(?:.*/)?" : glob === "*" ? "[^/]*" : ".*"))
    .replaceAll(LITERAL_STAR, "\\*");
  return new RegExp(`^${source}(?:/.*)?$`, "s");
}

// A physical cwd may not mention the alias selected by e.g. /work/*/private.
// Expand one folder at a time, never recursively walk a ** tree on every hook.
function matchesAlias(patterns: Set<string>, matches: (pattern: string) => boolean): boolean {
  // Bound filesystem work across the entire list. If we cannot check it, skip capture.
  let directories = 128;
  let entries = 4096;
  for (const pattern of patterns) {
    const star = pattern.indexOf("*");
    if (star === -1 || !isAbsolute(pattern)) continue;
    const fixed = pattern.slice(0, star).replace(LAST_COMPONENT, "");
    const [component, ...rest] = pattern.slice(fixed.length).split(SEPARATORS);
    if (component.includes("**")) continue;
    const accepts = folderRegExp(component);
    const parent = fixed.replaceAll(LITERAL_STAR, "*");
    if (--directories < 0) return true;
    let dir: ReturnType<typeof opendirSync> | undefined;
    try {
      dir = opendirSync(parent);
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (--entries < 0) return true;
        if (!entry.isSymbolicLink() && !entry.isDirectory()) continue;
        if (!accepts.test(normalizePath(entry.name))) continue;
        if (!rest.length && !entry.isSymbolicLink()) continue;
        const child = join(hideStars(parent), hideStars(entry.name), ...rest);
        const [, physical] = patternForms(child, parent);
        if (matches(physical)) return true;
        if (physical.includes("*")) patterns.add(physical);
      }
    } catch (error) {
      if (!missingPath(error)) return true;
    } finally {
      dir?.closeSync();
    }
  }
  return false;
}

export function isPathDenied(path: string, patterns: string | undefined): boolean {
  const list = (patterns ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  if (list.length === 0) return false;
  try {
    return matchesDeniedPath(path, list);
  } catch {
    // A path hidden by permissions is not evidence that the folder is allowed.
    return true;
  }
}

function matchesDeniedPath(path: string, list: string[]): boolean {
  const folders = [...new Set([path, physicalPath(path, true)])];
  const forms = folders.map(normalizePath);
  const matches = (pattern: string) => {
    const re = folderRegExp(pattern);
    return forms.some((form) => re.test(form));
  };
  const aliases = new Set<string>();
  for (const pattern of list) {
    for (const folder of folders) {
      const [named, physical] = patternForms(pattern, folder);
      if (matches(named) || (physical && matches(physical))) return true;
      if (physical?.includes("*")) aliases.add(physical);
    }
  }
  return matchesAlias(aliases, matches);
}

// The cwd follows the agent's cd, so the folder the session started in decides when the host names it.
export function isCaptureDeniedHere(data: Record<string, unknown>, fallback?: string): boolean {
  const name = "AGENTMEMORY_CAPTURE_DENY_PATHS";
  const patterns = process.env[name] ?? readEnvFileValue(name);
  if (!patterns?.trim()) return false;
  return isPathDenied(sessionStartDir() ?? hookCwd(data) ?? (fallback || process.cwd()), patterns);
}
