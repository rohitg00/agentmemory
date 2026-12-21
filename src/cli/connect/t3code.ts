import { existsSync } from "node:fs";
import { join } from "node:path";
import * as p from "@clack/prompts";
import type { ConnectAdapter, ConnectOptions, ConnectResult } from "./types.js";
import {
  AGENTMEMORY_MCP_BLOCK,
  backupFile,
  isAgentmemoryMcpEntry,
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

type Settings = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function settingsPath(): string {
  return join(resolveT3Home(), "userdata", "settings.json");
}

// T3 Code reads the entry the way a server's docs write it, and saves it back as
// { enabled, transport: { type: "stdio", command, args, env } } on its next settings save.
function isWired(entry: unknown): boolean {
  return isRecord(entry) && isAgentmemoryMcpEntry(isRecord(entry.transport) ? entry.transport : entry);
}

// Settings → Tools switches a server off without removing it. An entry pasted from
// another agent's config can say `disabled` instead, and an explicit `enabled` wins.
function isSwitchedOff(entry: Record<string, unknown>): boolean {
  return "enabled" in entry ? entry.enabled === false : entry.disabled === true;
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
    const existing = readJsonForUpdate<Settings>(path);
    const next: Settings = isRecord(existing) ? { ...existing } : {};
    const servers: Record<string, unknown> = isRecord(next["mcpServers"]) ? { ...next["mcpServers"] } : {};
    const entry = servers["agentmemory"];

    if (isRecord(entry) && !opts.force) {
      // A server the user set up another way, such as a remote agentmemory over HTTP, is theirs to keep.
      if (!isWired(entry)) {
        p.log.warn(
          `${this.displayName} already has its own server named agentmemory in ${path}. It was left unchanged. Pass --force to replace it.`,
        );
        return { kind: "already-wired", mutatedPath: path };
      }
      if (isSwitchedOff(entry)) {
        p.log.warn(
          `agentmemory is switched off in ${this.displayName}. Switch it on in Settings → Tools, or pass --force to re-install it.`,
        );
        return { kind: "already-wired", mutatedPath: path };
      }
      logAlreadyWired(this.displayName, path);
      return { kind: "already-wired", mutatedPath: path, next: NEW_THREAD };
    }

    if (opts.dryRun) {
      p.log.info(
        `[dry-run] Would ${entry === undefined ? "add" : "replace"} mcpServers.agentmemory in ${path}`,
      );
      return { kind: "installed", mutatedPath: path };
    }

    let backupPath: string | undefined;
    if (existsSync(path)) {
      backupPath = backupFile(path, this.name);
      logBackup(backupPath);
    }

    servers["agentmemory"] = { ...AGENTMEMORY_MCP_BLOCK };
    next["mcpServers"] = servers;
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
