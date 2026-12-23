import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { readEnvFileValue } from "../secret-store.js";
import { hookCwd, sessionStartDir } from "./_project.js";

const IGNORES_CASE = process.platform === "win32" || process.platform === "darwin";

function normalizePath(path: string): string {
  const slashed = process.platform === "win32" ? path.replace(/\\/g, "/") : path;
  const trimmed = slashed.replace(/\/+$/, "");
  return IGNORES_CASE ? trimmed.toLowerCase() : trimmed;
}

// /tmp is a link to /private/tmp on macOS, and Windows can report 8.3 short names.
function physicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function expandHome(pattern: string): string {
  return /^~(?=$|[\\/])/.test(pattern) ? homedir() + pattern.slice(1) : pattern;
}

function patternForms(pattern: string): string[] {
  const expanded = expandHome(pattern);
  const star = expanded.indexOf("*");
  const fixed = star === -1 ? expanded : expanded.slice(0, star).replace(/[^\\/]*$/, "");
  if (!fixed) return [expanded];
  const rest = expanded.slice(fixed.length);
  const physical = physicalPath(fixed);
  return [expanded, rest ? `${physical.replace(/[\\/]+$/, "")}/${rest}` : physical];
}

function folderRegExp(pattern: string): RegExp {
  const folder = normalizePath(pattern).replace(/(\/\*\*)+$/, "");
  const source = folder
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*+/g, (glob) => (glob === "**/" ? "(?:.*/)?" : glob === "*" ? "[^/]*" : ".*"));
  return new RegExp(`^${source}(?:/.*)?$`);
}

export function isPathDenied(path: string, patterns: string | undefined): boolean {
  const list = (patterns ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  if (list.length === 0) return false;
  const forms = [path, physicalPath(path)].map(normalizePath);
  return list.flatMap(patternForms).map(folderRegExp).some((re) => forms.some((form) => re.test(form)));
}

// The cwd follows the agent's cd, so the folder the session started in decides when the host names it.
export function isCaptureDeniedHere(data: Record<string, unknown>, fallback?: string): boolean {
  const name = "AGENTMEMORY_CAPTURE_DENY_PATHS";
  const patterns = process.env[name] ?? readEnvFileValue(name);
  if (!patterns?.trim()) return false;
  return isPathDenied(sessionStartDir() ?? hookCwd(data) ?? (fallback || process.cwd()), patterns);
}
