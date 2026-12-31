import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps";
import { getToolUiResourceUri } from "@modelcontextprotocol/ext-apps/app-bridge";
import { createExpander, expandedEntry, expansion, filterEntries, pageFor, unpack } from "../src/mcp/app/results.js";
import { presenters, present } from "../src/mcp/app/present.js";
import { appTemplate, readMemoryApp, withMemoryApp } from "../src/mcp/memory-app.js";
import { getAllTools } from "../src/mcp/tools-registry.js";

const uri = "ui://agentmemory/memory-explorer.html";
const capabilities = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] } } };
function run(requests: [string, object?][], workspace = false) {
  const input = requests.map(([method, params], id) => JSON.stringify({ jsonrpc: "2.0", id, method, params })).join("\n") + "\n";
  const child = spawnSync(process.execPath, ["dist/standalone.mjs"], {
    encoding: "utf8", input, timeout: 10_000,
    env: {
      HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SystemRoot: process.env.SystemRoot,
      AGENTMEMORY_URL: "http://127.0.0.1:1",
      ...(workspace && { AGENTMEMORY_WORKSPACE_TOKEN: "" }),
    },
  });
  expect(child.status, child.stderr).toBe(0);
  const replies = child.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(replies.map(reply => reply.id)).toEqual(requests.map((_, i) => i));
  return replies;
}

describe("memory explorer over stdio", () => {
  it("serves a bundled resource discoverable with the SDK and keeps the plain result unchanged", () => {
    const _meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": capabilities,
    };
    const search = { name: "memory_recall", arguments: { query: "rollout" } };
    const [, plain, modern, resources, read, bad, , optedIn, before, after] = run([
      ["initialize", { capabilities: {} }], ["tools/list"], ["tools/list", { _meta }],
      ["resources/list"], ["resources/read", { uri, _meta }], ["resources/read", { uri: uri + "/../other" }],
      ["initialize", { capabilities }], ["tools/list"],
      ["tools/call", search], ["tools/call", { ...search, arguments: { ...search.arguments, view: "compare" } }],
    ]);
    expect(plain.result.tools.find((t: { name: string }) => t.name === search.name).inputSchema.properties.view).toBeUndefined();
    expect(modern.result.tools).toEqual(optedIn.result.tools);
    const attached = modern.result.tools.filter((tool: Parameters<typeof getToolUiResourceUri>[0]) => getToolUiResourceUri(tool) === uri);
    expect(attached.map((t: { name: string }) => t.name).sort()).toEqual(["memory_recall", "memory_sessions", "memory_smart_search"]);
    expect(attached.find((t: { name: string }) => t.name === search.name).inputSchema.properties.view.enum).toContain("compare");
    expect(resources.result.resources).toContainEqual(expect.objectContaining({ uri, mimeType: RESOURCE_MIME_TYPE }));
    expect(read.result).toMatchObject({ ttlMs: 300_000, cacheScope: "public" });
    const [resource] = read.result.contents;
    expect(resource).toMatchObject({ uri, mimeType: RESOURCE_MIME_TYPE, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } } });
    expect(resource.text).toBe(readFileSync("dist/memory-explorer.html", "utf8"));
    expect(resource.text).toContain("ui/initialize");
    expect(resource.text.includes(readFileSync("website/public/icon.svg", "utf8").trim())).toBe(true);
    expect(resource.text.match(/data:font\/woff2;base64,/g)).toHaveLength(2);
    expect(resource.text.match(/<script[^>]+src=|Parsed message|Sending message/)).toBeNull();
    expect(bad.error.code).toBe(-32602);
    expect(after.result).toEqual(before.result);
    expect(unpack(before.result)).toMatchObject({ format: "full", results: [] });
  });

  it("binds every known tool to its own result renderer or the shared recall explorer", () => {
    const inventory = [...getAllTools(), ...getAllTools("workspace")];
    expect(Object.keys(presenters).sort()).toEqual(inventory.map(tool => tool.name).sort());
    for (const tool of inventory) {
      const workspace = tool.name.startsWith("workspace_");
      const listed = withMemoryApp(tool, true, workspace) as Parameters<typeof getToolUiResourceUri>[0];
      const url = getToolUiResourceUri(listed);
      expect(url).toBeDefined();
      const html = readMemoryApp(url, workspace)?.contents[0].text;
      expect(html?.includes(`data-tool="${url === uri ? "" : tool.name}"`), tool.name).toBe(true);
      const expanded = appTemplate(workspace).uriTemplate.replace("{tool}", tool.name);
      const alias = readMemoryApp(expanded, workspace)?.contents[0];
      expect(alias?.uri).toBe(expanded);
      expect(alias?.text).toBe(html);
      expect(readMemoryApp(expanded, !workspace)).toBeUndefined();
      expect(readMemoryApp(url, !workspace)).toBeUndefined();
      expect(tool).not.toHaveProperty("_meta");
      expect(listed.annotations).toEqual(tool.annotations);
    }
    expect(withMemoryApp({ name: "memory_unknown" }, true)).toEqual({ name: "memory_unknown" });
    expect(() => present("__proto__", {}, {})).toThrow();
  });

  it("negotiates only the isolated workspace apps and no personal skills", () => {
    const workspaceUri = "ui://agentmemory-workspace/workspace_search.html";
    const [, plain, init, list, templates, read, denied, skills] = run([
      ["initialize"], ["tools/list"], ["initialize", { capabilities }], ["tools/list"],
      ["resources/templates/list"], ["resources/read", { uri: workspaceUri }], ["resources/read", { uri }], ["skills/list"],
    ], true);
    expect(JSON.stringify(plain.result)).not.toContain("ui://");
    expect(init.result.capabilities.extensions).toEqual({ "io.modelcontextprotocol/ui": {} });
    expect(list.result.tools.find((t: { name: string }) => t.name === "workspace_search")._meta.ui.resourceUri).toBe(workspaceUri);
    expect(templates.result.resourceTemplates[0].uriTemplate).toBe("ui://agentmemory-workspace/{tool}.html");
    expect(read.result).toMatchObject({ ttlMs: 300_000, cacheScope: "public" });
    expect(read.result.contents[0].text.includes('data-tool="workspace_search"')).toBe(true);
    expect(denied.error.code).toBe(-32602);
    expect(skills.error.code).toBe(-32601);
  });
});

const compact = { obsId: "obs-a", sessionId: "s1", layer: "observation", title: "First", timestamp: "2026-01-02" };
const full = { ...compact, observation: { id: "obs-a", title: "First", narrative: "<b>literal</b>", files: ["a.ts"] } };
const matches = { results: [compact, { ...compact, obsId: "obs-b", title: "Second" }] };

describe("adaptive views", () => {
  it("uses the requested view, defaults to the question and hides unusable comparisons", () => {
    expect(pageFor(matches, { query: "A vs B" }).initial).toBe("compare");
    expect(pageFor(matches, { query: "What changed?" }).initial).toBe("timeline");
    expect(pageFor(matches, { query: "What changed?", view: "list" }).initial).toBe("list");
    expect(pageFor(matches, { view: "compare" }).initial).toBe("compare");
    expect(pageFor({ results: [compact] }, { view: "compare" }).initial).toBe("list");
    expect(pageFor({ results: [{ title: "No date" }, compact] }, { view: "timeline" }).initial).toBe("list");
  });

  it("retains exact citation text, source identity and partial-result warnings", () => {
    const evidence = [["mem1", 0, "First quote", 44, "Second quote"], [{ obsId: "a", sessionId: "s" }, 10, "Third"]];
    const page = pageFor({ evidence, graph_skipped: true }, {});
    expect(page.entries[0]).toMatchObject({ title: "First quote", body: "Second quote", source: { obsId: "mem1" } });
    expect(page.entries[1].source).toEqual({ obsId: "a", sessionId: "s" });
    expect(page.notice).toMatch(/Graph/);
    expect(pageFor({ results: [], truncated: true }, {}).notice).toMatch(/omitted/);
  });

  it("shows the scope of a local search with or without matches in the shared explorer", () => {
    const [, reply] = run([
      ["initialize", { capabilities }],
      ["tools/call", { name: "memory_smart_search", arguments: { query: "rollout", targetLayer: "observation" } }],
    ]);
    const empty = present("memory_recall", reply.result, {});
    expect(empty.notice).toContain("No results returned");
    expect(empty.notice).toContain("Server memories and captured sessions were unavailable");
    const warning = "Local results only.";
    const local = { mode: "compact", storage: "local", warning };
    const results = present("memory_smart_search", { structuredContent: { ...local, ...matches, truncated: true } }, {});
    expect(results.notice).toContain(warning);
    expect(results.notice).toContain("shortened");
    expect(pageFor({ ...matches, warning }, {}).notice).toBe("");
  });

  it("keeps expansion warnings scoped to each page and source through misses and retries", () => {
    const warning = "The server did not confirm this expansion.";
    const local = { mode: "expanded", storage: "local", warning };
    const page = pageFor({ ...matches, graphSkipped: true }, {});
    const original = page.notice;
    const [first, second] = page.entries;
    const expand = createExpander(page);
    expect(expand(first, { ...local, results: [] })).toBeUndefined();
    expect(page.notice).toBe(original + " " + warning);
    expect(expand(second, { ...local, results: [full] })).toBeUndefined();
    expect(page.notice).toBe(original + " " + warning);
    expect(expand(first, { mode: "expanded", results: [full] })).toMatchObject({ expandable: false });
    expect(page.notice).toContain(warning);
    expand(second, { mode: "expanded", results: [] });
    expect(page.notice).toBe(original);

    const next = pageFor(matches, {});
    expect(expand(first, { ...local, results: [full] })).toMatchObject({ expandable: false });
    expect(page.notice).toContain(warning);
    expect(next.notice).toBe("");
    const initial = pageFor({ ...matches, storage: "local", warning, truncated: true }, {});
    const notice = initial.notice;
    createExpander(initial)(initial.entries[0], { ...local, results: [full] });
    expect(initial.notice).toBe(notice);
  });

  it("handles nested session summaries, timeline anchors, lessons and malformed replies", () => {
    const session = { id: "s1", startedAt: "2026-01-01", summary: { title: "Work", keyDecisions: ["Keep it"], filesModified: ["a"] } };
    const page = pageFor({ sessions: [session, { ...session, id: "s2" }] }, {});
    expect(page.initial).toBe("timeline");
    expect(page.entries[0]).toMatchObject({ title: "Work", body: "Keep it", files: ["a"], source: { sessionId: "s1" } });
    expect(pageFor({ entries: [{ ...full, relativePosition: 0 }] }, {}).entries[0].anchor).toBe(true);
    expect(pageFor({ results: [], lessons: [{ content: "Try this", lessonId: "l" }] }, {}).entries[0].source).toEqual({ lessonId: "l" });
    expect(() => unpack({ isError: true })).toThrow();
    expect(() => unpack({ content: [{ type: "text", text: "not JSON" }] })).toThrow();
    expect(() => pageFor({ unknown: [] }, {})).toThrow();
  });

  it("retains distinct facts and a real observation session named memory", () => {
    const observation = { ...full.observation, facts: ["Further detail", "Further detail", full.observation.narrative] };
    const page = pageFor({ results: [{ ...full, observation }, { ...compact, sessionId: "memory" }] }, {});
    expect(page.entries[0].body).toBe("<b>literal</b>\nFurther detail");
    expect(expansion(page.entries[1], {})?.arguments.expandIds).toEqual([{ obsId: "obs-a", sessionId: "memory" }]);
  });

  it("keeps an expanded source visible under the original evidence, quote and file filters", () => {
    const evidence = [[{ obsId: "obs-a", sessionId: "s1" }, 12, "Original excerpt"]];
    const [quote] = pageFor({ evidence }, {}).entries;
    const [match] = filterEntries([quote], "Evidence");
    const expanded = expandedEntry(match, { mode: "expanded", results: [full] })!;
    for (const filter of ["Evidence", "original excerpt", "a.ts", "literal"]) {
      expect(filterEntries([expanded], filter)).toEqual([expanded]);
    }
    expect(filterEntries([expanded], "unrelated")).toEqual([]);
  });

  it("keeps scope on expansion and refuses unsupported filters or a mismatched source", () => {
    const [entry] = pageFor(matches, {}).entries;
    const args = { agentId: "agent", project: "cedar", query: "A", arbitrary: true };
    expect(expansion(entry, args)).toEqual({
      name: "memory_smart_search",
      arguments: { expandIds: [{ obsId: "obs-a", sessionId: "s1" }], targetLayer: "observation", agentId: "agent", project: "cedar" },
    });
    expect(expansion(entry, { cwd: "/scope" })).toBeUndefined();
    expect(expansion(entry, { targetLayer: "memory" })).toBeUndefined();
    expect(expandedEntry(entry, { mode: "expanded", results: [full] })).toMatchObject({ body: "<b>literal</b>", expandable: false });
    for (const changed of [{ sessionId: "s2" }, { obsId: "other" }, { layer: "memory" }, { observation: { id: "wrong" } }]) {
      expect(expandedEntry(entry, { mode: "expanded", results: [{ ...full, ...changed }] })).toBeUndefined();
    }
  });
});
