import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { toCommandPath } from "./util.js";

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
): HookManifest {
  const bundledManifestPath = join(pluginRoot, "hooks", manifestFile);
  const ours = JSON.parse(readFileSync(bundledManifestPath, "utf-8")) as HookManifest;
  const scriptsDir = join(pluginRoot, "scripts");

  const out: HookManifest = { hooks: {} };

  if (existing?.hooks) {
    for (const [event, entries] of Object.entries(existing.hooks)) {
      const kept = entries.flatMap((entry) => {
        const hooks = entry.hooks.filter(
          (handler) => agentmemoryScript(handler, scriptsDir) === undefined,
        );
        if (hooks.length === entry.hooks.length) return [entry];
        return hooks.length > 0 ? [{ ...entry, hooks }] : [];
      });
      if (kept.length > 0) out.hooks[event] = kept;
    }
  }

  for (const [event, entries] of Object.entries(ours.hooks)) {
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
    out.hooks[event] = [...(out.hooks[event] ?? []), ...resolvedEntries];
  }

  return out;
}

function withPluginRoot(value: string | undefined, pluginRoot: string): string | undefined {
  return value?.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, () => toCommandPath(pluginRoot));
}

const NODE = /(?:^|[\\/])node(?:\.exe)?$/i;
const NODE_COMMAND = /^(?:"([^"]+)"|(\S+))\s+(?:"([^"]+)"|([^\s"'&|;<>`]+))$/;

// Every release has written node and one script, in the command or as its only argument.
function nodeScript({ command, args }: HookHandler): string | undefined {
  if (typeof command !== "string") return undefined;
  if (Array.isArray(args) && args.length > 0) {
    return NODE.test(command) && args.length === 1 && typeof args[0] === "string" ? args[0] : undefined;
  }
  const [, quotedNode, node = "", quoted, bare] = NODE_COMMAND.exec(command.trim()) ?? [];
  return NODE.test(quotedNode ?? node) ? quoted ?? bare : undefined;
}

function withForwardSlashes(path: string): string {
  return path.replace(/\\/g, "/");
}

const SCRIPT_NAME = /^[\w-]+\.mjs$/;
const PACKAGED_SCRIPT = /^(?:[A-Za-z]:)?\/(?:.*\/)?agentmemory\/plugin\/scripts\/[\w-]+\.mjs$/;

// The agentmemory script a handler runs, from this install or another: a global one, npx's cache, a checkout. Two of them
// would run every hook twice. A wrapper, or a command that does more, is the user's own and gives undefined.
function agentmemoryScript(handler: HookHandler, scriptsDir: string): string | undefined {
  const own = `${withForwardSlashes(scriptsDir)}/`;
  const command = withForwardSlashes(String(handler.command));
  // Early releases wrote the path without quotes. With a space in it, only this install's own folder is surely one path.
  const script = command.startsWith(`node ${own}`) ? command.slice("node ".length) : withForwardSlashes(nodeScript(handler) ?? "");
  const ours = script.startsWith(own) ? SCRIPT_NAME.test(script.slice(own.length)) : PACKAGED_SCRIPT.test(script);
  return ours ? script : undefined;
}

/** Every agentmemory hook script a manifest runs, from any install. */
export function agentmemoryScripts(manifest: HookManifest): string[] {
  const own = join(findPluginRoot(), "scripts");
  return Object.values(manifest.hooks)
    .flat()
    .flatMap((entry) => entry.hooks ?? [])
    .flatMap((handler) => agentmemoryScript(handler, own) ?? []);
}
