import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as p from "@clack/prompts";
import type { ConnectAdapter, ConnectOptions, ConnectResult } from "./types.js";
import {
  AGENTMEMORY_MCP_BLOCK,
  backupFile,
  isAgentmemoryMcpEntry,
  isRecord,
  logAlreadyWired,
  logBackup,
  logInstalled,
  readJsonForUpdate,
  readJsonSafe,
  valueAt,
  writeJsonAtomic,
} from "./util.js";

// Muse Code reads MCP servers from the `mcp_servers` block of its settings file. The file must
// carry "schema_version": 1, and Muse Code refuses to start on one that does not.
// Sources: https://dev.meta.ai/docs/muse-code/extending and https://dev.meta.ai/docs/muse-code/configuration
const DOCS = "https://dev.meta.ai/docs/muse-code/extending";
const NEW_SESSION = "Start a new Muse Code session, then run /mcp to see agentmemory and its tools.";

// A server is `required` unless it says otherwise, and a required server that fails to start
// aborts the whole run. Memory must never stop a run, so it is `optional`.
// There is no `env` block: the docs describe ${VAR} without a fallback form, and the bridge
// finds the local server and its secret by itself.
const ENTRY = {
  transport: "stdio",
  command: AGENTMEMORY_MCP_BLOCK.command,
  args: AGENTMEMORY_MCP_BLOCK.args,
  mode: "optional",
};

type Settings = Record<string, unknown>;

function configDir(): string {
  const xdg = process.env["XDG_CONFIG_HOME"]?.trim();
  return join(xdg || join(homedir(), ".config"), "muse");
}

function settingsPath(): string {
  return join(configDir(), "settings.json");
}

export const adapter: ConnectAdapter = {
  name: "muse-code",
  displayName: "Muse Code",
  category: "mcp",
  docs: DOCS,
  protocolNote:
    "Using MCP via ~/.config/muse/settings.json (XDG_CONFIG_HOME moves it), key mcp_servers. The server is optional, so a stopped agentmemory never aborts a run.",

  detect(): boolean {
    return existsSync(configDir());
  },

  async install(opts: ConnectOptions): Promise<ConnectResult> {
    const path = settingsPath();
    const existing = readJsonForUpdate<unknown>(path);
    if (existing !== null && !isRecord(existing)) {
      throw new Error(`The settings in ${path} are not an object, so the file was left unchanged. Fix the file, then run the command again.`);
    }
    // A missing file is fine for Muse Code. A file without the version is one it already rejects,
    // and which version its other settings were written for is the user's to say.
    if (existing && !("schema_version" in existing)) {
      throw new Error(`${path} has no "schema_version", so Muse Code rejects it. Add "schema_version": 1, then run the command again.`);
    }
    const next: Settings = existing ? { ...existing } : { schema_version: 1 };
    const block = next["mcp_servers"];
    if (block !== undefined && !isRecord(block)) {
      throw new Error(`mcp_servers in ${path} is not an object, so the file was left unchanged. Fix the file, then run the command again.`);
    }
    const servers: Settings = { ...block };
    const entry = servers["agentmemory"];

    if (entry !== undefined && !opts.force) {
      if (isAgentmemoryMcpEntry(entry)) {
        logAlreadyWired(this.displayName, path);
        return { kind: "already-wired", mutatedPath: path, next: NEW_SESSION };
      }
      // A server the user set up another way, such as a remote agentmemory over HTTP, is theirs to keep.
      p.log.warn(`${this.displayName} already has its own server named agentmemory in ${path}. It was left unchanged.`);
      return {
        kind: "already-wired",
        mutatedPath: path,
        next: "To replace Muse Code's own agentmemory server with the local bridge, run the command again with --force.",
      };
    }

    if (opts.dryRun) {
      p.log.info(`[dry-run] Would ${entry === undefined ? "add" : "replace"} mcp_servers.agentmemory in ${path}`);
      return { kind: "installed", mutatedPath: path };
    }

    let backupPath: string | undefined;
    if (existsSync(path)) {
      backupPath = backupFile(path, this.name);
      logBackup(backupPath);
    } else {
      mkdirSync(dirname(path), { recursive: true });
    }

    servers["agentmemory"] = { ...ENTRY };
    next["mcp_servers"] = servers;
    writeJsonAtomic(path, next);

    const written = valueAt(readJsonSafe(path), ["mcp_servers", "agentmemory"]);
    if (!isAgentmemoryMcpEntry(written)) {
      p.log.error(`Verification failed: ${path} did not contain mcp_servers.agentmemory after write.`);
      return { kind: "skipped", reason: "verification-failed" };
    }

    logInstalled(this.displayName, path);
    return {
      kind: "installed",
      mutatedPath: path,
      ...(backupPath !== undefined && { backupPath }),
      next: NEW_SESSION,
    };
  },
};
