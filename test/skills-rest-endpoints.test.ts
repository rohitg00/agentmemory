import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collectRestEndpoints, collectRestEndpointsInDirectory } from "../scripts/skills/rest-endpoints.js";

describe("generated REST endpoint methods", () => {
  it("associates adjacent status and mutation routes with their own methods", () => {
    const source = readFileSync(new URL("../src/triggers/api.ts", import.meta.url), "utf8");
    expect(collectRestEndpoints(source).filter(({ path }) => path.startsWith("/agentmemory/graph/index"))).toEqual([
      { path: "/agentmemory/graph/index", method: "GET" },
      { path: "/agentmemory/graph/index/migrate", method: "POST" },
      { path: "/agentmemory/graph/index/resume", method: "POST" },
    ]);
  });

  it("documents HTTP routes from every trigger module", () => {
    const rows = collectRestEndpointsInDirectory(fileURLToPath(new URL("../src/triggers", import.meta.url)));
    expect(rows).toHaveLength(149);
    expect(rows).toContainEqual({ path: "/agentmemory/workspace", method: "POST" });
    expect(rows).toEqual(expect.arrayContaining([
      { path: "/agentmemory/viewer/events", method: "GET" },
      { path: "/agentmemory/viewer/snapshot", method: "GET" },
      { path: "/agentmemory/counts", method: "GET" },
      { path: "/agentmemory/compression", method: "GET" },
      { path: "/agentmemory/compression/retry", method: "POST" },
    ]));
  });

  it("handles either property order and ignores neighboring methods, comments and strings", () => {
    const source = `
      // api_path: "/comment", http_method: "DELETE"
      const example = 'api_path: "/string", http_method: "DELETE"';
      getBindings(sdk).http({ function_id: "f", config: { http_method: "GET", api_path: "/first" } });
      getBindings(sdk).http({ function_id: "f", config: { api_path: "/second", metadata: { http_method: "DELETE" },
        /* ${"spacing".repeat(40)} */ http_method: "POST" } });
      getBindings(sdk).http({ function_id: "f", config: { "api_path": '/third', "http_method": 'PATCH' } });
      getBindings(sdk).state({ function_id: "x", config: { api_path: "/not-http", http_method: "GET" } });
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
        getBindings(sdk).http({ config: { api_path: ROUTE, http_method } });
      }
      for (const other of ["PUT"]) {
        getBindings(sdk).http({ config: { api_path: UNKNOWN, http_method: other } });
      }
    `;
    expect(collectRestEndpoints(source)).toEqual([
      { path: "/looped", method: "GET" },
      { path: "/looped", method: "POST" },
    ]);
  });

  it("deduplicates method/path pairs while preserving multiple methods for the same route", () => {
    const source = `
      getBindings(sdk).http({ function_id: "f", config: { api_path: "/shared", http_method: "POST" } });
      getBindings(sdk).http({ function_id: "f", config: { api_path: "/shared", http_method: "GET" } });
      getBindings(sdk).http({ function_id: "f", config: { api_path: "/shared", http_method: "POST" } });
    `;
    expect(collectRestEndpoints(source)).toEqual([
      { path: "/shared", method: "GET" },
      { path: "/shared", method: "POST" },
    ]);
  });
});
