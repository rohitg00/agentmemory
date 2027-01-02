import { guideFor, start } from "./agent-guides";
import { catalogTools } from "./catalog-tools";
import { AGENTS, INSTALL_CMD, SITE_URL, agentId } from "./site";

export const clients = AGENTS.map((agent) => ({
  id: agentId(agent), name: agent.name, aliases: agent.aliases,
  url: `${SITE_URL}/api/agents/${agentId(agent)}`,
}));

export function setup(id: string) {
  const agent = AGENTS.find((item) => agentId(item) === id);
  if (agent) return { server: { command: INSTALL_CMD, note: start }, agent: guideFor(agent) };
}

export const serverInfo = {
  name: "dev.agent-memory/setup",
  title: "AgentMemory setup guides",
  description: "Read public client setup guides. This server cannot access personal memories or workspaces.",
  websiteUrl: SITE_URL + "/agents",
  version: "1.0.0",
};

const text = { type: "string" };
const url = { type: "string", format: "uri" };
const client = {
  id: catalogTools[1].inputSchema.properties.id,
  name: text, aliases: { type: "array", items: text }, url,
};
const step = {
  type: "object", required: ["type", "value", "note"],
  properties: { type: text, value: text, note: text },
};

export const agentsSchema = {
  type: "object", required: ["agents"],
  properties: {
    agents: { type: "array", items: { type: "object", properties: client, required: ["id", "name", "url"] } },
  },
};

export const setupSchema = {
  type: "object", required: ["server", "agent"],
  properties: {
    server: { type: "object", properties: { command: text, note: text }, required: ["command", "note"] },
    agent: {
      type: "object", required: ["id", "name", "url", "markdown", "description", "docs", "setup", "verify"],
      properties: {
        ...client, markdown: url, docs: url, description: text, verify: text, setup: step,
        listing: { type: "object", required: ["label", "url"], properties: { label: text, url } },
        mcpAlternative: step, optionalSkills: text, legacyGeminiExtension: text,
      },
    },
  },
};
