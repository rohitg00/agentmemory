#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { sourceMeta, parseChangelog } from "./source-meta.mjs";
import { fileURLToPath } from "node:url";
import { githubStats } from "../lib/github-stats.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const websiteDir = join(here, "..");
const repoRoot = join(websiteDir, "..");

function readFileSafe(path) {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return "";
  }
}

function safeReadJson(path) {
  const txt = readFileSafe(path);
  if (!txt) return null;
  try {
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

const pkg = safeReadJson(join(repoRoot, "package.json"));
const version = pkg?.version;
if (!version) {
  throw new Error(
    `gen-meta: could not read version from ${join(repoRoot, "package.json")}. ` +
      `Check Vercel Root Directory: the full repo must be checked out, not just website/.`,
  );
}

const synced = safeReadJson(join(repoRoot, "scripts/docs-sync.state.json"));
if (synced?.version !== version || !synced?.facts?.tests?.[0]) {
  throw new Error("gen-meta: source metadata is missing or stale; run npm run docs:sync from the repository root");
}

const REPO = "rohitg00/agentmemory";
const NPM_PKG = "@agentmemory/agentmemory";

const outDir = join(websiteDir, "lib");
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, "generated-meta.json");
const previous = safeReadJson(outPath) ?? {};

async function getJson(url, headers = {}) {
  const res = await fetch(url, {
    headers: { "user-agent": "agentmemory-website", ...headers },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`${url} ${res.status}`);
  return { res, data: await res.json() };
}

function lastPage(linkHeader, fallback) {
  const m = linkHeader?.match(/[?&]page=(\d+)>;\s*rel="last"/);
  return m ? Number(m[1]) : fallback;
}

const NPM_ALL_TIME_PKGS = [NPM_PKG, "@agentmemory/mcp"];
const NPM_FIRST_DAY = "2026-04-01";
const NPM_WINDOW_DAYS = 540;

function day(d) {
  return d.toISOString().slice(0, 10);
}

async function npmAllTime() {
  const end = new Date();
  let total = 0;
  for (const pkg of NPM_ALL_TIME_PKGS) {
    let from = new Date(`${NPM_FIRST_DAY}T00:00:00Z`);
    while (from <= end) {
      const to = new Date(Math.min(end.getTime(), from.getTime() + (NPM_WINDOW_DAYS - 1) * 86400000));
      const { data } = await getJson(`https://api.npmjs.org/downloads/point/${day(from)}:${day(to)}/${pkg}`);
      total += data.downloads ?? 0;
      from = new Date(to.getTime() + 86400000);
    }
  }
  return total;
}

async function liveStats() {
  const gh = { accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) gh.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const out = {};
  const tasks = [
    githubStats(REPO, process.env.GITHUB_TOKEN).then((counts) => Object.assign(out, counts)),
    getJson(`https://api.github.com/repos/${REPO}/releases?per_page=1`, gh).then(({ res, data }) => {
      out.releases = lastPage(res.headers.get("link"), data.length);
    }),
    getJson(`https://api.npmjs.org/downloads/point/last-week/${NPM_PKG}`).then(({ data }) => {
      out.npmWeekly = data.downloads;
    }),
    getJson(`https://api.npmjs.org/downloads/point/last-month/${NPM_PKG}`).then(({ data }) => {
      out.npmMonthly = data.downloads;
    }),
    npmAllTime().then((total) => {
      out.npmAllTime = total;
    }),
    getJson(`https://registry.npmjs.org/${NPM_PKG}/latest`).then(({ data }) => {
      out.published = data.version;
    }),
  ];
  const results = await Promise.allSettled(tasks);
  for (const r of results) {
    if (r.status === "rejected") console.warn(`[gen-meta] live stat skipped: ${r.reason?.message ?? r.reason}`);
  }
  return out;
}

const live = await liveStats();
const stats = {};
for (const key of ["stars", "forks", "contributors", "releases", "npmWeekly", "npmMonthly", "npmAllTime"]) {
  const value = live[key];
  if (Number.isSafeInteger(value) && value > 0) {
    stats[key] = value;
  } else if (Number.isSafeInteger(previous[key]) && previous[key] > 0) {
    console.warn(`[gen-meta] keeping previous ${key}`);
    stats[key] = previous[key];
  } else {
    throw new Error(`gen-meta: missing ${key} and no saved value in generated-meta.json`);
  }
}

const meta = {
  ...sourceMeta(synced),
  published: live.published ?? previous.published ?? version,
  ...stats,
  generatedAt: new Date().toISOString(),
};

writeFileSync(outPath, JSON.stringify(meta, null, 2) + "\n", "utf-8");

const evaluation = {};
for (const suite of ["longmemeval", "coding"]) {
  const dir = join(repoRoot, "docs/benchmarks/receipts/2026-10-28", suite);
  const summary = safeReadJson(join(dir, "summary.json"));
  const manifest = safeReadJson(join(dir, "manifest.json"));
  if (!summary || manifest?.k !== 5 || summary.completed + summary.failed !== summary.planned) {
    throw new Error(`gen-meta: missing or incomplete ${suite} evaluation receipts`);
  }
  evaluation[suite] = summary;
}
writeFileSync(join(outDir, "generated-evaluation.json"), JSON.stringify(evaluation, null, 2) + "\n");

const changelog = parseChangelog(readFileSafe(join(repoRoot, "CHANGELOG.md"))).slice(0, 12);
writeFileSync(join(outDir, "generated-changelog.json"), JSON.stringify(changelog, null, 2) + "\n", "utf-8");

console.log(
  `[gen-meta] wrote ${outPath}: v${meta.version}, ${meta.mcpTools} tools, ${meta.hooks} hooks, ${meta.restEndpoints} endpoints, ${meta.testCases} test cases, ${meta.stars} stars, ${meta.npmMonthly} npm/month, ${changelog.length} changelog entries`,
);
