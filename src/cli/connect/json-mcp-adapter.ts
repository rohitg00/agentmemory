import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import * as p from "@clack/prompts";
import type { AutoCapture, ConnectAdapter, ConnectOptions, ConnectResult, HookState } from "./types.js";
import { hookState } from "./capture-notice.js";
import {
  AGENTMEMORY_MCP_BLOCK,
  backupFile,
  isAgentmemoryMcpEntry,
  isLegacyMcpCommand,
  isServerEntry,
  logAlreadyWired,
  logBackup,
  logInstalled,
  readJsonForUpdate,
  readJsonSafe,
  readText,
  writeJsonAtomic,
} from "./util.js";

export type JsonMcpAdapterConfig = {
  name: string;
  displayName: string;
  detectDir: string;
  configPath: string;
  docs?: string;
  protocolNote?: string;
  // Integration style for onboarding grouping. Defaults to "mcp" since a
  // JSON MCP config writer is MCP-only by construction; hosts that also
  // ship hooks (e.g. OpenClaw) pass "native".
  category?: "native" | "mcp";
  autoCapture?: AutoCapture;
  // Wrapper key under which servers live. Default "mcpServers".
  // Zed uses "context_servers"; otherwise same shape.
  wrapperKey?: string;
  // Extra fields merged into the agentmemory entry. Droid requires
  // type: "stdio"; other hosts ignore unknown fields.
  extraEntryFields?: Record<string, unknown>;
  // Keeps a server named agentmemory that is not the local bridge, such as a remote one the
  // user added, unless --force is passed. Without this option such an entry is replaced.
  // The promise also covers a server that appears while the command runs, so with this option
  // the file is written only when it still is what the command read.
  keepOwnServer?: boolean;
  // Leaves the `env` block out of the entry, for a host that is not known to accept the empty
  // fallback in ${NAME:-}. The bridge finds the local server and its secret without the block.
  omitEnv?: boolean;
  installHooks?: (opts: ConnectOptions) => ConnectResult;
};

type McpEntry = typeof AGENTMEMORY_MCP_BLOCK;
type McpConfig = Record<string, unknown>;

const entryMatches = isAgentmemoryMcpEntry;

export function createJsonMcpAdapter(
  config: JsonMcpAdapterConfig,
): ConnectAdapter {
  const wrapperKey = config.wrapperKey ?? "mcpServers";
  const runHooks = (opts: ConnectOptions, suffix: string): HookState | undefined => {
    if (!opts.withHooks || !config.installHooks) return undefined;
    const hookResult = config.installHooks(opts);
    if (hookResult.kind === "skipped") {
      p.log.warn(`${config.displayName} hooks skipped: ${hookResult.reason}.${suffix}`);
    }
    return hookState(hookResult);
  };
  const autoCapture: AutoCapture | undefined =
    config.autoCapture ?? (config.installHooks ? "with-hooks" : undefined);
  return {
    name: config.name,
    displayName: config.displayName,
    category: config.category ?? "mcp",
    ...(autoCapture !== undefined && { autoCapture }),
    ...(config.docs !== undefined && { docs: config.docs }),
    ...(config.protocolNote !== undefined && {
      protocolNote: config.protocolNote,
    }),

    detect(): boolean {
      return existsSync(config.detectDir);
    },

    async install(opts: ConnectOptions): Promise<ConnectResult> {
      const snapshot = config.keepOwnServer ? readText(config.configPath) : undefined;
      const existing = readJsonForUpdate<McpConfig>(config.configPath);
      const next: McpConfig = existing ? { ...existing } : {};
      const servers: Record<string, McpEntry> = {
        ...((next[wrapperKey] as Record<string, McpEntry>) ?? {}),
      };

      const alreadyHas = entryMatches(servers["agentmemory"]);
      if (alreadyHas && !opts.force) {
        logAlreadyWired(config.displayName, config.configPath);
        const hooks = runHooks(opts, "");
        return { kind: "already-wired", mutatedPath: config.configPath, ...(hooks && { hooks }) };
      }
      const current: unknown = servers["agentmemory"];
      // The bare `npx` an older agentmemory wrote on Windows is the bridge too, and is replaced.
      const ownServer = isServerEntry(current) && !isLegacyMcpCommand(current["command"], current["args"]);
      if (config.keepOwnServer && ownServer && !opts.force) {
        p.log.warn(`${config.displayName} already has its own server named agentmemory in ${config.configPath}. It was left unchanged.`);
        const hooks = runHooks(opts, "");
        return {
          kind: "already-wired",
          mutatedPath: config.configPath,
          ...(hooks && { hooks }),
          next: `To replace ${config.displayName}'s own agentmemory server with the local bridge, run the command again with --force.`,
        };
      }

      if (opts.dryRun) {
        p.log.info(
          `[dry-run] Would ${current === undefined ? "add" : "overwrite"} ${wrapperKey}.agentmemory in ${config.configPath}`,
        );
        const hooks = runHooks(opts, "");
        return { kind: "installed", mutatedPath: config.configPath, ...(hooks && { hooks }) };
      }

      let backupPath: string | undefined;
      if (existsSync(config.configPath)) {
        backupPath = backupFile(config.configPath, config.name);
        logBackup(backupPath);
      } else {
        mkdirSync(dirname(config.configPath), { recursive: true });
      }

      const { env, ...launch } = AGENTMEMORY_MCP_BLOCK;
      servers["agentmemory"] = {
        ...launch,
        ...(!config.omitEnv && { env }),
        ...(config.extraEntryFields ?? {}),
      } as McpEntry;
      next[wrapperKey] = servers;
      // The host saves this file too. A server the user added since the read above would be
      // lost under the rename, and that is the entry this connector promises to keep. A save
      // between this check and the rename is still lost: no lock is shared with the host.
      if (config.keepOwnServer && readText(config.configPath) !== snapshot) {
        // The backup holds a file that is no longer the latest, so it does not stay behind.
        if (backupPath !== undefined) rmSync(backupPath, { force: true });
        throw new Error(`${config.configPath} changed while this command ran, so it was left unchanged. Run the command again.`);
      }
      writeJsonAtomic(config.configPath, next);

      const verify = readJsonSafe<McpConfig>(config.configPath);
      const verifyServers = verify?.[wrapperKey] as
        | Record<string, McpEntry>
        | undefined;
      if (!entryMatches(verifyServers?.["agentmemory"])) {
        p.log.error(
          `Verification failed: ${config.configPath} did not contain ${wrapperKey}.agentmemory after write.`,
        );
        return { kind: "skipped", reason: "verification-failed" };
      }

      logInstalled(config.displayName, config.configPath);

      const hooks = runHooks(opts, " MCP wiring still applied.");

      return {
        kind: "installed",
        mutatedPath: config.configPath,
        ...(backupPath !== undefined && { backupPath }),
        ...(hooks && { hooks }),
      };
    },
  };
}
