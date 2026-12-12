import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir, platform } from "node:os";

export type DataDirSource = "flag" | "env" | "default" | "legacy";

export type ResolvedDataDir = {
  dataDir: string;
  source: DataDirSource;
  relocatedFrom?: string;
  ignoredLegacy?: string;
};

type ResolveDataDirOptions = {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  home?: string;
  platform?: NodeJS.Platform;
  adoptLegacy?: boolean;
};

function argValue(args: string[], name: string): string | undefined {
  const equals = `${name}=`;
  const inline = args.find((arg) => arg.startsWith(equals));
  if (inline) return inline.slice(equals.length);

  const idx = args.indexOf(name);
  if (idx !== -1) return args[idx + 1];
  return undefined;
}

function expandHome(pathValue: string, home: string): string {
  if (pathValue === "~") return home;
  if (pathValue.startsWith("~/") || pathValue.startsWith("~\\")) {
    return join(home, pathValue.slice(2));
  }
  return pathValue;
}

export function isFullyQualifiedWindowsPath(pathValue: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(pathValue) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(pathValue);
}

function absoluteDataDir(pathValue: string, cwd: string, home: string): string {
  const expanded = expandHome(pathValue, home);
  if (platform() === "win32") return resolve(cwd, expanded);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

function platformDefaultDataDir(
  env: NodeJS.ProcessEnv,
  home: string,
  nodePlatform: NodeJS.Platform,
  useXdg = true,
): string {
  if (nodePlatform === "darwin") {
    return join(home, "Library", "Application Support", "agentmemory");
  }
  if (nodePlatform === "win32") {
    const appData = env["APPDATA"];
    return appData && isFullyQualifiedWindowsPath(appData)
      ? join(appData, "agentmemory")
      : join(home, ".agentmemory");
  }
  const xdgDataHome = env["XDG_DATA_HOME"];
  if (useXdg && xdgDataHome && isAbsolute(xdgDataHome)) {
    return join(xdgDataHome, "agentmemory");
  }
  return join(home, ".local", "share", "agentmemory");
}

function nearestGitParent(pathValue: string): string | undefined {
  let current = pathValue;
  while (true) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function isWithin(parent: string, child: string): boolean {
  const pathFromParent = relative(parent, child);
  return (
    pathFromParent === "" ||
    (pathFromParent !== ".." &&
      !pathFromParent.startsWith(`..${sep}`) &&
      !isAbsolute(pathFromParent))
  );
}

const POPULATED_SCOPE_FILES = ["mem%3Asessions.bin", "mem%3Amemories.bin"];

function hasLegacyStore(dir: string): boolean {
  return (
    existsSync(join(dir, "state_store.db")) ||
    existsSync(join(dir, "iii-config.yaml"))
  );
}

function hasPopulatedStore(dir: string): boolean {
  return POPULATED_SCOPE_FILES.some((name) => {
    try {
      return statSync(join(dir, "state_store.db", name)).size > 0;
    } catch {
      return false;
    }
  });
}

export function resolveDataDir(options: ResolveDataDirOptions = {}): ResolvedDataDir {
  const args = options.args ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const home = options.home ?? homedir();
  const nodePlatform = options.platform ?? platform();
  const parsedInstance = parseInt(argValue(args, "--instance") ?? "0", 10);
  const instance =
    parsedInstance > 0 && parsedInstance <= 50 ? parsedInstance : 0;
  const forInstance = (dataDir: string) =>
    instance ? join(dataDir, `instance-${instance}`) : dataDir;

  const flagValue = argValue(args, "--data-dir");
  if (flagValue) {
    return {
      dataDir: forInstance(absoluteDataDir(flagValue, cwd, home)),
      source: "flag",
    };
  }

  const envValue = env["AGENTMEMORY_DATA_DIR"];
  if (envValue) {
    return {
      dataDir: forInstance(absoluteDataDir(envValue, cwd, home)),
      source: "env",
    };
  }

  const defaultDir = platformDefaultDataDir(env, home, nodePlatform);
  let defaultResolution: ResolvedDataDir = {
    dataDir: forInstance(defaultDir),
    source: "default",
  };
  const gitParent = nearestGitParent(cwd);
  if (gitParent && isWithin(gitParent, defaultDir)) {
    const relocated = platformDefaultDataDir(env, home, nodePlatform, false);
    if (relocated !== defaultDir) {
      defaultResolution = {
        dataDir: forInstance(relocated),
        source: "default",
        relocatedFrom: defaultDir,
      };
    }
  }

  const legacyDir = resolve(cwd, "data");
  if (options.adoptLegacy === false || instance !== 0 || !hasLegacyStore(legacyDir)) {
    return defaultResolution;
  }
  if (hasPopulatedStore(defaultResolution.dataDir)) {
    return { ...defaultResolution, ignoredLegacy: legacyDir };
  }
  return { dataDir: legacyDir, source: "legacy" };
}

export function managedRuntimeDirs(options: ResolveDataDirOptions = {}): string[] {
  const args = options.args ?? process.argv.slice(2);
  const home = options.home ?? homedir();
  const baseArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--instance") {
      i++;
      continue;
    }
    if (args[i]!.startsWith("--instance=")) continue;
    baseArgs.push(args[i]!);
  }
  const dirs = [join(home, ".agentmemory")];
  for (let instance = 1; instance <= 50; instance++) {
    dirs.push(resolveDataDir({ ...options, args: [...baseArgs, "--instance", String(instance)] }).dataDir);
  }
  return dirs;
}
