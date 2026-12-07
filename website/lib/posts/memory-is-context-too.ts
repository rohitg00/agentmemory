import type { Post } from "../research";
import { REPO_URL } from "../site";

const LETTER = "https://interoperable-context.org/letter";
const SPEC = `${REPO_URL}/blob/main/docs/spec/portable-agent-memory.md`;
const AGENT_FILE = "https://github.com/letta-ai/agent-file";
const MCP_MEMORY = "https://github.com/modelcontextprotocol/servers/tree/main/src/memory";
const src = (path: string) => `${REPO_URL}/blob/main/${path}`;
const tree = (path: string) => `${REPO_URL}/tree/main/${path}`;

export const MEMORY_IS_CONTEXT_TOO: Post = {
  slug: "memory-is-context-too",
  title: "Memory is context too",
  dek: "The Interoperable Context letter makes instructions, skills and plugins portable across agents and leaves memory out. Memory is what a new agent needs most, and it can move with the user without leaving the user's control.",
  date: "2026-12-08",
  order: 3,
  categories: ["research"],
  author: "rohit-ghumare",
  tags: ["interoperable context", "portability", "memory format", "MCP", "AGENTS.md", "agentmemory"],
  body: [
    {
      kind: "p",
      text: "On December 7, 2026, OpenAI, Notion, Microsoft and NVIDIA published a letter called Interoperable Context[^1]. It asks that people be able to move their context from one agent to another, names four standards that already help, and invites other companies to a working group for new ones. I agree with most of it. This post is about the one kind of context it sets aside.",
    },
    {
      kind: "p",
      text: "agentmemory is not part of the letter, and nothing here suggests its signatories have looked at agentmemory or agree with this post.",
    },
    { kind: "h2", text: "What the letter says" },
    {
      kind: "p",
      text: "The letter describes context as \"our habits and preferences, the sources we trust, how we work\". It names MCP, AGENTS.md, Agent Skills and Agent Plugins as standards that \"already make it easier for users to reuse their context across agents\", and commits the signatories to adopt and extend existing standards and to develop new ones together[^1]. Then it draws a line:",
    },
    {
      kind: "quote",
      text: "Not all data needs to be interoperable: users and platforms may reasonably expect conversation histories, memories, personalization, and other internal states to be kept private within an agent or host platform.",
      cite: "Interoperable Context, December 7, 2026",
    },
    {
      kind: "p",
      text: "So memory is out of scope for now. The letter leaves room to revisit that: \"As new kinds of context emerge, we should consider making those interoperable too.\"",
    },
    { kind: "h2", text: "Their own example needs memory" },
    {
      kind: "p",
      text: "One of the benefits the letter lists is this: \"An engineering team can adopt a new coding agent that already knows how to work with the codebase.\"[^1]",
    },
    {
      kind: "p",
      text: "Most of what it takes to work with a codebase is learned by working in it. Why the sync job retries three times. Which test is flaky and why nobody has deleted it. That the team tried a migration in March and backed it out, and what broke. An agent picks these up over many sessions, and they are what a coding agent's memory holds.",
    },
    {
      kind: "p",
      text: "AGENTS.md and skills carry instructions, written ahead of time by someone who knew what to write down. They do not carry what an agent learned while doing the work. A new agent that reads the old AGENTS.md knows the house rules and none of the history, which is the gap between an onboarding doc and a colleague who has been on the team for a year.",
    },
    { kind: "h2", text: "Private to one platform is one option of three" },
    {
      kind: "p",
      text: "The privacy concern is real. Memory holds things people would not put in a shared document: half-finished ideas, mistakes, names, a secret pasted by accident. It should not flow to every vendor by default.",
    },
    {
      kind: "p",
      text: "The letter offers two places for it: kept inside one platform, or shared the way a knowledge base is. There is a third. Memory can belong to the user: stored where the user decides, readable by the agents the user connects, and exported or deleted when the user says so. That makes memory portable for the user without sharing it with every vendor.",
    },
    {
      kind: "diagram",
      diagram: {
        title: "Where memory lives",
        panels: [
          {
            title: "Kept inside each platform",
            agents: ["Agent A", "Agent B", "Agent C"],
            stores: ["Memory A", "Memory B", "Memory C"],
            note: "Each agent learns on its own. Switching agents starts from zero.",
          },
          {
            title: "Owned by the user",
            agents: ["Agent A", "Agent B", "Agent C"],
            stores: ["Your memory, on your machine"],
            note: "One store the user controls. Each agent the user connects reads and writes it.",
          },
        ],
        caption: "First panel: the arrangement the letter keeps for memory, one private store per agent or platform. Second panel: the arrangement agentmemory uses, one store on the user's machine that every connected agent shares. Schematic, not a measurement.",
      },
    },
    { kind: "h2", text: "How agentmemory does it" },
    {
      kind: "p",
      text: "agentmemory is built on the third option. These are the parts that matter for portability.",
    },
    { kind: "h3", text: "One local server for many agents" },
    {
      kind: "p",
      text: "agentmemory runs one server on the user's machine. The REST API is at `http://localhost:3111` and binds to loopback by default, and every connected agent reads and writes the same store[^2]. `agentmemory connect` knows 22 agents today, including Claude Code, Codex, Cursor, Devin, Gemini CLI, Zed and OpenCode[^3].",
    },
    { kind: "h3", text: "Hooks and MCP" },
    {
      kind: "p",
      text: "Agents with lifecycle hooks, such as Claude Code, send each prompt and tool call to the server as an observation, so capture does not depend on the agent deciding to save something[^4]. Any agent that speaks MCP can search and save through `@agentmemory/mcp` or through the server's own Streamable HTTP endpoint[^2][^5].",
    },
    { kind: "h3", text: "Auth on by default" },
    {
      kind: "p",
      text: "On first start the server generates an API secret, writes it to a file with mode 0600, and local clients read it from there[^6]. Clients refuse to send the secret over plain HTTP to anything other than a loopback address, so a remote server has to be reached over HTTPS or through a tunnel[^7].",
    },
    { kind: "h3", text: "Export and import" },
    {
      kind: "p",
      text: "`GET /agentmemory/export` returns sessions, observations, memories, lessons and the other collections as one JSON document, and `POST /agentmemory/import` reads it back with a merge, replace or skip strategy. The export is stamped with the agentmemory version that wrote it, and import refuses versions it does not know[^8].",
    },
    { kind: "h3", text: "Forgetting" },
    {
      kind: "p",
      text: "Deleting a memory removes the record and its search entries and writes an audit entry with the reason[^9]. Lessons that decay to nothing are soft-deleted: the record stays with a `deleted` flag, and recall skips it[^10].",
    },
    { kind: "h2", text: "It already uses the four standards" },
    {
      kind: "p",
      text: "The four standards the letter names are how agentmemory reaches agents today. Each row links to the code on `main`.",
    },
    {
      kind: "table",
      caption: "Standards named in the letter and where agentmemory uses them",
      head: ["Standard", "What agentmemory ships", "Source"],
      rows: [
        [
          "MCP",
          "`@agentmemory/mcp`, a standalone MCP server; the running server also serves MCP over Streamable HTTP",
          `[packages/mcp](${tree("packages/mcp")})`,
        ],
        [
          "AGENTS.md",
          "`agentmemory connect` writes a memory guideline into AGENTS.md for agents that read it (Zed, Warp, OpenCode, Droid, DeepSeek Harness) and into the native rules file of other agents",
          `[src/cli/connect/guidelines.ts](${src("src/cli/connect/guidelines.ts")})`,
        ],
        [
          "Agent Skills",
          "17 skills, each a `SKILL.md`: recall, remember, forget, handoff and others",
          `[plugin/skills](${tree("plugin/skills")})`,
        ],
        [
          "Agent Plugins",
          "Plugin manifests for Claude Code, Codex, Devin, Cursor and OpenCode",
          `[plugin/.claude-plugin](${tree("plugin/.claude-plugin")}), [plugin/.codex-plugin](${tree("plugin/.codex-plugin")}), [plugin/.devin-plugin](${tree("plugin/.devin-plugin")}), [.cursor-plugin](${tree(".cursor-plugin")}), [plugin/opencode](${tree("plugin/opencode")})`,
        ],
      ],
    },
    {
      kind: "p",
      text: "Each standard moves a different piece. MCP moves the tools, AGENTS.md and skills move the instructions, and plugins move the install. The memory itself still sits in a format only agentmemory reads.",
    },
    { kind: "h2", text: "What is missing is a format for memory" },
    {
      kind: "p",
      text: "agentmemory's export is its own JSON, versioned by agentmemory's release number. Another memory tool could read it only by studying our code. It also does not carry forgetting. A deleted memory leaves an audit entry on the machine where it was deleted, and nothing in an export says it is gone. Import writes any record whose id is not already in the store, so importing an older export brings a deleted memory back[^8][^9].",
    },
    {
      kind: "p",
      text: "So we are drafting a format. Portable Agent Memory v0.1[^11] is a JSON document with a JSON Schema. At a high level it has:",
    },
    {
      kind: "list",
      items: [
        "An envelope that names the format version, the tool that produced the file and when.",
        "Record kinds: memories and lessons, with observations, sessions and relations as optional kinds.",
        "Provenance, so each record says where it came from.",
        "Tombstones, so a record the user forgot stays forgotten when the file moves to another tool.",
        "A redaction field that marks what was removed before export.",
        "`x-` extensions for tool-specific fields, which a reader that does not know them can ignore.",
      ],
    },
    {
      kind: "p",
      text: "It is a draft, and the details will change. We want them to change because people who build memory systems pushed on them, so comments and issues on the repository are welcome.",
    },
    {
      kind: "p",
      text: "There is prior art. Letta's Agent File (`.af`) is an open format for serializing a stateful agent, including its memory, model configuration and tool rules[^12]. The MCP reference memory server keeps memory as a local knowledge graph of entities, relations and observations[^13]. Portable Agent Memory is narrower than Agent File: memory only, without the model or tools, so that reading it does not depend on how the agent that wrote it works.",
    },
    { kind: "h2", text: "Memory belongs in the working group" },
    {
      kind: "p",
      text: "Of the context the letter describes, memory is the part a new agent cannot rebuild by reading files. Instructions can be rewritten in an afternoon. What the previous agent learned over months cannot, and it is what decides whether switching agents feels like a fresh start or a continuation.",
    },
    {
      kind: "p",
      text: "The letter is right that memory needs care. The care should come from the standard: the user holds the file, decides which agents read it, and can delete from it in a way that survives a move. We are offering the Portable Agent Memory draft to the Interoperable Context working group as a starting point.",
    },
  ],
  references: [
    { label: "Interoperable Context, letter from OpenAI, Notion, Microsoft and NVIDIA, December 7, 2026", href: LETTER },
    { label: "agentmemory README: local API on port 3111, loopback by default, one server shared by all agents", href: src("README.md") },
    { label: "agentmemory connect adapters, src/cli/connect/index.ts", href: src("src/cli/connect/index.ts") },
    { label: "agentmemory lifecycle hooks, src/hooks/", href: tree("src/hooks") },
    { label: "@agentmemory/mcp, packages/mcp", href: tree("packages/mcp") },
    { label: "Generated API secret, resolveWorkerSecret in src/index.ts", href: src("src/index.ts") },
    { label: "HTTPS or loopback rule for the secret, src/secret-store.ts", href: src("src/secret-store.ts") },
    { label: "mem::export and mem::import, src/functions/export-import.ts", href: src("src/functions/export-import.ts") },
    { label: "mem::governance-delete and its audit entry, src/functions/governance.ts", href: src("src/functions/governance.ts") },
    { label: "Lesson decay and soft delete, src/functions/lessons.ts", href: src("src/functions/lessons.ts") },
    { label: "Portable Agent Memory v0.1 (draft), docs/spec/portable-agent-memory.md", href: SPEC },
    { label: "Letta, Agent File (.af)", href: AGENT_FILE },
    { label: "Model Context Protocol, Knowledge Graph Memory Server", href: MCP_MEMORY },
  ],
  ps: `agentmemory is open source and runs on your machine. Read the [Portable Agent Memory draft](${SPEC}) and open an issue with what it gets wrong.`,
};
