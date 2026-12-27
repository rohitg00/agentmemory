import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonSafe, toCommandPath } from "./util.js";

type HookHandler = { type: string; command?: string; args?: string[]; [key: string]: unknown };
type HookEntry = { matcher?: string; hooks: HookHandler[] };
export type HookManifest = { hooks: Record<string, HookEntry[]> };

/**
 * Locate the bundled `plugin/` directory at runtime. Walks up from the
 * module's own location looking for `plugin/scripts/` + `plugin/hooks/`,
 * both shipped via the npm `files` field. Works for both `dist/cli.mjs`
 * (bundled) and `src/cli/connect/codex-hooks.ts` (dev) layouts.
 */
export function findPluginRoot(startUrl: string = import.meta.url): string {
  const here = dirname(fileURLToPath(startUrl));
  let dir = here;
  for (let i = 0; i < 12; i++) {
    if (
      existsSync(join(dir, "plugin", "scripts")) &&
      existsSync(join(dir, "plugin", "hooks"))
    ) {
      return resolve(join(dir, "plugin"));
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `agentmemory: could not locate bundled plugin/ directory (searched up from ${here})`,
  );
}

/**
 * Build the merged hooks.json content.
 *
 *   1. Strip every handler in `existing` that only runs one of agentmemory's
 *      scripts, from this install or any other, and an entry only once nothing
 *      else is left in it. This lets us re-install idempotently without leaving
 *      stale references or dropping the user's own handlers.
 *   2. Append fresh entries from the bundled Codex manifest with
 *      `${CLAUDE_PLUGIN_ROOT}` rewritten to the absolute plugin path.
 *      Matchers and the other handler fields from the bundled manifest are
 *      preserved so PreToolUse event routing keeps working.
 */
export function buildMergedHooks(
  existing: HookManifest | null,
  pluginRoot: string,
  manifestFile = "hooks.codex.json",
  wanted: (event: string) => boolean = () => true,
): HookManifest {
  const bundledManifestPath = join(pluginRoot, "hooks", manifestFile);
  const ours = JSON.parse(readFileSync(bundledManifestPath, "utf-8")) as HookManifest;
  const scriptsDir = join(pluginRoot, "scripts");

  const out: HookManifest = { hooks: {} };

  if (existing?.hooks) {
    for (const [event, entries] of Object.entries(existing.hooks)) {
      // An empty list turns an event off in Droid, and a switch such as hooksDisabled sits beside the events.
      if (typeof entries !== "object" || (Array.isArray(entries) && entries.length === 0)) {
        out.hooks[event] = entries;
        continue;
      }
      const kept = [entries ?? []].flat().flatMap((entry) => {
        const handlers = handlersOf(entry);
        const hooks = handlers.filter(
          (handler) => agentmemoryScript(handler, scriptsDir) === undefined,
        );
        if (hooks.length === handlers.length) return [entry];
        return hooks.length > 0 ? [{ ...entry, hooks }] : [];
      });
      if (kept.length > 0) out.hooks[event] = kept;
    }
  }

  for (const [event, entries] of Object.entries(ours.hooks)) {
    if (!wanted(event)) continue;
    const resolvedEntries: HookEntry[] = entries.map((entry) => {
      const next: HookEntry = {
        hooks: entry.hooks.map((handler) => {
          const resolved: HookHandler = { ...handler, command: withPluginRoot(handler.command, pluginRoot) };
          if (handler.args) resolved.args = handler.args.map((arg) => withPluginRoot(arg, pluginRoot)!);
          return resolved;
        }),
      };
      if (entry.matcher !== undefined) next.matcher = entry.matcher;
      return next;
    });
    const kept = out.hooks[event];
    out.hooks[event] = [...(Array.isArray(kept) ? kept : []), ...resolvedEntries];
  }

  return out;
}

function withPluginRoot(value: string | undefined, pluginRoot: string): string | undefined {
  return value?.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, () => toCommandPath(pluginRoot));
}

const NODE = /(?:^|[\\/])node(?:\.exe)?$/i;
// Any other shell syntax means that the command does more than start one script. Only $HOME may begin the script's path.
const NODE_COMMAND =
  /^(?:"([^"$`]+)"|([^\s"'`&|;<>$()=]+))\s+(?:"((?:\$HOME|\$\{HOME\})?[^"$`]+)"|((?:\$HOME|\$\{HOME\})?[^\s"'`&|;<>$()]+))$/;
const HOME = /^(?:~|\$HOME|\$\{HOME\})(?=[\\/])/;

function withForwardSlashes(path: string): string {
  return path.replace(/\\/g, "/");
}

/** Every script a release has registered as a hook. Another file beside them is the user's own. */
export const HOOK_SCRIPTS = [
  "notification", "post-tool-failure", "post-tool-use", "pre-compact", "pre-tool-use", "prompt-submit",
  "session-end", "session-start", "stop", "subagent-start", "subagent-stop", "task-completed",
];
const HOOK_SCRIPT = new RegExp(`^((?:[A-Za-z]:)?/.*)/(?:${HOOK_SCRIPTS.join("|")})\\.mjs$`);
// Older guides told people to point their settings at the copy that a plugin install keeps.
const PLUGIN_CACHE = /\/plugins\/cache\/agentmemory\/agentmemory\/[^/]+\/scripts$/;

// The folders with hook scripts in a package or checkout. The first guides named the one that the build fills.
const SCRIPT_FOLDER = /^(.+)\/(?:plugin\/scripts|dist\/hooks)$/;

// A checkout can have any folder name, so its package.json decides. Once its scripts are gone, only the name is left.
function isAgentmemoryFolder(dir: string): boolean {
  const root = SCRIPT_FOLDER.exec(dir)?.[1];
  if (!root) return false;
  const manifest = readJsonSafe<{ name?: unknown }>(join(root, "package.json"));
  if (manifest) return manifest.name === "@agentmemory/agentmemory";
  return root.endsWith("/agentmemory") && !existsSync(dir);
}

// Every release has written node and one script, in the command or as its only argument.
function nodeScript({ command, args }: HookHandler, own: string): string | undefined {
  if (typeof command !== "string") return undefined;
  if (Array.isArray(args) && args.length > 0) {
    return NODE.test(command) && args.length === 1 && typeof args[0] === "string" ? args[0] : undefined;
  }
  // This install's own folder can have any characters. Early releases wrote the path without quotes. With a space in it,
  // it is surely one path, and not a script and its argument, only when it is in that folder or when the file is there.
  const [, inQuotes, unquoted = ""] = /^node (?:"([^"]+)"|(\S.*))$/.exec(command.trim()) ?? [];
  if (HOOK_SCRIPT.exec(withForwardSlashes(inQuotes ?? unquoted))?.[1] === own) return inQuotes ?? unquoted;
  if (unquoted.includes(" ") && existsSync(unquoted)) return unquoted;
  const [, quotedNode, node = "", quoted, bare = ""] = NODE_COMMAND.exec(command.trim()) ?? [];
  return NODE.test(quotedNode ?? node) ? (quoted ?? bare).replace(HOME, () => homedir()) : undefined;
}

// The agentmemory script a handler runs, from this install or another: a global one, npx's cache, a checkout. Two of them
// would run every hook twice. A wrapper, or a command that does more, is the user's own and gives undefined.
function agentmemoryScript(handler: HookHandler, scriptsDir: string): string | undefined {
  const own = withForwardSlashes(scriptsDir);
  const script = withForwardSlashes(nodeScript(handler, own) ?? "");
  const dir = HOOK_SCRIPT.exec(script)?.[1];
  return dir && (dir === own || PLUGIN_CACHE.test(dir) || isAgentmemoryFolder(dir)) ? script : undefined;
}

// Settings are the user's file, so any part of them can be missing or have another shape.
function handlersOf(entry: HookEntry | null | undefined): HookHandler[] {
  return Array.isArray(entry?.hooks) ? entry.hooks.filter(Boolean) : [];
}

/** A hook of agentmemory in somebody's settings: the event and the tools it runs for, its command, and the script in that. */
export type AgentmemoryHook = { event: string; matcher?: string; command: string; script: string };

/** Every agentmemory hook a manifest runs, from any install. */
export function agentmemoryHooks(manifest: HookManifest): AgentmemoryHook[] {
  const own = join(findPluginRoot(), "scripts");
  return Object.entries(manifest.hooks ?? {}).flatMap(([event, entries]) =>
    [entries].flat().flatMap((entry) =>
      handlersOf(entry).flatMap((handler) => {
        const script = agentmemoryScript(handler, own);
        return script ? { event, matcher: entry.matcher, command: JSON.stringify([handler.command, handler.args]), script } : [];
      }),
    ),
  );
}

/** The installs that some hooks of agentmemory belong to. */
export function installsOf(hooks: AgentmemoryHook[]): string[] {
  const dirs = hooks.map(({ script }) => script.slice(0, script.lastIndexOf("/")));
  return [...new Set(dirs.map((dir) => SCRIPT_FOLDER.exec(dir)?.[1] ?? dir.replace(/\/scripts$/, "")))];
}
