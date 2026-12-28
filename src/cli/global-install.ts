import { execFileSync, spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";

const IS_WINDOWS = process.platform === "win32";

/** The first program of that name on PATH. */
export function whichBinary(name: string): string | null {
  try {
    const out = execFileSync(IS_WINDOWS ? "where" : "which", [name], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const found = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    // For npm, Windows lists a shell script without an extension first. It cannot start that one.
    const startable = IS_WINDOWS ? found.find((path) => /\.(?:exe|cmd|bat)$/i.test(path)) : undefined;
    return startable ?? found[0] ?? null;
  } catch {
    return null;
  }
}

/** spawnSync that also starts npm and pnpm on Windows. They are .cmd files there, which only a shell can run. */
export function runProgram(command: string, args: string[], options: SpawnSyncOptionsWithStringEncoding): SpawnSyncReturns<string> {
  if (!/\.(?:cmd|bat)$/i.test(command)) return spawnSync(command, args, options);
  const line = [command, ...args].map((part) => `"${part}"`).join(" ");
  return spawnSync(line, { ...options, shell: true });
}

/** Whether a bare `agentmemory` works already, whichever package manager installed it. npx's own copy doesn't count. */
export function hasAgentmemoryCommand(path = process.env["PATH"] ?? ""): boolean {
  const names = IS_WINDOWS ? ["agentmemory.cmd", "agentmemory.exe"] : ["agentmemory"];
  return path
    .split(delimiter)
    .filter((dir) => dir && !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir))
    .some((dir) => names.some((name) => existsSync(join(dir, name))));
}

export function globalInstallVersion(path = process.env["PATH"] ?? ""): string | undefined {
  for (const bin of path.split(delimiter).filter(Boolean)) {
    // npm keeps global packages beside the bin folder on Unix and inside it on Windows.
    for (const modules of [join(bin, "..", "lib", "node_modules"), join(bin, "node_modules")]) {
      try {
        const manifest = JSON.parse(readFileSync(join(modules, "@agentmemory", "agentmemory", "package.json"), "utf8"));
        if (typeof manifest.version === "string") return manifest.version;
      } catch {}
    }
  }
  return undefined;
}

// A pre-release such as 0.9.38-rc.1 comes before its release.
export function isOlder(version: string, than: string): boolean {
  const [a, b] = [version, than].map((value) => /^([^-+]*)-?([^+]*)/.exec(value)!.slice(1));
  const compare = (x: string, y: string) => x.localeCompare(y, "en", { numeric: true });
  const numbers = compare(a[0], b[0]);
  if (numbers !== 0) return numbers < 0;
  if (!a[1] || !b[1]) return Boolean(a[1]) && !b[1];
  return compare(a[1], b[1]) < 0;
}

// npx runs the global copy when a command names no version, however old that copy is.
export function outdatedGlobalInstall(current: string, path?: string): string | undefined {
  const installed = globalInstallVersion(path);
  return installed !== undefined && isOlder(installed, current) ? installed : undefined;
}
