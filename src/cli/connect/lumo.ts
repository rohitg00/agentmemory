import { homedir } from "node:os";
import { join } from "node:path";
import { createJsonMcpAdapter } from "./json-mcp-adapter.js";

// Lumo Code keeps its MCP servers in ~/.lumo/mcp.json under the usual `mcpServers` key.
// A local server gets only the environment its `env` passes on, and a variable with no
// value and no fallback leaves the server out, so the ${NAME:-fallback} values stay as written.
// Source: https://developer.proton.me/lumo-code/guides/mcp
const lumoDir = join(homedir(), ".lumo");

export const adapter = createJsonMcpAdapter({
  name: "lumo",
  displayName: "Lumo Code",
  detectDir: lumoDir,
  configPath: join(lumoDir, "mcp.json"),
  docs: "https://developer.proton.me/lumo-code/guides/mcp",
  protocolNote: "Using MCP via ~/.lumo/mcp.json. Run `lumo mcp` to check that agentmemory connects.",
});
