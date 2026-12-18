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
  const headers = { "user-agent": "agentmemory-release-status" };
  if (url.startsWith("https://api.github.com/") && process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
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

function surfaces(version, engine) {
  return [
    ...NPM_PACKAGES.map(({ name, directory, prepare }) => {
      // Maintainers publish by hand. npm reads a bare a/b as a GitHub repository, and only CI can attach provenance.
      const publish = `npm publish ${directory === "." ? "." : `./${directory}`} --access public --provenance=false`;
      return {
        name,
        find: async () => (await getJSON(`https://registry.npmjs.org/${name}/latest`)).version,
        fix: prepare ? `${prepare} && ${publish}` : publish,
      };
    }),
    {
      name: "GitHub release",
      find: async () => (await getJSON(`https://api.github.com/repos/${REPO}/releases/latest`)).tag_name?.slice(1),
      fix: `publish release v${version}, which also builds the Docker image`,
    },
    {
      name: "Docker Hub latest",
      find: async () => imageVersion((await getJSON(`${IMAGE}?page_size=10`)).results ?? []),
      fix: "check the Docker image workflow of the GitHub release",
    },
    {
      name: "ClawHub plugin",
      find: async () => (await getJSON("https://clawhub.ai/api/v1/packages/%40rohitg00%2Fagentmemory")).package?.latestVersion,
      // The skills are not in git, so copy them in, publish the folder and name the tag it came from.
      fix: `node scripts/plugins/prepare-native.mjs && clawhub package publish ./integrations/openclaw --family code-plugin --owner rohitg00 --source-repo ${REPO} --source-ref v${version} --source-commit $(git rev-parse v${version}) --source-path integrations/openclaw`,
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
      name: "Orca directory",
      want: read("integrations/orca/orca-plugin.json").version,
      find: async () => (await getJSON("https://raw.githubusercontent.com/stablyai/orca-community-plugins/HEAD/status.json")).repos?.[REPO]?.ref?.split("/").at(-1),
      fix: "needs the orca-plugin topic and a release tag; its status.json explains a hold",
    },
    {
      name: "Docker kit engine",
      want: engine,
      find: async () => (await get("https://raw.githubusercontent.com/docker/sbx-kits-contrib/HEAD/agentmemory/agentmemory.dockerfile")).match(/ARG III_VERSION=(\S+)/)?.[1],
      fix: "update the engine and worker pins in docker/sbx-kits-contrib",
    },
  ];
}

async function check({ name, want, find, fix }) {
  const found = (await find()) ?? "missing";
  return found === want ? { name, state: "ok", found, fix: "" } : { name, state: "behind", found, fix };
}

function releasedCommit(version) {
  try {
    return git("rev-parse", "--verify", "--quiet", `v${version}^{commit}`);
  } catch {
    return undefined;
  }
}

async function pin({ name, url, repo, file, folders, pr }, released, version) {
  const raw = `https://raw.githubusercontent.com/${repo}`;
  const listed = pinnedRef(await get(url ?? `${raw}/HEAD/${file}`));
  const ref = listed ?? (pr && pinnedRef(await get(`${raw}/refs/pull/${pr}/head/${file}`)));
  if (!ref) return { name, state: "behind", found: "missing", fix: `no entry in ${repo}` };
  const changed = git("diff", "--numstat", "-I", '^ *"?version"?:', "-I", "^const VERSION = ", ref, released ?? "HEAD", "--", ...folders, ":(exclude)*README.md");
  const found = ref.slice(0, 8);
  if (!changed) return { name, state: "ok", found, fix: "" };
  const target = ref.startsWith("v") ? version : released ?? "the release commit";
  const move = url ? "publish the next release from its tag" : `pin ${target} in ${listed ? repo : `${repo}#${pr}`}`;
  const files = changed.split("\n").length;
  return { name, state: "older", found, fix: `${files} changed ${files === 1 ? "file" : "files"}; ${move}` };
}

async function main() {
  const { version, dependencies } = read("package.json");
  const released = releasedCommit(version);
  const unreadable = ({ name }) => (error) => ({ name, state: "behind", found: "unreadable", fix: error.message.split("\n")[0] });
  const rows = await Promise.all([
    ...surfaces(version, dependencies["iii-sdk"]).map((surface) => check({ want: version, ...surface }).catch(unreadable(surface))),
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
