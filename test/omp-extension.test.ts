import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as zod from "zod";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import agentmemoryExtension from "../integrations/omp/index.ts";
import { hookAgentId } from "../src/hooks/_endpoint.js";
import { appendSpool, spoolSummary } from "../src/capture/spool.js";
import { resolveSecret } from "../integrations/omp/security.ts";

// The host dispatches heterogeneous event/tool signatures; this test double
// intentionally uses any at that boundary so tests can supply partial events.
const shutdowns: (() => Promise<unknown>)[] = [];
function extension() {
  const handlers = new Map<string, (...args: any[]) => any>();
  const tools = new Map<string, any>();
  const ctx = {
    cwd: "/workspace/project-alpha",
    sessionManager: { getSessionFile: () => "/sessions/first.jsonl", getSessionId: () => "first" },
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  };
  agentmemoryExtension({
    zod,
    on: (name: string, handler: any) => handlers.set(name, handler),
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: vi.fn(),
  } as any);
  shutdowns.push(() => handlers.get("session_shutdown")!({}));
  return { handlers, tools, ctx };
}

function sessionRequests() {
  return vi.mocked(fetch).mock.calls
    .filter(([url]) => /\/(observe|session\/(start|end))$/.test(String(url)))
    .map(([url, options]) => ({ path: String(url).split("/agentmemory/")[1], body: JSON.parse(options!.body as string) }));
}

describe("omp extension", () => {
  let fixtureHome: string;
  beforeEach(() => {
    fixtureHome = mkdtempSync(join(tmpdir(), "omp-extension-"));
    vi.stubEnv("HOME", fixtureHome);
    vi.stubEnv("USERPROFILE", fixtureHome);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", join(fixtureHome, "spool"));
    vi.stubEnv("AGENTMEMORY_URL", "http://127.0.0.1:43392");
    vi.stubEnv("AGENTMEMORY_SECRET", "");
    vi.stubEnv("AGENTMEMORY_PROJECT_NAME", "");
    vi.stubEnv("AGENT_ID", "");
    vi.stubEnv("AGENTMEMORY_CREDENTIAL_MODE", "");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ status: "healthy", results: [] }))));
  });

  afterEach(async () => {
    vi.mocked(fetch).mockImplementation(async () => Response.json({ status: "healthy" }));
    await Promise.all(shutdowns.splice(0).map(stop => stop()));
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(fixtureHome, { recursive: true, force: true });
  });

  it("preserves the host's system prompt blocks", async () => {
    const { handlers, ctx } = extension();
    const result = await handlers.get("before_agent_start")!({ prompt: "hello", systemPrompt: ["first policy", "second policy"] }, ctx);
    expect(result.systemPrompt).toEqual(["first policy", "second policy", expect.stringContaining("memory_search")]);
  });

  it("scopes saved and recalled memories to the host workspace", async () => {
    const { handlers, tools, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    await tools.get("memory_save").execute("save", { content: "Use pnpm" });
    await tools.get("memory_search").execute("search", { query: "package manager" });
    await handlers.get("before_agent_start")!({ prompt: "package manager", systemPrompt: [] }, ctx);
    const calls = vi.mocked(fetch).mock.calls;
    for (const [url, options] of calls.filter(([url]) => /remember|smart-search/.test(String(url)))) {
      expect(JSON.parse(options!.body as string), String(url)).toMatchObject({ project: "project-alpha" });
    }
    expect(JSON.parse(calls.find(([url]) => String(url).endsWith("session/start"))![1]!.body as string)).toMatchObject({ cwd: ctx.cwd });
  });

  it("recalls and saves under the agent that owns its captures", async () => {
    vi.stubEnv("AGENT_ID", "developer");
    const { handlers, tools, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    await tools.get("memory_save").execute("save", { content: "Use pnpm" });
    await tools.get("memory_search").execute("search", { query: "package manager" });
    await handlers.get("before_agent_start")!({ prompt: "package manager", systemPrompt: [] }, ctx);
    await handlers.get("session_before_compact")!({});
    const bodies = (path: string) => vi.mocked(fetch).mock.calls
      .filter(([url]) => String(url).endsWith(`/agentmemory/${path}`)).map(([, options]) => JSON.parse(options!.body as string));
    expect(bodies("remember")).toEqual([expect.objectContaining({ agentId: "developer" })]);
    const recalls = [...bodies("smart-search"), ...bodies("context")];
    expect(recalls).toHaveLength(3);
    for (const body of recalls) expect(body).toMatchObject({ agentId: "developer", contextScope: "default" });
  });

  it.each([
    ["space", "a".repeat(127) + " suffix", "a".repeat(127)],
    ["surrogate", "a".repeat(127) + "😀", "a".repeat(127)],
    ["complete pair", "b".repeat(126) + "😀tail", "b".repeat(126) + "😀"],
    ["explicit wildcard", " * ", undefined],
    ["wildcard at the cut", "*" + " ".repeat(127) + "suffix", undefined],
  ])("bounds capture IDs and keeps wildcards out of extension reads for %s", async (_case, configured, expected) => {
    vi.stubEnv("AGENT_ID", configured);
    vi.stubEnv("CLAUDE_PLUGIN_OPTION_AGENT_ID", "");
    expect(hookAgentId()).toBe(expected ?? "*");
    const { handlers, tools, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    await tools.get("memory_save").execute("save", { content: "Use pnpm" });
    await tools.get("memory_search").execute("search", { query: "package manager" });
    await handlers.get("session_before_compact")!({}, ctx);
    await handlers.get("session_shutdown")!({});
    const requests = vi.mocked(fetch).mock.calls.filter(([, options]) => options?.body);
    expect(requests.length).toBeGreaterThanOrEqual(5);
    for (const [url, options] of requests) {
      expect(JSON.parse(options!.body as string).agentId, String(url)).toBe(expected);
    }
  });

  it("never sends a wildcard AGENT_ID as its identity", async () => {
    vi.stubEnv("AGENT_ID", " * ");
    const { handlers, tools, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    await tools.get("memory_save").execute("save", { content: "Use pnpm" });
    await tools.get("memory_search").execute("search", { query: "package manager" });
    await handlers.get("before_agent_start")!({ prompt: "package manager", systemPrompt: [] }, ctx);
    await handlers.get("session_before_compact")!({});
    await handlers.get("session_shutdown")!({});
    const sent = vi.mocked(fetch).mock.calls.filter(([, options]) => options?.body)
      .map(([url, options]) => [String(url).split("/agentmemory/")[1], JSON.parse(options!.body as string).agentId]);
    expect(new Set(sent.map(([path]) => path))).toEqual(
      new Set(["session/start", "remember", "smart-search", "observe", "context", "session/end"]));
    expect(sent.filter(([, agentId]) => agentId !== undefined)).toEqual([]);
  });

  it("leaves complete tool output available to the model", async () => {
    const { handlers } = extension();
    const messages = [{ role: "toolResult", content: [{ type: "text", text: "x".repeat(12000) + "important final lines" }] }];
    const result = await handlers.get("context")!({ messages });
    expect(result?.messages ?? messages).toEqual(messages);
  });

  it("starts an independent session after a host session switch", async () => {
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    const result = { toolName: "read", input: { path: "same.txt" }, content: [{ type: "text", text: "same output" }] };
    handlers.get("tool_result")!(result);
    ctx.sessionManager.getSessionFile = () => "/sessions/second.jsonl";
    ctx.sessionManager.getSessionId = () => "second";
    await handlers.get("session_switch")?.({ reason: "new" }, ctx);
    handlers.get("tool_result")!(result);
    const posts = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("observe")).map(([,options]) => JSON.parse(options!.body as string));
    expect(posts.map(post => post.sessionId)).toEqual(["first", "second"]);
    for (const { body } of sessionRequests()) expect(body).not.toHaveProperty("agentId");
  });

  it("keeps a rejected session out of live capture, offline replay and finalization across a switch", async () => {
    vi.stubEnv("AGENT_ID", " agent-a ");
    const url = process.env.AGENTMEMORY_URL!;
    appendSpool(url, "blocked", { sessionId: "first", project: "project-alpha", agentId: "agent-a" }, "offline");
    const other = { sessionId: "other", project: "other-project", agentId: "other-agent" };
    appendSpool(url, "allowed", other, "offline");
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(fetch).mockImplementation(async (url, options) => {
      if (String(url).endsWith("session/start") && JSON.parse(options!.body as string).sessionId === "first") {
        await pending;
        return Response.json({}, { status: 409 });
      }
      return Response.json({ status: "healthy" });
    });
    const { handlers, ctx } = extension();
    const start = handlers.get("session_start")!({}, ctx);
    handlers.get("auto_retry_start")!({});
    release();
    await start;
    await handlers.get("before_agent_start")!({ prompt: "blocked prompt", systemPrompt: [] }, ctx);
    ctx.sessionManager.getSessionId = () => "second";
    ctx.cwd = "/workspace/project-beta";
    await handlers.get("session_switch")!({ reason: "new" }, ctx);
    handlers.get("auto_retry_end")!({});
    await handlers.get("session_shutdown")!({});
    const requests = sessionRequests();
    expect(requests.filter(r => r.body.sessionId === "first").map(r => r.path)).toEqual(["session/start"]);
    expect(requests.find(r => r.body.sessionId === "other")?.body).toMatchObject(other);
    expect(spoolSummary(url).records).toBe(1);
    const second = requests.filter(r => r.body.sessionId === "second");
    expect(second.map(r => r.path)).toEqual(["session/start", "observe", "session/end"]);
    for (const { body } of second) expect(body).toMatchObject({ project: "project-beta", agentId: "agent-a" });
  });

  it("awaits finalization before shutdown returns without starting long consolidation jobs", async () => {
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    const order: string[] = [];
    vi.mocked(fetch).mockImplementation(async (url) => {
      order.push(String(url).split("/agentmemory/")[1]);
      await new Promise(resolve => setTimeout(resolve, 5));
      return new Response(JSON.stringify({ success: true }));
    });
    await handlers.get("session_shutdown")!({});
    expect(order).toEqual(["session/end"]);
  });

  it("finalizes the previous session before registering a switched session", async () => {
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    vi.mocked(fetch).mockClear();
    ctx.sessionManager.getSessionId = () => "second";
    await handlers.get("session_switch")!({ reason: "new" }, ctx);
    const lifecycle = vi.mocked(fetch).mock.calls
      .filter(([url]) => /session\/(start|end)$/.test(String(url)))
      .map(([url, options]) => [String(url).split("/agentmemory/")[1], JSON.parse(options!.body as string).sessionId]);
    expect(lifecycle).toEqual([["session/end", "first"], ["session/start", "second"]]);
  });

  it("authenticates to the local daemon using its saved secret", async () => {
    const home = mkdtempSync(join(tmpdir(), "omp-auth-"));
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      vi.stubEnv("AGENTMEMORY_SECRET", "");
      mkdirSync(join(home, ".agentmemory"));
      writeFileSync(join(home, ".agentmemory", "secret"), "local-fixture-secret\n");
      const { tools } = extension();
      await tools.get("memory_health").execute();
      expect(vi.mocked(fetch).mock.lastCall?.[1]?.headers).toMatchObject({ Authorization: "Bearer local-fixture-secret" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([[5, 5, 5], [2, 5, 5], [0, 8, 3], [8, 8, 10], [1, 0, 5], [0, 0, 5]])(
    "shares the result limit across %i memories and %i lessons (limit %i)", async (memories, lessons, limit) => {
      const results = Array.from({ length: memories }, (_, i) => ({ title: `Memory ${i}`, narrative: "fact" }));
      const learned = Array.from({ length: lessons }, (_, i) => ({ content: `Lesson ${i}` }));
      vi.mocked(fetch).mockImplementation(async url => Response.json(String(url).endsWith("health")
        ? { status: "healthy" } : { results, lessons: learned }));
      const { tools, handlers, ctx } = extension();
      const result = await tools.get("memory_search").execute("search", { query: "facts", limit });
      expect(result.details.results).toEqual(results.slice(0, limit));
      expect(result.details.lessons).toEqual(learned.slice(0, Math.max(0, limit - memories)));
      expect(result.content[0].text.split("\n").filter((line: string) => line.startsWith("- "))).toHaveLength(Math.min(memories + lessons, limit));
      const recall = await handlers.get("before_agent_start")!({ prompt: "facts", systemPrompt: [] }, ctx);
      expect((recall.message?.content || "").split("\n").filter((line: string) => line.startsWith("- "))).toHaveLength(Math.min(memories + lessons, 5));
    },
  );

  it.each(["", "0", "1"])("blocks remote plaintext credentials regardless of HTTPS setting %s", setting => {
    vi.stubEnv("AGENTMEMORY_REQUIRE_HTTPS", setting);
    vi.stubEnv("AGENTMEMORY_URL", "http://memory.example.test");
    vi.stubEnv("AGENTMEMORY_SECRET", "remote-fixture");
    expect(() => extension()).toThrow("Use HTTPS or an SSH tunnel");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends explicit HTTPS credentials without following redirects", async () => {
    vi.stubEnv("AGENTMEMORY_URL", "https://memory.example.test");
    vi.stubEnv("AGENTMEMORY_SECRET", "remote-fixture");
    const { tools } = extension();
    await tools.get("memory_health").execute();
    expect(fetch).toHaveBeenCalledWith("https://memory.example.test/agentmemory/health", expect.objectContaining({
      redirect: "error", headers: { Authorization: "Bearer remote-fixture" },
    }));
  });

  it("includes recalled lessons even when no observations match", async () => {
    vi.mocked(fetch).mockImplementation(async (url) => new Response(JSON.stringify(String(url).endsWith("health")
      ? { status: "healthy" }
      : { results: [], lessons: [{ content: "Prefer cobalt labels", confidence: 0.9 }] })));
    const { handlers, tools, ctx } = extension();
    const result = await tools.get("memory_search").execute("search", { query: "labels" });
    expect(result.content[0].text).toContain("Prefer cobalt labels");
    const prompt = await handlers.get("before_agent_start")!({ prompt: "labels", systemPrompt: [] }, ctx);
    expect(prompt.message).toMatchObject({ customType: "agentmemory-recall", content: expect.stringContaining("Prefer cobalt labels"), display: false });
    expect(prompt.systemPrompt.join("\n")).not.toContain("Prefer cobalt labels");
  });

  it("continues capture and recall while the server reports degraded health", async () => {
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ status: "degraded", results: [] })));
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    await handlers.get("before_agent_start")!({ prompt: "hello", systemPrompt: [] }, ctx);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("session/start"))).toBe(true);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("smart-search"))).toBe(true);
  });

  it("distinguishes failed searches from empty search results", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("Unauthorized", { status: 401 }));
    const { tools } = extension();
    const result = await tools.get("memory_search").execute("search", { query: "hello" });
    expect(result.details.ok).toBe(false);
    expect(result.content[0].text).toContain("Failed to search");
  });

  it("completes a search that takes longer than the old three second budget", async () => {
    // Node's AbortSignal.timeout runs on the platform clock, not Vitest timers.
    vi.mocked(fetch).mockImplementation((_url, options) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ results: [{ title: "Slow fact", narrative: "arrived" }] })), 3100);
      options?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(options.signal!.reason); });
    }));
    const { tools } = extension();
    const result = await tools.get("memory_search").execute("search", { query: "slow" });
    expect(result.content[0].text).toContain("Slow fact");
    expect(result.details.results).toHaveLength(1);
  }, 10000);

  it("reports a timed out search distinctly without leaking credentials", async () => {
    vi.stubEnv("AGENTMEMORY_SECRET", "timeout-canary-secret");
    vi.mocked(fetch).mockRejectedValue(new DOMException("The operation timed out.", "TimeoutError"));
    const { tools } = extension();
    const result = await tools.get("memory_search").execute("search", { query: "hello" });
    expect(result.details).toMatchObject({ ok: false, error: "timeout" });
    expect(result.content[0].text).toContain("did not finish within 15 seconds");
    expect(result.content[0].text).not.toContain("timeout-canary-secret");
  });

  it("reports an unreachable server distinctly from a timeout", async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError("fetch failed"));
    const { tools } = extension();
    const result = await tools.get("memory_search").execute("search", { query: "hello" });
    expect(result.details).toMatchObject({ ok: false, error: "connection" });
    expect(result.content[0].text).toContain("unreachable");
  });

  it("reports an HTTP error with its status without leaking the response body", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("secret-canary-in-body", { status: 401 }));
    const { tools } = extension();
    const result = await tools.get("memory_search").execute("search", { query: "hello" });
    expect(result.details).toMatchObject({ ok: false, error: "http" });
    expect(result.content[0].text).toContain("HTTP 401");
    expect(result.content[0].text).not.toContain("secret-canary-in-body");
  });

  it.each([
    [200, new DOMException("Aborted", "AbortError"), "timeout"],
    [200, new TypeError("Connection reset"), "connection"],
    [401, new DOMException("Aborted", "AbortError"), "http"],
    [503, new TypeError("Connection reset"), "http"],
  ] as const)("classifies HTTP %i with a body read failure (%s) as %s", async (status, failure, error) => {
    const response = Response.json({}, { status });
    vi.spyOn(response, "json").mockRejectedValue(failure);
    vi.mocked(fetch).mockResolvedValue(response);
    const { tools } = extension();
    const result = await tools.get("memory_search").execute("search", { query: "hello" });
    expect(result.details).toMatchObject({ ok: false, error });
    if (error === "http") expect(result.content[0].text).toContain(`HTTP ${status}`);
  });

  it.each([200, 202, 413])("keeps a recoverable copy only for aborted successful captures (HTTP %i)", async status => {
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    const response = Response.json({}, { status });
    const read = vi.spyOn(response, "json").mockRejectedValue(new DOMException("Aborted", "AbortError"));
    vi.mocked(fetch).mockImplementation(async url =>
      String(url).endsWith("observe") ? response : Response.json({ status: "healthy", results: [] }));
    await handlers.get("before_agent_start")!({ prompt: "hello", systemPrompt: [] }, ctx);
    await handlers.get("session_shutdown")!({});
    expect(read).toHaveBeenCalled();
    const events = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("observe"))
      .map(([, options]) => JSON.parse(options!.body as string).eventId);
    expect(spoolSummary(process.env.AGENTMEMORY_URL!).records).toBe(status === 413 ? 0 : 1);
    if (status === 413) expect(events).toHaveLength(1);
    else {
      expect(events.length).toBeGreaterThan(1);
      expect(new Set(events).size).toBe(1);
    }
  });

  it.each([
    "not json", "{}", '{"results":[null]}', '{"results":[],"lessons":{}}',
    '{"lessons":[null]}', '{"lessons":[{"content":3}]}', '{"results":[{"observation":{"title":42}}]}',
    '{"results":[{"type":{}}]}', '{"results":[{"narrative":false}]}',
  ])("reports invalid search data: %s", async body => {
    vi.mocked(fetch).mockResolvedValue(new Response(body, { status: 200 }));
    const { tools } = extension();
    const result = await tools.get("memory_search").execute("search", { query: "hello" });
    expect(result.details).toMatchObject({ ok: false, error: "invalid" });
    expect(result.content[0].text).toContain("invalid response");
  });

  it("skips malformed automatic recall without interrupting the prompt", async () => {
    vi.mocked(fetch).mockImplementation(async url => Response.json(String(url).endsWith("smart-search")
      ? { results: [null] } : { status: "healthy" }));
    const { handlers, ctx } = extension();
    const prompt = await handlers.get("before_agent_start")!({ prompt: "hello", systemPrompt: [] }, ctx);
    expect(prompt.message).toBeUndefined();
  });

  it("does not store embedded image data in tool captures", async () => {
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    handlers.get("tool_result")!({ toolName: "read", input: {}, content: [{ type: "text", text: "screenshot: data:image/png;base64,aGVsbG8=" }] });
    const payload = JSON.parse(vi.mocked(fetch).mock.lastCall![1]!.body as string);
    expect(payload.data.tool_output).toBe("screenshot: [image data]");
  });

  it("captures failed tools as failures for server-side error recall", async () => {
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    handlers.get("tool_result")!({ toolName: "read", input: { path: "missing.ts" }, content: [{ type: "text", text: "not found" }], isError: true });
    const payload = JSON.parse(vi.mocked(fetch).mock.lastCall![1]!.body as string);
    expect(payload.hookType).toBe("post_tool_failure");
    expect(payload.data.is_error).toBe(true);
  });

  it("accepts stored credentials on the full loopback range in strict HTTPS mode", async () => {
    vi.stubEnv("AGENTMEMORY_REQUIRE_HTTPS", "1");
    vi.stubEnv("AGENTMEMORY_URL", "http://127.0.0.2:3111");
    mkdirSync(join(fixtureHome, ".agentmemory"));
    writeFileSync(join(fixtureHome, ".agentmemory", "secret"), "loopback-fixture");
    const { tools } = extension();
    await tools.get("memory_health").execute();
    expect(vi.mocked(fetch).mock.lastCall?.[1]?.headers).toMatchObject({ Authorization: "Bearer loopback-fixture" });
  });

  it("never discovers local credentials for a remote URL or explicit-only client", () => {
    const home = mkdtempSync(join(tmpdir(), "omp-auth-"));
    try {
      vi.stubEnv("HOME", home);
      mkdirSync(join(home, ".agentmemory"));
      writeFileSync(join(home, ".agentmemory", "secret"), "local-fixture-secret");
      expect(resolveSecret("https://remote.example")).toBe("");
      expect(resolveSecret("http://127.0.0.1", "explicit-fixture")).toBe("explicit-fixture");
      vi.stubEnv("AGENTMEMORY_CREDENTIAL_MODE", "explicit");
      expect(resolveSecret("http://127.0.0.1")).toBe("");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("preserves compaction instructions while adding fetched memory context", async () => {
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ context: "compaction memory" })));
    await handlers.get("session_before_compact")!({ customInstructions: "keep the plan" });
    expect(await handlers.get("session.compacting")!({ sessionId: "first" })).toEqual({ context: ["compaction memory"] });
  });

  it("injects optional enrichment as a valid custom message without changing tool content", async () => {
    vi.stubEnv("AGENTMEMORY_INJECT_CONTEXT", "1");
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    handlers.get("tool_call")!({ toolName: "read", input: { path: "sample.ts" } });
    vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ context: "file convention" })));
    const messages = [{ role: "user", content: "read sample" }];
    const result = await handlers.get("context")!({ messages });
    expect(result.messages[0]).toEqual(messages[0]);
    expect(result.messages[1]).toMatchObject({ role: "custom", customType: "agentmemory-context", content: expect.stringContaining("file convention"), display: false });
  });

  it("bounds a stalled finalization request within the host shutdown deadline", async () => {
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    vi.mocked(fetch).mockImplementation((_url, options) => new Promise((_resolve, reject) => {
      options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason));
    }));
    const started = Date.now();
    await handlers.get("session_shutdown")!({});
    expect(Date.now() - started).toBeLessThan(1900);
  });
  it("captures prompts, failed tools and final replies while the daemon is offline", async () => {
    vi.stubEnv("AGENT_ID", "offline-agent");
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx);
    await handlers.get("before_agent_start")!({ prompt: "offline work", systemPrompt: [] }, ctx);
    handlers.get("tool_result")!({ toolName: "read", toolCallId: "offline-tool", input: {}, content: [{ type: "text", text: "missing" }], isError: true });
    handlers.get("agent_end")!({ messages: [{ role: "assistant", content: "offline reply" }] });
    await handlers.get("session_shutdown")!({});
    expect(spoolSummary(process.env.AGENTMEMORY_URL!).records).toBe(3);
    for (const { body } of sessionRequests()) expect(body).toMatchObject({ project: "project-alpha", agentId: "offline-agent" });
  });

  it("filters memory tools and configured exclusions without changing model-visible results", async () => {
    vi.stubEnv("AGENTMEMORY_CAPTURE_DENY", "bash");
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx); vi.mocked(fetch).mockClear();
    for (const toolName of ["memory_save", "mcp__agentmemory__memory_search", "mcp__agentmemory_memory_sessions", "bash"]) {
      expect(handlers.get("tool_result")!({ toolName, input: {}, content: [{ type: "text", text: "original" }] })).toBeUndefined();
    }
    handlers.get("tool_result")!({ toolName: "write", input: { path: "xd://mcp__agentmemory_memory_sessions", content: "{}" }, content: [{ type: "text", text: "recalled session" }] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps distinct identical tool calls and deduplicates redelivery of the same call", async () => {
    const { handlers, ctx } = extension();
    await handlers.get("session_start")!({}, ctx); vi.mocked(fetch).mockClear();
    const event = { toolName: "read", input: {}, content: [{ type: "text", text: "same" }] };
    for (const toolCallId of ["one", "two", "two"]) handlers.get("tool_result")!({ ...event, toolCallId });
    const posts = vi.mocked(fetch).mock.calls.map(([, options]) => JSON.parse(options!.body as string));
    expect(posts).toHaveLength(2); expect(posts[0].eventId).not.toBe(posts[1].eventId);
  });

  it("redacts capture before truncation without modifying original tool output", async () => {
    vi.stubEnv("AGENTMEMORY_CAPTURE_OUTPUT_MAX", "100");
    const { handlers, ctx } = extension(); await handlers.get("session_start")!({}, ctx);
    const event = { toolName: "read", input: { clientSecret: "short-secret" }, content: [{ type: "text", text: "<private>" + "secret".repeat(100) + "</private> safe suffix" }] };
    handlers.get("tool_result")!(event);
    const payload = JSON.parse(vi.mocked(fetch).mock.lastCall![1]!.body as string);
    expect(payload.data.tool_output).toBe("[REDACTED] safe suffix");
    expect(payload.data.tool_input).not.toContain("short-secret");
    expect(event.content[0].text).toContain("<private>");
  });
  it("scrubs secrets in metadata and input keys before any request reaches the wire", async () => {
    const secret = "ghp_" + "a".repeat(36);
    vi.stubEnv("AGENTMEMORY_PROJECT_NAME", secret);
    const { handlers, ctx } = extension(); ctx.cwd = `/workspace/${secret}`;
    await handlers.get("session_start")!({}, ctx);
    await handlers.get("before_agent_start")!({ prompt: "work", systemPrompt: [] }, ctx);
    const input = { [secret]: "preserved value" };
    handlers.get("tool_result")!({ toolName: "read", input, content: [{ type: "text", text: "done" }] });
    const requests = vi.mocked(fetch).mock.calls.filter(([, options]) => options?.body);
    expect(requests.length).toBeGreaterThan(0);
    for (const [, options] of requests) expect(options!.body).not.toContain(secret);
    const capture = JSON.parse(vi.mocked(fetch).mock.lastCall![1]!.body as string);
    expect(capture).toMatchObject({ project: "[REDACTED_SECRET]", cwd: "/workspace/[REDACTED_SECRET]" });
    expect(JSON.parse(capture.data.tool_input)).toEqual({ "[REDACTED_SECRET]": "preserved value" });
    expect(Object.keys(input)).toEqual([secret]);
    vi.stubEnv("AGENTMEMORY_CAPTURE_OUTPUT_MAX", "100");
    handlers.get("tool_result")!({ toolName: "read", input: { prefix: "x".repeat(60), ...input }, content: [] });
    expect(vi.mocked(fetch).mock.lastCall![1]!.body).not.toContain("ghp_");
  });

  it("does not capture a final reply while OMP is still continuing asynchronously", async () => {
    const { handlers, ctx } = extension();
    await handlers.get("before_agent_start")!({ prompt: "work", systemPrompt: [] }, ctx); vi.mocked(fetch).mockClear();
    const event = { messages: [{ role: "assistant", content: "partial" }] };
    handlers.get("agent_end")!({ ...event, willContinue: true });
    handlers.get("agent_end")!({ ...event, awaitingAsyncWork: true });
    expect(fetch).not.toHaveBeenCalled();
    handlers.get("agent_end")!(event); expect(fetch).toHaveBeenCalledTimes(1);
  });

});
