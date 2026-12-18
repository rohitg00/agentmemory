import { PACKAGES } from "./registry.mjs";

// Every plugin and package manifest carries the release version, except these.
export const OWN_VERSION = new Set([
  "integrations/hermes/plugin.yaml", // The Hermes catalog reviews each provider version.
  "integrations/orca/orca-plugin.json", // Orca never replaces a version it has listed.
]);

const MANIFEST = /^(?:(?:plugin|packages|integrations|\.[\w-]+-plugin)\/(?:[^/]+\/)*)?(?:package|plugin|[\w-]+[.-]plugin|[\w-]+-extension)\.(?:json|ya?ml)$/;

export const carriesReleaseVersion = (path) => MANIFEST.test(path) && !OWN_VERSION.has(path);

// `prepare` builds what a fresh checkout lacks. The gate also tests the MCP package, which is published next.
export const NPM_PACKAGES = [
  { ...PACKAGES.agentmemory, prepare: "npm run release:gate" },
  PACKAGES.mcp,
  PACKAGES["fs-watcher"],
  { name: "@agentmemory/pi", directory: "integrations/pi", prepare: "npm run plugin:pack:pi" },
];

// Catalogs that install a fixed commit or package version of ours. An older one keeps working,
// so move it when the files changed. Until `pr` merges, the entry exists only on its branch.
export const PINS = [
  { name: "ClawHub source", url: "https://clawhub.ai/api/v1/packages/%40rohitg00%2Fagentmemory", folders: ["integrations/openclaw", "plugin/skills"] },
  { name: "Hermes catalog", repo: "NousResearch/hermes-agent", file: "plugin-catalog/agentmemory.yaml", folders: ["integrations/hermes"] },
  { name: "Claude Code Templates MCP", repo: "davila7/claude-code-templates", file: "cli-tool/components/mcps/devtools/agentmemory.json", folders: ["packages/mcp", "src/mcp"], pr: 1417 },
  { name: "Claude Code Templates skills", repo: "davila7/claude-code-templates", file: "cli-tool/components/skills/productivity/recall/source.json", folders: ["plugin/skills"] },
  { name: "Devin marketplace", repo: "CognitionAI/devin-marketplace", file: "plugins/agentmemory/.devin-plugin/plugin.json", folders: ["plugin"], pr: 144 },
  { name: "Factory plugins", repo: "Factory-AI/factory-plugins", file: ".factory-plugin/marketplace.json", folders: ["plugin"], pr: 67 },
  { name: "Cline marketplace", repo: "cline/marketplace", file: "registry/skills/agentmemory-skills/entry.json", folders: ["plugin/skills"], pr: 362 },
  { name: "Codex plugins", repo: "openai/plugins", file: ".agents/plugins/marketplace.json", folders: ["plugin"], pr: 456 },
];
