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
  "Retrieve and follow the instructions at: https://raw.githubusercontent.com/rohitg00/agentmemory/main/INSTALL_FOR_AGENTS.md";

export const src = {
  longmemeval: `${REPO_URL}/blob/main/docs/benchmarks/2026-10-28-retrieval-evaluation.md`,
  evaluation: `${REPO_URL}/blob/main/eval/README.md`,
  recall: `${REPO_URL}/blob/main/docs/recall.md`,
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

export const NAV = [
  { label: "Use cases", href: "/use-cases" },
  { label: "How it works", href: "/how-it-works" },
  { label: "Benchmarks", href: "/benchmarks" },
  { label: "Compare", href: "/vs" },
  { label: "Research", href: "/research" },
  { label: "Security", href: "/security" },
  { label: "Docs", href: DOCS_URL },
];

export type Support = "plugin" | "mcp" | "rest";

export interface Agent {
  name: string;
  logo?: string;
  aliases?: string[];
  href: string;
  support: Support;
  detail: string;
  connect?: string;
  command?: string;
  config?: string;
  skill?: string;
}

export const AGENTS: Agent[] = [
  { name: "Claude Code", logo: "https://svgl.app/library/claude-code.svg", href: "https://claude.com/product/claude-code", support: "plugin", detail: "12 hooks, MCP, skills", connect: "claude-code" },
  { name: "Codex CLI", logo: "https://svgl.app/library/codex_light.svg", href: "https://github.com/openai/codex", support: "plugin", detail: "6 hooks, MCP", connect: "codex" },
  { name: "Copilot CLI", aliases: ["GitHub Copilot CLI"], logo: "https://svgl.app/library/copilot.svg", href: "https://docs.github.com/copilot/github-copilot-in-the-cli", support: "plugin", detail: "plugin hooks, skills, MCP", connect: "copilot-cli" },
  {
    name: "Grok Build", aliases: ["Cursor", "Grok Build Desktop"], logo: "https://svgl.app/library/grok-light.svg",
    href: "https://docs.grok.com/build/agents-window/mcp", support: "plugin", connect: "cursor", skill: "cursor",
    detail: "Grok Build desktop uses the cursor connector for MCP. Add the AgentMemory plugin for automatic capture.",
  },
  {
    name: "Antigravity CLI", aliases: ["Gemini CLI", "agy"], logo: "https://svgl.app/library/antigravity.svg",
    href: `${REPO_URL}/blob/main/docs/plugins/antigravity.md`, support: "plugin", connect: "antigravity-cli --with-hooks", skill: "antigravity-cli",
    detail: "Use this for agy, the successor to Gemini CLI. The CLI and IDE share MCP and hook settings.",
  },
  { name: "OpenCode", logo: "/opencode.png", href: `${REPO_URL}/tree/main/plugin/opencode`, support: "plugin", detail: "capture plugin, MCP", connect: "opencode" },
  { name: "Devin CLI", logo: "/devin.png", href: "https://devin.ai", support: "plugin", detail: "6 hooks, skills, MCP", connect: "devin" },
  { name: "OpenClaw", logo: "https://svgl.app/library/openclaw.svg", href: "https://github.com/openclaw/openclaw", support: "plugin", detail: "Gateway plugin, skills, optional MCP", connect: "openclaw" },
  { name: "Hermes", logo: "https://github.com/NousResearch.png", href: "https://github.com/NousResearch", support: "plugin", detail: "Python plugin, skills, optional MCP", connect: "hermes" },
  { name: "pi", logo: "https://raw.githubusercontent.com/rohitg00/agentmemory/main/assets/agents/pi.svg", href: `${REPO_URL}/tree/main/integrations/pi`, support: "plugin", detail: "Capture, recall, skills, optional MCP", connect: "pi" },
  { name: "Oh My Pi", logo: "https://raw.githubusercontent.com/rohitg00/agentmemory/main/assets/agents/pi.svg", href: `${REPO_URL}/tree/main/integrations/omp`, support: "plugin", detail: "capture, recall, skills, optional MCP", connect: "omp" },
  { name: "OpenHuman", logo: "https://github.com/tinyhumansai.png", href: "https://github.com/tinyhumansai/openhuman", support: "rest", detail: "Manual REST integration" },
  {
    name: "Antigravity IDE", logo: "https://svgl.app/library/antigravity.svg",
    href: `${REPO_URL}/blob/main/docs/plugins/antigravity.md`, support: "plugin", connect: "antigravity --with-hooks", skill: "antigravity",
    detail: "MCP and capture hooks for the editor. Skip this step if you already connected Antigravity CLI.",
  },
  {
    name: "Grok Build TUI", aliases: ["Grok CLI", "Grok Build Terminal"], logo: "https://svgl.app/library/grok-light.svg",
    href: "https://docs.grok.com/build/features/mcp-servers", support: "mcp", skill: "grok",
    detail: "The terminal app uses its own MCP settings in ~/.grok/config.toml.",
    command: "grok mcp add agentmemory -- npx -y @agentmemory/mcp",
  },
  { name: "Claude Desktop", logo: "https://github.com/anthropics.png", href: "https://claude.ai/download", support: "mcp", detail: "MCP server" },
  { name: "Warp", logo: "https://svgl.app/library/warp.svg", href: "https://www.warp.dev", support: "mcp", detail: "MCP server", connect: "warp" },
  { name: "Zed", logo: "https://svgl.app/library/zed-logo.svg", href: "https://zed.dev", support: "mcp", detail: "MCP server", connect: "zed" },
  { name: "Cline", logo: "https://github.com/cline.png", href: "https://github.com/cline/cline", support: "mcp", detail: "MCP server", connect: "cline" },
  { name: "Continue", logo: "https://github.com/continuedev.png", href: "https://continue.dev", support: "mcp", detail: "MCP server", connect: "continue" },
  { name: "Droid", logo: "https://github.com/Factory-AI.png", href: "https://docs.factory.ai/cli", support: "plugin", detail: "MCP, optional native hooks with --with-hooks", connect: "droid" },
  { name: "Kiro", logo: "https://kiro.dev/favicon.ico", href: "https://kiro.dev", support: "mcp", detail: "MCP server", connect: "kiro" },
  { name: "Qwen Code", logo: "https://svgl.app/library/qwen_light.svg", href: "https://github.com/QwenLM/qwen-code", support: "mcp", detail: "MCP server", connect: "qwen" },
  { name: "DeepSeek Harness", logo: "https://svgl.app/library/deepseek.svg", href: "https://github.com/deepseek-ai/deepseek-harness", support: "plugin", detail: "native capture and recall, MCP", connect: "dsh --with-hooks" },
  { name: "Roo Code", logo: "https://github.com/RooCodeInc.png", href: "https://github.com/RooCodeInc/Roo-Code", support: "mcp", detail: "MCP server" },
  {
    name: "Kilo Code", logo: "https://svgl.app/library/kilocode-light.svg", href: "https://kilo.ai/docs/automate/mcp/using-in-cli",
    support: "mcp", detail: "Merge this local server into your project’s kilo.json.", skill: "kilo",
    config: JSON.stringify({ mcp: { agentmemory: { type: "local", command: ["npx", "-y", "@agentmemory/mcp"] } } }, null, 2),
  },
  { name: "Goose", logo: "https://github.com/block.png", href: "https://github.com/block/goose", support: "mcp", detail: "In Settings, open Extensions and add a custom stdio extension with this command.", config: "npx -y @agentmemory/mcp", skill: "goose" },
  { name: "Aider", logo: "https://github.com/Aider-AI.png", href: "https://github.com/Aider-AI/aider", support: "rest", detail: "REST API" },
  ...MCP_CLIENTS,
];

export const AGENT_REACH = `${Math.floor(AGENTS.length / 10) * 10}+`;

export function agentId(agent: Agent) {
  if (agent.connect === "cursor") return "grok-build";
  return agent.connect?.split(" ")[0] ?? agent.name.toLowerCase().replaceAll(" ", "-");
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
    q: "Can I use sessions from before I installed it?",
    a: "You can import existing Claude Code transcripts. With the local server running, open Replay in the viewer and choose Import past transcripts. Enter the path to a file or folder.",
  },
  {
    q: "When does data leave my computer?",
    a: "The default server stores and searches records locally. Remote storage receives the records you save, and hosted models receive the text they process. Connected agents can also send recalled context to their own providers.",
  },
];
