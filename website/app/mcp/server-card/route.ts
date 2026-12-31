import { serverInfo } from "@/lib/catalog";
import { SITE_URL } from "@/lib/site";

const headers = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "Content-Type, If-None-Match",
  "access-control-expose-headers": "ETag",
  "cache-control": "public, max-age=3600",
};

export function GET() {
  return Response.json({
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    ...serverInfo,
    remotes: [{ type: "streamable-http", url: SITE_URL + "/mcp" }],
  }, { headers: { ...headers, "content-type": "application/mcp-server-card+json" } });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers });
}
