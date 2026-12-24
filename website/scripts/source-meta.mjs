export function sourceMeta({ version, facts }) {
  const meta = { version };
  for (const key of ["mcpTools", "defaultTools", "workspaceTools", "coreTools", "skills", "hooks", "restEndpoints"]) {
    const value = Number(facts[key]?.[0]);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid ${key}. Run npm run docs:sync.`);
    meta[key] = value;
  }
  meta.testCases = facts.tests[0];
  return meta;
}

export function releaseAnchor(text, version) {
  const heading = text.split("\n").find(line => line.startsWith(`## [${version}]`));
  return heading?.slice(3).trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replaceAll(" ", "-");
}

export function parseChangelog(text) {
  const releases = [];
  const re = /^## \[(\d+\.\d+\.\d+)\][^\n]*?(\d{4}-\d{2}-\d{2})?\s*$/gm;
  const heads = [...text.matchAll(re)];
  heads.forEach((m, i) => {
    const start = m.index + m[0].length;
    const end = i + 1 < heads.length ? heads[i + 1].index : text.length;
    const body = text
      .slice(start, end)
      .replace(/^\[[^\]]+\]:\s*https?:\/\/\S+\s*$/gm, "")
      .trim();
    releases.push({ version: m[1], date: m[2] ?? "", body });
  });
  return releases;
}
