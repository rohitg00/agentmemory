import { REPO_URL, SITE_URL } from "@/lib/site";

export const dynamic = "force-static";

const LOCAL_API = "http://localhost:3111/agentmemory";

const API_CATALOG = {
  linkset: [
    {
      anchor: `${SITE_URL}/.well-known/api-catalog`,
      item: [{ href: LOCAL_API, title: "agentmemory REST API (self-hosted; runs on your machine)" }],
    },
    {
      anchor: LOCAL_API,
      "service-desc": [{ href: `${SITE_URL}/openapi.json`, type: "application/vnd.oai.openapi+json;version=3.1" }],
      "service-doc": [{ href: `${REPO_URL}#api`, type: "text/html" }],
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
