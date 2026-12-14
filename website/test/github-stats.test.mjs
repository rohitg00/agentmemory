import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { githubStats } from "../lib/github-stats.mjs";

const repo = "rohitg00/agentmemory";
const api = `https://api.github.com/repos/${repo}`;
const sidebar = `https://github.com/${repo}/_sidebar`;
const counts = { stargazers_count: 30906, forks_count: 2765 };
const contributors = {
  contributorCount: 92,
  contributorsPath: `/${repo}/graphs/contributors`,
  contributors: [{ login: "alex" }],
};

async function load({
  token,
  repository = () => Response.json(counts),
  community = () => Response.json({ contributors }),
}) {
  const requests = new Map();
  const stats = await githubStats(repo, token, async (input, init) => {
    const { url, headers } = new Request(input, init);
    requests.set(url, headers);
    if (url === api) return repository();
    if (url === sidebar) return community();
    throw new Error(`Unexpected URL: ${url}`);
  });
  assert.deepEqual(new Set(requests.keys()), new Set([api, sidebar]));
  assert.equal(requests.get(api).get("authorization"), token ? `Bearer ${token}` : null);
  assert.equal(requests.get(sidebar).get("authorization"), null);
  assert.equal(requests.get(sidebar).get("accept"), "application/json");
  return stats;
}

test("uses the full contributor count and authenticates only the API", async () => {
  assert.deepEqual(await load({ token: randomUUID() }), { stars: 30906, forks: 2765, contributors: 92 });
});

test("keeps contributors when the repository API is unavailable", async () => {
  const repository = () => Promise.reject(new Error("offline"));
  assert.deepEqual(await load({ repository }), { contributors: 92 });
});

test("omits invalid or missing repository fields independently", async () => {
  const repository = () => Response.json({ ...counts, stargazers_count: -1 });
  assert.deepEqual(await load({ repository }), { forks: 2765, contributors: 92 });
  const noForks = () => Response.json({ stargazers_count: 7 });
  assert.deepEqual(await load({ repository: noForks }), { stars: 7, contributors: 92 });
});

test("keeps repository counts when the sidebar fails or belongs to a different repository", async () => {
  for (const community of [
    () => Response.json({ contributors }, { status: 503 }),
    () => new Response("invalid JSON"),
    () => Response.json({ contributors: { ...contributors, contributorCount: 2.5 } }),
    () => Response.json({ contributors: { ...contributors, contributorsPath: "/another/agentmemory/graphs/contributors" } }),
  ]) {
    assert.deepEqual(await load({ community }), { stars: 30906, forks: 2765 });
  }
});
