import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
import * as p from "@clack/prompts";
import { isEnvFileValue } from "../../config.js";
import type { ConnectAdapter, ConnectOptions, ConnectResult, HookState } from "./types.js";
import { hookState } from "./capture-notice.js";
import {
  AGENTMEMORY_MCP_BLOCK,
  backupFile,
  isAgentmemoryMcpEntry,
  logAlreadyWired,
  logBackup,
  logInstalled,
  readJsonForUpdate,
  tryReadJsonForUpdate,
  readJsonSafe,
  writeJsonAtomic,
} from "./util.js";
import {
  agentmemoryScripts,
  buildMergedHooks,
  findPluginRoot,
  installOf,
  type HookManifest,
} from "./codex-hooks.js";

function claudeConfigPaths() {
  const rawConfigDir = process.env["CLAUDE_CONFIG_DIR"];
  const configDir = rawConfigDir?.trim() ? rawConfigDir : undefined;
  const dir = configDir ? normalize(configDir) : join(homedir(), ".claude");
  return {
    rawConfigDir,
    configDir,
    dir,
    mcp: configDir ? join(dir, ".claude.json") : join(homedir(), ".claude.json"),
    settings: join(dir, "settings.json"),
  };
}

type ClaudeMcpEntry = typeof AGENTMEMORY_MCP_BLOCK;
type ClaudeConfig = {
  mcpServers?: Record<string, ClaudeMcpEntry>;
  [key: string]: unknown;
};

const entryMatches = isAgentmemoryMcpEntry;

export const adapter: ConnectAdapter = {
  name: "claude-code",
  displayName: "Claude Code",
  category: "native",
  autoCapture: "plugin-or-with-hooks",
  docs: "https://github.com/rohitg00/agentmemory#claude-code-one-block-paste-it",
  protocolNote:
    "→ Using MCP. Hooks are also available — see https://github.com/rohitg00/agentmemory#claude-code-one-block-paste-it.",

  detect(): boolean {
    const { configDir, dir } = claudeConfigPaths();
    let detected: boolean;
    try {
      detected = statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM") throw err;
      p.log.warn(
        `Cannot inspect Claude Code configuration directory ${JSON.stringify(dir)} (${code}). Check directory permissions and retry.`,
      );
      return false;
    }
    if (!detected && configDir) {
      p.log.warn(
        `Claude Code configuration path ${JSON.stringify(configDir)} is not an existing directory. Create it or correct CLAUDE_CONFIG_DIR; check for unintended leading or trailing whitespace.`,
      );
    }
    return detected;
  },

  async install(opts: ConnectOptions): Promise<ConnectResult> {
    const { rawConfigDir, configDir, dir: CLAUDE_DIR, mcp: CLAUDE_JSON } = claudeConfigPaths();
    const fromEnvFile = isEnvFileValue("CLAUDE_CONFIG_DIR");
    if (configDir && fromEnvFile) {
      p.log.warn(
        `CLAUDE_CONFIG_DIR was loaded only from agentmemory's env file. Launch Claude Code with the same CLAUDE_CONFIG_DIR value ${JSON.stringify(configDir)} so it reads the same MCP and hook configuration.`,
      );
    } else if (rawConfigDir && !configDir && !fromEnvFile) {
      p.log.warn(
        "CLAUDE_CONFIG_DIR contains only whitespace. AgentMemory will use the default Claude Code profile. Unset CLAUDE_CONFIG_DIR before launching Claude Code so it uses the same profile.",
      );
    }
    if (configDir && configDir !== configDir.trim()) {
      p.log.warn(
        `CLAUDE_CONFIG_DIR contains leading or trailing whitespace. Using the path exactly as provided: ${JSON.stringify(configDir)}. If this is unintended, correct CLAUDE_CONFIG_DIR and rerun this command.`,
      );
    }
    if (configDir && !isAbsolute(configDir)) {
      p.log.warn(
        `CLAUDE_CONFIG_DIR is relative and resolves to ${JSON.stringify(resolve(configDir))} from this working directory. Set the same absolute path for agentmemory and Claude Code so they use the same profile.`,
      );
    }
    const existing = readJsonForUpdate<ClaudeConfig>(CLAUDE_JSON);
    const next: ClaudeConfig = existing ? { ...existing } : {};
    const servers: Record<string, ClaudeMcpEntry> = {
      ...((next.mcpServers as Record<string, ClaudeMcpEntry>) ?? {}),
    };

    const alreadyHas = entryMatches(servers["agentmemory"]);
    if (alreadyHas && !opts.force) {
      logAlreadyWired("Claude Code", CLAUDE_JSON);
      const hooks = runClaudeHooks(opts, "");
      return { kind: "already-wired", mutatedPath: CLAUDE_JSON, ...(hooks && { hooks }) };
    }

    if (opts.dryRun) {
      p.log.info(
        `[dry-run] Would ${alreadyHas ? "overwrite" : "add"} mcpServers.agentmemory in ${CLAUDE_JSON}`,
      );
      const hooks = runClaudeHooks(opts, "");
      return { kind: "installed", mutatedPath: CLAUDE_JSON, ...(hooks && { hooks }) };
    }

    let backupPath: string | undefined;
    if (existsSync(CLAUDE_JSON)) {
      backupPath = backupFile(CLAUDE_JSON, "claude-code");
      logBackup(backupPath);
    } else {
      mkdirSync(CLAUDE_DIR, { recursive: true });
      writeFileSync(CLAUDE_JSON, "{}\n", "utf-8");
    }

    servers["agentmemory"] = AGENTMEMORY_MCP_BLOCK;
    next.mcpServers = servers;
    writeJsonAtomic(CLAUDE_JSON, next);

    const verify = readJsonSafe<ClaudeConfig>(CLAUDE_JSON);
    if (!entryMatches(verify?.mcpServers?.["agentmemory"])) {
      p.log.error(
        `Verification failed: ${CLAUDE_JSON} did not contain mcpServers.agentmemory after write.`,
      );
      return { kind: "skipped", reason: "verification-failed" };
    }

    logInstalled("Claude Code", CLAUDE_JSON);
    p.log.info(
      "Restart Claude Code (or run `/mcp` inside a session) to pick up the new server.",
    );

    const hooks = runClaudeHooks(opts, " MCP wiring still applied.");

    return { kind: "installed", mutatedPath: CLAUDE_JSON, backupPath, ...(hooks && { hooks }) };
  },
};

function runClaudeHooks(opts: ConnectOptions, suffix: string): HookState | undefined {
  if (!opts.withHooks) return undefined;
  const hookResult = installClaudeHooks(opts);
  if (hookResult.kind === "skipped") {
    p.log.warn(`Claude Code hooks fallback skipped: ${hookResult.reason}.${suffix}`);
  }
  return hookState(hookResult);
}

type ClaudeSettings = {
  hooks?: HookManifest["hooks"];
  enabledPlugins?: Record<string, unknown>;
  disableAllHooks?: boolean;
  [key: string]: unknown;
};

export type ClaudeHooks =
  | { state: "no-claude" | "off" | "disabled" }
  | { state: "unreadable"; reason: string }
  | { state: "plugin-missing"; plugin: string }
  | { state: "ok"; from: string }
  | { state: "missing" | "doubled"; from: string[] };

// Claude Code reads its settings as plain JSON. A comment or a trailing comma makes it ignore the whole file.
function isPlainJson(path: string): boolean {
  try {
    JSON.parse(readFileSync(path, "utf-8").replace(/^\uFEFF/, ""));
    return true;
  } catch {
    return false;
  }
}

// Settings only say that a plugin is wanted. This record says that it is there. Without a record, nothing says it is not.
function pluginInstalled(dir: string, plugin: string): boolean {
  const record = readJsonSafe<{ plugins?: Record<string, unknown> }>(join(dir, "plugins", "installed_plugins.json"));
  if (!record) return true;
  return [record.plugins?.[plugin]].flat().some((install) => {
    const path = (install as { installPath?: unknown } | undefined)?.installPath;
    return typeof path === "string" && existsSync(path);
  });
}

// A plugin is on with true, or with the versions that somebody allows.
function enabledPlugins({ enabledPlugins }: ClaudeSettings): string[] {
  return Object.entries(enabledPlugins ?? {}).flatMap(([name, on]) => (name.startsWith("agentmemory@") && on ? name : []));
}

/** Where Claude Code runs agentmemory's hooks from: the plugin, or the installs that its settings name. */
export function claudeHooks(): ClaudeHooks {
  const { dir, settings } = claudeConfigPaths();
  if (!existsSync(dir)) return { state: "no-claude" };
  const read = tryReadJsonForUpdate<ClaudeSettings>(settings);
  if (!read.ok) return { state: "unreadable", reason: read.reason };
  if (read.value && !isPlainJson(settings)) {
    return { state: "unreadable", reason: `${settings} has a comment or a trailing comma, so Claude Code ignores the whole file. Remove it, then restart Claude Code.` };
  }
  const claude = read.value ?? {};
  if (claude.disableAllHooks === true) return { state: "disabled" };

  const wanted = enabledPlugins(claude);
  const plugin = wanted.find((name) => pluginInstalled(dir, name));
  const scripts = agentmemoryScripts({ hooks: claude.hooks ?? {} });
  const gone = scripts.filter((script) => !existsSync(script));
  if (gone.length > 0) return { state: "missing", from: [...new Set(gone.map(installOf))] };

  const from = [...new Set(scripts.map(installOf))];
  if (plugin) from.unshift(`the plugin ${plugin}`);
  // Two releases in the same folder can have written the same script in two ways.
  if (from.length > 1 || new Set(scripts).size < scripts.length) return { state: "doubled", from };
  if (from.length === 1) return { state: "ok", from: from[0] };
  return wanted.length > 0 ? { state: "plugin-missing", plugin: wanted[0] } : { state: "off" };
}

export function installClaudeHooks(opts: ConnectOptions): ConnectResult {
  const { dir: CLAUDE_DIR, settings: CLAUDE_SETTINGS } = claudeConfigPaths();
  let pluginRoot: string;
  try {
    pluginRoot = findPluginRoot();
  } catch (err) {
    return {
      kind: "skipped",
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  const settingsRead = tryReadJsonForUpdate<ClaudeSettings>(CLAUDE_SETTINGS);
  if (!settingsRead.ok) return { kind: "skipped", reason: settingsRead.reason };
  const existing = settingsRead.value ?? {};
  const existingHooks: HookManifest | null = existing.hooks
    ? { hooks: existing.hooks }
    : null;
  // The plugin brings the same hooks. With a set in the settings too, every hook would run twice.
  const plugin = enabledPlugins(existing).find((name) => pluginInstalled(CLAUDE_DIR, name));
  const merged = buildMergedHooks(existingHooks, pluginRoot, "hooks.json", () => !plugin);
  if (plugin && agentmemoryScripts({ hooks: existing.hooks ?? {} }).length === 0) {
    return { kind: "skipped", reason: `the plugin ${plugin} already has them` };
  }

  if (opts.dryRun) {
    p.log.info(
      plugin
        ? `[dry-run] Would remove agentmemory's hooks from ${CLAUDE_SETTINGS}, because the plugin ${plugin} has them`
        : `[dry-run] Would merge agentmemory hook entries into ${CLAUDE_SETTINGS} (${Object.keys(merged.hooks).length} event(s))`,
    );
    return { kind: "installed", mutatedPath: CLAUDE_SETTINGS };
  }

  let backupPath: string | undefined;
  if (existsSync(CLAUDE_SETTINGS)) {
    backupPath = backupFile(CLAUDE_SETTINGS, "claude-settings", "json");
    logBackup(backupPath);
  } else {
    mkdirSync(CLAUDE_DIR, { recursive: true });
  }

  const next: ClaudeSettings = { ...existing, hooks: merged.hooks };
  writeJsonAtomic(CLAUDE_SETTINGS, next);

  if (plugin) {
    p.log.success(`Removed agentmemory's hooks from ${CLAUDE_SETTINGS}. The plugin ${plugin} has them.`);
  } else {
    logInstalled("Claude Code hooks", CLAUDE_SETTINGS);
    p.log.info(
      "User-scope hook entries reference absolute paths under the bundled plugin/ dir. Re-run `agentmemory connect claude-code --with-hooks` after upgrading agentmemory to refresh them.",
    );
  }
  if (existing.disableAllHooks === true) {
    p.log.warn(`Claude Code runs no hooks while disableAllHooks is true in ${CLAUDE_SETTINGS}.`);
  }

  return {
    kind: "installed",
    mutatedPath: CLAUDE_SETTINGS,
    ...(backupPath !== undefined && { backupPath }),
  };
}
