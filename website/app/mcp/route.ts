import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { agentsSchema, clients, serverInfo, setup, setupSchema } from "@/lib/catalog";
import { catalogTools } from "@/lib/catalog-tools";
import { catalogOrigin } from "@/lib/catalog-origin";

const [list, get] = catalogTools;
const listTool = { ...list, inputSchema: fromJsonSchema(list.inputSchema), outputSchema: fromJsonSchema(agentsSchema) };
const setupTool = {
  ...get, inputSchema: fromJsonSchema<{ id: string }>(get.inputSchema), outputSchema: fromJsonSchema(setupSchema),
};

function result(data: Record<string, unknown>) {
  return { structuredContent: data, content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

const handler = createMcpHandler(() => {
  const server = new McpServer(serverInfo, {
    instructions: "Use list_agents to find a client ID, then get_agent_setup for its setup and verification steps. These public guides need no credentials. Never send private tokens or memories.",
  });
  server.registerTool(list.name, listTool, () => result({ agents: clients }));
  server.registerTool(get.name, setupTool, ({ id }) => {
    const guide = setup(id);
    return guide ? result(guide) : {
      isError: true, content: [{ type: "text", text: "Unknown client. Use list_agents to find valid IDs." }],
    };
  });
  return server;
}, { maxRequestBodySize: 16384, maxSubscriptions: 0 });

export function POST(request: Request) {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== catalogOrigin(request)) return new Response(null, { status: 403 });
  return handler.fetch(request);
}
