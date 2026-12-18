import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as p from "@clack/prompts";
import type { ConnectAdapter } from "./types.js";
import { installNativeBundles, nativePackageRoot, prepareNativeBundle } from "./native-install.js";
import { logAlreadyWired, logBackup, logInstalled } from "./util.js";

// pcall, because an error in init.lua stops Rex from loading the lines after it.
const LOADER = `-- >>> agentmemory >>>
-- Added by "agentmemory connect rex". Put options in setup(); connecting again keeps this block.
do
  local ok, agentmemory = pcall(require, "agentmemory")
  if ok then agentmemory.setup() end
end
-- <<< agentmemory <<<
`;

export function rexConfigPath(): string {
  const override = process.env["REX_CONFIG"]?.trim();
  if (override) return override;
  const base = process.platform === "win32"
    ? process.env["APPDATA"] || join(homedir(), "AppData", "Roaming")
    : process.env["XDG_CONFIG_HOME"]?.trim() || join(homedir(), ".config");
  return join(base, "rex", "init.lua");
}

// A string, a comment or a keyword that opens or closes a block. Strings and
// comments are matched so that nothing inside one is taken for code.
const LUA_TOKEN =
  /(["'])(?:\\(?:\r\n|[\s\S])|(?!\1)[^\\\n])*\1|(?:--)?\[(=*)\[[\s\S]*?\]\2\]|--[^\n]*|\b(?:function|if|do|repeat|end|until|return)\b/g;

function loadsPlugin(config: string): boolean {
  const code = config.replace(LUA_TOKEN, (token) => (/^(\w+|"agentmemory"|'agentmemory')$/.test(token) ? token : ""));
  return /\brequire\s*[(,]?\s*["']agentmemory["']/.test(code);
}

// Lua allows a return outside every block only as a file's last statement.
function finalReturn(config: string): number {
  let depth = 0;
  for (const { 0: token, index } of config.matchAll(LUA_TOKEN)) {
    if (token === "return" && depth === 0) return index;
    if (["function", "if", "do", "repeat"].includes(token)) depth++;
    if (token === "end" || token === "until") depth--;
  }
  return -1;
}

function addLoader(config: string): string {
  const at = finalReturn(config);
  if (at === -1) return [config.trimEnd(), LOADER].filter(Boolean).join("\n\n");
  return [config.slice(0, at).trimEnd(), `${LOADER}\n${config.slice(at)}`].filter(Boolean).join("\n\n");
}

export const adapter: ConnectAdapter = {
  name: "rex",
  displayName: "Rex",
  category: "native",
  autoCapture: "by-agent",
  docs: "https://github.com/rohitg00/agentmemory/tree/main/integrations/rex",
  protocolNote:
    "Adds memory actions to Rex's command palette. Agents you run in Rex keep their own connection for tools and capture.",
  // `rex` on PATH proves nothing, because an unrelated automation tool uses the same name.
  detect: () =>
    existsSync(dirname(rexConfigPath())) ||
    Boolean(process.env["REX_BLOCK"]) ||
    (process.platform === "darwin" && existsSync(join(homedir(), "Library", "Application Support", "rex"))),
  async install(opts) {
    try {
      const path = rexConfigPath();
      // Rex looks for modules beside the path it was given, while the edit must
      // land in the file a dotfiles symlink points to.
      const target = join(dirname(path), "agentmemory");
      const config = existsSync(path) ? realpathSync(path) : path;
      const current = existsSync(config) ? readFileSync(config, "utf8") : "";
      const bundle = prepareNativeBundle(
        join(nativePackageRoot(), "integrations", "rex", "agentmemory"), target, "rex-plugin", ["init.lua"], opts.force,
      );
      const next = loadsPlugin(current) ? current : addLoader(current);
      if (!bundle.changed && next === current) {
        logAlreadyWired(this.displayName, path);
        return { kind: "already-wired", mutatedPath: path };
      }
      if (opts.dryRun) {
        p.log.info(`[dry-run] Would install the Rex plugin into ${target}${next === current ? "" : ` and load it from ${path}`}.`);
        return { kind: "installed", mutatedPath: path };
      }
      const backupPath = installNativeBundles([bundle], config, next);
      if (backupPath) logBackup(backupPath);
      logInstalled(this.displayName, path);
      p.log.info("Run `rex config reload`, then type agentmemory in Rex's command palette. Connect each agent you run in Rex with `agentmemory connect <agent>`.");
      return { kind: "installed", mutatedPath: path, ...(backupPath ? { backupPath } : {}) };
    } catch (error) {
      p.log.warn(error instanceof Error ? error.message : "Rex installation failed.");
      return { kind: "skipped", reason: "native-install-failed" };
    }
  },
};
