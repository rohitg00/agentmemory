import type { Agent } from "./site";

const run = "npx -y @agentmemory/mcp";
const launch = { command: "npx", args: ["-y", "@agentmemory/mcp"] };
const json = (key = "mcpServers", fields: Record<string, string> = {}) =>
  JSON.stringify({ [key]: { agentmemory: { ...fields, ...launch } } }, null, 2);
const icon = (name: string) => `https://svgl.app/library/${name}.svg`;

// These clients launch the MCP bridge themselves. No AgentMemory adapter is required.
const clients: Omit<Agent, "support" | "connect">[] = [
  {
    name: "AiderDesk", href: "https://aiderdesk.dev/docs/agent-mode/mcp-servers",
    detail: "In Settings, open MCP Servers. Choose a project or Global, then select Add and paste the JSON.",
    config: json(), skill: "aider-desk",
  },
  {
    name: "Amazon Q Developer", logo: icon("amazon-q"), href: "https://docs.aws.amazon.com/amazonq/latest/qdeveloper-ug/mcp-ide.html",
    detail: "In the IDE chat, open Tools and add a stdio server. Enter npx as the command, then add -y and @agentmemory/mcp as separate arguments.",
    config: run,
  },
  {
    name: "Amp", href: "https://ampcode.com/docs/customize/mcp",
    detail: "Use the Amp CLI to register a local MCP server in your user settings.",
    command: `amp mcp add agentmemory -- ${run}`, skill: "amp",
  },
  {
    name: "AstrBot", logo: "https://github.com/AstrBotDevs.png", href: "https://docs.astrbot.app/en/use/mcp.html",
    detail: "In Extensions, add an MCP server using stdio. Enter npx as the command, then add -y and @agentmemory/mcp as separate arguments.",
    config: run, skill: "astrbot",
  },
  {
    name: "Augment Code", logo: "https://github.com/augmentcode.png", href: "https://docs.augmentcode.com/setup-augment/mcp",
    detail: "Open MCP in Augment settings and choose Import from JSON.",
    config: json(), skill: "augment",
  },
  {
    name: "BoltAI", href: "https://help.boltai.com/help/articles/3595143-mcp-servers-and-connectors",
    detail: "Add a local MCP server in BoltAI and import this configuration.",
    config: json(),
  },
  {
    name: "Code Studio", logo: "https://github.com/syncfusion.png", href: "https://help.syncfusion.com/code-studio/customization/mcp/customservers",
    detail: "In Settings, open MCP Servers and choose Custom Server. Add a server with Command (stdio).",
    config: run, skill: "codestudio",
  },
  {
    name: "CodeArts Agent", href: "https://support.huaweicloud.com/intl/en-us/usermanual-codeartsagent/codeartsagent_ug_0010.html",
    detail: "In Settings, open MCP and select Configure MCP. Merge this entry into mcp_settings.json.",
    config: json(), skill: "codearts-agent",
  },
  {
    name: "CodeBuddy", href: "https://www.codebuddy.ai/docs/cli/mcp",
    detail: "Add a user-level MCP server with the CodeBuddy CLI.",
    command: `codebuddy mcp add --scope user agentmemory -- ${run}`, skill: "codebuddy",
  },
  {
    name: "Command Code", href: "https://commandcode.ai/docs/mcp",
    detail: "Register the server from your terminal using the Command Code CLI.",
    command: `cmd mcp add agentmemory -- ${run}`, skill: "command-code",
  },
  {
    name: "Cortex Code", aliases: ["Snowflake", "CoCo"], logo: "https://github.com/snowflakedb.png",
    href: "https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-mcp",
    detail: "Merge this entry into ~/.snowflake/cortex/mcp.json for Cortex Code CLI.",
    config: json(), skill: "cortex",
  },
  {
    name: "Crush", logo: "https://github.com/charmbracelet.png", href: "https://crush.charm.land/integrations/mcps/",
    detail: "Add the server under mcp in your project’s crush.json.",
    config: json("mcp", { type: "stdio" }), skill: "crush",
  },
  {
    name: "Deep Agents Code", aliases: ["Deep Agents CLI", "LangChain"], logo: "https://github.com/langchain-ai.png",
    href: "https://docs.langchain.com/oss/deepagents/code/mcp-tools",
    detail: "Merge this entry into ~/.deepagents/.mcp.json. Run /mcp in a new session to inspect the tools.",
    config: json(), skill: "deepagents",
  },
  {
    name: "Dexto", logo: "https://github.com/truffle-ai.png", href: "https://cli.dexto.ai/docs/guides/configuring-dexto/mcpConfiguration",
    detail: "Add this server under mcpServers in your agent’s YAML configuration.",
    config: 'mcpServers:\n  agentmemory:\n    type: stdio\n    command: npx\n    args: ["-y", "@agentmemory/mcp"]', skill: "dexto",
  },
  {
    name: "Docker Agent", aliases: ["cagent"], logo: icon("docker"), href: "https://docs.docker.com/ai/docker-agent/tools/mcp/",
    detail: "Add this toolset to your agent in the YAML file. Run the agent on the same host as AgentMemory.",
    config: 'toolsets:\n  - type: mcp\n    command: npx\n    args: ["-y", "@agentmemory/mcp"]',
  },
  {
    name: "ForgeCode", logo: "https://github.com/antinomyhq.png", href: "https://forgecode.dev/docs/mcp/",
    detail: "In Settings, open Extensions, then MCP servers. Import the JSON configuration.",
    config: json(), skill: "forgecode",
  },
  {
    name: "IBM Bob", logo: icon("ibm"), href: "https://bob.ibm.com/docs/shell/configuration/mcp/mcp-bobshell",
    detail: "Merge this entry into ~/.bob/settings/mcp.json for Bob Shell.",
    config: json(), skill: "bob",
  },
  {
    name: "Jan", logo: "https://github.com/janhq.png", href: "https://docs.jan.ai/desktop/integrations/mcp-servers",
    detail: "In Settings, add an MCP server with STDIO transport. Enter npx as the command and -y and @agentmemory/mcp as separate arguments.",
    config: run,
  },
  {
    name: "Junie", aliases: ["JetBrains"], logo: icon("jetbrains"), href: "https://junie.jetbrains.com/docs/junie-cli-mcp-configuration.html",
    detail: "Merge this entry into ~/.junie/mcp/mcp.json for Junie CLI.",
    config: json(), skill: "junie",
  },
  {
    name: "LM Studio", logo: "https://github.com/lmstudio-ai.png", href: "https://lmstudio.ai/docs/app/mcp",
    detail: "Open the Program tab. Choose Install, then Edit mcp.json. Merge the server into mcpServers.",
    config: json(),
  },
  {
    name: "Mistral Vibe", logo: icon("mistral-ai_logo"), href: "https://docs.mistral.ai/vibe/code/cli/mcp-servers",
    detail: "Append this server to ~/.vibe/config.toml for Vibe Code CLI.",
    config: '[[mcp_servers]]\nname = "agentmemory"\ntransport = "stdio"\ncommand = "npx"\nargs = ["-y", "@agentmemory/mcp"]', skill: "mistral-vibe",
  },
  {
    name: "Neovate Code", logo: "https://github.com/neovateai.png", href: "https://neovateai.dev/en/docs/mcp",
    detail: "Register a local server with the Neovate CLI.",
    command: `neovate mcp add agentmemory -- ${run}`, skill: "neovate",
  },
  {
    name: "OpenHands CLI", logo: "https://github.com/OpenHands.png", href: "https://github.com/OpenHands/docs/blob/main/openhands/usage/cli/command-reference.mdx",
    detail: "Use a local OpenHands session that can reach your memory server.",
    command: "openhands mcp add agentmemory --transport stdio npx -- -y @agentmemory/mcp", skill: "openhands",
  },
  {
    name: "Pochi", logo: "https://github.com/TabbyML.png", href: "https://docs.getpochi.com/mcp/",
    detail: "Run “Pochi: Open MCP Server Settings” and merge the entry under mcp.",
    config: json("mcp"), skill: "pochi",
  },
  {
    name: "Qoder CLI", href: "https://docs.qoder.com/cli/mcp-servers",
    detail: "Add the server from your terminal. In Qoder, run /mcp reload.",
    command: `qoder mcp add agentmemory -- ${run}`, skill: "qoder",
  },
  {
    name: "Raycast", aliases: ["Raycast AI"], logo: icon("raycast"), href: "https://manual.raycast.com/ai/model-context-protocol",
    detail: "Run Install MCP Server in Raycast and choose Standard Input/Output. Enter npx as the command, then -y @agentmemory/mcp as the arguments. To import instead, save this JSON to a file and run Import MCP Servers. Then start agentmemory from Manage MCP Servers, because Raycast does not start an imported server.",
    config: json(),
  },
  {
    name: "Raycast Agents", logo: icon("raycast"), href: "https://manual.raycast.com/agents/connectors",
    detail: "In Settings, open MCP Connectors and choose Add Custom Connector. Paste this JSON into the form, or enter npx as the command and -y @agentmemory/mcp as the arguments.",
    config: json(),
  },
  {
    name: "Rovo CLI", aliases: ["Rovo Dev CLI"], logo: icon("atlassian"),
    href: "https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta",
    detail: "Run rovo mcp to edit ~/.rovo/mcp.json. Merge this entry into the existing file. On Rovo Dev CLI, acli rovodev mcp opens ~/.rovodev/mcp.json, which takes the same entry.",
    config: json("mcpServers", { transport: "stdio" }), skill: "rovodev",
  },
  {
    name: "Tabnine CLI", logo: "https://github.com/codota.png", href: "https://docs.tabnine.com/main/getting-started/tabnine-agent/mcp-intro-and-setup/mcp-server-config",
    detail: "Merge this entry into ~/.tabnine/agent/settings.json.",
    config: json(), skill: "tabnine-cli",
  },
  {
    name: "TRAE", href: "https://docs.trae.cn/ide_add-mcp-servers",
    detail: "Enable project MCP in Settings and add this entry to .trae/mcp.json.",
    config: json(), skill: "trae",
  },
  {
    name: "VS Code", aliases: ["Visual Studio Code", "GitHub Copilot"], logo: icon("vscode"),
    href: "https://code.visualstudio.com/docs/agents/reference/mcp-configuration",
    detail: "Merge this entry into .vscode/mcp.json. Start the server in the editor and check the tools in Copilot Chat.",
    config: json("servers", { type: "stdio" }), skill: "github-copilot",
  },
  {
    name: "Xum", aliases: ["Mux"], logo: "https://github.com/coder.png", href: "https://xum.cdr.dev/config/mcp-servers",
    detail: "In Settings, open MCP. Alternatively, merge this entry into ~/.xum/mcp.jsonc.",
    config: JSON.stringify({ servers: { agentmemory: run } }, null, 2),
  },
  {
    name: "Zencoder", href: "https://docs.zencoder.ai/features/mcp-deep-dive",
    detail: "In JetBrains, open Settings, then Tools, Zencoder and MCP Servers. Add a local server with the command below.",
    config: run, skill: "zencoder",
  },
];

export const MCP_CLIENTS: Agent[] = clients.map((client) => ({ ...client, support: "mcp" }));
