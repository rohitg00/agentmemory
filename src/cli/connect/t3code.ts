import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as p from "@clack/prompts";
import type { ConnectAdapter, ConnectOptions, ConnectResult } from "./types.js";
import {
  AGENTMEMORY_MCP_BLOCK,
  backupFile,
  isAgentmemoryMcpEntry,
  isLegacyMcpCommand,
  logAlreadyWired,
  logBackup,
  logInstalled,
  readJsonForUpdate,
  readJsonSafe,
  resolveT3Home,
  writeJsonAtomic,
} from "./util.js";

// T3 Code keeps one MCP server list per environment in <t3-home>/userdata/settings.json
// and gives it to the agents it runs, on top of each agent's own config. It reads the
// file as soon as it is saved, and fills in ${NAME:-default} values when a session starts.
// Source: https://t3.codes/docs/tools
const NEW_THREAD =
  "Start a new thread in T3 Code to load agentmemory. Running threads keep the servers they started with.";
const RUN = { command: AGENTMEMORY_MCP_BLOCK.command, args: AGENTMEMORY_MCP_BLOCK.args };

type Settings = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function settingsPath(): string {
  return join(resolveT3Home(), "userdata", "settings.json");
}

// The part of an entry that says what to run. T3 Code reads an entry the way a server's docs write
// it, and saves it back as { enabled, transport: { type: "stdio", command, args, env } }. Once an
// entry has a `transport`, T3 Code reads only that, so one it cannot read is not this command's.
function launchOf(entry: unknown): Record<string, unknown> | undefined {
  if (!isRecord(entry)) return undefined;
  const launch = "transport" in entry ? entry.transport : entry;
  return isRecord(launch) ? launch : undefined;
}

function isWired(entry: unknown): boolean {
  return isAgentmemoryMcpEntry(launchOf(entry));
}

// The bare `npx` an older agentmemory wrote on Windows, where the bridge now starts through `cmd`.
function isOutdated(entry: unknown): boolean {
  const launch = launchOf(entry);
  return !!launch && isLegacyMcpCommand(launch.command, launch.args);
}

// Settings → Tools switches a server off without removing it. Only an entry still written the way
// another agent's config writes one can say `disabled` instead, and an explicit `enabled` wins.
function isSwitchedOff(entry: Record<string, unknown>): boolean {
  return "transport" in entry || "enabled" in entry ? entry.enabled === false : entry.disabled === true;
}

// `${AGENTMEMORY_URL}` or `${env:AGENTMEMORY_URL}`, as an entry copied from another agent's config
// writes it. T3 Code leaves a server out of every session while such a variable is not set.
const BARE_REFERENCE = /\$\{(?:env:)?(AGENTMEMORY_[A-Z_]+)\}/g;
const FALLBACKS: Record<string, string> = AGENTMEMORY_MCP_BLOCK.env;

function withFallback(value: unknown): unknown {
  if (typeof value !== "string") return value;
  return value.replace(BARE_REFERENCE, (bare, name: string) => FALLBACKS[name] ?? bare);
}

// The variables this command knows get the fallback it writes itself, in both shapes of `env`.
// A literal value, a reference to another variable and a key in T3 Code's secret store stay.
function withFallbacks(env: unknown): unknown {
  if (Array.isArray(env)) {
    return env.map((variable) => (isRecord(variable) ? { ...variable, value: withFallback(variable.value) } : variable));
  }
  if (isRecord(env)) return Object.fromEntries(Object.entries(env).map(([name, value]) => [name, withFallback(value)]));
  return env;
}

function lacksFallbacks(entry: unknown): boolean {
  const env = launchOf(entry)?.env;
  return JSON.stringify(withFallbacks(env)) !== JSON.stringify(env);
}

// What starts the bridge. A plain run keeps it, with the options the user gave npx, such as
// another registry; only the older bare `npx` on Windows is started through `cmd`, and keeps its
// options too. An entry counts as ours by its command and package name, which does not prove
// that it starts, so --force writes the standard launch.
function relaunched(launch: Record<string, unknown>, force: boolean): Record<string, unknown> {
  if (force) return RUN;
  if (!isLegacyMcpCommand(launch.command, launch.args)) return {};
  const throughCmd = RUN.args.slice(0, RUN.args.indexOf("npx") + 1);
  return { command: RUN.command, args: [...throughCmd, ...(launch.args as string[])] };
}

// Our own entry, made to start: switched on, with the fallbacks it lacks. The address, the tools
// filter and a key that T3 Code holds in its secret store are the user's, and stay.
function refreshed(entry: Record<string, unknown>, force: boolean): Record<string, unknown> {
  const run = (launch: Record<string, unknown>) => ({
    ...launch,
    ...relaunched(launch, force),
    ...("env" in launch && { env: withFallbacks(launch.env) }),
  });
  if (isRecord(entry.transport)) return { ...entry, enabled: true, transport: run(entry.transport) };
  const { disabled: _disabled, ...kept } = entry;
  return { ...run(kept), ...("enabled" in kept && { enabled: true }) };
}

// T3 Code runs on default settings while it cannot read the file, so a file that is not what it
// expects is left for the user to fix. Writing into it would hide what was there. Only a value
// that is not there at all counts as empty: `null` is a value.
function readObject(value: unknown, missing: boolean, what: string, path: string): Record<string, unknown> {
  if (missing) return {};
  if (isRecord(value)) return { ...value };
  throw new Error(`${what} in ${path} is not an object, so the file was left unchanged. Fix the file, then run the command again.`);
}

function readText(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf-8") : null;
}

export const adapter: ConnectAdapter = {
  name: "t3code",
  displayName: "T3 Code",
  category: "mcp",
  autoCapture: "by-agent",
  docs: "https://t3.codes/docs/tools",
  protocolNote:
    "Using MCP via ~/.t3/userdata/settings.json (T3CODE_HOME moves it). T3 Code gives the server to the agents it runs. Agents keep their own connection for capture.",

  detect(): boolean {
    return existsSync(resolveT3Home());
  },

  async install(opts: ConnectOptions): Promise<ConnectResult> {
    const path = settingsPath();
    const snapshot = readText(path);
    const next = readObject(readJsonForUpdate<unknown>(path), !snapshot?.trim(), "The settings", path);
    const servers = readObject(next["mcpServers"], !("mcpServers" in next), "mcpServers", path);
    const entry = servers["agentmemory"];
    const ours = isWired(entry) || isOutdated(entry);
    // Ours, but T3 Code would not start it as it stands.
    const stale = isOutdated(entry) || (ours && lacksFallbacks(entry));

    if (isRecord(entry) && !opts.force) {
      // A server the user set up another way, such as a remote agentmemory over HTTP, is theirs to keep.
      if (!ours) {
        p.log.warn(`${this.displayName} already has its own server named agentmemory in ${path}. It was left unchanged.`);
        return {
          kind: "already-wired",
          mutatedPath: path,
          next: "To replace T3 Code's own agentmemory server with the local bridge, run the command again with --force.",
        };
      }
      if (isSwitchedOff(entry)) {
        p.log.warn(`agentmemory is switched off in ${this.displayName}. It was left off.`);
        return {
          kind: "already-wired",
          mutatedPath: path,
          next: "Switch agentmemory on in T3 Code under Settings → Tools, then start a new thread.",
        };
      }
      if (!stale) {
        logAlreadyWired(this.displayName, path);
        return { kind: "already-wired", mutatedPath: path, next: NEW_THREAD };
      }
    }

    if (opts.dryRun) {
      let change = "replace";
      if (entry === undefined) change = "add";
      else if (ours) change = "refresh";
      p.log.info(`[dry-run] Would ${change} mcpServers.agentmemory in ${path}`);
      return { kind: "installed", mutatedPath: path };
    }

    let backupPath: string | undefined;
    if (existsSync(path)) {
      backupPath = backupFile(path, this.name);
      logBackup(backupPath);
    }

    servers["agentmemory"] = ours && isRecord(entry) ? refreshed(entry, opts.force) : { ...AGENTMEMORY_MCP_BLOCK };
    next["mcpServers"] = servers;
    // A running T3 Code saves this file too. What it saved since the read above would be lost
    // under the rename, so the file is written only when it still is what was read.
    if (readText(path) !== snapshot) {
      // The backup holds settings that are no longer the latest, so it does not stay behind.
      if (backupPath !== undefined) rmSync(backupPath, { force: true });
      throw new Error(`${path} changed while this command ran, so it was left unchanged. Run the command again.`);
    }
    writeJsonAtomic(path, next);

    const verify = readJsonSafe<Settings>(path);
    const written = isRecord(verify?.["mcpServers"]) ? verify["mcpServers"]["agentmemory"] : undefined;
    if (!isWired(written)) {
      p.log.error(`Verification failed: ${path} did not contain mcpServers.agentmemory after write.`);
      return { kind: "skipped", reason: "verification-failed" };
    }

    logInstalled(this.displayName, path);
    p.log.info(
      "For automatic capture, also connect each agent you run in T3 Code with `agentmemory connect <agent>`.",
    );
    return {
      kind: "installed",
      mutatedPath: path,
      ...(backupPath !== undefined && { backupPath }),
      next: NEW_THREAD,
    };
  },
};
