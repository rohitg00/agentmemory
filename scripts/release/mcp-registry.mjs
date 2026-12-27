import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { REGISTRY } from "./registry.mjs";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const runtime = read("../../package.json");
const shim = read("../../packages/mcp/package.json");

function checkPackage(pkg) {
  assert.equal(pkg.name, "@agentmemory/mcp");
  assert.equal(pkg.mcpName, "io.github.rohitg00/agentmemory", `${pkg.name}@${pkg.version} must declare mcpName io.github.rohitg00/agentmemory`);
  assert.equal(pkg.version, runtime.version, "MCP package and runtime versions must match");
  assert.equal(pkg.dependencies?.[runtime.name], runtime.version, "MCP package must pin the matching runtime");
}

export async function registryEntry({ preview = false, request = fetch } = {}) {
  checkPackage(shim);
  if (!preview) {
    for (const pkg of [runtime, shim]) {
      const response = await request(`${REGISTRY}/${encodeURIComponent(pkg.name)}/${pkg.version}`, {
        signal: AbortSignal.timeout(15_000), redirect: "error",
      });
      if (!response.ok) throw new Error(`Cannot verify ${pkg.name}@${pkg.version} on npm (HTTP ${response.status})`);
      const published = await response.json();
      assert.equal(published.name, pkg.name);
      assert.equal(published.version, pkg.version);
      if (pkg === shim) checkPackage(published);
    }
  }

  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    name: shim.mcpName,
    title: "AgentMemory",
    description: "Save project decisions and recall their evidence across coding agents with MCP tools and skills.",
    websiteUrl: "https://www.agent-memory.dev",
    icons: [{ src: "https://www.agent-memory.dev/icon.svg", mimeType: "image/svg+xml", sizes: ["any"] }],
    repository: { url: shim.repository.url, source: "github", id: "1166408297", subfolder: shim.repository.directory },
    version: shim.version,
    packages: [{
      registryType: "npm",
      identifier: shim.name,
      version: shim.version,
      transport: { type: "stdio" },
      environmentVariables: [
        { name: "AGENTMEMORY_URL", description: "AgentMemory daemon URL. Defaults to http://localhost:3111. Use HTTPS outside loopback." },
        { name: "AGENTMEMORY_SECRET", description: "Personal daemon secret. Leave blank for local credential discovery.", isSecret: true },
        { name: "AGENTMEMORY_FORCE_PROXY", description: "Require the running daemon to avoid saving in a separate fallback store.", format: "boolean", default: "true" },
      ],
    }],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== "--preview")) {
      throw new Error("Usage: node scripts/release/mcp-registry.mjs [--preview]");
    }
    console.log(JSON.stringify(await registryEntry({ preview: args[0] === "--preview" }), null, 2));
  } catch (error) {
    console.error(`Cannot prepare MCP Registry submission: ${error.message}`);
    process.exitCode = 1;
  }
}
