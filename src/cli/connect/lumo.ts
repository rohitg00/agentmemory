import { homedir } from "node:os";
import { join } from "node:path";
import { createJsonMcpAdapter } from "./json-mcp-adapter.js";

// Lumo Code keeps its MCP servers in ~/.lumo/mcp.json under the usual `mcpServers` key.
// It leaves out a server that names a variable with no value and no fallback. Whether the
// empty fallback of ${AGENTMEMORY_URL:-} counts as one is not documented, so the entry has no
// `env` block: the bridge finds the local server and its secret by itself.
// The same file holds remote servers as `{ "url": ... }`, so a remote agentmemory the user
// added there is kept.
// Source: https://developer.proton.me/lumo-code/guides/mcp
const lumoDir = join(homedir(), ".lumo");

export const adapter = createJsonMcpAdapter({
  name: "lumo",
  displayName: "Lumo Code",
  detectDir: lumoDir,
  configPath: join(lumoDir, "mcp.json"),
  docs: "https://developer.proton.me/lumo-code/guides/mcp",
  keepOwnServer: true,
  omitEnv: true,
  protocolNote: "Using MCP via ~/.lumo/mcp.json. Run `lumo mcp` to check that agentmemory connects.",
});
