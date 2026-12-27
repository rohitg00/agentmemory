import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const PLACES = ["README.md", "READMEs", "INSTALL_FOR_AGENTS.md", "deploy", "docs", "examples", "integrations", "packages", "plugin", "scripts", "src"];
// Orca lists each plugin version for good, so a change there needs a new plugin version.
const SKIP = new Set(["node_modules", "dist", "orca"]);

function files(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).filter((name) => !SKIP.has(name)).flatMap((name) => files(join(path, name)));
}

describe("printed commands", () => {
  it("name a version, because npx without one runs any older global copy", () => {
    const unversioned = PLACES.flatMap(files)
      .filter((file) => /\.(?:html|lua|md|mdx|mjs|py|sh|tsx?)$/.test(file))
      .filter((file) => /npx (?:-y )?@agentmemory\/agentmemory(?![@\w/-])/.test(readFileSync(file, "utf8")));
    expect(unversioned).toEqual([]);
  });
});
