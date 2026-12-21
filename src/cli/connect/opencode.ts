import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as p from "@clack/prompts";
import type { ConnectAdapter, ConnectOptions, ConnectResult } from "./types.js";
import {
  AGENTMEMORY_MCP_BLOCK,
  backupFile,
  isLegacyMcpCommand,
  logAlreadyWired,
  logBackup,
  logInstalled,
  readJsonForUpdate,
  readJsonSafe,
  writeJsonAtomic,
} from "./util.js";

const CONFIG_PATH = join(homedir(), ".config", "opencode", "opencode.json");
const DETECT_DIR = join(homedir(), ".config", "opencode");

// No `environment` block: OpenCode does not expand shell-style
// `${VAR:-default}` values, and writing them literally would override the
// user's real shell AGENTMEMORY_URL with an unexpanded string. The stdio
// child inherits the shell environment (an exported AGENTMEMORY_URL /
// AGENTMEMORY_SECRET still reaches the server), and the @agentmemory/mcp
// shim discovers the local daemon if the URL is unset.
const OPENCODE_ENTRY = {
  type: "local",
  command: [AGENTMEMORY_MCP_BLOCK.command, ...AGENTMEMORY_MCP_BLOCK.args],
};

type OpencodeConfig = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// OpenCode 2 gives native entries precedence over legacy entries. Keep
// existing legacy configurations usable by both versions, including a
// legacy server literally named "servers".
function serverMap(mcp: Record<string, unknown>) {
  const nested = mcp.servers;
  if (isRecord(nested) && typeof nested.type !== "string" &&
      ("agentmemory" in nested || !("agentmemory" in mcp))) {
    return { servers: nested, native: true };
  }
  return { servers: mcp, native: false };
}

function entryMatches(entry: unknown): boolean {
  return isRecord(entry) && entry.type === "local" && Array.isArray(entry.command) && entry.command.includes("@agentmemory/mcp");
}

export const adapter: ConnectAdapter = {
  name: "opencode",
  displayName: "OpenCode",
  category: "mcp",
  autoCapture: "plugin",
  docs: "https://github.com/rohitg00/agentmemory#other-agents",
  protocolNote:
    "Using MCP via ~/.config/opencode/opencode.json (top-level `mcp` key). For full auto-capture, also install the bundled plugin in plugin/opencode/.",

  detect(): boolean {
    return existsSync(DETECT_DIR);
  },

  async install(opts: ConnectOptions): Promise<ConnectResult> {
    const existing = readJsonForUpdate<OpencodeConfig>(CONFIG_PATH);
    const next: OpencodeConfig = existing ? { ...existing } : {};
    const existingMcp = next["mcp"];
    const mcp = isRecord(existingMcp) ? existingMcp : {};
    const { servers, native } = serverMap(mcp);
    const key = native ? "mcp.servers.agentmemory" : "mcp.agentmemory";
    const entry = servers.agentmemory;
    const alreadyHas = entryMatches(entry);
    const command = isRecord(entry) ? entry.command : undefined;
    const legacy = Array.isArray(command) && isLegacyMcpCommand(command[0], command.slice(1));
    if (alreadyHas && !legacy && !opts.force) {
      logAlreadyWired(this.displayName, CONFIG_PATH);
      return { kind: "already-wired", mutatedPath: CONFIG_PATH };
    }

    if (opts.dryRun) {
      p.log.info(
        `[dry-run] Would ${alreadyHas ? "overwrite" : "add"} ${key} in ${CONFIG_PATH}`,
      );
      return { kind: "installed", mutatedPath: CONFIG_PATH };
    }

    let backupPath: string | undefined;
    if (existsSync(CONFIG_PATH)) {
      backupPath = backupFile(CONFIG_PATH, this.name);
      logBackup(backupPath);
    } else {
      mkdirSync(dirname(CONFIG_PATH), { recursive: true });
    }

    // A launcher repair must keep the user's daemon and credentials.
    const repair = isRecord(entry) && (legacy || entry.type === "local" ||
      (native && entry.type === undefined && Array.isArray(command)));
    servers.agentmemory = !opts.force && repair
      ? { ...entry, ...OPENCODE_ENTRY }
      : { ...OPENCODE_ENTRY, ...(native ? {} : { enabled: true }) };
    next["mcp"] = mcp;
    writeJsonAtomic(CONFIG_PATH, next);

    const verify = readJsonSafe<OpencodeConfig>(CONFIG_PATH);
    const verifyMcp = verify?.["mcp"];
    if (!isRecord(verifyMcp) || !entryMatches(serverMap(verifyMcp).servers.agentmemory)) {
      p.log.error(
        `Verification failed: ${CONFIG_PATH} did not contain ${key} after write.`,
      );
      return { kind: "skipped", reason: "verification-failed" };
    }

    logInstalled(this.displayName, CONFIG_PATH);
    return {
      kind: "installed",
      mutatedPath: CONFIG_PATH,
      ...(backupPath !== undefined && { backupPath }),
    };
  },
};
