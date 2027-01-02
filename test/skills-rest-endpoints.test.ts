import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectRestEndpoints, collectRestEndpointsInDirectory } from "../scripts/skills/rest-endpoints.js";

describe("generated REST endpoint methods", () => {
  it("associates adjacent status and mutation routes with their own methods", () => {
    const source = readFileSync(new URL("../src/triggers/api.ts", import.meta.url), "utf8");
    expect(collectRestEndpoints(source).filter(({ path }) => path.startsWith("/agentmemory/graph/index"))).toEqual([
      { path: "/agentmemory/graph/index", method: "GET" },
      { path: "/agentmemory/graph/index/incomplete", method: "GET" },
      { path: "/agentmemory/graph/index/migrate", method: "POST" },
      { path: "/agentmemory/graph/index/resume", method: "POST" },
    ]);
  });

  it("documents HTTP routes from every trigger module", () => {
    const rows = collectRestEndpointsInDirectory(fileURLToPath(new URL("../src/triggers", import.meta.url)));
    expect(rows).toHaveLength(154);
    expect(rows).toContainEqual({ path: "/agentmemory/codex/observe", method: "POST" });
    expect(rows).toContainEqual({ path: "/agentmemory/workspace", method: "POST" });
    expect(rows).toEqual(expect.arrayContaining([
      { path: "/agentmemory/viewer/events", method: "GET" },
      { path: "/agentmemory/viewer/snapshot", method: "GET" },
      { path: "/agentmemory/counts", method: "GET" },
      { path: "/agentmemory/replay/import-source", method: "GET" },
      { path: "/agentmemory/compression", method: "GET" },
      { path: "/agentmemory/compression/retry", method: "POST" },
      { path: "/agentmemory/maintenance", method: "GET" },
      { path: "/agentmemory/maintenance", method: "POST" },
    ]));
  });

  it("documents both POST routes in translated capture delivery instructions", () => {
    const folder = new URL("../READMEs/", import.meta.url);
    const translations = readdirSync(folder).filter(name => /^README\..+\.md$/.test(name));
    expect(translations.length).toBeGreaterThan(0);
    const missing = translations.filter(name => {
      const text = readFileSync(new URL(name, folder), "utf8");
      return !text.includes("`POST /agentmemory/observe`") || !text.includes("`POST /agentmemory/codex/observe`")
        || !text.includes("| `POST` | `/agentmemory/codex/observe` |")
        || !text.includes("`AGENTMEMORY_CODEX_TURNS=true`") || !text.includes("`MAX_OBS_PER_SESSION=5000`")
        || !text.includes("<host>-<port>.prompts.jsonl") || !text.includes("<host>-<port>.jsonl")
        || !text.split("\n").some(line => line.includes("`503`") && line.includes("ambiguous_prompt")
          && line.includes("prompt_identity") && line.includes("handoff_capacity"));
    });
    expect(missing).toEqual([]);
  });

  it("handles either property order and ignores neighboring methods, comments and strings", () => {
    const source = `
      // api_path: "/comment", http_method: "DELETE"
      const example = 'api_path: "/string", http_method: "DELETE"';
      sdk.registerTrigger({ type: "http", config: { http_method: "GET", api_path: "/first" } });
      sdk.registerTrigger({ type: "http", config: { api_path: "/second", metadata: { http_method: "DELETE" },
        /* ${"spacing".repeat(40)} */ http_method: "POST" } });
      sdk.registerTrigger({ type: "http", config: { "api_path": '/third', "http_method": 'PATCH' } });
      sdk.registerTrigger({ type: "cron", config: { api_path: "/not-http", http_method: "GET" } });
    `;
    expect(collectRestEndpoints(source)).toEqual([
      { path: "/first", method: "GET" },
      { path: "/second", method: "POST" },
      { path: "/third", method: "PATCH" },
    ]);
  });

  it("documents the MCP routes, including the Streamable HTTP endpoint", () => {
    const rows = collectRestEndpointsInDirectory(fileURLToPath(new URL("../src/mcp", import.meta.url)));
    expect(rows).toHaveLength(12);
    expect(rows).toEqual(expect.arrayContaining([
      { path: "/agentmemory/workspace/mcp", method: "POST" },
      { path: "/agentmemory/workspace/mcp", method: "GET" },
      { path: "/agentmemory/workspace/mcp", method: "DELETE" },
      { path: "/agentmemory/mcp", method: "POST" },
      { path: "/agentmemory/mcp", method: "GET" },
      { path: "/agentmemory/mcp", method: "DELETE" },
      { path: "/agentmemory/mcp/call", method: "POST" },
    ]));
  });

  it("resolves a path constant and a method taken from a loop", () => {
    const source = `
      const ROUTE = "/looped";
      for (const http_method of ["POST", "GET"] as const) {
        sdk.registerTrigger({ type: "http", config: { api_path: ROUTE, http_method } });
      }
      for (const other of ["PUT"]) {
        sdk.registerTrigger({ type: "http", config: { api_path: UNKNOWN, http_method: other } });
      }
    `;
    expect(collectRestEndpoints(source)).toEqual([
      { path: "/looped", method: "GET" },
      { path: "/looped", method: "POST" },
    ]);
  });

  it("deduplicates method/path pairs while preserving multiple methods for the same route", () => {
    const source = `
      sdk.registerTrigger({ type: "http", config: { api_path: "/shared", http_method: "POST" } });
      sdk.registerTrigger({ type: "http", config: { api_path: "/shared", http_method: "GET" } });
      sdk.registerTrigger({ type: "http", config: { api_path: "/shared", http_method: "POST" } });
    `;
    expect(collectRestEndpoints(source)).toEqual([
      { path: "/shared", method: "GET" },
      { path: "/shared", method: "POST" },
    ]);
  });
});
