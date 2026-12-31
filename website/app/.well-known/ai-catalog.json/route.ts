import { serverInfo } from "@/lib/catalog";
import { SITE_URL } from "@/lib/site";

export const dynamic = "force-static";

export function GET() {
  return Response.json({
    specVersion: "0.9",
    entries: [{
      identifier: "urn:air:agent-memory.dev:setup:mcp",
      displayName: serverInfo.title,
      type: "application/mcp-server-card+json",
      url: SITE_URL + "/mcp/server-card",
    }],
  }, { headers: { "content-type": "application/ai-catalog+json", "access-control-allow-origin": "*" } });
}
