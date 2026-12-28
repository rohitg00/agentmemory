import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const PLACES = ["README.md", "READMEs", "INSTALL_FOR_AGENTS.md", "deploy", "docs", "examples", "integrations", "packages", "plugin", "scripts", "src"];
const SKIP = new Set(["node_modules", "dist"]);

function files(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).filter((name) => !SKIP.has(name)).flatMap((name) => files(join(path, name)));
}

describe("printed commands", () => {
  const inputs = PLACES.flatMap(files).filter(file => /\.(?:html|lua|md|mdx|mjs|py|sh|tsx?)$/.test(file));
  const rules = [
    ["use the published iii engine installer", /\bcargo\s+install\s+iii-engine\b/],
    ["version the runtime so npx ignores older global copies", /\bnpx (?:-y )?@agentmemory\/agentmemory(?![@\w/-])/],
    ["run the MCP bin via @agentmemory/mcp", /^\s*(?:\$ )?npx\s+(?:(?:-y|--yes)\s+)?agentmemory-mcp\b/m],
    ["configure npx with @agentmemory/mcp", /"command"\s*:\s*"npx"\s*,\s*"args"\s*:\s*\[\s*(?:"(?:-y|--yes)"\s*,\s*)?"agentmemory-mcp"/],
    ["use the Hermes user plugin directory", /(?:\.hermes|\$HERMES_HOME)\/plugins\/memory\/agentmemory\b/],
    ["use the bundled iii console", /install\.iii\.dev\/console\/main\/install\.sh/],
    ["use codex plugin add", /\bcodex plugin install agentmemory\b/],
  ] as const;
  it("uses the published ClawHub package in install commands and links", () => {
    const readme = readFileSync("README.md", "utf8");
    const guide = readFileSync("integrations/openclaw/README.md", "utf8");
    const installs = [...(readme + "\n" + guide).matchAll(/^openclaw plugins install clawhub:(\S+)/gm)];
    expect(installs.length).toBeGreaterThan(0);
    for (const [, name] of installs) expect(name).toBe("@agentmemory/agentmemory");
    expect(readme).toContain("https://clawhub.ai/agentmemory/plugins/agentmemory");
  });

  it("uses supported install commands", () => {
    const issues: string[] = [];
    for (const file of inputs) {
      const source = readFileSync(file, "utf8");
      for (const [message, bad] of rules) {
        if (bad.test(source)) issues.push(file + ": " + message);
      }
    }
    expect(issues).toEqual([]);
  });
});
