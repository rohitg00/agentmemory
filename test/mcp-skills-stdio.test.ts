import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const extension = "io.modelcontextprotocol/skills";
const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": { extensions: { [extension]: {} } },
};
const names = readdirSync("plugin/skills").filter((name) => existsSync(`plugin/skills/${name}/SKILL.md`)).sort();
const files = (name: string) => readdirSync(`plugin/skills/${name}`).filter((file) => !file.startsWith("."));
const uri = (name: string, file = "SKILL.md") => `skill://agentmemory/${name}/${file}`;

function run(requests: [string, object?][], workspace = false) {
  const input = requests.map(([method, params], id) =>
    JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  ).join("\n") + "\n";
  const child = spawnSync(process.execPath, [resolve("dist/standalone.mjs")], {
    encoding: "utf8", input, timeout: 10_000,
    env: {
      HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SystemRoot: process.env.SystemRoot,
      ...(workspace && { AGENTMEMORY_WORKSPACE_TOKEN: "" }),
    },
  });
  expect(child.status, child.stderr).toBe(0);
  const replies = child.stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(replies.map((reply) => reply.id)).toEqual(requests.map((_, i) => i));
  return replies;
}

describe("packaged MCP skills over stdio", () => {
  it("serves complete, byte-identical manifests and files through both discovery paths", () => {
    const [init, discovery, list, resources, ...reads] = run([
      ["initialize", { protocolVersion: "2025-11-25" }],
      ["server/discover", { _meta: meta }],
      ["skills/list", { _meta: meta }],
      ["resources/list"],
      ...names.flatMap((name) => [
        ["skills/get", { uri: uri(name) }] as [string, object],
        ...files(name).map((file): [string, object] => ["resources/read", { uri: uri(name, file) }]),
      ]),
    ]);
    for (const response of [init, discovery]) {
      expect(response.result.capabilities).toMatchObject({ tools: {}, resources: {}, extensions: { [extension]: {} } });
    }
    expect(discovery.result.supportedVersions).toContain("2026-07-28");
    expect(list.result).toMatchObject({ resultType: "complete", ttlMs: 300000, cacheScope: "public" });
    expect(list.result.skills).toHaveLength(names.length);
    for (const [i, name] of names.entries()) {
      const skill = list.result.skills[i];
      expect(skill.uri).toBe(uri(name));
      expect(reads.shift().result.skill).toEqual(skill);
      expect(skill.resources).toHaveLength(files(name).length);
      expect(resources.result.resources[i]).toMatchObject({ uri: skill.uri, name, description: skill.frontmatter.description });
      for (const file of files(name)) {
        const text = readFileSync(`plugin/skills/${name}/${file}`, "utf8");
        const mimeType = file.endsWith(".json") ? "application/json" : file.endsWith(".mjs") ? "text/javascript" : "text/markdown";
        expect(reads.shift().result.contents).toEqual([{ uri: uri(name, file), text, mimeType }]);
        if (file === "SKILL.md") expect(skill.frontmatter).toEqual(parse(text.split("---")[1]));
        expect(skill.resources).toContainEqual({
          uri: uri(name, file), digest: "sha256:" + createHash("sha256").update(text).digest("hex"),
          size: Buffer.byteLength(text),
        });
      }
    }
  });

  it("validates modern metadata and reports supported versions for a retry", () => {
    const version = "io.modelcontextprotocol/protocolVersion";
    const [missing, incomplete, future] = run([
      ["server/discover"], ["skills/list", { _meta: { [version]: "2026-07-28" } }],
      ["server/discover", { _meta: { ...meta, [version]: "2099-01-01" } }],
    ]);
    expect(missing.error.code).toBe(-32602);
    expect(incomplete.error.code).toBe(-32602);
    expect(future.error).toMatchObject({
      code: -32022, data: { requested: "2099-01-01", supported: expect.arrayContaining(["2026-07-28"]) },
    });
  });

  it("rejects stray cursors, unlisted paths and attempts to treat a supporting file as a skill", () => {
    const replies = run([
      ["skills/list", { cursor: "unknown" }],
      ["skills/get", { uri: uri("remember", "EXAMPLES.md") }],
      ["skills/get", {}],
      ["resources/read", { uri: uri("unknown") }],
      ["resources/read", { uri: uri("_shared", "TROUBLESHOOTING.md") }],
      ["resources/read", { uri: uri("recall", "../remember/SKILL.md") }],
      ["resources/read", { uri: uri("recall", "%2e%2e/secret") }],
      ["resources/read", { uri: "file:///etc/passwd" }],
    ]);
    for (const reply of replies) expect(reply.error.code).toBe(-32602);
  });

  it("keeps the personal catalog unavailable even with an empty workspace credential", () => {
    const [init, discovery, ...other] = run([
      ["initialize"], ["server/discover", { _meta: meta }], ["skills/list"],
      ["skills/get", { uri: uri("recall") }], ["resources/read", { uri: uri("remember") }],
    ], true);
    for (const reply of [init, discovery]) expect(Object.keys(reply.result.capabilities)).toEqual(["tools"]);
    for (const reply of other) expect(reply.error.code).toBe(-32601);
  });
});
