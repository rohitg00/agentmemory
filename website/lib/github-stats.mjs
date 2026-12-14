// The repository sidebar reports the total shown on GitHub. REST contributor
// pagination counts a different set of accounts, and the avatar list is capped.
export async function githubStats(repo, token, request = fetch) {
  async function json(url, headers) {
    const response = await request(url, {
      headers: { "user-agent": "agentmemory-website", ...headers },
      next: { revalidate: 900 },
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
    return response.json();
  }

  const apiHeaders = { accept: "application/vnd.github+json" };
  if (token) apiHeaders.authorization = `Bearer ${token}`;
  const [repository, sidebar] = await Promise.allSettled([
    json(`https://api.github.com/repos/${repo}`, apiHeaders),
    json(`https://github.com/${repo}/_sidebar`, { accept: "application/json" }),
  ]);

  const counts = {};
  const valid = (n) => Number.isSafeInteger(n) && n > 0;
  if (repository.status === "fulfilled") {
    const data = repository.value;
    if (valid(data?.stargazers_count)) counts.stars = data.stargazers_count;
    if (valid(data?.forks_count)) counts.forks = data.forks_count;
  }
  if (sidebar.status === "fulfilled") {
    const section = sidebar.value?.contributors;
    if (section?.contributorsPath === `/${repo}/graphs/contributors` && valid(section.contributorCount)) {
      counts.contributors = section.contributorCount;
    }
  }
  return counts;
}
