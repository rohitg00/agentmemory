import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { parseJsonLenient, readJsonForUpdate, readJsonSafe } from "../src/cli/connect/util.js";
import { createJsonMcpAdapter } from "../src/cli/connect/json-mcp-adapter.js";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { OpenAIProvider } from "../src/providers/openai.js";
import { OpenRouterProvider } from "../src/providers/openrouter.js";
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

  it("rejects text that only looks valid once comments are removed", () => {
    for (const text of [
      '{"timeout":1/*gap*/2}',
      '{"theme":"dark"}/* unfinished',
      '{"models":[,]}',
      '{,}',
    ]) {
      expect(() => parseJsonLenient(text), text).toThrow();
    }
    expect(parseJsonLenient('{"a":[1,/* c */],}')).toEqual({ a: [1] });
    expect(parseJsonLenient('{"s":"a,]","n":{"x":1 , },}')).toEqual({ s: "a,]", n: { x: 1 } });
  });

  it("parses a large file with many trailing commas", () => {
    const rows = Array.from({ length: 20000 }, (_, i) => `"k${i}": [${i},],`).join("\n");
    const parsed = parseJsonLenient<Record<string, number[]>>(`{\n${rows}\n}`);
    expect(Object.keys(parsed)).toHaveLength(20000);
    expect(parsed["k19999"]).toEqual([19999]);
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
    expect(bodies.map(body => body.stream)).toEqual([false, false, false]);
  });

  it("retries every call of a parallel batch that was sent before the switch", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      await new Promise((done) => setTimeout(done, 5));
      if ("max_tokens" in body) {
        return reply(400, { error: { message: "Use 'max_completion_tokens' instead." } });
      }
      return reply(200, { choices: [{ message: { content: "ok" } }] });
    }) as typeof fetch);
    const provider = new OpenAIProvider("test-key", "some-model", 512);
    const results = await Promise.all([1, 2, 3, 4].map(() => provider.summarize("system", "user")));
    expect(results).toEqual(["ok", "ok", "ok", "ok"]);
  });

  it("gives the retry only the time that is left", async () => {
    const saved = process.env["OPENAI_TIMEOUT_MS"];
    process.env["OPENAI_TIMEOUT_MS"] = "10000";
    const budgets: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      budgets.push(ms);
      return realTimeout(ms);
    });
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      vi.spyOn(globalThis, "fetch").mockImplementation((async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        if ("max_tokens" in body) {
          now += 1500;
          return reply(400, { error: { message: "Use 'max_completion_tokens' instead." } });
        }
        return reply(200, { choices: [{ message: { content: "ok" } }] });
      }) as typeof fetch);
      const provider = new OpenAIProvider("test-key", "some-model", 512);
      expect(await provider.compress("system", "user")).toBe("ok");
      expect(budgets).toEqual([10000, 8500]);
    } finally {
      if (saved === undefined) delete process.env["OPENAI_TIMEOUT_MS"];
      else process.env["OPENAI_TIMEOUT_MS"] = saved;
    }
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

  it("ignores a blank or placeholder URL in the env file", () => {
    writeFileSync(envFile, 'AGENTMEMORY_URL="   "\n');
    expect(resolveHookEndpoint({}).url).toBe("http://localhost:3111");
    writeFileSync(envFile, "AGENTMEMORY_URL=${AGENTMEMORY_URL}\n");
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

  const triggered: Array<{ function_id: string; payload: unknown }> = [];

  function setup(fail: (functionId: string) => unknown) {
    const handlers = new Map<string, Handler>();
    triggered.length = 0;
    const sdk = {
      registerFunction: (id: string, fn: Handler) => handlers.set(id, fn),
      registerTrigger: () => {},
      trigger: vi.fn(async (input: { function_id: string; payload: unknown }) => {
        triggered.push(input);
        throw fail(input.function_id);
      }),
      on: () => {},
    };
    const kv = { get: async () => null, set: async () => null, delete: async () => {}, list: async () => [] };
    registerApiTriggers(sdk as never, kv as never);
    return (id: string, body: Record<string, unknown> = {}) =>
      handlers.get(id)!({ headers: {}, query_params: {}, body });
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

  it("a missing state function is a real error, not a disabled graph", async () => {
    const res = await setup(() => new Error("Function state::get not found"))("api::graph-stats");
    expect(res.status_code).toBe(500);
    expect(res.body).toEqual({ error: "Function state::get not found" });
  });

  it("a function_not_found code for another function is a real error", async () => {
    const err = Object.assign(new Error("worker for state::list is gone"), { code: "function_not_found" });
    const res = await setup(() => err)("api::graph-query");
    expect(res.status_code).toBe(500);
  });

  it("consolidate rejects values of the wrong type before it runs", async () => {
    const call = setup(() => new Error("must not run"));
    for (const body of [{ minObservations: "3" }, { minObservations: 0 }, { minObservations: 1.5 }, { project: " " }, { project: 7 }]) {
      const res = await call("api::consolidate", body);
      expect(res.status_code, JSON.stringify(body)).toBe(400);
    }
    expect(triggered).toHaveLength(0);
  });

  it("consolidate forwards only the fields it documents", async () => {
    await setup(() => new Error("stop"))("api::consolidate", { project: "p", minObservations: 3, other: "x" });
    expect(triggered[0]!.payload).toEqual({ project: "p", minObservations: 3 });
  });

  it("consolidate returns 500 with a readable message for a non-Error rejection", async () => {
    const res = await setup(() => ({ code: "TIMEOUT", message: "invocation timed out" }))("api::consolidate");
    expect(res.status_code).toBe(500);
    expect(res.body["error"]).toContain("invocation timed out");
  });
});

describe("OpenRouter answers without content", () => {
  beforeEach(() => {
    vi.stubEnv("OPENROUTER_RETRY_INCOMPLETE", "");
    vi.stubEnv("OPENROUTER_REASONING_EFFORT", "");
    vi.stubEnv("AGENTMEMORY_LLM_TIMEOUT_MS", "");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const answer = (choice: unknown) =>
    vi.spyOn(globalThis, "fetch").mockImplementation((async () =>
      new Response(JSON.stringify({ choices: [choice] }), { status: 200 })) as typeof fetch);
  const provider = () => new OpenRouterProvider("key", "some/model", 256, "https://openrouter.ai/api/v1/chat/completions");

  it("returns the content when there is some", async () => {
    answer({ message: { content: "ok" } });
    expect(await provider().compress("system", "user")).toBe("ok");
  });

  it("fails with a clear message when a reasoning model returns no answer", async () => {
    answer({ message: { content: "", reasoning: "thought result" } });
    await expect(provider().compress("system", "user")).rejects.toThrow(/reasoning but no answer/);
    vi.restoreAllMocks();
    answer({ message: { content: null, reasoning_content: "other field" } });
    await expect(provider().compress("system", "user")).rejects.toThrow(/reasoning but no answer/);
  });

  it("names the token limit when the answer was cut before any content", async () => {
    const fetch = answer({ finish_reason: "length", message: { content: "" } });
    await expect(provider().compress("system", "user")).rejects.toThrow(/hit max_tokens \(4096\)/);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("still fails on an empty answer with nothing to use", async () => {
    answer({ message: { content: "" } });
    await expect(provider().compress("system", "user")).rejects.toThrow(/unexpected response/);
  });
});

describe("PreToolUse enrichment for Codex apply_patch", () => {
  const script = join(resolve(__dirname, ".."), "plugin", "scripts", "pre-tool-use.mjs");

  async function enrichBody(payload: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    let received: Record<string, unknown> | undefined;
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        if (req.url?.endsWith("/agentmemory/enrich")) received = JSON.parse(raw);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ context: "" }));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    try {
      const child = spawn(process.execPath, [script], {
        env: {
          ...process.env,
          AGENTMEMORY_URL: `http://127.0.0.1:${address.port}`,
          AGENTMEMORY_SECRET: "",
          AGENTMEMORY_INJECT_CONTEXT: "true",
        },
        stdio: ["pipe", "ignore", "ignore"],
      });
      child.stdin.end(JSON.stringify(payload));
      await new Promise<void>((done, fail) => {
        child.on("error", fail);
        child.on("close", (code, signal) => {
          if (code === 0) done();
          else fail(new Error(`pre-tool-use exited with ${code ?? signal}`));
        });
      });
      return received;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }

  const patch = [
    "*** Begin Patch",
    "*** Update File: src/auth.ts",
    "@@",
    "-old",
    "+new",
    "*** Add File: test/auth.test.ts",
    "+content",
    "*** Update File: src/old-name.ts",
    "*** Move to: src/new-name.ts",
    "*** Update File: src/auth.ts",
    "*** End Patch",
  ].join("\n");

  it("sends the files named in the patch", async () => {
    const body = await enrichBody({
      session_id: "ses-codex",
      hook_event_name: "PreToolUse",
      tool_name: "apply_patch",
      tool_input: { command: patch },
      cwd: process.cwd(),
    });
    expect(body?.["files"]).toEqual(["src/auth.ts", "test/auth.test.ts", "src/old-name.ts", "src/new-name.ts"]);
    expect(body?.["toolName"]).toBe("apply_patch");
  });

  it("sends nothing for a patch that names no file", async () => {
    const body = await enrichBody({
      session_id: "ses-codex",
      hook_event_name: "PreToolUse",
      tool_name: "apply_patch",
      tool_input: { command: "*** Begin Patch\n*** End Patch" },
      cwd: process.cwd(),
    });
    expect(body).toBeUndefined();
  });
});
