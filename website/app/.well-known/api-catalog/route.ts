import { REPO_URL, SITE_URL } from "@/lib/site";

export const dynamic = "force-static";

const LOCAL_API = "http://localhost:3111/agentmemory";

const API_CATALOG = {
  linkset: [
    {
      anchor: `${SITE_URL}/.well-known/api-catalog`,
      item: [
        { href: LOCAL_API, title: "agentmemory REST API (self-hosted; runs on your machine)" },
        { href: `${LOCAL_API}/livez`, title: "Public liveness probe of your local agentmemory server (GET, no auth)" },
        { href: `${SITE_URL}/api/agents`, title: "AgentMemory setup guides (public, read-only)" },
        { href: `${SITE_URL}/mcp`, title: "Setup guides over Streamable HTTP MCP" },
      ],
    },
    {
      anchor: LOCAL_API,
      "service-desc": [{ href: `${SITE_URL}/openapi.json`, type: "application/json" }],
      "service-doc": [{ href: `${REPO_URL}#api`, type: "text/html" }],
    },
    {
      anchor: `${SITE_URL}/api/agents`,
      "service-desc": [{ href: `${SITE_URL}/api/openapi.json`, type: "application/json" }],
      "service-doc": [{ href: `${SITE_URL}/agents`, type: "text/html" }],
    },
    {
      anchor: `${SITE_URL}/mcp`,
      describedby: [{ href: `${SITE_URL}/mcp/server-card`, type: "application/mcp-server-card+json" }],
    },
  ],
};

const HEADERS = {
  "content-type": 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"',
  link: `<${SITE_URL}/.well-known/api-catalog>; rel="api-catalog"`,
  "cache-control": "public, max-age=3600",
};

export function GET() {
  return new Response(JSON.stringify(API_CATALOG, null, 2), { headers: HEADERS });
}

export function HEAD() {
  return new Response(null, { headers: HEADERS });
}
