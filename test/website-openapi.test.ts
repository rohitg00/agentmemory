import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { buildOpenApi, renderOpenApi } from "../scripts/openapi.js";
import { collectRestEndpointsInDirectory } from "../scripts/skills/rest-endpoints.js";

const root = fileURLToPath(new URL("..", import.meta.url));

type Operation = {
  operationId: string;
  description: string;
  parameters?: Array<{ name: string; in: string; schema: { type: string } }>;
  requestBody?: { required?: boolean; content: { "application/json": { schema: { required?: string[]; properties: Record<string, { type?: unknown }> } } } };
  responses: Record<string, unknown>;
  security?: unknown[];
};
type Spec = {
  openapi: string;
  servers: Array<{ url: string }>;
  security: unknown[];
  components: { securitySchemes: Record<string, unknown> };
  paths: Record<string, Record<string, Operation>>;
};

function operations(spec: Spec): Array<[string, string, Operation]> {
  return Object.entries(spec.paths).flatMap(([path, item]) => Object.entries(item).map(([method, op]): [string, string, Operation] => [method, path, op]));
}

describe("website OpenAPI description", () => {
  let rendered: string;
  beforeAll(() => {
    // Rendering parses the entire source tree and can exceed 5s on Windows CI.
    rendered = renderOpenApi(root);
  }, 30_000);

  it("matches the committed website/public/openapi.json (run npm run docs:sync)", () => {
    expect(readFileSync(join(root, "website/public/openapi.json"), "utf8")).toBe(rendered);
  });

  it("keeps project optional for mesh capability and delta requests", () => {
    const spec = JSON.parse(rendered) as Spec;
    const mesh = spec.paths["/agentmemory/mesh/export"].get;
    for (const name of ["capabilities", "graphProtocol", "graphSync", "project"]) {
      expect(mesh.parameters).toContainEqual(expect.objectContaining({ name, required: false }));
    }
    expect(mesh.responses).toHaveProperty("409");
  });

  it("describes dependent graph source fields", () => {
    const spec = JSON.parse(rendered) as Spec;
    expect(spec.paths["/agentmemory/graph/query"].post.requestBody?.content["application/json"].schema).toMatchObject({
      properties: { sourceId: { minLength: 1 } },
      dependentRequired: { sourceKind: ["sourceId"], sourceId: ["sourceKind"], sourceCursor: ["sourceKind", "sourceId"] },
    });
  });

  it("documents safe integer bounds for export observation paging", () => {
    const spec = JSON.parse(rendered) as Spec;
    const params = spec.paths["/agentmemory/export"].get.parameters!;
    for (const [name, minimum] of [["observationLimit", 1], ["observationOffset", 0]] as const) {
      expect(params.find(p => p.name === name)?.schema).toEqual({ type: "integer", minimum, maximum: Number.MAX_SAFE_INTEGER });
    }
  });

  it("keeps maintenance paging optional and distinguishes one job from a bulk retry", () => {
    const spec = JSON.parse(rendered) as Spec;
    const endpoint = spec.paths["/agentmemory/maintenance"];
    expect(endpoint.get.parameters).toEqual([{
      name: "offset", in: "query", required: false, schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    }]);
    expect(endpoint.post.requestBody).toMatchObject({ required: true });
    expect(endpoint.post.requestBody?.content["application/json"].schema).toMatchObject({
      oneOf: [
        { required: ["action", "id"], properties: { action: { enum: ["retry", "run"] } }, additionalProperties: false },
        { required: ["action"], properties: { action: { const: "retry_failed" } }, additionalProperties: false },
      ],
    });
    expect(endpoint.post.responses).toHaveProperty("202");
  });

  it("has one operation for every registered HTTP route", () => {
    const spec = JSON.parse(rendered) as Spec;
    const routes = ["triggers", "mcp"].flatMap((dir) => collectRestEndpointsInDirectory(join(root, "src", dir)));
    const documented = operations(spec).map(([method, path]) => `${method.toUpperCase()} ${path}`).sort();
    const expected = routes.map((r) => `${r.method} ${r.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}")}`).sort();
    expect(documented).toEqual(expected);
    expect(new Set(operations(spec).map(([, , op]) => op.operationId)).size).toBe(documented.length);
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.servers).toEqual([expect.objectContaining({ url: "http://localhost:3111" })]);
  });

  it("documents the optional lease ID and string result for a release", () => {
    const spec = JSON.parse(rendered) as Spec;
    const schema = spec.paths["/agentmemory/leases/release"].post.requestBody!.content["application/json"].schema;
    expect(schema.required).toEqual(["actionId", "agentId"]);
    expect(schema.properties.leaseId).toEqual({ type: "string", minLength: 1 });
    expect(schema.properties.result).toEqual({ type: "string" });
  });

  it("documents fields, statuses and auth from the handler source", () => {
    const spec = JSON.parse(rendered) as Spec;
    for (const path of ["/agentmemory/observe", "/agentmemory/codex/observe"]) {
      const op = spec.paths[path].post;
      expect(op.requestBody?.content["application/json"].schema).toMatchObject({
        properties: { legacySessionJson: { type: "string", description: expect.stringMatching(/JSON-encoded.*padded.*trim/i) } },
        dependentSchemas: { legacySessionJson: {
          required: ["data", "eventId"], properties: { hookType: { const: "prompt_submit" } },
        } },
      });
      expect(op.responses).toHaveProperty("422");
    }
    const remember = spec.paths["/agentmemory/remember"].post;
    expect(remember.requestBody?.content["application/json"].schema.properties.content).toEqual({ type: "string" });
    expect(Object.keys(remember.responses)).toEqual(expect.arrayContaining(["201", "400", "401", "403", "415"]));
    expect(spec.security).toEqual([{ bearerAuth: [] }]);
    expect(spec.paths["/agentmemory/livez"].get.security).toEqual([]);
    expect(remember.requestBody).toMatchObject({ required: true });
    expect(remember.requestBody?.content["application/json"].schema).toMatchObject({ required: ["content"] });
    expect(remember.requestBody?.content["application/json"].schema.properties).toMatchObject({
      concepts: { type: ["array", "string"] },
      sourceObservationIds: { type: "array" },
      ttlDays: { type: ["number", "string"] },
    });
    expect(spec.paths["/agentmemory/search"].post.requestBody?.content["application/json"].schema.required).toEqual(["query"]);
    expect(spec.paths["/agentmemory/search"].post.requestBody?.content["application/json"].schema.properties.excludeObservationIds).toEqual({
      type: "array",
      items: { type: "string", pattern: "\\S" },
    });
    expect(spec.paths["/agentmemory/search"].post.requestBody?.content["application/json"].schema.properties.createdBefore).toEqual({
      type: "string",
      description: expect.stringMatching(/(?=.*ISO 8601)(?=.*strictly before)(?=.*UTC)/is),
    });
    expect(spec.paths["/agentmemory/routines"].post.requestBody).toMatchObject({
      required: true,
      content: { "application/json": { schema: {
        required: ["name", "steps"],
        properties: { name: { type: "string" }, steps: { type: "array" } },
      } } },
    });
    expect(Object.keys(spec.paths["/agentmemory/file-context"].post.requestBody?.content["application/json"].schema.properties ?? {})).toEqual(["files", "project", "sessionId"]);
    const context = spec.paths["/agentmemory/context"].post.requestBody?.content["application/json"].schema;
    expect(context?.required).toEqual(["project", "sessionId"]);
    expect(spec.paths["/agentmemory/session/end"].post.requestBody?.content["application/json"].schema.required).toEqual(["sessionId"]);
    const retry = spec.paths["/agentmemory/capture/retry"].post.requestBody as unknown as { required: boolean; content: { "application/json": { schema: Record<string, unknown> } } };
    expect(retry.required).toBe(true);
    expect(retry.content["application/json"].schema.anyOf).toEqual([
      { required: ["eventId"], properties: { eventId: { type: "string", pattern: "\\S" } } },
      { required: ["all"], properties: { all: { const: true } } },
    ]);
    expect(spec.paths["/agentmemory/slot/replace"].post.requestBody?.content["application/json"].schema.required).toEqual(["content", "label"]);
    const workspace = spec.paths["/agentmemory/workspace"].post;
    expect(spec.components.securitySchemes.workspaceBearerAuth).toMatchObject({
      type: "http", scheme: "bearer", description: expect.stringContaining("workspaces.json"),
    });
    expect(workspace.security).toEqual([{ workspaceBearerAuth: [] }]);
    expect(workspace.description).toContain("workspace bearer token");
    expect(workspace.requestBody).toMatchObject({ required: true });
    expect(JSON.stringify(workspace.requestBody)).toContain('"const":"checkpoint"');
    expect(Object.keys(workspace.responses)).toEqual(expect.arrayContaining(["201", "401", "403", "409", "410"]));
    const restricted = spec.paths["/agentmemory/workspace/mcp"];
    for (const op of Object.values(restricted)) expect(op.security).toEqual([{ workspaceBearerAuth: [] }]);
    expect(restricted.post.responses).toHaveProperty("413");
    expect(restricted.post.description).toContain("workspace bearer token");
    expect(restricted.get.responses).toHaveProperty("405");
    expect(restricted.delete.responses).toHaveProperty("405");
    const mcp = spec.paths["/agentmemory/mcp"];
    expect(mcp.post.security).toBeUndefined();
    expect(restricted.post.requestBody).toEqual(mcp.post.requestBody);
    expect(restricted.post.parameters).toEqual(mcp.post.parameters);
    expect(mcp.post.parameters).toMatchObject([
      {
        name: "MCP-Protocol-Version", in: "header", required: false,
        schema: { enum: expect.arrayContaining(["2026-07-28", "2025-03-26"]) },
        description: expect.stringContaining('params._meta["io.modelcontextprotocol/protocolVersion"]'),
      },
      { name: "Mcp-Method", in: "header", required: false, description: expect.stringContaining("JSON-RPC method") },
      { name: "Mcp-Name", in: "header", required: false, description: expect.stringMatching(/params.name.*params.uri/) },
    ]);
    expect(Object.keys(mcp.post.responses)).toEqual(expect.arrayContaining(["200", "202"]));
    expect(Object.keys(mcp.get.responses)).toContain("405");
    const mcpBody = JSON.stringify(mcp.post.requestBody);
    expect(mcpBody).toContain('"enum":["initialize","server/discover"]');
    expect(mcpBody).toContain("io.modelcontextprotocol/protocolVersion");
    expect(mcpBody).toContain("io.modelcontextprotocol/clientCapabilities");
    expect(mcp.post.responses["400"]).toEqual(expect.objectContaining({ content: { "application/json": { schema: { $ref: "#/components/schemas/JsonRpcError" } } } }));
    expect(mcp.get.responses["405"]).toEqual(expect.objectContaining({ content: { "application/json": { schema: { $ref: "#/components/schemas/JsonRpcError" } } } }));
    expect(mcp.post.responses["401"]).toEqual(expect.objectContaining({ content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } }));
    expect(spec.paths["/agentmemory/viewer"].get.responses["404"]).toMatchObject({ content: { "text/html": {} } });
    expect(spec.paths["/agentmemory/health"].get.security).toBeUndefined();
    expect(spec.paths["/agentmemory/health"].get.responses).not.toHaveProperty("415");
    expect(spec.paths["/agentmemory/memories/{id}"].get.parameters).toEqual(
      expect.arrayContaining([{ name: "id", in: "path", required: true, schema: { type: "string" } }]),
    );
  });

  it("derives a typed operation from a synthetic handler", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentmemory-openapi-"));
    try {
      mkdirSync(join(dir, "triggers"));
      writeFileSync(
        join(dir, "triggers", "demo.ts"),
        `
        const LIMIT_PARAMS = ["before", "after"] as const;
        function readWindow(params: Record<string, string>) {
          for (const name of LIMIT_PARAMS) params[name];
        }
        export function register(sdk: any, secret: string) {
          sdk.registerFunction("api::demo", async (req: any) => {
            const denied = checkAuth(req, secret);
            if (denied) return denied;
            const body = (req.body ?? {}) as Record<string, unknown>;
            if (typeof body.name !== "string") return { status_code: 400, body: { error: "name is required" } };
            if (!Array.isArray(body.tags)) return { status_code: 422, body: { error: "tags" } };
            const limit = parseInt(req.query_params?.["limit"]);
            readWindow(req.query_params);
            const result = await sdk.trigger({ function_id: "mem::demo", payload: { name: body.name, limit } });
            return { status_code: 201, body: result };
          });
          sdk.registerTrigger({ type: "http", function_id: "api::demo", config: { api_path: "/agentmemory/demo/:id", http_method: "POST" } });
        }
        `,
      );
      const spec = buildOpenApi({ srcDir: dir, readme: "", version: "1.2.3" }) as unknown as Spec;
      const op = spec.paths["/agentmemory/demo/{id}"].post;
      expect(op.operationId).toBe("postDemoById");
      expect(op.description).toContain("`mem::demo`");
      expect(op.requestBody?.content["application/json"].schema.properties).toEqual({ name: { type: "string" }, tags: { type: "array", items: {} } });
      expect(op.requestBody?.content["application/json"].schema.required).toEqual(["name", "tags"]);
      expect(op.parameters).toEqual([
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "after", in: "query", required: false, schema: { type: "string" } },
        { name: "before", in: "query", required: false, schema: { type: "string" } },
        { name: "limit", in: "query", required: false, schema: { type: "integer" } },
      ]);
      expect(Object.keys(op.responses).sort()).toEqual(["201", "400", "401", "403", "415", "422"]);
      expect(op.security).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
