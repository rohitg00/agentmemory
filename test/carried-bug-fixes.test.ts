import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { parseJsonLenient, readJsonForUpdate, readJsonSafe } from "../src/cli/connect/util.js";
import { createJsonMcpAdapter } from "../src/cli/connect/json-mcp-adapter.js";
import { OpenAIProvider } from "../src/providers/openai.js";
import { resolveHookEndpoint } from "../src/hooks/_endpoint.js";
import { registerApiTriggers } from "../src/triggers/api.js";

const tempDir = () => mkdtempSync(join(tmpdir(), "am-carried-"));

describe("agent config files with comments", () => {
  it("parses comments and trailing commas and leaves string content alone", () => {
    const parsed = parseJsonLenient<Record<string, unknown>>(`{
      // line comment
      "theme": "One Dark", /* block */
      "url": "https://example.com/a//b",
      "note": "keep, } this",
      "list": [1, 2,],
    }`);
    expect(parsed).toEqual({
      theme: "One Dark",
      url: "https://example.com/a//b",
      note: "keep, } this",
      list: [1, 2],
    });
  });

  it("treats a missing or empty file as no config", () => {
    const dir = tempDir();
    const empty = join(dir, "empty.json");
    writeFileSync(empty, "  \n");
    expect(readJsonForUpdate(join(dir, "missing.json"))).toBeNull();
    expect(readJsonForUpdate(empty)).toBeNull();
  });

  it("refuses to update a file it cannot parse", () => {
    const broken = join(tempDir(), "settings.json");
    writeFileSync(broken, '{ "theme": "One Dark", ');
    expect(readJsonSafe(broken)).toBeNull();
    expect(() => readJsonForUpdate(broken)).toThrow(/not valid JSON, so it was left unchanged/);
  });

  it("keeps existing settings when it adds the MCP server to a file with comments", async () => {
    const dir = tempDir();
    const configPath = join(dir, "settings.json");
    writeFileSync(configPath, '{\n  // my theme\n  "theme": "One Dark",\n}\n');
    const adapter = createJsonMcpAdapter({
      name: "zed-test",
      displayName: "Zed test",
      detectDir: dir,
      configPath,
      wrapperKey: "context_servers",
    } as never);
    const result = await adapter.install({ dryRun: false, force: false } as never);
    expect(result.kind).toBe("installed");
    const written = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(written.theme).toBe("One Dark");
    expect(written.context_servers.agentmemory).toBeDefined();
  });

  it("leaves a file it cannot parse untouched", async () => {
    const dir = tempDir();
    const configPath = join(dir, "settings.json");
    const original = '{ "theme": "One Dark", ';
    writeFileSync(configPath, original);
    const adapter = createJsonMcpAdapter({
      name: "zed-test",
      displayName: "Zed test",
      detectDir: dir,
      configPath,
      wrapperKey: "context_servers",
    } as never);
    await expect(adapter.install({ dryRun: false, force: false } as never)).rejects.toThrow(/left unchanged/);
    expect(readFileSync(configPath, "utf-8")).toBe(original);
  });
});

describe("OpenAI token limit parameter", () => {
  afterEach(() => vi.restoreAllMocks());

  const reply = (status: number, body: unknown) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

  it("retries with max_completion_tokens when the API rejects max_tokens, and remembers it", async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if ("max_tokens" in body) {
        return reply(400, { error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } });
      }
      return reply(200, { choices: [{ message: { content: "ok" } }] });
    }) as typeof fetch);
    const provider = new OpenAIProvider("test-key", "some-model", 512);
    expect(await provider.compress("system", "user")).toBe("ok");
    expect(await provider.compress("system", "user")).toBe("ok");
    expect(bodies.map((b) => Object.keys(b).filter((k) => k.startsWith("max_")))).toEqual([
      ["max_tokens"],
      ["max_completion_tokens"],
      ["max_completion_tokens"],
    ]);
    expect(bodies[1]!["max_completion_tokens"]).toBe(512);
  });

  it("does not retry on another 400", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((async () =>
      reply(400, { error: { message: "model not found" } })) as typeof fetch);
    const provider = new OpenAIProvider("test-key", "some-model", 512);
    await expect(provider.compress("system", "user")).rejects.toThrow(/OpenAI API error \(400\)/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("hook server URL", () => {
  const saved = process.env["AGENTMEMORY_ENV_FILE"];
  let envFile = "";

  beforeEach(() => {
    envFile = join(tempDir(), ".env");
    process.env["AGENTMEMORY_ENV_FILE"] = envFile;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env["AGENTMEMORY_ENV_FILE"];
    else process.env["AGENTMEMORY_ENV_FILE"] = saved;
  });

  it("reads AGENTMEMORY_URL from the env file when the environment has none", () => {
    writeFileSync(envFile, "AGENTMEMORY_URL=http://127.0.0.1:4111\n");
    expect(resolveHookEndpoint({}).url).toBe("http://127.0.0.1:4111");
  });

  it("prefers the environment over the env file", () => {
    writeFileSync(envFile, "AGENTMEMORY_URL=http://127.0.0.1:4111\n");
    expect(resolveHookEndpoint({ AGENTMEMORY_URL: "http://127.0.0.1:5111" }).url).toBe("http://127.0.0.1:5111");
  });

  it("falls back to the default without either", () => {
    writeFileSync(envFile, "OTHER=1\n");
    expect(resolveHookEndpoint({}).url).toBe("http://localhost:3111");
  });

  it("still blocks a plain HTTP remote URL from the env file", () => {
    writeFileSync(envFile, "AGENTMEMORY_URL=http://memory.example.com:3111\n");
    const endpoint = resolveHookEndpoint({});
    expect(endpoint.blocked).toBe(true);
    expect(endpoint.secret).toBe("");
  });
});

describe("REST errors name the real cause", () => {
  type Handler = (req: unknown) => Promise<{ status_code: number; body: Record<string, unknown> }>;

  function setup(fail: (functionId: string) => unknown) {
    const handlers = new Map<string, Handler>();
    const sdk = {
      registerFunction: (id: string, fn: Handler) => handlers.set(id, fn),
      registerTrigger: () => {},
      trigger: vi.fn(async (input: { function_id: string }) => { throw fail(input.function_id); }),
      on: () => {},
    };
    const kv = { get: async () => null, set: async () => null, delete: async () => {}, list: async () => [] };
    registerApiTriggers(sdk as never, kv as never);
    return (id: string) => handlers.get(id)!({ headers: {}, query_params: {}, body: {} });
  }

  it("graph query and stats return 500 with the error", async () => {
    const call = setup(() => new Error("state read timed out"));
    for (const id of ["api::graph-query", "api::graph-stats"]) {
      const res = await call(id);
      expect(res.status_code).toBe(500);
      expect(res.body).toEqual({ error: "state read timed out" });
    }
  });

  it("graph endpoints still report a missing graph function as not enabled", async () => {
    const res = await setup(() => new Error("Function mem::graph-stats not found"))("api::graph-stats");
    expect(res.status_code).toBe(503);
  });

  it("consolidate returns 500 with a readable message for a non-Error rejection", async () => {
    const res = await setup(() => ({ code: "TIMEOUT", message: "invocation timed out" }))("api::consolidate");
    expect(res.status_code).toBe(500);
    expect(res.body["error"]).toContain("invocation timed out");
  });
});
