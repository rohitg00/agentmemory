import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as p from "@clack/prompts";
import { whichBinary } from "../global-install.js";
import type { ConnectAdapter, ConnectOptions, ConnectResult } from "./types.js";
import {
  AGENTMEMORY_MCP_BLOCK,
  backupFile,
  isAgentmemoryMcpEntry,
  isLegacyMcpCommand,
  isRecord,
  isServerEntry,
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
const SCHEMA_VERSION = 1;
const NEW_SESSION = "Start a new Muse Code session, then run /mcp to see agentmemory and its tools.";

function switchOn(path: string): string {
  return `Set "enabled": true for agentmemory under mcp_servers in ${path}, then start a new Muse Code session.`;
}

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

// The XDG specification has a relative XDG_CONFIG_HOME ignored.
function configDir(): string {
  const xdg = process.env["XDG_CONFIG_HOME"]?.trim();
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "muse");
}

function settingsPath(): string {
  return join(configDir(), "settings.json");
}

function readText(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf-8") : null;
}

// The local bridge, also as an older agentmemory or a copied config wrote it: the bare `npx`
// that Windows cannot start.
function isBridge(entry: unknown): entry is Settings {
  return isRecord(entry) && (isAgentmemoryMcpEntry(entry) || isLegacyMcpCommand(entry["command"], entry["args"]));
}

// `cmd /c` reads its arguments as one command line, where these characters are syntax. An
// npx option that holds one, such as a cache path with `&` in it, would not reach npx whole.
const CMD_SYNTAX = /[&|<>^"]/;

function isLegacy(entry: Settings): boolean {
  return isLegacyMcpCommand(entry["command"], entry["args"]);
}

function survivesCmd(entry: Settings): boolean {
  const args = entry["args"] as unknown[];
  if (!args.every((arg): arg is string => typeof arg === "string" && !CMD_SYNTAX.test(arg))) return false;
  // cmd fills in %NAME% anywhere on the line, which takes two percent signs. One alone, as in
  // the %20 of a URL, stays as written.
  return args.join(" ").split("%").length <= 2;
}

// What starts the bridge keeps the options the user gave npx, such as another registry. Only
// the bare `npx` that Windows cannot start is put behind `cmd`.
function relaunched(entry: Settings): Settings {
  if (!isLegacy(entry)) return {};
  const { command, args } = AGENTMEMORY_MCP_BLOCK;
  return { command, args: [...args.slice(0, args.indexOf("npx") + 1), ...(entry["args"] as string[])] };
}

// A bridge entry that came from another agent's config, for example through Muse Code's
// /migrate, is `required` there and can abort a run. One pasted from a server's docs has no
// `transport`, which every Muse Code server takes.
function isCurrent(entry: Settings): boolean {
  return isAgentmemoryMcpEntry(entry) && entry["mode"] === "optional" && entry["transport"] === "stdio";
}

export const adapter: ConnectAdapter = {
  name: "muse-code",
  displayName: "Muse Code",
  category: "mcp",
  docs: DOCS,
  protocolNote:
    "Using MCP via ~/.config/muse/settings.json (XDG_CONFIG_HOME moves it), key mcp_servers. The server is optional, so a stopped agentmemory never aborts a run.",

  // Muse Code runs on its defaults without a settings file, so a new install or a new
  // XDG_CONFIG_HOME can have no config directory yet. The `muse` program then shows it is there.
  detect(): boolean {
    return existsSync(configDir()) || whichBinary("muse") !== null;
  },

  async install(opts: ConnectOptions): Promise<ConnectResult> {
    const path = settingsPath();
    const snapshot = readText(path);
    const parsed = readJsonForUpdate<unknown>(path);
    const existing = isRecord(parsed) ? parsed : null;
    // A blank file holds nothing to keep. `null` is a value, like any other that is not an object.
    if (existing === null && snapshot?.trim()) {
      throw new Error(`The settings in ${path} are not an object, so the file was left unchanged. Fix the file, then run the command again.`);
    }
    // A missing file is fine for Muse Code. A file without the version is one it already rejects,
    // and which version its other settings were written for is the user's to say.
    if (existing && !("schema_version" in existing)) {
      throw new Error(`${path} has no "schema_version", so Muse Code rejects it. Add "schema_version": ${SCHEMA_VERSION}, then run the command again.`);
    }
    // The entry below is written for one settings schema. Under another one it could turn a
    // working file into one that Muse Code refuses.
    if (existing && existing["schema_version"] !== SCHEMA_VERSION) {
      throw new Error(`${path} has "schema_version": ${JSON.stringify(existing["schema_version"])}, and this command knows version ${SCHEMA_VERSION} only, so the file was left unchanged.`);
    }
    const next: Settings = existing ? { ...existing } : { schema_version: SCHEMA_VERSION };
    const block = next["mcp_servers"];
    if (block !== undefined && !isRecord(block)) {
      throw new Error(`mcp_servers in ${path} is not an object, so the file was left unchanged. Fix the file, then run the command again.`);
    }
    const servers: Settings = { ...block };
    const entry = servers["agentmemory"];
    const bridge = isBridge(entry);
    // A bridge the user switched off stays off, and the user is told how to switch it on. It
    // is made optional first like any other bridge: switched on while still `required`, it
    // could abort the next run. With --force the standard entry replaces it, which is on.
    const off = !opts.force && bridge && entry["enabled"] === false;

    if (!opts.force) {
      if (bridge && isCurrent(entry)) {
        if (off) p.log.warn(`agentmemory is switched off in ${this.displayName}. It was left off.`);
        else logAlreadyWired(this.displayName, path);
        return { kind: "already-wired", mutatedPath: path, next: off ? switchOn(path) : NEW_SESSION };
      }
      if (bridge && isLegacy(entry) && !survivesCmd(entry)) {
        p.log.warn(
          `The agentmemory entry in ${path} starts a bare npx, which Windows cannot start, and its arguments hold characters that cmd reads as commands. It was left unchanged.`,
        );
        return { kind: "stub", reason: "rewrite the agentmemory entry by hand, or run again with --force for the standard entry" };
      }
      // A server the user set up another way, such as a remote agentmemory over HTTP, is theirs to keep.
      if (!bridge && isServerEntry(entry)) {
        p.log.warn(`${this.displayName} already has its own server named agentmemory in ${path}. It was left unchanged.`);
        return {
          kind: "already-wired",
          mutatedPath: path,
          next: "To replace Muse Code's own agentmemory server with the local bridge, run the command again with --force.",
        };
      }
    }

    // Without --force a bridge entry keeps what the user added to it: `env` for a remote server,
    // or options for npx.
    const refresh = bridge && !opts.force;

    if (opts.dryRun) {
      let change = "replace";
      if (entry === undefined) change = "add";
      else if (refresh) change = "refresh";
      p.log.info(`[dry-run] Would ${change} mcp_servers.agentmemory in ${path}`);
      return { kind: "installed", mutatedPath: path };
    }

    let backupPath: string | undefined;
    if (existsSync(path)) {
      backupPath = backupFile(path, this.name);
      logBackup(backupPath);
    }

    servers["agentmemory"] = refresh
      ? { ...entry, ...relaunched(entry), transport: "stdio", mode: "optional" }
      : { ...ENTRY };
    next["mcp_servers"] = servers;
    // Muse Code saves this file too, and so does a second connect run. What they saved since
    // the read above would be lost under the rename, so the file is written only when it still
    // is what was read. A save that lands between this check and the rename is still lost:
    // closing that gap takes a lock that Muse Code also holds, and its docs describe none.
    if (readText(path) !== snapshot) {
      // The backup holds settings that are no longer the latest, so it does not stay behind.
      if (backupPath !== undefined) rmSync(backupPath, { force: true });
      throw new Error(`${path} changed while this command ran, so it was left unchanged. Run the command again.`);
    }
    writeJsonAtomic(path, next);

    const written = valueAt(readJsonSafe(path), ["mcp_servers", "agentmemory"]);
    if (!isRecord(written) || !isCurrent(written)) {
      p.log.error(`Verification failed: ${path} did not contain mcp_servers.agentmemory after write.`);
      return { kind: "skipped", reason: "verification-failed" };
    }

    if (off) p.log.warn(`agentmemory is switched off in ${this.displayName}. It was left off, and its entry in ${path} is now optional.`);
    else logInstalled(this.displayName, path);
    return {
      kind: "installed",
      mutatedPath: path,
      ...(backupPath !== undefined && { backupPath }),
      next: off ? switchOn(path) : NEW_SESSION,
    };
  },
};
