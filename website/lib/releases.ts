import changelog from "./generated-changelog.json" with { type: "json" };

export interface Release {
  version: string;
  date: string;
  body: string;
}

export function releasesFrom(published: string, releases: Release[] = changelog): Release[] {
  const latest = releases.findIndex((release) => release.version === published);
  return latest < 0 ? releases : releases.slice(latest);
}
