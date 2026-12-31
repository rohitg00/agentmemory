import { agentsSchema, serverInfo, setupSchema } from "@/lib/catalog";
import { catalogTools } from "@/lib/catalog-tools";
import { SITE_URL } from "@/lib/site";

export const dynamic = "force-static";

function json(description: string, schema: object) {
  return { description, content: { "application/json": { schema } } };
}

const [list, get] = catalogTools;
const { description, ...id } = get.inputSchema.properties.id;

export function GET() {
  return Response.json({
    openapi: "3.1.0",
    info: { title: serverInfo.title, description: serverInfo.description, version: serverInfo.version },
    servers: [{ url: SITE_URL }],
    security: [],
    paths: {
      "/api/agents": {
        get: {
          operationId: list.name, summary: list.description,
          responses: { 200: json("Supported clients", agentsSchema) },
        },
      },
      "/api/agents/{id}": {
        get: {
          operationId: get.name, summary: get.description,
          parameters: [{ name: "id", in: "path", required: true, description, schema: id, example: "codex" }],
          responses: {
            200: json("Server and client setup", setupSchema),
            404: { description: "Unknown client ID. See /api/agents." },
          },
        },
      },
    },
  });
}
