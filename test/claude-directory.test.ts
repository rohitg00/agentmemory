import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { carriesReleaseVersion } from "../scripts/release/surfaces.mjs";
import { getAllTools } from "../src/mcp/tools-registry.js";

const root = resolve(__dirname, "../integrations/claude-directory");
const read = (path: string) => readFileSync(join(root, path), "utf8");

it("keeps the Claude directory package limited to metadata, its icon and plain skills", () => {
  const manifest = JSON.parse(read(".claude-plugin/plugin.json"));
  expect(carriesReleaseVersion("integrations/claude-directory/.claude-plugin/plugin.json")).toBe(false);
  // The directory checks both fields for conflicts with other publishers' listings.
  expect(manifest).toEqual({
    name: "rohitg00-agentmemory",
    displayName: "Persistent AgentMemory",
    version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
    description: expect.stringContaining(manifest.author.name),
    author: { name: "Rohit Ghumare", url: "https://github.com/rohitg00" },
    license: "Apache-2.0",
    keywords: expect.arrayContaining(["agentmemory"]),
    homepage: expect.stringMatching(/^https:\/\//),
    repository: expect.stringMatching(/^https:\/\//),
    privacyPolicyUrl: "https://www.agent-memory.dev/privacy",
    supportUrl: expect.stringMatching(/^https:\/\//),
    documentationUrl: "https://github.com/rohitg00/agentmemory/tree/main/integrations/claude-directory",
    termsOfServiceUrl: "https://github.com/rohitg00/agentmemory/blob/main/LICENSE",
  });
  const readme = read("README.md");
  expect(readme.trim().split(/\s+/).length).toBeGreaterThanOrEqual(40);
  expect(lstatSync(join(root, ".claude-plugin/icon.png")).size).toBeGreaterThan(0);

  let bytes = 0;
  const skills: string[] = [];
  const tools = new Set([...getAllTools(), ...getAllTools("workspace")].map((tool) => tool.name));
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
    // The directory treats dotted field paths like memory.id as web addresses in skill updates.
    expect(text, name).not.toMatch(/:\/\/|\]\(|\b[a-z][\w-]*(?:\[\])?\.[a-z]/i);
    const frontmatter = parse(text.split(/^---\s*$/m)[1]!);
    expect(frontmatter).toEqual({ name: name.split("/")[1], description: expect.any(String) });
    expect(frontmatter.description, name).toMatch(/^.{1,72}\. Use when .+/);
    expect(readme).toContain(`\`${frontmatter.name}\``);
    for (const tool of text.match(/\b(?:memory|workspace)_\w+/g) ?? []) {
      expect(tools.has(tool), `${name} references ${tool}`).toBe(true);
    }
    skills.push(frontmatter.name);
  }
  const bundled = resolve(root, "../../plugin/skills");
  const names = readdirSync(bundled).filter((name) => existsSync(join(bundled, name, "SKILL.md")));
  expect(skills.sort()).toEqual(names.sort());
  expect(bytes).toBeLessThanOrEqual(500 * 1024);
});
