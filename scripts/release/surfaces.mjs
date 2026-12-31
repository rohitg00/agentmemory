// Every plugin and package manifest carries the release version, except these.
export const OWN_VERSION = new Set([
  "integrations/claude-directory/.claude-plugin/plugin.json", // Claude Code caches skills by manifest version. Bump when the directory bundle changes.
  "integrations/hermes/plugin.yaml", // The Hermes catalog reviews each provider version.
  "integrations/orca/orca-plugin.json", // Orca never replaces a version it has listed.
  "integrations/convex/package.json", // A client library: it changes with the workspace API, not with each server release.
]);

const MANIFEST = /^(?:(?:plugin|packages|integrations|\.[\w-]+-plugin)\/(?:[^/]+\/)*)?(?:package|plugin|[\w-]+[.-]plugin|[\w-]+-extension)\.(?:json|ya?ml)$/;

export const carriesReleaseVersion = (path) => MANIFEST.test(path) && !OWN_VERSION.has(path);

// Each package is packed once, and the file that passes its test is the one to publish.
// The fixed destination replaces a file that an earlier attempt left there.
// The MCP package installs the exact main version, so its test takes that package from npm.
// That also stops it from going first.
export const NPM_PACKAGES = [
  { name: "@agentmemory/agentmemory", pack: "npm run build && npm pack --pack-destination .", test: "npm run release:gate -- --tarball" },
  { name: "@agentmemory/mcp", pack: "npm pack --pack-destination . @agentmemory/agentmemory@<version> ./packages/mcp", test: "npm run release:gate -- --only mcp --tarball ./agentmemory-agentmemory-<version>.tgz --mcp-tarball" },
  { name: "@agentmemory/fs-watcher", pack: "npm pack --pack-destination . ./integrations/filesystem-watcher", test: "node scripts/release-gate/filesystem-watcher.mjs" },
  { name: "@agentmemory/pi", pack: "npm run plugin:pack:pi", test: "node scripts/release-gate/pi.mjs", folder: "dist/plugins/" },
];

// Catalogs that install a fixed commit or package version of ours. An older one keeps working,
// so move it when the files changed. Until `pr` merges, the entry exists only on its branch.
export const PINS = [
  { name: "ClawHub source", url: "https://clawhub.ai/api/v1/packages/%40agentmemory%2Fagentmemory", folders: ["integrations/openclaw", "plugin/skills"] },
  { name: "Hermes catalog", repo: "NousResearch/hermes-agent", file: "plugin-catalog/agentmemory.yaml", folders: ["integrations/hermes"] },
  { name: "Claude Code Templates MCP", repo: "davila7/claude-code-templates", file: "cli-tool/components/mcps/devtools/agentmemory.json", folders: ["packages/mcp", "src/mcp"], pr: 1417 },
  { name: "Claude Code Templates skills", repo: "davila7/claude-code-templates", file: "cli-tool/components/skills/productivity/recall/source.json", folders: ["plugin/skills"] },
  { name: "Devin marketplace", repo: "CognitionAI/devin-marketplace", file: "plugins/agentmemory/.devin-plugin/plugin.json", folders: ["plugin"], pr: 144 },
  { name: "Factory plugins", repo: "Factory-AI/factory-plugins", file: ".factory-plugin/marketplace.json", folders: ["plugin"], pr: 67 },
  { name: "Cline marketplace", repo: "cline/marketplace", file: "registry/skills/agentmemory-skills/entry.json", folders: ["plugin/skills"], pr: 362 },
  { name: "Codex plugins", repo: "openai/plugins", file: ".agents/plugins/marketplace.json", folders: ["plugin"], pr: 456 },
];
