import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const json = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));

// Orca's `orca-plugin-tree-v1` hash: every file in path order, each path and
// body prefixed with its length as a 64-bit integer.
function pluginTreeHash(folder: string): string {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", folder], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean)
    .map((path) => path.slice(folder.length + 1));
  // "/" sorts before every other character, as walking folder by folder does.
  const order = (path: string) => path.replaceAll("/", "\0");
  files.sort((a, b) => (order(a) < order(b) ? -1 : 1));
  const hash = createHash("sha256").update("orca-plugin-tree-v1\0");
  const framed = (length: number) => {
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(length));
    return size;
  };
  for (const file of files) {
    const body = readFileSync(join(root, folder, file));
    hash.update(framed(Buffer.byteLength(file))).update(file);
    hash.update(framed(body.byteLength)).update(body);
  }
  return hash.digest("hex");
}

// Orca's community catalog finds the plugin through this file, and it never
// accepts different files under a version it has already listed.
describe("orca-catalog.json", () => {
  const catalog = json("orca-catalog.json");
  const [entry] = catalog.plugins;
  const manifest = json(`${entry.source.path}/orca-plugin.json`);
  const [release] = entry.releases;

  it("points at the plugin folder of this repository", () => {
    expect(entry.source).toMatchObject({
      url: "https://github.com/rohitg00/agentmemory.git",
      path: "integrations/orca",
    });
    expect(entry.id).toBe(`rohitg00.${manifest.id}`);
  });

  it("lists the plugin's current version and files", () => {
    expect(release.version).toBe(manifest.version);
    expect(
      release.contentHash,
      "integrations/orca changed. Raise its version, commit, and replace the release in orca-catalog.json with the output of `orca plugin release-entry integrations/orca`.",
    ).toBe(pluginTreeHash(entry.source.path));
  });
});
