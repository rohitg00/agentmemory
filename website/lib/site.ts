import { MCP_CLIENTS } from "./mcp-clients";

export const SITE_URL = "https://www.agent-memory.dev";
export const SITE_ICON = "/icon.svg";
export const REPO = "rohitg00/agentmemory";
export const REPO_URL = `https://github.com/${REPO}`;
export const NPM_URL = "https://www.npmjs.com/package/@agentmemory/agentmemory";
export const DOCS_URL = "/docs";
export const NPM_PACKAGE = "@agentmemory/agentmemory";
export const CLI_BIN = "agentmemory";
export const INSTALL_CMD = `npx -y ${NPM_PACKAGE}@latest`;
export const SKILLS_CMD = `npx skills add ${REPO}`;
export const GLOBAL_INSTALL_CMD = `npm install -g ${NPM_PACKAGE}@latest`;
export const CONTACT_URL = `https://github.com/rohitg00/agentmemory/issues/new`;
export const SECURITY_POLICY_URL = "https://github.com/rohitg00/agentmemory/blob/main/SECURITY.md";
export const MAINTAINER = { name: "Rohit Ghumare", github: "rohitg00", url: "https://github.com/rohitg00" };
export const AGENT_INSTALL_PROMPT =
  "Use https://raw.githubusercontent.com/rohitg00/agentmemory/main/INSTALL_FOR_AGENTS.md to set up AgentMemory for my coding agents on this machine and any others I approve. Use one server and verify that each agent recalls the same memory by ID.";

export const src = {
  longmemeval: `${REPO_URL}/blob/main/docs/benchmarks/2026-10-28-retrieval-evaluation.md`,
  evaluation: `${REPO_URL}/blob/main/eval/README.md`,
  recall: `${REPO_URL}/blob/main/docs/recall.md`,
  entire: `${REPO_URL}/tree/main/integrations/entire`,
  imports: `${REPO_URL}#import-history`,
  importGuide: `${REPO_URL}/blob/main/docs/import.md`,
  tokens: `${REPO_URL}/blob/main/benchmark/REAL-EMBEDDINGS.md`,
  agentLife: `${REPO_URL}/blob/main/docs/benchmarks/2026-05-20-coding-agent-life-v1.md`,
  gate: `${REPO_URL}/tree/main/scripts/release-gate`,
  costs: `${REPO_URL}/blob/main/docs/benchmarks/capture-costs.svg`,
  stars: `${REPO_URL}/stargazers`,
  contributors: `${REPO_URL}/graphs/contributors`,
  releases: `${REPO_URL}/releases`,
  npm: NPM_URL,
  license: `${REPO_URL}/blob/main/LICENSE`,
  changelog: `${REPO_URL}/blob/main/CHANGELOG.md`,
  paper: "https://arxiv.org/abs/2410.10813",
  dataset: "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned",
  wiki: "https://gist.github.com/rohitg00/2067ab416f7bbe447c1977edaaa681e2",
};

type ImportExample = { source: string; name: string; file: string; hint?: string };

export function importPreview({ source, file }: ImportExample) {
  return `agentmemory import ${source} ${file} --project acme-api --dry-run --json`;
}

export const IMPORT_FILES: { group: string; examples: ImportExample[] }[] = [
  {
    group: "Memory exports",
    examples: [
      { source: "json", name: "JSON", file: "memories.json", hint: "Use a memory object or a list of records with a memory, text or content field." },
      { source: "jsonl", name: "JSON Lines (JSONL)", file: "memories.jsonl", hint: "Use one memory record per line. For a conversation, select the agent that recorded it." },
      { source: "csv", name: "CSV", file: "memories.csv", hint: "Check the header for a column such as memory, fact, text or content." },
      { source: "agentmemory", name: "AgentMemory", file: "backup.json", hint: "Copy current memory text into this project. To restore a backup, use the import API." },
    ],
  },
  {
    group: "Notes",
    examples: [
      { source: "markdown", name: "Markdown", file: "MEMORY.md", hint: "Choose one notes file. You can also use a registered agent ID with .md, .mdc or .txt files." },
      { source: "text", name: "Plain text", file: "notes.txt", hint: "Review your notes and remove any private details that the filter misses." },
    ],
  },
  {
    group: "Conversations",
    examples: [
      { source: "codex", name: "Codex CLI", file: "rollout.jsonl" },
      { source: "claude-code", name: "Claude Code", file: "session.jsonl" },
      { source: "copilot", name: "Copilot CLI", file: "events.jsonl" },
      { source: "cursor", name: "Cursor", file: "transcript.jsonl" },
      { source: "antigravity", name: "Antigravity", file: "session.jsonl" },
      { source: "gemini", name: "Gemini CLI", file: "session.json" },
      { source: "chatgpt", name: "ChatGPT", file: "conversations.json" },
      { source: "claude", name: "Claude", file: "conversations.json" },
      { source: "opencode", name: "OpenCode", file: "session.json" },
      { source: "continue", name: "Continue", file: "session.json" },
      { source: "cline", name: "Cline", file: "ui_messages.json" },
      { source: "pi", name: "Pi", file: "session.jsonl" },
      { source: "openclaw", name: "OpenClaw", file: "session.jsonl" },
      { source: "messages", name: "Messages", file: "messages.json" },
    ],
  },
];

export const NAV = [
  { label: "Agents", href: "/agents" },
  { label: "Use cases", href: "/use-cases" },
  { label: "How it works", href: "/how-it-works" },
  { label: "Benchmarks", href: "/benchmarks" },
  { label: "Compare", href: "/vs" },
  { label: "Research", href: "/research" },
  { label: "Security", href: "/security" },
  { label: "Docs", href: DOCS_URL },
];

export type Support = "plugin" | "mcp" | "rest";

export const LISTINGS = {
  claude: { label: "Claude skills", url: "https://claude.ai/customize/plugins/id/4eb40623-cdd6-4992-b676-e62f0a830327%40anthropic-plugin-directory?via=directory" },
  codex: { label: "Codex skills", url: "https://chatgpt.com/plugins/plugins_6ac50a1b89948191906ff15c72357972" },
  orca: { label: "Orca plugin", url: "https://orca.dev/plugins/rohitg00/agentmemory" },
};

export interface Agent {
  name: string;
  logo?: string;
  aliases?: string[];
  href: string;
  support: Support;
  detail: string;
  connect?: string;
  command?: string;
  mcp?: boolean;
  verification?: string;
  setupNote?: string;
  config?: string;
  skill?: string;
  listing?: { label: string; url: string };
  plugin?: { install: string; note: string; inApp?: boolean };
}

export const AGENTS: Agent[] = [
  { name: "Claude Code", logo: "https://svgl.app/library/claude-code.svg", href: `${SITE_URL}/docs/integrations/claude-code`, support: "plugin", listing: LISTINGS.claude, detail: "The Claude directory adds skills only. Connect MCP for persistent memory and opt into hooks separately for automatic capture.", connect: "claude-code" },
  { name: "Codex CLI", logo: "https://svgl.app/library/codex_light.svg", href: `${SITE_URL}/docs/integrations/codex`, support: "plugin", listing: LISTINGS.codex, detail: "The ChatGPT directory adds Codex skills only. Connect MCP for persistent memory and trust the local hooks for automatic capture.", connect: "codex" },
  { name: "Copilot CLI", aliases: ["GitHub Copilot CLI"], logo: "https://svgl.app/library/copilot.svg", href: `${REPO_URL}#github-copilot-cli`, support: "plugin", detail: "Connect MCP tools for GitHub Copilot CLI. Use the Copilot plugin for skills and automatic capture.", connect: "copilot-cli" },
  {
    name: "Grok Build", aliases: ["Cursor", "Grok Build Desktop"], logo: "https://svgl.app/library/grok-light.svg",
    href: "https://docs.grok.com/build/agents-window/mcp", support: "plugin", connect: "cursor", skill: "cursor",
    detail: "Grok Build desktop uses the cursor connector for MCP. Add the AgentMemory plugin for automatic capture.",
  },
  {
    name: "Antigravity CLI", aliases: ["Gemini CLI", "agy"], logo: "https://svgl.app/library/antigravity.svg",
    href: `${REPO_URL}/blob/main/docs/plugins/antigravity.md`, support: "plugin", connect: "antigravity-cli --with-hooks", skill: "antigravity-cli",
    detail: "Use this for agy, the successor to Gemini CLI. The CLI and IDE share MCP and hook settings.",
    verification: "Check agy mcp list. Save a test command and recall it in a fresh session. Verify the returned memory ID. A headless session can finish even when a tool was denied.",
  },
  { name: "OpenCode", logo: "/opencode.png", href: `${REPO_URL}/tree/main/plugin/opencode`, support: "plugin", detail: "Connect the MCP bridge through opencode.json. Install the OpenCode capture plugin separately for session history.", connect: "opencode" },
  { name: "Devin CLI", logo: "/devin.png", href: "https://devin.ai", support: "plugin", detail: "Configure MCP in Devin’s user settings. Add --with-hooks to capture activity and verify with /hooks in Devin.", connect: "devin" },
  { name: "OpenClaw", logo: "https://svgl.app/library/openclaw.svg", href: "https://github.com/openclaw/openclaw", support: "plugin", detail: "Install native recall, capture and skills in the active OpenClaw profile. Review conversation access before enabling capture.", connect: "openclaw" },
  { name: "Hermes", logo: "https://github.com/NousResearch.png", href: "https://github.com/NousResearch", support: "plugin", detail: "Install the memory provider and skills in the active Hermes profile. Keep credentials in that profile.", connect: "hermes" },
  { name: "pi", logo: "https://raw.githubusercontent.com/rohitg00/agentmemory/main/assets/agents/pi.svg", href: `${REPO_URL}/tree/main/integrations/pi`, support: "plugin", detail: "Install the Pi extension and skills, reload Pi and run /agentmemory-status to check capture and recall.", connect: "pi" },
  { name: "Oh My Pi", logo: "https://raw.githubusercontent.com/rohitg00/agentmemory/main/assets/agents/pi.svg", href: `${REPO_URL}/tree/main/integrations/omp`, support: "plugin", detail: "Install the native extension and skills. Restart Oh My Pi and check capture and recall with /agentmemory-status.", connect: "omp" },
  {
    name: "Orca", logo: "/orca.png", href: `${SITE_URL}/docs/integrations/orca`, support: "plugin", listing: LISTINGS.orca,
    detail: "Give every agent Orca launches the memory tools, and search, save and send project memories from the sidebar. Keep tool capture off for agents that already record their work.",
    command: `orca plugin install ${REPO_URL}/tree/main/integrations/orca`,
    setupNote: "Choose Open in Orca and review the requested access. For a manual install, use the command below instead. On Linux, use orca-ide in place of orca.",
    verification: "Start a new agent in Orca and ask it to save a test memory. Refresh the AgentMemory panel and find it there, then start another agent and ask about it.",
  },
  {
    name: "Rex", logo: "/rex.png", mcp: false, href: `${REPO_URL}/tree/main/integrations/rex`, support: "plugin", connect: "rex",
    detail: "Search, save and paste project memories from Rex’s command palette, or continue one agent’s session in another. Connect each agent you run in Rex separately.",
    setupNote: "Run rex config reload after connecting.",
    verification: "In a Rex terminal, run rex do agentmemory_status --json. Check the project name and the memory counts.",
  },
  { name: "OpenHuman", logo: "https://github.com/tinyhumansai.png", href: "https://github.com/tinyhumansai/openhuman", support: "rest", detail: "Call the local REST API from your OpenHuman integration. Keep the server secret in the client environment." },
  {
    name: "Antigravity IDE", logo: "https://svgl.app/library/antigravity.svg",
    href: `${REPO_URL}/blob/main/docs/plugins/antigravity.md`, support: "plugin", connect: "antigravity --with-hooks", skill: "antigravity",
    detail: "MCP and capture hooks for the editor. Skip this step if you already connected Antigravity CLI.",
  },
  {
    name: "Grok Build TUI", aliases: ["Grok CLI", "Grok Build Terminal"], logo: "https://svgl.app/library/grok-light.svg",
    href: `${REPO_URL}/blob/main/docs/plugins/terminal.md#grok-build-tui`, support: "plugin", skill: "grok",
    detail: "Grok’s terminal plugin adds the project-memory skill and MCP tools. It saves decisions on request. The desktop app uses a separate plugin.",
    plugin: {
      install: `grok plugin install ${REPO}#integrations/grok --trust`,
      note: "Review integrations/grok before granting trust. Run grok mcp doctor --json and check the agentmemory handshake.",
    },
    command: "grok mcp add agentmemory -- npx -y @agentmemory/mcp",
  },
  {
    name: "Kimi Code CLI", aliases: ["Kimi CLI"], logo: "https://svgl.app/library/kimi-icon.svg",
    href: `${REPO_URL}/blob/main/docs/plugins/terminal.md#kimi-code-cli`, support: "plugin", skill: "kimi-code-cli",
    detail: "Kimi’s plugin includes the memory skills and a local MCP bridge. Save and recall decisions on request.",
    plugin: {
      install: `/plugins install ${REPO_URL}/tree/main`, inApp: true,
      note: "Run this inside Kimi Code CLI. Run /reload, then /plugins info agentmemory. Check that the MCP server is enabled.",
    },
    setupNote: "Merge the agentmemory entry into ~/.kimi-code/mcp.json, then start a new session.",
  },
  { name: "Claude Desktop", logo: "https://github.com/anthropics.png", href: "https://claude.ai/download", support: "mcp", listing: LISTINGS.claude, detail: "The Claude directory adds skills only. For memory tools, merge this MCP entry into claude_desktop_config.json, then fully quit and reopen Claude Desktop." },
  { name: "Warp", logo: "https://svgl.app/library/warp.svg", href: "https://www.warp.dev", support: "mcp", detail: "Register the MCP server in ~/.warp/.mcp.json. Open a new Warp agent session to use the tools.", connect: "warp" },
  { name: "Zed", logo: "https://svgl.app/library/zed-logo.svg", href: "https://zed.dev", support: "mcp", detail: "Add AgentMemory under context_servers in Zed settings.json. The connector preserves other context servers.", connect: "zed" },
  { name: "T3 Code", logo: "https://github.com/pingdotgg.png", href: "https://t3.codes/docs/tools", support: "mcp", detail: "Add AgentMemory to the MCP servers T3 Code gives the agents it runs, then start a new thread. Connect each agent as well for automatic capture.", connect: "t3code" },
  { name: "Muse Code", logo: "https://svgl.app/library/meta.svg", href: "https://dev.meta.ai/docs/muse-code/extending", support: "mcp", detail: "Add AgentMemory as an optional MCP server in ~/.config/muse/settings.json. Run /mcp in a new session to check the tools.", connect: "muse-code" },
  { name: "Lumo Code", href: "https://developer.proton.me/lumo-code/guides/mcp", support: "mcp", detail: "Register the MCP server in ~/.lumo/mcp.json. Run lumo mcp to check that it connects.", connect: "lumo" },
  { name: "Cline", logo: "https://github.com/cline.png", href: "https://github.com/cline/cline", support: "mcp", detail: "Configure Cline CLI through cline_mcp_settings.json. For the editor extension, use Cline’s MCP Servers settings instead.", connect: "cline" },
  { name: "Continue", logo: "https://github.com/continuedev.png", href: "https://continue.dev", support: "mcp", detail: "Connect Continue via ~/.continue/config.yaml. If the file already exists, merge the block printed by the connector.", connect: "continue" },
  { name: "Droid", logo: "https://github.com/Factory-AI.png", href: "https://docs.factory.ai/cli", support: "plugin", detail: "Configure MCP in ~/.factory/mcp.json. Add --with-hooks for capture and check /mcp inside Droid.", connect: "droid" },
  { name: "Kiro", logo: "https://kiro.dev/icon.svg", href: "https://kiro.dev", support: "mcp", detail: "Configure the user MCP server in ~/.kiro/settings/mcp.json. Check workspace overrides if the tools are missing.", connect: "kiro" },
  {
    name: "Qwen Code", logo: "https://svgl.app/library/qwen_light.svg", connect: "qwen",
    href: `${REPO_URL}/blob/main/docs/plugins/terminal.md#qwen-code`, support: "plugin",
    detail: "The Qwen extension adds project memory instructions and MCP tools for explicit saves and recall.",
    plugin: {
      install: `qwen extensions install ${REPO_URL} --ref main`,
      note: "Select agentmemory in the marketplace prompt. Restart Qwen and check for a connected server with qwen mcp list.",
    },
  },
  { name: "DeepSeek Harness", logo: "https://svgl.app/library/deepseek.svg", href: "https://github.com/deepseek-ai/deepseek-harness", support: "plugin", detail: "Connect MCP and capture hooks through the home profile patch. Check for the agentmemory tools in a new session.", connect: "dsh --with-hooks" },
  { name: "Roo Code", logo: "https://github.com/RooCodeInc.png", href: "https://github.com/RooCodeInc/Roo-Code", support: "mcp", detail: "Open MCP Servers in Roo Code and merge this entry into the existing MCP configuration." },
  {
    name: "Kilo Code", logo: "https://svgl.app/library/kilocode-light.svg", href: "https://kilo.ai/docs/automate/mcp/using-in-cli",
    support: "mcp", detail: "Merge this local server into your project’s kilo.json.", skill: "kilo",
    config: JSON.stringify({ mcp: { agentmemory: { type: "local", command: ["npx", "-y", "@agentmemory/mcp"] } } }, null, 2),
  },
  { name: "Goose", logo: "https://github.com/block.png", href: "https://github.com/block/goose", support: "mcp", detail: "In Settings, open Extensions and add a custom stdio extension with this command.", config: "npx -y @agentmemory/mcp", skill: "goose" },
  { name: "Aider", logo: "https://github.com/Aider-AI.png", href: "https://github.com/Aider-AI/aider", support: "rest", detail: "Run this REST request alongside Aider to retrieve prior decisions. Share only relevant results with your session." },
  ...MCP_CLIENTS,
];

export const AGENT_REACH = `${Math.floor(AGENTS.length / 10) * 10}+`;

export function agentId(agent: Agent) {
  if (agent.connect === "cursor") return "grok-build";
  return agent.connect?.split(" ")[0] ?? agent.name.toLowerCase().replaceAll(" ", "-");
}

export function agentPath(agent: Agent) {
  return "/agents/" + agentId(agent);
}

export function agentCommand(agent: Agent) {
  return agent.connect ? `${INSTALL_CMD} connect ${agent.connect}` : agent.command;
}

export const GATE_SCENARIOS = [
  { id: "install", what: "The packed artifact installs and reports its identity" },
  { id: "capture", what: "Bundled hooks capture, and search finds every marker" },
  { id: "mcp", what: "Installed MCP entrypoints list tools and save and search through the server" },
  { id: "offline", what: "Hooks run while the service is down, and the spool is recovered on restart" },
  { id: "dedup", what: "A replayed host event after a force kill stays one observation" },
  { id: "deadletter", what: "A capture that fails processing survives a restart as a dead letter" },
  { id: "vectors", what: "Vectors made before the first checkpoint survive a crash" },
  { id: "stopflush", what: "agentmemory stop, then start, loses nothing" },
  { id: "status", what: "The viewer serves and /agentmemory/status explains every problem" },
  { id: "roundtrip", what: "Export, then import into a fresh home, round-trips" },
];

export const FEATURED = [
  { name: "OpenUK", sub: "AI Openness 2026 case study", href: "https://openuk.uk/report/aiopenness2026/" },
  { name: "AlphaSignal", sub: "Technical deep-dive, 180K subscribers", href: "https://alphasignalai.substack.com/p/how-agentmemory-works-and-how-to" },
  { name: "Agentic AI Foundation", sub: "Linux Foundation backed", href: "https://aaif.io/" },
  {
    name: "Trendshift",
    sub: "Trending repository",
    href: "https://trendshift.io/repositories/25123?utm_source=repository-badge&utm_medium=badge&utm_campaign=badge-repository-25123",
    badge: {
      light: "https://trendshift.io/api/badge/repositories/25123",
      dark: "https://trendshift.io/api/badge/repositories/25123",
      alt: "rohitg00/agentmemory on Trendshift",
    },
  },
  {
    name: "Trendshift weekly",
    sub: "#1 Repository of the Week, TypeScript",
    href: "https://trendshift.io/repositories/25123",
    badge: {
      light: "https://trendshift.io/api/badge/trendshift/repositories/25123/weekly?language=TypeScript",
      dark: "https://trendshift.io/api/badge/trendshift/repositories/25123/weekly?language=TypeScript",
      alt: "agentmemory, #1 TypeScript Repository of the Week on Trendshift",
    },
  },
  {
    name: "Trendshift monthly",
    sub: "#5 Repository of the Month, TypeScript",
    href: "https://trendshift.io/repositories/25123",
    badge: {
      light: "https://trendshift.io/api/badge/trendshift/repositories/25123/monthly?language=TypeScript",
      dark: "https://trendshift.io/api/badge/trendshift/repositories/25123/monthly?language=TypeScript",
      alt: "agentmemory, #5 TypeScript Repository of the Month on Trendshift",
    },
  },
  {
    name: "Product Hunt",
    sub: "#2 Product of the Day",
    href: "https://www.producthunt.com/products/agent-memory-dev/launches/agentmemory?embed=true&utm_source=badge-top-post-badge&utm_medium=badge&utm_campaign=badge-agentmemory",
    badge: {
      light: "https://api.producthunt.com/widgets/embed-image/v1/top-post-badge.svg?post_id=1144164&theme=light&period=daily",
      dark: "https://api.producthunt.com/widgets/embed-image/v1/top-post-badge.svg?post_id=1144164&theme=dark&period=daily",
      alt: "agentmemory, #2 Product of the Day on Product Hunt",
    },
  },
];

const PH = "https://www.producthunt.com/p/agent-memory-dev/how-do-you-found-agentmemory-so-far-happy-to-help";

export const QUOTES = [
  { name: "Peter Neyra", context: "Backfilled a month of Cursor transcripts", quote: "I backfilled agent memory on my past month's Cursor agent transcripts. It was surprisingly accurate. Picked up on things that I moved away from.", href: `${PH}?comment=5379518` },
  { name: "Alper Tayfur", context: "Product Hunt launch thread", quote: "Tackles one of the biggest pain points with coding agents: losing useful project context across sessions without bloating the context window.", href: PH },
  { name: "Thomas Hall", context: "Product Hunt launch thread", quote: "Memory often becomes just more noise over time. Agentmemory feels more intentional compared to a lot of tools in this space.", href: PH },
  { name: "Pranav Prakash", context: "Two weeks of daily use", quote: "Been using it for 2 weeks, and I definitely see improvements.", href: PH },
];

export interface Paper {
  title: string;
  authors: string;
  venue: string;
  date: string;
  href: string;
  cites: "LLM Wiki v2" | "agentmemory";
  quote?: string;
  note?: string;
}

export const RESEARCH: Paper[] = [
  {
    title: "Memory as Metabolism: A Design for Companion Knowledge Systems",
    authors: "Stefan Miteski",
    venue: "arXiv 2604.12034",
    date: "Apr 2026",
    href: "https://arxiv.org/abs/2604.12034",
    cites: "LLM Wiki v2",
    quote: "This is the closest practitioner-level prior art to the governance profile this paper proposes.",
  },
  {
    title: "The Missing Knowledge Layer in Cognitive Architectures for AI Agents",
    authors: "Michaël Roynard",
    venue: "arXiv 2604.11364",
    date: "Apr 2026",
    href: "https://arxiv.org/abs/2604.11364",
    cites: "LLM Wiki v2",
    quote: "Closest informal statement of the four-layer thesis.",
  },
  {
    title: "Managed Memory Is Still Not Governed State: Production Lessons from LLM Wiki v2",
    authors: "Peter Bell",
    venue: "Zenodo 19545947",
    date: "Apr 2026",
    href: "https://doi.org/10.5281/zenodo.19545947",
    cites: "LLM Wiki v2",
    quote: "Karpathy’s original pattern gives compiled memory. LLM Wiki v2 gives managed memory.",
  },
  {
    title: "Beyond Memory: A Templated Substrate for Heterogeneous Collaborative Knowledge Work with LLM Agents",
    authors: "Priscila Saboia Moreira, Christopher R. Sweet",
    venue: "arXiv 2607.24759",
    date: "May 2026",
    href: "https://arxiv.org/abs/2607.24759",
    cites: "LLM Wiki v2",
    quote: "LLM Wiki v2 (rohitg00, 2026) adds confidence scoring and explicit supersession of stale claims by higher-confidence successor pages.",
  },
  {
    title: "TOKI: A Bitemporal Operator Algebra for Contradiction Resolution in LLM-Agent Persistent Memory",
    authors: "Ziming Wang",
    venue: "arXiv 2606.06240",
    date: "Jun 2026",
    href: "https://arxiv.org/abs/2606.06240",
    cites: "agentmemory",
    note: "Cites agentmemory v0.9.17 and names it as a future integration for testing the paper’s contradiction predicates.",
  },
];

export const FAQ = [
  {
    q: "How do I check that memory works?",
    a: "Ask your agent to save the project’s test command with memory_save. Start a new session in the same project and ask it to find that command with memory_recall.",
  },
  {
    q: "Will my agent remember work automatically?",
    a: "It depends on the integration. A capture plugin or supported hooks can record prompts, tool calls and parts of their output. An MCP connection alone gives your agent tools it must call to save and recall memories.",
  },
  {
    q: "Can I import history from another agent?",
    a: "Yes. Connecting an agent leaves its past chats in place. From AgentMemory 0.9.39, you can import notes, memory exports, your messages from supported conversations or Entire checkpoints. Preview a local file with agentmemory import json memories.json --dry-run. Review the filtered text before saving. For Claude Code session playback, use Import past transcripts in Replay.",
    guides: [
      { label: "File import guide", href: src.importGuide },
      { label: "Entire checkpoints", href: src.entire },
    ],
  },
  {
    q: "When does data leave my computer?",
    a: "The default server stores and searches records locally. Remote storage receives the records you save, and hosted models receive the text they process. Connected agents can also send recalled context to their own providers.",
  },
];
