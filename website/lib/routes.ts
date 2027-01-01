import { AGENTS, agentPath } from "./site";
import { COMPETITORS } from "./compare";
import { FEED_PATH, POSTS, RESEARCH_CATALOG, postPath, researchPaths } from "./research";

export interface SitePage {
  path: string;
  priority: number;
  changeFrequency: "weekly" | "monthly";
}

export const PAGES: SitePage[] = [
  { path: "/", priority: 1, changeFrequency: "weekly" },
  { path: "/benchmarks", priority: 0.8, changeFrequency: "monthly" },
  { path: "/how-it-works", priority: 0.8, changeFrequency: "monthly" },
  { path: "/use-cases", priority: 0.8, changeFrequency: "monthly" },
  { path: "/agents", priority: 0.8, changeFrequency: "monthly" },
  ...AGENTS.map((agent) => ({ path: agentPath(agent), priority: 0.6, changeFrequency: "monthly" as const })),
  { path: "/security", priority: 0.7, changeFrequency: "monthly" },
  { path: "/privacy", priority: 0.5, changeFrequency: "monthly" },
  { path: "/about", priority: 0.5, changeFrequency: "monthly" },
  { path: "/contact", priority: 0.5, changeFrequency: "monthly" },
  { path: "/changelog", priority: 0.7, changeFrequency: "weekly" },
  { path: "/vs", priority: 0.6, changeFrequency: "monthly" },
  ...COMPETITORS.map((c) => ({ path: `/vs/${c.slug}`, priority: 0.6, changeFrequency: "monthly" as const })),
  ...researchPaths()
    .filter((path) => !POSTS.some((p) => p.canonicalUrl && postPath(p) === path))
    .map((path) => ({ path, priority: path === "/research" ? 0.7 : 0.6, changeFrequency: "monthly" as const })),
];

const EXTERNAL_CANONICAL_PAGES = POSTS.filter((p) => p.canonicalUrl).map(postPath);

const NON_PAGE_ROUTES = [
  "/opengraph-image",
  "/twitter-image",
  "/og",
  "/og/docs",
  "/.well-known/api-catalog",
  "/.well-known/ai-catalog.json",
  "/.well-known/ard.json",
  "/.well-known/mcp/server-card.json",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/api/session",
  "/auth.md",
  "/agent/identity",
  "/oauth2/token",
  "/api/session",
  "/api/agents",
  ...AGENTS.map((agent) => "/api" + agentPath(agent)),
  "/api/openapi.json",
  "/mcp",
  "/mcp/server-card",
  "/openapi.json",
  "/agents.json",
  "/benchmark-runs.json",
  "/benchmark-grades.json",
  "/retrieval-report.json",
  "/longmemeval-answers.json",
  "/multi-hop-evidence.json",
  "/comparison-runs.json",
  "/retrieval-0.9.37.json",
  "/locomo-overlap-2026-12-12.json",
  "/google014dc95dc5ad9865.html",
  "/index.md",
  "/llms.txt",
  "/llms-full.txt",
  "/robots.txt",
  "/sitemap.xml",
  FEED_PATH,
  RESEARCH_CATALOG,
];

export const PAGE_PATHS = new Set([...PAGES.map((p) => p.path), ...EXTERNAL_CANONICAL_PAGES]);
export const KNOWN_PATHS = new Set([...PAGE_PATHS, ...NON_PAGE_ROUTES]);
