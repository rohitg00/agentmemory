import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(__dirname, "../integrations/claude-directory");
const read = (path: string) => readFileSync(join(root, path), "utf8");

it("keeps the Claude directory package limited to metadata, its icon and plain skills", () => {
  const manifest = JSON.parse(read(".claude-plugin/plugin.json"));
  expect(manifest.version).toBe(JSON.parse(read("../../package.json")).version);
  expect(manifest.license).toBe("Apache-2.0");
  // The directory checks both fields for conflicts with other publishers' listings.
  expect(manifest).toMatchObject({
    name: "rohitg00-agentmemory",
    displayName: "Persistent AgentMemory",
    description: expect.any(String),
    author: expect.any(Object),
  });
  for (const key of Object.keys(manifest)) {
    expect(["name", "displayName", "version", "description", "license", "author", "homepage", "repository"]).toContain(key);
  }
  expect(read("README.md").trim().split(/\s+/).length).toBeGreaterThanOrEqual(40);

  let bytes = 0;
  const skills: string[] = [];
  for (const path of readdirSync(root, { recursive: true })) {
    const file = lstatSync(join(root, path));
    if (file.isDirectory()) continue;
    expect(file.isFile(), path).toBe(true);
    const name = path.split(sep).join("/");
    if (name === ".claude-plugin/icon.png") continue;
    expect(file.size, name).toBeLessThan(256 * 1024);
    bytes += file.size;
    const text = read(path);
    expect(text, name).not.toMatch(/\$\{?[A-Z][A-Z0-9_]*|!\x60|\bnpx\b/);
    if (name === ".claude-plugin/plugin.json" || name === "README.md") continue;
    expect(name).toMatch(/^skills\/[a-z0-9-]+\/SKILL\.md$/);
    const frontmatter = parse(text.split(/^---\s*$/m)[1]!);
    expect(frontmatter).toEqual({ name: name.split("/")[1], description: expect.any(String) });
    skills.push(frontmatter.name);
  }
  expect(skills).toEqual(expect.arrayContaining(["handoff", "resume"]));
  expect(bytes).toBeLessThanOrEqual(500 * 1024);
});
