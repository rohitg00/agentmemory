import { AGENTS, INSTALL_CMD, LISTINGS, REPO_URL, SITE_URL, SKILLS_CMD, agentCommand, agentId, agentPath, type Agent } from "./site";
import { MCP_JSON, MCP_SETUP, REST_CURL } from "./rest";

export const start = "Run once with Node.js 20 or newer. Skip this if AgentMemory is already running.";
const verify = "Ask your agent to save this project’s test command. Start a new session in the same project and ask which command to run.";
const legacyExtension = `gemini extensions install ${REPO_URL} --ref main`;

export function skillCommand(agent: Agent) {
  if (["hermes", "openclaw", "pi", "omp"].includes(agent.connect ?? "")) return;
  return agent.skill ? `${SKILLS_CMD} -a ${agent.skill}` : SKILLS_CMD;
}

function setupFor(agent: Agent) {
  const command = agentCommand(agent);
  if (agent.support === "rest") {
    return { type: "rest", value: REST_CURL, note: "Replace <secret> locally with your server secret. Keep it out of shared examples." };
  }
  if (command) {
    const note = agent.connect?.includes("--with-hooks")
      ? "This command enables capture hooks. Review the changes before you confirm."
      : "Skip this command if the agent already has an AgentMemory connection.";
    return { type: "terminal", value: command, note: agent.setupNote ?? note };
  }
  const note = agent.setupNote ?? (agent.config ? "Use agentmemory as the server name. Keep your existing servers." : MCP_SETUP);
  return { type: "configuration", value: agent.config ?? MCP_JSON, note };
}

export function guideFor(agent: Agent) {
  const url = SITE_URL + agentPath(agent);
  const direct = setupFor(agent);
  const plugin = agent.plugin;
  const id = agentId(agent);
  return {
    id, name: agent.name, aliases: agent.aliases, url, markdown: url + ".md",
    description: agent.detail, docs: agent.href, listing: agent.listing,
    setup: plugin ? { type: plugin.inApp ? "in-app" : "terminal", value: plugin.install, note: plugin.note } : direct,
    legacyGeminiExtension: id === "antigravity-cli" ? legacyExtension : undefined,
    mcpAlternative: plugin ? direct : undefined,
    optionalSkills: !plugin && (agent.connect || agent.skill) ? skillCommand(agent) : undefined,
    verify: agent.verification ?? (agent.support === "rest" ? "Check for a successful HTTP response. An empty result is valid." : verify),
  };
}

export const SETUP_API = [
  `- ${Object.values(LISTINGS).map(({ label, url }) => `[${label}](${url})`).join(" · ")}. The skills require a separate connection for persistent memory. Orca includes MCP tools.`,
  `- [Experimental Rust and Blood servers](${SITE_URL}/docs/guides/native-servers) and [optional vector scoring](${SITE_URL}/docs/resource-use#vector-scoring) require a source build. The npm quickstart runs Node.js.`,
  `- [Public setup API](${SITE_URL}/api/openapi.json). GET ${SITE_URL}/api/agents for client IDs, then GET ${SITE_URL}/api/agents/codex for a setup guide.`,
  `- [Setup MCP server card](${SITE_URL}/mcp/server-card). Configure \`${SITE_URL}/mcp\` for Streamable HTTP. Use \`list_agents\` and \`get_agent_setup\` there or on the homepage in browsers with WebMCP enabled.`,
  `- [Access guide](${SITE_URL}/auth.md). The setup tools need no credentials. Never send personal or workspace tokens to this site.`,
].join("\n");

export function directoryMarkdown() {
  return [
    "# AgentMemory setup guides", "",
    "Choose one connection per client. An MCP connection exposes tools. Automatic capture requires supported hooks or a capture plugin.", "",
    SETUP_API, "", "## Clients", "",
    ...AGENTS.map((agent) => `- [${agent.name}](${SITE_URL}${agentPath(agent)}.md): ${agent.detail}`),
    "", `[JSON catalog](${SITE_URL}/agents.json)`, "",
  ].join("\n");
}

export function guideMarkdown(agent: Agent) {
  const guide = guideFor(agent);
  const block = (value: string) => "\n```\n" + value + "\n```\n";
  return [
    `# AgentMemory for ${agent.name}`, "", guide.description, "",
    ...(guide.listing ? [`[Open ${guide.listing.label}](${guide.listing.url})`, ""] : []),
    "## Start the local server", "", start, block(INSTALL_CMD),
    `## Connect ${agent.name}`, "", guide.setup.note, block(guide.setup.value),
    ...(guide.mcpAlternative ? ["### MCP only", "", "Use this instead of the plugin. " + guide.mcpAlternative.note, block(guide.mcpAlternative.value)] : []),
    ...(guide.optionalSkills ? ["## Optional memory skills", "", "Skip this if your plugin includes skills.", block(guide.optionalSkills)] : []),
    ...(guide.legacyGeminiExtension ? ["## Legacy Gemini CLI only", "", "Use this extension only for the older gemini client.", block(guide.legacyGeminiExtension), "Alternatively, connect through MCP only.", block(`${INSTALL_CMD} connect gemini-cli`)] : []),
    "## Verify", "", guide.verify, "",
    `[Setup guide](${guide.url}) · [Client documentation](${guide.docs}) · [All agents](${SITE_URL}/agents.md)`, "",
  ].join("\n");
}
