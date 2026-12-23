import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as p from "@clack/prompts";
import { createJsonMcpAdapter } from "./json-mcp-adapter.js";
import type { ConnectOptions, ConnectResult } from "./types.js";
import {
  buildMergedHooks,
  findPluginRoot,
  type HookManifest,
} from "./codex-hooks.js";
import {
  backupFile,
  logBackup,
  logInstalled,
  tryReadJsonForUpdate,
  writeJsonAtomic,
} from "./util.js";

// Factory.ai's Droid CLI stores MCP server config at ~/.factory/mcp.json
// with the canonical `mcpServers` wrapper. Project-scoped overrides live
// at <repo>/.factory/mcp.json. Each entry adds an optional `type` field
// ("stdio" | "http") and `disabled` boolean — agentmemory's stdio block
// works against the same shape without needing the explicit type tag.
// Source: docs.factory.ai/cli/configuration/mcp
//
// Droid also ships a native, first-party hooks system (SessionStart,
// SessionEnd, UserPromptSubmit, PreToolUse, PostToolUse). Its entries look
// like Claude Code's, so `--with-hooks` reuses `buildMergedHooks` with the
// bundled `hooks.droid.json` manifest. The files differ: `hooks.json` names
// the events at its top level and ignores a `hooks` key, and an event in it
// replaces the same event under `hooks` in `settings.json`. The older
// `hooks/hooks.json` counts only while there is no `hooks.json`.
// Source: docs.factory.com/harness/hooks, checked with Droid 1.38.0
const DROID_DIR = join(homedir(), ".factory");
const DROID_HOOKS = join(DROID_DIR, "hooks.json");
const DROID_OLD_HOOKS = join(DROID_DIR, "hooks", "hooks.json");
const DROID_SETTINGS = join(DROID_DIR, "settings.json");

type Events = HookManifest["hooks"];
type DroidSettings = { hooks?: Events; [key: string]: unknown };

export const adapter = createJsonMcpAdapter({
  name: "droid",
  displayName: "Droid (Factory.ai)",
  detectDir: DROID_DIR,
  configPath: join(DROID_DIR, "mcp.json"),
  docs: "https://github.com/rohitg00/agentmemory#other-agents",
  protocolNote:
    "→ Using MCP via ~/.factory/mcp.json. The `/mcp` slash command inside droid lists configured servers. Pass --with-hooks to also install the native ~/.factory/hooks.json auto-capture hooks.",
  // Droid requires `type` per the documented schema. stdio for npx-spawned shim.
  extraEntryFields: { type: "stdio" },
  installHooks: installDroidHooks,
});

/**
 * Merge the bundled `plugin/hooks/hooks.droid.json` into Droid's user hooks.
 * Same idempotent merge/strip-by-script-path behavior as the Codex and Claude
 * Code hook installers: re-running keeps user-authored hook entries and only
 * replaces the ones agentmemory owns. Where the user's own hooks for an event
 * are in settings.json, ours join them there: in hooks.json they would turn
 * the user's off.
 */
function installDroidHooks(opts: ConnectOptions): ConnectResult {
  let pluginRoot: string;
  try {
    pluginRoot = findPluginRoot();
  } catch (err) {
    return {
      kind: "skipped",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  const merge = (events: Events, wanted: (event: string) => boolean): Events =>
    buildMergedHooks({ hooks: events }, pluginRoot, "hooks.droid.json", wanted).hooks;
  const withoutOurs = (events: unknown): Events => merge((events ?? {}) as Events, () => false);

  const hooksRead = tryReadJsonForUpdate<DroidSettings>(existsSync(DROID_HOOKS) ? DROID_HOOKS : DROID_OLD_HOOKS);
  if (!hooksRead.ok) return { kind: "skipped", reason: hooksRead.reason };
  const settingsRead = tryReadJsonForUpdate<DroidSettings>(DROID_SETTINGS);
  if (!settingsRead.ok) return { kind: "skipped", reason: settingsRead.reason };

  // Earlier releases of agentmemory wrote the events under `hooks`, where Droid ignores them. Only ours go from there.
  // The user's never ran, so they stay, and Droid keeps reporting them.
  const { hooks: ignored, ...events } = hooksRead.value ?? {};
  const usersIgnored = withoutOurs(ignored);
  const users = withoutOurs(events);
  const settings = settingsRead.value ?? {};
  const usersInSettings = withoutOurs(settings.hooks);
  // Ours also stay in settings.json once they are there, so they only ever move to it.
  const joinsSettings = (event: string): boolean => {
    const entries = settings.hooks?.[event];
    return !(event in users) && Array.isArray(entries) && entries.length > 0;
  };
  // An empty list turns the same event in settings.json off. An empty group beside ours keeps it off.
  for (const event of Object.keys(merge({}, () => true))) {
    if (users[event]?.length === 0) users[event] = [{ hooks: [] }];
  }

  // settings.json comes first. If it cannot be written, the hooks that move there still run from hooks.json.
  const changes = [
    {
      path: DROID_SETTINGS,
      before: settings,
      after: settings.hooks ? { ...settings, hooks: merge(usersInSettings, joinsSettings) } : settings,
    },
    {
      path: DROID_HOOKS,
      before: hooksRead.value ?? {},
      after: {
        ...merge(users, (event) => !joinsSettings(event)),
        ...(Object.keys(usersIgnored).length > 0 && { hooks: usersIgnored }),
      },
    },
  ].filter(({ before, after }) => JSON.stringify(before) !== JSON.stringify(after));
  if ([events, settings.hooks].some((file) => (file as { hooksDisabled?: unknown } | undefined)?.hooksDisabled === true)) {
    p.log.warn("Droid runs no hooks while hooksDisabled is true. Turn them on again with /hooks.");
  }
  if (changes.length === 0) {
    p.log.info(`Droid hooks are already in place in ${DROID_DIR}`);
    return { kind: "installed", mutatedPath: DROID_HOOKS };
  }

  if (opts.dryRun) {
    for (const { path } of changes) {
      p.log.info(`[dry-run] Would ${existsSync(path) ? "merge agentmemory's hooks into" : "create"} ${path}`);
    }
    return { kind: "installed", mutatedPath: DROID_HOOKS };
  }

  let backupPath: string | undefined;
  for (const { path, after } of changes) {
    if (existsSync(path)) {
      const backup = backupFile(path, path === DROID_HOOKS ? "droid-hooks" : "droid-settings", "json");
      logBackup(backup);
      backupPath ??= backup;
    }
    writeJsonAtomic(path, after);
    logInstalled("Droid hooks", path);
  }
  p.log.info(
    "User-scope hooks reference absolute paths under the bundled plugin/ dir. Re-run `agentmemory connect droid --with-hooks` after upgrading agentmemory to refresh them.",
  );

  return {
    kind: "installed",
    mutatedPath: DROID_HOOKS,
    ...(backupPath !== undefined && { backupPath }),
  };
}
