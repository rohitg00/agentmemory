export const catalogTools = [
  {
    name: "list_agents",
    description: "List supported AgentMemory clients and their IDs to choose a setup guide.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_agent_setup",
    description: "Get connection instructions and a verification step for one AgentMemory client. No commands are run.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 64,
          description: "Client ID from list_agents, such as codex or claude-code.",
        },
      },
      required: ["id"] as string[],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
] as const;
