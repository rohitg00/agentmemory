import "server-only";
import { cache } from "react";
import { githubStats } from "./github-stats.mjs";
import generated from "./generated-meta.json" with { type: "json" };
import { REPO } from "./site";

export interface ProjectMeta {
  version: string;
  published: string;
  mcpTools: number;
  defaultTools: number;
  coreTools: number;
  workspaceTools: number;
  skills: number;
  hooks: number;
  restEndpoints: number;
  testCases: string;
  stars: number;
  forks: number;
  contributors: number;
  releases: number;
  npmWeekly: number;
  npmMonthly: number;
  npmAllTime: number;
  generatedAt: string;
}

export function getProjectMeta(): ProjectMeta {
  return generated as ProjectMeta;
}

const LIVE_STATS_REVALIDATE_SECONDS = 3600;
const NPM_PACKAGES = ["@agentmemory/agentmemory", "@agentmemory/mcp"];
const NPM_FIRST_DAY = "2026-04-01";
const NPM_RANGE_DAYS = 540;
const DAY_MS = 86_400_000;

async function liveFetch(url: string): Promise<Response> {
  const res = await fetch(url, {
    headers: { "user-agent": "agentmemory-website" },
    next: { revalidate: LIVE_STATS_REVALIDATE_SECONDS },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`${url} ${res.status}`);
  return res;
}

async function npmAllTime(): Promise<number> {
  const end = Date.now();
  const ranges: string[] = [];
  for (let from = Date.parse(`${NPM_FIRST_DAY}T00:00:00Z`); from <= end; from += NPM_RANGE_DAYS * DAY_MS) {
    const to = Math.min(end, from + (NPM_RANGE_DAYS - 1) * DAY_MS);
    ranges.push(`${new Date(from).toISOString().slice(0, 10)}:${new Date(to).toISOString().slice(0, 10)}`);
  }
  const counts = await Promise.all(
    NPM_PACKAGES.flatMap((pkg) =>
      ranges.map(async (range) => {
        const data = (await (await liveFetch(`https://api.npmjs.org/downloads/point/${range}/${pkg}`)).json()) as { downloads?: number };
        return data.downloads ?? 0;
      }),
    ),
  );
  return counts.reduce((sum, n) => sum + n, 0);
}

// Main carries the next version before npm serves it, so the site names the one people can install.
export const publishedVersion = cache(async (): Promise<string> => {
  try {
    const latest = (await (await liveFetch(`https://registry.npmjs.org/${NPM_PACKAGES[0]}/latest`)).json()) as { version: string };
    return latest.version;
  } catch {
    return getProjectMeta().published;
  }
});

export const getLiveProjectMeta = cache(async (): Promise<ProjectMeta> => {
  const base = getProjectMeta();
  const [github, downloads] = await Promise.all([
    githubStats(REPO, process.env.GITHUB_TOKEN),
    npmAllTime().catch(() => base.npmAllTime),
  ]);
  return {
    ...base,
    ...github,
    npmAllTime: Number.isSafeInteger(downloads) ? Math.max(downloads, base.npmAllTime) : base.npmAllTime,
  };
});

export function compact(n: number): string {
  if (n >= 1000) {
    const k = n / 1000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(n);
}
