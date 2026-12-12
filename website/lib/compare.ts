import { REPO_URL } from "@/lib/site";

export const CHECKED_ON = "2026-12-12";

export const ROWS = [
  { key: "deployment", label: "Deployment" },
  { key: "capture", label: "Capture" },
  { key: "retrieval", label: "Retrieval" },
  { key: "storage", label: "Storage" },
  { key: "integrations", label: "Integrations" },
  { key: "license", label: "License" },
] as const;

export type RowKey = (typeof ROWS)[number]["key"];
export type Fact = { value: string; src: string };
export type Tool = {
  name: string;
  focus: string;
  rows: Record<RowKey, Fact>;
};

export interface Competitor extends Tool {
  slug: string;
  docs: string;
  scenario: string;
  chooseUs: string;
  chooseThem: string;
}

const project = REPO_URL + "#readme";
const mem0 = "https://docs.mem0.ai/open-source/overview";
const supermemory = "https://supermemory.ai/docs/self-hosting/overview";
const hindsight = "https://github.com/hindsightai/hindsight";
const graphiti = "https://github.com/getzep/graphiti";
const claudeMem = "https://docs.claude-mem.ai/introduction";
const letta = "https://github.com/letta-ai/letta-code";
const memfs = "https://docs.letta.com/concepts/memfs";
const cognee = "https://github.com/topoteretes/cognee";
const cogneeCloud = "https://docs.cognee.ai/cognee-cloud/overview";

export const AGENTMEMORY: Tool = {
  name: "agentmemory",
  focus: "Sharing project history across agents",
  rows: {
    deployment: { value: "Local service or self-hosted with Docker and cloud templates", src: REPO_URL + "/tree/main/deploy" },
    capture: { value: "Hooks on supported agents, explicit writes over MCP or HTTP", src: "/agents" },
    retrieval: { value: "BM25 without a model, graph matches and optional vectors", src: REPO_URL + "#search" },
    storage: { value: "File-backed state by default, optional Redis", src: project },
    integrations: { value: "Agent plugins, MCP and JSON over HTTP from Python, Go, Rust or TypeScript", src: REPO_URL + "#programmatic-access" },
    license: { value: "Apache 2.0. You cover hosting and any model usage.", src: REPO_URL + "/blob/main/LICENSE" },
  },
};

export const COMPETITORS: Competitor[] = [
  {
    slug: "mem0",
    name: "Mem0",
    focus: "Personalizing apps for each user",
    docs: "https://docs.mem0.ai/introduction",
    scenario: "A customer changes their preferred language. Should the next support chat remember it, or should the next coding session explain how you implemented it?",
    chooseUs: "Keep the implementation, tests and decisions together when you hand a repository to another agent.",
    chooseThem: "Save preferences against user IDs and look them up from a product you already run.",
    rows: {
      deployment: { value: "In-process library, self-hosted server or managed platform", src: "https://github.com/mem0ai/mem0" },
      capture: { value: "Add messages through an SDK or use a coding agent plugin", src: "https://docs.mem0.ai/introduction" },
      retrieval: { value: "Search memories by query within a user’s history", src: "https://github.com/mem0ai/mem0" },
      storage: { value: "Local Qdrant and SQLite in the library, Postgres with pgvector in the server", src: mem0 },
      integrations: { value: "Python and JavaScript clients, API and agent plugins", src: "https://docs.mem0.ai/introduction" },
      license: { value: "Apache 2.0 library. Managed service available separately.", src: "https://github.com/mem0ai/mem0" },
    },
  },
  {
    slug: "supermemory",
    name: "Supermemory",
    focus: "Searching documents and user profiles",
    docs: supermemory,
    scenario: "Your agent needs the reason for an API change. Did the decision happen in a coding session or in a design document on a shared drive?",
    chooseUs: "Trace a change from the original prompt to the files touched and the lesson the agent saved.",
    chooseThem: "Bring documents from Drive or Notion into a hosted search API alongside user profiles.",
    rows: {
      deployment: { value: "Hosted platform or a local server binary", src: supermemory },
      capture: { value: "Document API on both editions, connected apps on the platform", src: supermemory },
      retrieval: { value: "Hybrid search and profiles within a namespace", src: supermemory },
      storage: { value: "Embedded graph and local embeddings on the self-hosted server", src: supermemory },
      integrations: { value: "SDKs for both editions, MCP and cloud connectors on the platform", src: supermemory },
      license: { value: "Proprietary server with a capped free local edition. Separate hosted plans.", src: supermemory },
    },
  },
  {
    slug: "hindsight",
    name: "Hindsight",
    focus: "Reasoning over past experiences",
    docs: "https://hindsight.ai/oss",
    scenario: "An export fails twice. Do you need the exact command and file behind the last fix, or an agent’s synthesis of failures across many runs?",
    chooseUs: "Open a session, replay its tool calls and bring a verified fix into another coding agent.",
    chooseThem: "Give an agent a memory bank and ask it to reflect on patterns across earlier experiences.",
    rows: {
      deployment: { value: "Embedded Python, self-hosted server or managed cloud", src: hindsight },
      capture: { value: "Retain content in a named memory bank or use an integration", src: hindsight },
      retrieval: { value: "Recall relevant memories or ask Reflect to synthesize an answer", src: hindsight },
      storage: { value: "PostgreSQL and a configured model for memory processing", src: hindsight },
      integrations: { value: "Python, Node.js and Go clients, MCP and agent integrations", src: hindsight },
      license: { value: "MIT project with separate cloud and enterprise options.", src: hindsight },
    },
  },
  {
    slug: "zep",
    name: "Zep",
    focus: "Governing context across a company",
    docs: "https://www.getzep.com/",
    scenario: "A team changes owners. You may need to find the commit that changed permissions or reconstruct the reporting structure at a point in time.",
    chooseUs: "Find the work behind a code change and carry its context across projects and sessions.",
    chooseThem: "Serve governed enterprise context to applications. For a graph you build yourself, evaluate Graphiti separately.",
    rows: {
      deployment: { value: "Managed cloud or deployment in your own VPC", src: "https://www.getzep.com/" },
      capture: { value: "Ingest application data into managed context graphs", src: graphiti },
      retrieval: { value: "Query context graphs that track changes over time", src: graphiti },
      storage: { value: "Zep’s managed graph database. Graphiti uses your own graph store.", src: graphiti },
      integrations: { value: "CLI and SDKs for Python, TypeScript and Go", src: graphiti },
      license: { value: "Commercial service. The separate Graphiti framework is Apache 2.0.", src: graphiti },
    },
  },
  {
    slug: "claude-mem",
    name: "claude-mem",
    focus: "Summarizing coding sessions",
    docs: claudeMem,
    scenario: "You reopen a repository after a week away. How much processing should happen between a tool call and the summary in your next session?",
    chooseUs: "Start with searchable captures without an LLM, then enable model features as you need them.",
    chooseThem: "Run an observer alongside your agent to condense observations and prepare the next session.",
    rows: {
      deployment: { value: "Local worker with a choice of observer providers", src: "https://github.com/thedotmack/claude-mem" },
      capture: { value: "Lifecycle hooks record tool use and prepare a session summary", src: claudeMem },
      retrieval: { value: "Full-text search with an optional semantic index", src: claudeMem },
      storage: { value: "SQLite for sessions and observations, optional Chroma index", src: claudeMem },
      integrations: { value: "Coding agent installer, hooks and MCP search tools", src: "https://github.com/thedotmack/claude-mem" },
      license: { value: "Apache 2.0 project. Observer provider costs vary.", src: "https://github.com/thedotmack/claude-mem" },
    },
  },
  {
    slug: "letta",
    name: "Letta",
    focus: "Running a persistent agent",
    docs: "https://docs.letta.com/",
    scenario: "A nightly job has to pick up where your laptop stopped. Should another agent retrieve your work, or should the same agent continue on a new machine?",
    chooseUs: "Keep your current agents and connect a scheduled worker to their project history over HTTP.",
    chooseThem: "Run a stateful agent whose identity, memory files and conversations move between machines.",
    rows: {
      deployment: { value: "Local backend, Letta Cloud or a self-hosted runtime", src: "https://docs.letta.com/" },
      capture: { value: "Agents edit their own memory files as they work", src: memfs },
      retrieval: { value: "Search memory files or keep selected context in the prompt", src: memfs },
      storage: { value: "Git-backed MemFS for agent memory and shared files", src: memfs },
      integrations: { value: "Letta Code CLI, Agent SDK, MCP and scheduled tasks", src: "https://docs.letta.com/" },
      license: { value: "Apache 2.0 Letta Code harness. Cloud services are separate.", src: letta },
    },
  },
  {
    slug: "cognee",
    name: "Cognee",
    focus: "Connecting knowledge across sources",
    docs: "https://docs.cognee.ai/",
    scenario: "A release depends on a decision scattered across a ticket, a conversation and a patch. Which of those sources should your system connect first?",
    chooseUs: "Start at the patch, inspect its coding session and keep the lessons available to the next agent.",
    chooseThem: "Model relationships across tickets, conversations and documents with a custom knowledge graph.",
    rows: {
      deployment: { value: "Local Python library, local UI or managed cloud", src: cogneeCloud },
      capture: { value: "Ingest documents and sessions with custom entity models", src: cognee },
      retrieval: { value: "Recall graph-linked passages with local or hosted models", src: cognee },
      storage: { value: "Local storage or managed PostgreSQL per cloud workspace", src: cogneeCloud },
      integrations: { value: "Python, CLI, local UI and MCP service", src: cognee },
      license: { value: "Apache 2.0 project with separate cloud workspaces.", src: cognee },
    },
  },
];

export function getCompetitor(slug: string) {
  return COMPETITORS.find((c) => c.slug === slug);
}
