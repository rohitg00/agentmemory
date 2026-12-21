import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import skillFiles from "./skill-files.json" with { type: "json" };
import { JsonRpcError } from "./transport.js";

export const skillCapabilities = { extensions: { "io.modelcontextprotocol/skills": {} } };
const complete = { resultType: "complete", ttlMs: 300_000, cacheScope: "public" };
const mimeType = "text/markdown";

function loadCatalog() {
  const root = new URL(import.meta.url.endsWith(".ts") ? "../../plugin/skills/" : "./skills/", import.meta.url);
  const files = new Map<string, string>();
  const skills = Object.entries(skillFiles).map(([name, filenames]) => {
    const base = `skill://agentmemory/${name}/`;
    const uri = base + "SKILL.md";
    // Only reviewed package assets can become instructions. Never resolve a client URI as a path.
    const resources = filenames.map((file) => {
      const text = readFileSync(new URL(`${name}/${file}`, root), "utf8");
      files.set(base + file, text);
      return {
        uri: base + file,
        digest: "sha256:" + createHash("sha256").update(text).digest("hex"),
        size: Buffer.byteLength(text),
      };
    });
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(files.get(uri)!);
    const frontmatter: { name: string; description: string } | null = header && parse(header[1]);
    if (frontmatter?.name !== name || typeof frontmatter.description !== "string" || !frontmatter.description.trim()) {
      throw new Error(`Invalid packaged skill: ${name}`);
    }
    return { uri, frontmatter, resources };
  });
  return { skills, files };
}

let catalog: ReturnType<typeof loadCatalog> | undefined;

export function listSkillResources() {
  const { skills } = catalog ??= loadCatalog();
  return skills.map(({ uri, frontmatter: { name, description } }) => ({ uri, name, description, mimeType }));
}

export function handleSkillRequest(method: string, params: Record<string, unknown>): Record<string, unknown> | undefined {
  const uri = params.uri;
  const read = method === "resources/read" && typeof uri === "string" && uri.startsWith("skill:");
  if (!read && method !== "skills/list" && method !== "skills/get") return;
  const { skills, files } = catalog ??= loadCatalog();
  if (method === "skills/list") {
    if (params.cursor !== undefined) throw new JsonRpcError(-32602, "Invalid skills cursor");
    return { ...complete, skills };
  }
  if (typeof uri !== "string") throw new JsonRpcError(-32602, "uri is required");
  if (method === "skills/get") {
    const skill = skills.find((entry) => entry.uri === uri);
    if (!skill) throw new JsonRpcError(-32602, "Unknown skill");
    return { ...complete, skill };
  }
  const text = files.get(uri);
  if (text === undefined) throw new JsonRpcError(-32602, "Unknown skill resource");
  const type = uri.endsWith(".json") ? "application/json" : uri.endsWith(".mjs") ? "text/javascript" : mimeType;
  return { ...complete, contents: [{ uri, mimeType: type, text }] };
}
