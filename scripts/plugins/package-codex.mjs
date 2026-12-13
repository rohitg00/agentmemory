import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const plugin = join(root, "plugin");
// Tests package into a private directory so they never clobber dist/plugins mid-run.
const output = process.env.AGENTMEMORY_PLUGIN_OUT_DIR ? resolve(process.env.AGENTMEMORY_PLUGIN_OUT_DIR) : join(root, "dist/plugins");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const sourceManifest = JSON.parse(readFileSync(join(plugin, ".codex-plugin/plugin.json"), "utf8"));
if (sourceManifest.version !== pkg.version) throw new Error("Plugin and runtime versions must match before packaging.");
if (!existsSync(join(plugin, "scripts/plugin-bridge.mjs"))) throw new Error("Run npm run build first.");

const FLAVORS = {
  local: { mcp: true, hooks: true },
  review: { mcp: true, hooks: false },
  skills: { mcp: false, hooks: false },
};

const skillCount = readdirSync(join(plugin, "skills"))
  .filter(name => existsSync(join(plugin, "skills", name, "SKILL.md"))).length;
const SKILLS_README = `# Agent Memory skills for Codex

This package contains ${skillCount} Agent Memory skills. Install the MCP server separately. Lifecycle hooks are optional.

Start the personal memory server in one terminal.

\`\`\`bash
npm install -g @agentmemory/agentmemory
agentmemory
\`\`\`

In a second terminal, connect Codex and restart the host.

\`\`\`bash
agentmemory connect codex
\`\`\`

\`connect codex\` registers the local MCP server in \`~/.codex/config.toml\`. Add \`--with-hooks\` for automatic capture (trust the hooks in Codex before expecting events). Basic keyword recall needs no model key; embeddings and model-based features are configured in \`~/.agentmemory/.env\`.

For team access or scheduled jobs, see [workspace setup](https://github.com/rohitg00/agentmemory/blob/main/docs/workspaces.md). The workspace tools need a separate connection with a principal token.
`;

mkdirSync(output, { recursive: true });
const artifacts = [];
for (const [flavor, { mcp, hooks }] of Object.entries(FLAVORS)) {
  const name = `agentmemory-codex-${flavor}`;
  const destination = join(output, name);
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(join(destination, ".codex-plugin"), { recursive: true });
  const manifest = structuredClone(sourceManifest);
  if (!hooks) {
    delete manifest.hooks;
    manifest.description = manifest.description.replace(/ Optional capture through .*$/, "");
  }
  if (mcp) {
    manifest.mcpServers = "./.mcp.json";
    if (!hooks) {
      manifest.interface.longDescription = manifest.interface.longDescription.replace("Automatic capture requires trusted, supported hooks.", "This review package contains no lifecycle hooks; capture must be configured separately.");
    }
    mkdirSync(join(destination, "scripts"));
    cpSync(join(plugin, ".mcp.codex.json"), join(destination, ".mcp.json"));
    cpSync(join(plugin, "scripts/plugin-bridge.mjs"), join(destination, "scripts/plugin-bridge.mjs"));
    cpSync(join(root, "docs/plugins/codex-local.md"), join(destination, "README.md"));
  } else {
    delete manifest.mcpServers;
    manifest.description = `${skillCount} Agent Memory skills for Codex. Connect your own Agent Memory daemon to recall decisions, save lessons and resume sessions.`;
    manifest.interface.longDescription = manifest.interface.longDescription.replace("Automatic capture requires trusted, supported hooks.", "This package contains the skills only. Install the Agent Memory daemon and wire its MCP server with `agentmemory connect codex` so the skills can call the memory tools.");
    writeFileSync(join(destination, "README.md"), SKILLS_README);
  }
  writeFileSync(join(destination, ".codex-plugin/plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
  for (const directory of ["skills", "assets"]) {
    cpSync(join(plugin, directory), join(destination, directory), { recursive: true });
  }
  const agentsSkill = join(destination, "skills/agentmemory-agents/SKILL.md");
  writeFileSync(agentsSkill, readFileSync(agentsSkill, "utf8").replace("Detect the calling agent. If unknown, ask which host to configure before changing files.", "This package runs in Codex; default to `codex` unless the user explicitly requests another host."));
  cpSync(join(root, "LICENSE"), join(destination, "LICENSE"));
  if (hooks) {
    mkdirSync(join(destination, "hooks"));
    cpSync(join(plugin, "hooks/hooks.codex.json"), join(destination, "hooks/hooks.codex.json"));
    const hookManifest = readFileSync(join(plugin, "hooks/hooks.codex.json"), "utf8");
    cpSync(join(plugin, "scripts/_capture.mjs"), join(destination, "scripts/_capture.mjs"));
    for (const script of new Set([...hookManifest.matchAll(/scripts\/([\w-]+\.mjs)/g)].map((m) => m[1]))) {
      cpSync(join(plugin, "scripts", script), join(destination, "scripts", script));
    }
  }
  const archive = join(output, `${name}-${pkg.version}.zip`);
  rmSync(archive, { force: true });
  // Include dotfiles at the archive root; do not include other hosts' manifests.
  const entries = readdirSync(destination).sort();
  if (process.platform === "win32") {
    execFileSync(join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), ["-a", "-c", "-f", archive, ...entries], { cwd: destination });
  } else {
    execFileSync("zip", ["-q", "-r", archive, ...entries], { cwd: destination });
  }
  artifacts.push({ name, archive: archive.slice(output.length + 1), sha256: createHash("sha256").update(readFileSync(archive)).digest("hex") });
}
let revision = "unknown";
try { revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(); } catch {}
writeFileSync(join(output, "build-info.json"), JSON.stringify({ version: pkg.version, baseRevision: revision, artifacts }, null, 2) + "\n");
mkdirSync(join(output, ".agents/plugins"), { recursive: true });
writeFileSync(join(output, ".agents/plugins/marketplace.json"), JSON.stringify({
  name: "agentmemory-local-preview",
  interface: { displayName: "Agent Memory Local Preview" },
  plugins: [{ name: "agentmemory", source: { source: "local", path: "./agentmemory-codex-local" },
    policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Developer Tools" }],
}, null, 2) + "\n");
console.log(`Built ${artifacts.map((a) => a.archive).join(", ")} in ${output}`);
console.log("The review archive excludes hooks but still uses local stdio MCP, which the public directory accepts only with OpenAI local-MCP support. The skills archive has no MCP server or hooks and fits the skills-only upload path.");
