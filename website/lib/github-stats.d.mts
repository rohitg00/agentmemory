export function githubStats(
  repo: string,
  token?: string,
  request?: typeof fetch,
): Promise<{ stars?: number; forks?: number; contributors?: number }>;
