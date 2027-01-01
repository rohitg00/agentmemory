#!/usr/bin/env node
// Lists every public place that carries an agentmemory version and how to fix the ones that are behind.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { NPM_PACKAGES, PINS } from "./surfaces.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const REPO = "rohitg00/agentmemory";
const IMAGE = "https://hub.docker.com/v2/repositories/ghumarerohit/agentmemory/tags";
const read = (path) => JSON.parse(readFileSync(join(ROOT, path), "utf8"));
const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

async function get(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { headers: { "user-agent": "agentmemory-release-status" }, signal: AbortSignal.timeout(20_000) });
      if (response.status === 404) return "";
      if (response.ok) return await response.text();
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (attempt === 3) throw error;
      await sleep(attempt * 1000);
    }
  }
}
const getJSON = async (url) => JSON.parse((await get(url)) || "{}");

// Catalog files list many plugins, so read the commit that follows our repository, or else the pinned MCP package.
export function pinnedRef(text) {
  const entry = text.indexOf(REPO);
  const commit = entry < 0 ? null : text.match(/"sourceCommit":"([0-9a-f]{40})"/) ?? text.slice(entry).match(/\b([0-9a-f]{40})\b/);
  if (commit) return commit[1];
  const mcp = text.match(/@agentmemory\/mcp@(\d+\.\d+\.\d+)/);
  return mcp ? `v${mcp[1]}` : undefined;
}

export function imageVersion(tags) {
  const latest = tags.find((tag) => tag.name === "latest")?.digest;
  return tags.find((tag) => tag.name !== "latest" && tag.digest === latest)?.name;
}

const ORCA_CATALOG = "https://raw.githubusercontent.com/stablyai/orca-community-plugins/HEAD";
const ORCA_ID = "rohitg00.agentmemory";

async function orcaDiagnosis(version) {
  const page = `https://orca.dev/plugins/${REPO}`;
  try {
    const { repos } = await getJSON(`${ORCA_CATALOG}/status.json`);
    const status = repos?.[REPO];
    const rejected = status?.state === "rejected";
    const reasons = rejected ? status.reasons : status?.update?.reasons;
    if (rejected || reasons?.length) {
      const categories = (reasons ?? []).map((reason) => reason.category).filter((name) => typeof name === "string" && /^[a-z-]+$/.test(name));
      const message = rejected ? "Orca rejected the plugin" : "Orca held the update";
      return `${message} (${categories.join(", ") || "unknown reason"}). Check ${page}`;
    }
    if (!repos || status) return;

    // The lock survives delisting. It establishes prior publication, never current availability.
    const locked = await getJSON(`${ORCA_CATALOG}/releases.lock.json`);
    if (locked?.[`${ORCA_ID}@${version}`]?.commit) {
      return `Orca previously listed ${version}. Verify the orca-plugin topic and tagged download, then ask Orca to reindex ${page}`;
    }
  } catch {
    // Preserve the live catalog result if either diagnostic is unavailable.
  }
}

export function surfaces(version, engine) {
  const convex = read("integrations/convex/package.json");
  // A version used on npm or ClawHub cannot be used again, so publish only the files of the
  // release tag. The second command lists local changes and stops when there are any.
  const fromTag = (...commands) => [`git checkout v${version}`, "! git status --porcelain | grep .", ...commands].join(" && ");
  return [
    {
      name: "GitHub release",
      // The page redirects to the newest release and has no hourly limit, unlike the API.
      find: async () => (await get(`https://github.com/${REPO}/releases/latest`)).match(/property="og:url" content="[^"]*\/releases\/tag\/v([^"]+)"/)?.[1],
      fix: `publish release v${version}, which also builds the Docker image`,
    },
    ...NPM_PACKAGES.map(({ name, pack, test, folder = "" }) => {
      const file = `./${folder}${name.slice(1).replace("/", "-")}-<version>.tgz`;
      const registry = `https://registry.npmjs.org/${name}`;
      return {
        name,
        find: async () => (await getJSON(`${registry}/latest`)).version,
        // npm refuses a second upload of a version, so one it already has needs only the tag.
        diagnose: async () => (await get(`${registry}/${version}`)) && `npm already has ${version}; unless you rolled back on purpose: npm dist-tag add ${name}@${version} latest`,
        // Maintainers publish by hand, and only CI can attach provenance.
        fix: fromTag(pack, `${test} ${file}`, `npm publish ${file} --access public --provenance=false`).replaceAll("<version>", version),
      };
    }),
    {
      name: "MCP Registry",
      find: async () => {
        const shim = read("packages/mcp/package.json");
        const url = `https://registry.modelcontextprotocol.io/v0.1/servers/${encodeURIComponent(shim.mcpName)}/versions/latest`;
        const { server, _meta } = await getJSON(url);
        if (!server) return;
        const official = _meta?.["io.modelcontextprotocol.registry/official"];
        if (official?.status !== "active" || official.isLatest !== true) return "inactive or superseded";
        if (server.name !== shim.mcpName) return "wrong server";
        const matches = server.packages?.some(
          (pkg) => pkg.registryType === "npm" && pkg.identifier === shim.name && pkg.version === server.version && pkg.transport?.type === "stdio",
        );
        return matches ? server.version : "package mismatch";
      },
      fix: "check the public listing and follow docs/mcp-registry.md after both npm packages are live",
    },
    {
      name: "Docker Hub latest",
      find: async () => imageVersion((await getJSON(`${IMAGE}?page_size=10`)).results ?? []),
      fix: "check the Docker image workflow of the GitHub release",
    },
    {
      name: "ClawHub plugin",
      find: async () => (await getJSON("https://clawhub.ai/api/v1/packages/%40agentmemory%2Fagentmemory")).package?.latestVersion,
      // The skills are not in git, so copy them in first.
      fix: fromTag(
        "node scripts/plugins/prepare-native.mjs",
        `clawhub package publish ./integrations/openclaw --family code-plugin --owner agentmemory --source-repo ${REPO} --source-ref v${version} --source-commit $(git rev-parse HEAD) --source-path integrations/openclaw`,
      ),
    },
    {
      name: "Website",
      find: async () => (await get("https://www.agent-memory.dev/llms.txt")).match(/Current version: (\d+\.\d+\.\d+)/)?.[1],
      fix: "follows npm within the hour",
    },
    {
      name: "Docs",
      find: async () => (await get("https://www.agent-memory.dev/docs/recipes/docker.md")).match(/ghumarerohit\/agentmemory:(\d+\.\d+\.\d+)/)?.[1],
      fix: "node scripts/release-facts.mjs in agentmemory-docs, then add the changelog entry",
    },
    {
      name: convex.name,
      want: convex.version,
      find: async () => (await getJSON(`https://registry.npmjs.org/${convex.name}/latest`)).version,
      fix: `check the independent release of ${convex.name}@${convex.version} and its npm latest tag`,
    },
    {
      name: "Orca directory",
      want: read("integrations/orca/orca-plugin.json").version,
      find: async () => {
        const catalog = await getJSON(`${ORCA_CATALOG}/orca-catalog.json`);
        return catalog.plugins?.find((plugin) => plugin.id === ORCA_ID)?.releases?.[0]?.version;
      },
      diagnose: orcaDiagnosis,
      fix: `verify the orca-plugin topic and orca-catalog.json in the latest release tag, then check https://orca.dev/plugins/${REPO}`,
    },
    {
      name: "Docker kit engine",
      want: engine,
      find: async () => (await get("https://raw.githubusercontent.com/docker/sbx-kits-contrib/HEAD/agentmemory/agentmemory.dockerfile")).match(/ARG III_VERSION=(\S+)/)?.[1],
      fix: "update the engine and worker pins in docker/sbx-kits-contrib",
    },
  ];
}

export async function check({ name, want, find, fix, diagnose }, version) {
  const found = (await find()) ?? "missing";
  if (found === (want ?? version)) return { name, state: "ok", found, fix: "" };
  // A row with its own `want` does not follow the release, so a higher number there says nothing about this checkout.
  const older = !want && /^\d/.test(found) && version.localeCompare(found, "en", { numeric: true }) < 0;
  if (older) return { name, state: "behind", found, fix: "this checkout is older, so update it first" };
  return { name, state: "behind", found, fix: (await diagnose?.(want)) || fix };
}

function releasedCommit(version) {
  try {
    return git("rev-parse", "--verify", "--quiet", `v${version}^{commit}`);
  } catch {
    return undefined;
  }
}

export async function pin({ name, url, repo, file, folders, pr }, released, version) {
  const raw = `https://raw.githubusercontent.com/${repo}`;
  const listed = pinnedRef(await get(url ?? `${raw}/HEAD/${file}`));
  const ref = listed ?? (pr && pinnedRef(await get(`${raw}/refs/pull/${pr}/head/${file}`)));
  if (!ref) return { name, state: "behind", found: "missing", fix: `no entry in ${repo}` };
  const changed = git("diff", "--numstat", "-I", '^ *"?version"?:', "-I", "^const VERSION = ", ref, released ?? "HEAD", "--", ...folders, ":(exclude)*README.md");
  const found = ref.slice(0, 8);
  if (!changed && !listed) return { name, state: "review", found, fix: `up to date, waits for ${repo}#${pr} to merge` };
  if (!changed) return { name, state: "ok", found, fix: "" };
  const target = ref.startsWith("v") ? version : released ?? "the release commit";
  const move = url ? "publish the next release from its tag" : `pin ${target} in ${listed ? repo : `${repo}#${pr}`}`;
  const files = changed.split("\n").length;
  return { name, state: listed ? "older" : "review", found, fix: `${files} changed ${files === 1 ? "file" : "files"}; ${move}` };
}

async function main() {
  const { version, dependencies } = read("package.json");
  const released = releasedCommit(version);
  const unreadable = ({ name }) => (error) => ({ name, state: "behind", found: "unreadable", fix: error.message.split("\n")[0] });
  const rows = await Promise.all([
    ...surfaces(version, dependencies["iii-sdk"]).map((surface) => check(surface, version).catch(unreadable(surface))),
    ...PINS.map((entry) => pin(entry, released, version).catch(unreadable(entry))),
  ]);
  console.log(`agentmemory ${version}, ${released ? `released from ${released.slice(0, 8)}` : `no v${version} tag in this clone`}\n`);
  const width = Math.max(...rows.map((row) => row.name.length));
  for (const row of rows) {
    console.log(`${row.state.padEnd(6)}  ${row.name.padEnd(width)}  ${row.found}`);
    if (row.fix) console.log(`        ${row.fix}`);
  }
  if (rows.some((row) => row.state === "behind")) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
