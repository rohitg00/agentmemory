import { COMPETITORS } from "./compare";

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
  { path: "/security", priority: 0.7, changeFrequency: "monthly" },
  { path: "/privacy", priority: 0.5, changeFrequency: "monthly" },
  { path: "/about", priority: 0.5, changeFrequency: "monthly" },
  { path: "/contact", priority: 0.5, changeFrequency: "monthly" },
  { path: "/changelog", priority: 0.7, changeFrequency: "weekly" },
  { path: "/vs", priority: 0.6, changeFrequency: "monthly" },
  ...COMPETITORS.map((c) => ({ path: `/vs/${c.slug}`, priority: 0.6, changeFrequency: "monthly" as const })),
];

const NON_PAGE_ROUTES = [
  "/opengraph-image",
  "/twitter-image",
  "/og",
  "/og/docs",
  "/.well-known/api-catalog",
  "/openapi.json",
  "/llms.txt",
  "/llms-full.txt",
  "/robots.txt",
  "/sitemap.xml",
];

export const KNOWN_PATHS = new Set([...PAGES.map((p) => p.path), ...NON_PAGE_ROUTES]);
