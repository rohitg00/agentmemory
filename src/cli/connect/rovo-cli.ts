import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { isMap, isScalar, isSeq, parseDocument, type Document } from "yaml";
import { findPluginRoot } from "./codex-hooks.js";
import { createJsonMcpAdapter } from "./json-mcp-adapter.js";
import type { ConnectOptions, ConnectResult } from "./types.js";
import {
  backupFile,
  logAlreadyWired,
  logBackup,
  logInstalled,
  toCommandPath,
  writeTextAtomic,
} from "./util.js";

// Rovo CLI keeps its MCP servers in ~/.rovo/mcp.json (the file `rovo mcp`
// opens) and its hook commands under `eventHooks.events` in
// ~/.rovo/config.yml:
//
//   eventHooks:
//     events:
//     - name: on_tool_start
//       commands:
//       - command: node "/path/to/plugin/scripts/rovo-bridge.mjs"
//
// Rovo runs only the first entry for an event name, so the bridge command
// joins that entry instead of adding one Rovo would skip. Every command in
// the entry runs. Verified against Rovo CLI 202612.18.1.
const ROVO_DIR = join(homedir(), ".rovo");
const ROVO_CONFIG = join(ROVO_DIR, "config.yml");

// The events the bridge captures. on_tool_end is left out: it carries
// neither the tool arguments nor the output.
export const ROVO_HOOK_EVENTS = [
  "on_session_start",
  "on_user_prompt",
  "on_tool_start",
  "on_complete",
  "on_session_end",
] as const;

// `node <path>/scripts/rovo-bridge.mjs` with the path quoted or bare, as
// installed. Commands that only mention the path are the user's.
const BRIDGE_COMMAND =
  /^\s*(?:\S*[\\/])?node(?:\.exe)?\s+(?:"[^"]*[\\/]scripts[\\/]rovo-bridge\.mjs"|'[^']*[\\/]scripts[\\/]rovo-bridge\.mjs'|[^\s"']*[\\/]scripts[\\/]rovo-bridge\.mjs)\s*$/;

export const adapter = createJsonMcpAdapter({
  name: "rovo-cli",
  displayName: "Rovo CLI",
  detectDir: ROVO_DIR,
  configPath: join(ROVO_DIR, "mcp.json"),
  extraEntryFields: { transport: "stdio" },
  docs: "https://github.com/rohitg00/agentmemory#other-agents",
  protocolNote:
    "→ Using MCP via ~/.rovo/mcp.json, the file `rovo mcp` opens. Pass --with-hooks to also add the auto-capture commands to eventHooks in ~/.rovo/config.yml.",
  installHooks: installRovoHooks,
});

export function rovoBridgeCommand(pluginRoot: string): string {
  return `node "${toCommandPath(join(pluginRoot, "scripts", "rovo-bridge.mjs"))}"`;
}

function isUnset(node: unknown): boolean {
  return node === undefined || node === null || (isScalar(node) && node.value === null);
}

function isBridgeCommand(item: unknown): boolean {
  if (!isMap(item)) return false;
  const command = item.get("command");
  return typeof command === "string" && BRIDGE_COMMAND.test(command);
}

/**
 * Return `text` with `command` added to each of ROVO_HOOK_EVENTS. Bridge
 * commands from an earlier install are removed first, along with entries
 * that held nothing else, unless Rovo would then run a different entry for
 * that event. Everything else in the file is kept.
 * Throws when the file is not YAML Rovo could read.
 */
export function mergeRovoEventHooks(text: string, command: string): string {
  const doc: Document = parseDocument(text);
  if (doc.errors.length > 0) throw new Error(doc.errors[0]!.message);
  if (isUnset(doc.contents)) doc.contents = doc.createNode({});
  const root = doc.contents;
  if (!isMap(root)) throw new Error("the top level is not a mapping");

  if (isUnset(root.get("eventHooks", true))) root.set("eventHooks", doc.createNode({}));
  const eventHooks = root.get("eventHooks", true);
  if (!isMap(eventHooks)) throw new Error("eventHooks is not a mapping");
  if (isUnset(eventHooks.get("events", true))) eventHooks.set("events", doc.createNode([]));
  const events = eventHooks.get("events", true);
  if (!isSeq(events)) throw new Error("eventHooks.events is not a list");

  const names = events.items.map((entry) => (isMap(entry) ? entry.get("name") : undefined));
  const hookEvents: readonly unknown[] = ROVO_HOOK_EVENTS;
  events.items = events.items.filter((entry, i) => {
    const commands = isMap(entry) ? entry.get("commands", true) : undefined;
    if (!isSeq(commands)) return true;
    const kept = commands.items.filter((item) => !isBridgeCommand(item));
    if (kept.length === commands.items.length) return true;
    commands.items = kept;
    if (kept.length > 0) return true;
    // An emptied first entry stays, so the bridge goes back into it and a
    // later entry Rovo has been skipping does not start running.
    const name = names[i];
    return names.indexOf(name) === i && (hookEvents.includes(name) || names.includes(name, i + 1));
  });

  for (const name of ROVO_HOOK_EVENTS) {
    const entry = events.items.find((item) => isMap(item) && item.get("name") === name);
    if (!isMap(entry)) {
      events.add(doc.createNode({ name, commands: [{ command }] }));
      continue;
    }
    const commands = entry.get("commands", true);
    if (isUnset(commands)) {
      entry.set("commands", doc.createNode([{ command }]));
    } else if (isSeq(commands)) {
      commands.add(doc.createNode({ command }));
      commands.flow = false;
    } else {
      throw new Error(`eventHooks.events ${name}.commands is not a list`);
    }
  }
  events.flow = false;

  // Rovo writes lists flush with their key. Keep whichever style the file has.
  const indentSeq = !/^( *)[^\s#-][^\n]*:[ \t]*\r?\n\1- /m.test(text);
  return doc.toString({ indentSeq, lineWidth: 0 });
}

// Rovo rewrites config.yml in its own style, so compare content, not text.
function sameConfig(a: string, b: string): boolean {
  return JSON.stringify(parseDocument(a).toJS()) === JSON.stringify(parseDocument(b).toJS());
}

export function installRovoHooks(opts: ConnectOptions): ConnectResult {
  let pluginRoot: string;
  try {
    pluginRoot = findPluginRoot();
  } catch (err) {
    return { kind: "skipped", reason: err instanceof Error ? err.message : String(err) };
  }

  const existing = existsSync(ROVO_CONFIG) ? readFileSync(ROVO_CONFIG, "utf-8") : "";
  let next: string;
  try {
    next = mergeRovoEventHooks(existing, rovoBridgeCommand(pluginRoot));
  } catch (err) {
    return {
      kind: "skipped",
      reason: `${ROVO_CONFIG} was left unchanged because it could not be read as Rovo config: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (sameConfig(existing, next)) {
    logAlreadyWired("Rovo CLI hooks", ROVO_CONFIG);
    return { kind: "already-wired", mutatedPath: ROVO_CONFIG };
  }

  if (opts.dryRun) {
    p.log.info(
      `[dry-run] Would ${existing ? "update" : "create"} eventHooks in ${ROVO_CONFIG} for ${ROVO_HOOK_EVENTS.join(", ")}`,
    );
    return { kind: "installed", mutatedPath: ROVO_CONFIG };
  }

  let backupPath: string | undefined;
  if (existsSync(ROVO_CONFIG)) {
    backupPath = backupFile(ROVO_CONFIG, "rovo-cli-config", "yml");
    logBackup(backupPath);
  }
  writeTextAtomic(ROVO_CONFIG, next);

  logInstalled("Rovo CLI hooks", ROVO_CONFIG);
  p.log.info(
    "The hook commands use absolute paths under the bundled plugin/ dir. Re-run `agentmemory connect rovo-cli --with-hooks` after upgrading agentmemory to refresh them.",
  );

  return {
    kind: "installed",
    mutatedPath: ROVO_CONFIG,
    ...(backupPath !== undefined && { backupPath }),
  };
}
