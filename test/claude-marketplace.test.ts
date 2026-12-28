import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { expect, it } from "vitest";

function directory(root: string, path: string) {
  expect(path).toMatch(/^\.\//);
  const full = resolve(root, path);
  const within = relative(root, full);
  expect(isAbsolute(within) || within.split(sep)[0] === "..", path).toBe(false);
  expect(statSync(full).isDirectory()).toBe(true);
  return full;
}

it("resolves the Claude marketplace entry and skills from the installed plugin root", () => {
  const catalog = JSON.parse(readFileSync(".claude-plugin/marketplace.json", "utf8"));
  expect(catalog.name).toBe("agentmemory");
  expect(catalog.owner.name).toMatch(/\S/);
  const entries = catalog.plugins.filter((p: { name: string }) => p.name === "agentmemory");
  expect(entries).toHaveLength(1);
  const root = directory(process.cwd(), entries[0].source);
  const manifest = JSON.parse(readFileSync(resolve(root, ".claude-plugin/plugin.json"), "utf8"));
  expect(manifest.name).toBe(entries[0].name);
  expect(manifest.author.name).toMatch(/\S/);
  expect(manifest.skills.length).toBeGreaterThan(0);
  for (const path of manifest.skills) directory(root, path);
});
