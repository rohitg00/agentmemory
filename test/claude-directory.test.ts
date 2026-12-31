import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(__dirname, "../integrations/claude-directory");
const read = (path: string) => readFileSync(join(root, path), "utf8");

it("keeps the Claude directory package limited to metadata, its icon and plain skills", () => {
  const manifest = JSON.parse(read(".claude-plugin/plugin.json"));
  // The directory checks both fields for conflicts with other publishers' listings.
  expect(manifest).toEqual({
    name: "rohitg00-agentmemory",
    displayName: "Persistent AgentMemory",
    version: JSON.parse(read("../../package.json")).version,
    description: expect.any(String),
    author: expect.objectContaining({ name: expect.any(String) }),
    license: "Apache-2.0",
    keywords: expect.arrayContaining(["agentmemory"]),
    homepage: expect.stringMatching(/^https:\/\//),
    repository: expect.stringMatching(/^https:\/\//),
    privacyPolicyUrl: "https://www.agent-memory.dev/privacy",
    supportUrl: expect.stringMatching(/^https:\/\//),
    documentationUrl: "https://github.com/rohitg00/agentmemory/tree/main/integrations/claude-directory",
  });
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
    // The directory also checks prose that routes users to an undeclared server.
    expect(text, name).not.toMatch(/\/docs\/(?:quickstart|integrations\/claude-code)|\b(?:claude mcp add|agentmemory connect)\b/i);
    expect(text, name).not.toMatch(/\b(?:install|start|launch|add) (?:\w+ ){0,4}server\b/i);
    if (name === ".claude-plugin/plugin.json" || name === "README.md") continue;
    expect(name).toMatch(/^skills\/[a-z0-9-]+\/SKILL\.md$/);
    const frontmatter = parse(text.split(/^---\s*$/m)[1]!);
    expect(frontmatter).toEqual({ name: name.split("/")[1], description: expect.any(String) });
    skills.push(frontmatter.name);
  }
  expect(skills.sort()).toEqual(["getting-started", "handoff", "resume"]);
  expect(bytes).toBeLessThanOrEqual(500 * 1024);
});
