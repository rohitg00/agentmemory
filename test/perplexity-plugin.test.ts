import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getAllTools } from "../src/mcp/tools-registry.js";
import { workspaceTools } from "../src/mcp/workspace-tools.js";

// What Perplexity accepts in a plugin package:
// https://www.perplexity.ai/help-center/en/articles/2026100802-create-or-upload-a-custom-plugin
const ROOT = "integrations/perplexity";
const manifest = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const skills = readdirSync(join(ROOT, "skills"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
const skillText = (skill: string) => readFileSync(join(ROOT, "skills", skill, "SKILL.md"), "utf8");

describe("Perplexity plugin", () => {
  it("has the manifest Perplexity reads at the root of the folder", () => {
    expect(manifest).toMatchObject({ name: "agentmemory", version });
    expect(manifest.description.length).toBeLessThanOrEqual(1024);
  });

  it("holds 1 to 32 skills, each with a name that matches its folder and a description", () => {
    expect(skills.length).toBeGreaterThan(0);
    expect(skills.length).toBeLessThanOrEqual(32);
    for (const skill of skills) {
      const header = skillText(skill).match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
      expect(header).toMatch(new RegExp(`^name: ${skill}$`, "m"));
      expect(header).toMatch(/^description: \S.+$/m);
    }
  });

  // Perplexity skips a local stdio server and an address with a placeholder, and every user's address differs.
  it("lists no connector, so an import never reports a skipped server", () => {
    expect(existsSync(join(ROOT, "mcp.json"))).toBe(false);
    expect(existsSync(join(ROOT, ".mcp.json"))).toBe(false);
  });

  it("names only tools that the personal or the workspace connection has", () => {
    const known = new Set([...getAllTools(), ...workspaceTools()].map((tool) => tool.name));
    for (const skill of skills) {
      const named = skillText(skill).match(/\b(?:memory|workspace)_[a-z_]+\b/g) ?? [];
      expect(named.length).toBeGreaterThan(0);
      expect(named.filter((tool) => !known.has(tool))).toEqual([]);
    }
  });
});
