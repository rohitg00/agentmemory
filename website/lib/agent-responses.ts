import { CONTACT_URL, SITE_URL } from "./site";

export const DOCS_LINK = `${SITE_URL}/docs`;

export function notFoundMarkdown(path: string): string {
  return [
    "# 404: page not found",
    "",
    `There is no page at \`${path}\` on agent-memory.dev.`,
    "",
    `[Public setup guides](${SITE_URL}/api/agents) are read-only. The agentmemory REST API is self-hosted and runs on your machine at http://localhost:3111/agentmemory/* once you start the server.`,
    "",
    "Where to go instead:",
    "",
    `- [llms.txt](${SITE_URL}/llms.txt): index of the site for agents`,
    `- [sitemap.xml](${SITE_URL}/sitemap.xml): every page`,
    `- [Documentation](${DOCS_LINK})`,
    `- [OpenAPI description of the local REST API](${SITE_URL}/openapi.json)`,
    `- [Open a GitHub issue](${CONTACT_URL}) if a link brought you here`,
    "",
  ].join("\n");
}

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

export function notFoundProblem(path: string) {
  return {
    type: "about:blank",
    title: "Not Found",
    status: 404,
    detail: `No page or API exists at ${path} on agent-memory.dev.`,
    instance: path,
    code: "not_found",
    resolution: "See /api/openapi.json for public setup guides. The agentmemory REST API is self-hosted and runs on your machine at http://localhost:3111/agentmemory/*. Its OpenAPI description is at /openapi.json.",
    docs: DOCS_LINK,
  };
}
