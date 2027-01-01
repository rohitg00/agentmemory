import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../src/integrations/dsh.js";
import { appendSpool, drainSpool, endpointSpoolDir, reconcileSent, retainSent, spoolSummary } from "../src/capture/spool.js";

type Session = { id: string; header: { cwd: string } };
const url = "http://127.0.0.1:43111";
const nativeSpool = (target: string) => spoolSummary(target, { dir: endpointSpoolDir(target) });
const replayTime = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
let home: string;
let requests: { path: string; body: Record<string, unknown>; headers: Headers }[];
let reply: (path: string, body: Record<string, unknown>, signal: AbortSignal) => Promise<Response>;
let disposers: (() => Promise<void>)[];

function harness(config: Parameters<typeof apply>[1] = {}) {
  const listeners = new Map<string, Function>();
  let dispose!: () => Promise<void>;
  const warn = vi.fn();
  apply({ on: (event, listener) => { listeners.set(event, listener); },
    effect: callback => { dispose = callback(); }, logger: { warn } }, config);
  const stop = async () => { if (disposers.includes(stop)) { disposers.splice(disposers.indexOf(stop), 1); await dispose(); } };
  disposers.push(stop);
  const session: Session = { id: "dsh-session", header: { cwd: home } };
  const emit = (type: string, seq: number, data: Record<string, unknown>, target = session) =>
    listeners.get("session/event")!(target, { type, seq, time: 1000 + seq, data });
  const step = (decision: unknown = { kind: "enter", messages: [{ id: "prompt", role: "user", content: [] }], startsRequestSeries: true }, signal = new AbortController().signal) =>
    listeners.get("agent/pre-step")!({ agent: { session }, signal }, async () => decision);
  return { listeners, session, emit, step, stop, warn };
}
const observations = () => requests.filter(r => r.path === "/observe").map(r => r.body as Record<string, unknown> & { data: Record<string, unknown> });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "am-dsh-native-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("AGENTMEMORY_URL", url);
  vi.stubEnv("AGENTMEMORY_ENV_FILE", undefined);
  vi.stubEnv("AGENTMEMORY_DATA_DIR", undefined);
  vi.stubEnv("AGENTMEMORY_PROJECT_NAME", "dsh-test");
  vi.stubEnv("AGENTMEMORY_SECRET", "");
  vi.stubEnv("AGENTMEMORY_CAPTURE_ALLOW", "");
  vi.stubEnv("AGENTMEMORY_CAPTURE_DENY", "");
  vi.stubEnv("AGENTMEMORY_CAPTURE_OUTPUT_MAX", "");
  vi.stubEnv("AGENTMEMORY_CREDENTIAL_MODE", "");
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL", "true");
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", join(home, "spool"));
  requests = [];
  disposers = [];
  reply = async path => Response.json(path === "/session/start" ? { context: "Saved project facts" } : {}, { status: path === "/observe" ? 201 : 200 });
  vi.stubGlobal("fetch", vi.fn(async (target: string, options: RequestInit) => {
    const path = new URL(target).pathname.replace("/agentmemory", "");
    const body = options.body ? JSON.parse(String(options.body)) : {};
    requests.push({ path, body, headers: new Headers(options.headers) });
    return reply(path, body, options.signal!);
  }));
});
afterEach(async () => {
  for (const dispose of [...disposers]) await dispose();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("bundled DSH plugin", () => {
  it("captures and runs MCP tools against the same env-file-only daemon", async () => {
    vi.stubEnv("AGENTMEMORY_URL", "");
    vi.stubEnv("AGENTMEMORY_FORCE_PROXY", "1");
    vi.stubEnv("AGENTMEMORY_WORKSPACE_TOKEN", undefined);
    mkdirSync(join(home, ".agentmemory"));
    writeFileSync(join(home, ".agentmemory", ".env"), `export AGENTMEMORY_URL="${url}/" # local\nAGENTMEMORY_SECRET=test-local\n`);
    const h = harness();
    h.emit("user/message", 1, { content: "a prompt" });
    await h.stop();
    const { handleToolCall } = await import("../src/mcp/standalone.js");
    await handleToolCall("memory_save", { content: "a fact" });
    expect(vi.mocked(fetch).mock.calls.map(([target]) => target)).toEqual(
      ["session/start", "observe", "session/end", "remember"].map(path => `${url}/agentmemory/${path}`),
    );
    expect(requests.every(r => r.headers.get("authorization") === "Bearer test-local")).toBe(true);
  });

  it("does not send native session data to a remote URL discovered in a file", async () => {
    const path = join(home, "custom.env");
    vi.stubEnv("AGENTMEMORY_ENV_FILE", path);
    vi.stubEnv("AGENTMEMORY_URL", "");
    writeFileSync(path, "AGENTMEMORY_URL=https://memory.example.test\n");
    const h = harness();
    h.emit("user/message", 1, { content: "a private prompt" });
    await h.stop();
    expect(fetch).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(nativeSpool("https://memory.example.test").records).toBe(0);
  });

  it("does not send credentials for another endpoint to a native override", async () => {
    mkdirSync(join(home, ".agentmemory"));
    writeFileSync(join(home, ".agentmemory", ".env"), `AGENTMEMORY_URL=${url}\nAGENTMEMORY_SECRET=other-port\n`);
    vi.stubEnv("AGENTMEMORY_SECRET", "other-host");
    const h = harness({ url: "http://localhost:53111" });
    await h.step();
    await h.stop();
    expect(requests).toHaveLength(2);
    expect(requests.every(r => !r.headers.has("authorization"))).toBe(true);
  });

  it.each([
    ["https://memory.example.test", "Bearer same-host"],
    ["https://memory.example.test:8443", null],
    ["invalid", null],
  ])("pairs a native HTTPS override with an equivalent host URL only (%s)", async (host, expected) => {
    vi.stubEnv("AGENTMEMORY_URL", host);
    vi.stubEnv("AGENTMEMORY_SECRET", "same-host");
    const h = harness({ url: "https://MEMORY.example.test:443/" });
    await h.step();
    await h.stop();
    expect(requests[0].headers.get("authorization")).toBe(expected);
  });

  it.each([
    "http://127.0.0.1:53111",
    "http://[::1]:43111",
    "http://localhost:43111",
    "https://127.0.0.1:43111",
    "http://127.0.0.1:43111/other",
  ])("keeps a pending capture on the original daemon after switching to %s", async (replacement) => {
    const h = harness();
    await h.step();
    vi.stubEnv("AGENTMEMORY_URL", replacement);
    h.emit("user/message", 1, { content: "pending capture" });
    await h.stop();
    await harness().stop();
    expect(observations()).toEqual([]);
    expect(requests.map(r => r.path)).toEqual(["/session/start"]);
    expect(nativeSpool(url).records).toBe(1);
    expect(nativeSpool(replacement).records).toBe(0);
    vi.stubEnv("AGENTMEMORY_URL", url);
    await harness().stop();
    expect(observations()).toMatchObject([{ data: { prompt: "pending capture" } }]);
    expect(nativeSpool(url).records).toBe(0);
  });

  it("keeps native captures and recovery copies separate from legacy port-only drains", async () => {
    appendSpool(url, "legacy", { sessionId: "legacy" }, "offline");
    const h = harness();
    reply = async path => path === "/observe"
      ? Response.json({ bootId: "syntheticBoot", durableAfterMs: 60000 })
      : Response.json({});
    h.emit("user/message", 1, { content: "native" });
    await h.stop();
    expect(nativeSpool(url).retained).toBe(1);
    expect(spoolSummary(url)).toMatchObject({ records: 1, retained: 0 });
    const seen: string[] = [];
    await drainSpool("http://localhost:43111", async rec => {
      seen.push(rec.eventId);
      return "delivered";
    }, { replayRetained: true });
    expect(seen).toEqual(["legacy"]);
    expect(nativeSpool(url).retained).toBe(1);
  });

  it("lists and drains only the selected native endpoint through the capture CLI", async () => {
    const { runCaptureCommand } = await import("../src/cli/capture.js");
    const h = harness();
    const replacement = "http://[::1]:43111";
    vi.stubEnv("AGENTMEMORY_URL", replacement);
    h.emit("user/message", 1, { content: "pending" });
    await h.stop();
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (target: string) => {
      if (target.endsWith("/observe")) sent.push(target);
      return Response.json({ bootId: "syntheticBoot", durableAfterMs: 60000 });
    }));
    async function capture(base: string, ...args: string[]) {
      let output = "";
      await runCaptureCommand({ base, args: ["--json", ...args], log: line => { output = line; } });
      return JSON.parse(output);
    }
    expect((await capture(replacement, "--drain")).endpointSpools).toBeUndefined();
    expect((await capture(url)).endpointSpools[0].spool.records).toBe(1);
    expect(sent).toEqual([]);
    expect((await capture(url, "--drain")).endpointSpools[0].spool).toMatchObject({ records: 0, retained: 1 });
    expect(spoolSummary(url).retained).toBe(0);
    expect(sent).toEqual([`${url}/agentmemory/observe`]);
  });

  it("keeps both shared queues intact until a drain confirms the original boot", async () => {
    const { runCaptureCommand } = await import("../src/cli/capture.js");
    const dirs = [join(home, "spool"), join(home, "earlier")];
    const mark = { bootId: "originalBoot", durableAfterMs: 60000 };
    const now = Date.now();
    for (const dir of dirs) {
      expect(retainSent(url, "due", {}, mark, { dir, now: now - 62000 })).toBe(true);
      expect(retainSent(url, "recent", {}, mark, { dir, now })).toBe(true);
    }
    const clock = vi.spyOn(Date, "now");
    const check = async (args: string[], response: Response, retained: number) => {
      requests.length = 0;
      clock.mockReturnValue(now);
      reply = async () => {
        // A cached answer cannot prove the daemon survived a later deadline.
        clock.mockReturnValue(now + 62000);
        return response;
      };
      const log = vi.fn();
      await runCaptureCommand({ base: url, args, dirs, secret: "local-test", log });
      expect(requests.map(r => [r.path, r.headers.get("authorization")])).toEqual([["/capture", "Bearer local-test"]]);
      const result = JSON.parse(log.mock.calls[0][0]);
      const expected = { records: 0, retained };
      expect(result.spool).toMatchObject(expected);
      expect(result.earlierSpools[0].spool).toMatchObject(expected);
      for (const dir of dirs) expect(spoolSummary(url, { dir })).toMatchObject(expected);
    };
    const drain = ["--drain", "--json"];
    const status = { capture: { durability: mark } };
    try {
      await check(["--json"], Response.json(status), 2);
      await check(drain, Response.json(status, { status: 401 }), 2);
      await check(drain, Response.json({}), 2);
      await check(drain, Response.json({ capture: { durability: { ...mark, bootId: "afterCrash" } } }), 2);
      await check(drain, Response.json(status), 1);
    } finally { clock.mockRestore(); }
  });

  it("frees confirmed shared capacity before moving an earlier record and reports the updated server", async () => {
    const { runCaptureCommand } = await import("../src/cli/capture.js");
    const dirs = [join(home, "spool"), join(home, "earlier")];
    const mark = { bootId: "originalBoot", durableAfterMs: 60000 };
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "524288");
    expect(retainSent(url, "large", { pad: "x".repeat(70 * 1024) }, mark, { now: Date.now() - 62000 })).toBe(true);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
    expect(appendSpool(url, "queued", {}, "offline", { dir: dirs[1] }).spooled).toBe(true);
    reply = async path => path === "/capture"
      ? Response.json({ capture: { durability: mark }, received: observations().length })
      : Response.json(mark, { status: 201 });
    const log = vi.fn();
    await runCaptureCommand({ base: url, args: ["--drain", "--json"], dirs, log });
    expect(requests.map(r => r.path)).toEqual(["/capture", "/observe", "/capture"]);
    expect(JSON.parse(log.mock.calls[0][0]).server.received).toBe(1);
    expect(spoolSummary(url)).toMatchObject({ records: 0, retained: 1 });
    expect(spoolSummary(url, { dir: dirs[1] }).records).toBe(0);
  });

  it.each(["Harness restart", "capture --drain"])("recovers acknowledged captures after a crash on %s without another observation", async mode => {
    const { runCaptureCommand } = await import("../src/cli/capture.js");
    const base = "https://memory.example.test/profile";
    const drain = async (target = base) => {
      if (mode === "Harness restart") await harness({ url: target }).stop();
      else await runCaptureCommand({ base: target, args: ["--drain", "--json"], log: () => {} });
    };
    let mark = { bootId: "originalBoot", durableAfterMs: 60000 };
    reply = async path => path.endsWith("/capture")
      ? Response.json({ capture: { durability: mark } })
      : Response.json(mark, { status: 201 });
    const h = harness({ url: base });
    h.emit("user/message", 1, { content: "before crash" });
    await h.stop();
    const sent = () => requests.filter(r => r.path.endsWith("/observe")).map(r => r.body);
    const [original] = sent();
    expect(original.eventId).toBeTruthy();
    expect(nativeSpool(base).retained).toBe(1);
    await drain();
    expect(sent()).toEqual([original]);
    mark = { ...mark, bootId: "afterCrash" };
    await drain("https://memory.example.test/other");
    expect(sent()).toEqual([original]);
    await drain();
    const recovered = { ...original, spooledAt: replayTime };
    expect(sent()).toEqual([original, recovered]);
    expect(nativeSpool(base)).toMatchObject({ records: 0, retained: 1 });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 62000);
    try {
      await drain();
      expect(sent()).toEqual([original, recovered]);
      expect(nativeSpool(base).retained).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("refreshes a local file credential but stops before sending to a changed daemon", async () => {
    const path = join(home, "custom.env");
    vi.stubEnv("AGENTMEMORY_ENV_FILE", path);
    vi.stubEnv("AGENTMEMORY_URL", "");
    writeFileSync(path, `AGENTMEMORY_URL=${url}\nAGENTMEMORY_SECRET=first\n`);
    const h = harness();
    await h.step();
    writeFileSync(path, `AGENTMEMORY_URL=${url}\nAGENTMEMORY_SECRET=second\n`);
    h.emit("user/message", 1, { content: "a prompt" });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    writeFileSync(path, "AGENTMEMORY_URL=http://localhost:53111\nAGENTMEMORY_SECRET=other\n");
    await h.stop();
    expect(requests.map(r => r.headers.get("authorization"))).toEqual(["Bearer first", "Bearer second"]);
    expect(h.warn).toHaveBeenCalledTimes(1);
  });

  it("orders start, captures and end, scopes projects and deduplicates persisted events", async () => {
    const h = harness();
    h.listeners.get("session/created")!(h.session);
    h.emit("user/message", 1, { content: [{ type: "text", text: "remember this" }] });
    h.emit("user/message", 1, { content: "duplicate" });
    h.emit("tool/call", 2, { callId: "read", name: "read", arguments: '{"path":"a.ts"}' });
    h.emit("tool/result", 3, { message: { toolCallId: "read", content: [{ type: "text", text: "contents" }] } });
    h.emit("assistant/message", 4, { message: { role: "assistant", content: [{ type: "text", text: "Final plan" }] } });
    h.emit("assistant/message", 4, { message: { content: "duplicate" } });
    h.listeners.get("session/disposed")!(h.session);
    await h.stop();
    expect(requests.map(r => r.path)).toEqual(["/session/start", "/observe", "/observe", "/observe", "/session/end"]);
    for (const { body } of requests) expect(body).toMatchObject({ sessionId: h.session.id, agentId: "dsh", project: "dsh-test" });
    expect(observations()).toMatchObject([
      { hookType: "prompt_submit", project: "dsh-test", cwd: home, sessionId: h.session.id, data: { prompt: "remember this" } },
      { hookType: "post_tool_use", data: { tool_name: "read", tool_input: '{"path":"a.ts"}', tool_output: "contents" } },
      { hookType: "stop", data: { last_assistant_message: "Final plan" } },
    ]);
    expect(observations()[0].eventId).not.toBe(observations()[1].eventId);
    h.emit("user/message", 5, { content: "late event" });
    expect(requests).toHaveLength(5);
  });

  it("discards pending and later writes for a conflicting ID while a new session captures normally", async () => {
    const h = harness();
    const other = { ...h.session, id: "new-session" };
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    reply = async (path, body) => {
      if (path === "/session/start" && body.sessionId === h.session.id) {
        await pending;
        return Response.json({}, { status: 409 });
      }
      return Response.json({ context: "scoped context" });
    };
    h.emit("user/message", 1, { content: "queued before conflict" });
    const step = h.step();
    h.emit("user/message", 1, { content: "valid prompt" }, other);
    try {
      await vi.waitFor(() => expect(observations()).toHaveLength(1));
    } finally { release(); }
    expect((await step).messages[1].content[0].text).toContain("scoped context");
    h.emit("user/message", 2, { content: "after conflict" });
    h.listeners.get("session/disposed")!(h.session);
    await h.stop();
    const paths = (id: string) => requests.filter(r => r.body.sessionId === id).map(r => r.path);
    expect(paths(h.session.id)).toEqual(["/session/start", "/context"]);
    expect(paths(other.id)).toEqual(["/session/start", "/observe", "/session/end"]);
    expect(nativeSpool(url)).toMatchObject({ records: 0, retained: 0 });
  });

  it("skips shutdown writes and defers offline replay for a conflicting session", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      reply = async path => Response.json({}, { status: path === "/session/start" ? 409 : 200 });
      const h = harness();
      h.emit("user/message", 1, { content: "pending" });
      await h.step();
      appendSpool(url, "earlier", { sessionId: h.session.id }, "offline", { dir: endpointSpoolDir(url) });
      await vi.advanceTimersByTimeAsync(10_000);
      await h.stop();
      expect(requests.map(r => r.path)).toEqual(["/session/start", "/context"]);
      expect(nativeSpool(url)).toMatchObject({ records: 1, retained: 0 });
    } finally { vi.useRealTimers(); }
  });

  it("handles interleaved sessions and matches out-of-order tool results by call ID", async () => {
    const h = harness();
    const other = { ...h.session, id: "other" };
    h.emit("tool/call", 1, { callId: "a", name: "read", arguments: "a" });
    h.emit("tool/call", 2, { callId: "b", name: "write", arguments: "b" });
    h.emit("tool/call", 1, { callId: "a", name: "other", arguments: "other" }, other);
    h.emit("tool/result", 3, { message: { toolCallId: "b", content: "b-result" }, error: { reason: "failed" } });
    h.emit("tool/result", 4, { message: { toolCallId: "a", content: "a-result" } });
    h.emit("tool/result", 2, { message: { toolCallId: "a", content: "other-result" } }, other);
    await h.stop();
    expect(observations()).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: "dsh-session", hookType: "post_tool_failure", data: expect.objectContaining({ tool_input: "b", tool_output: "b-result" }) }),
      expect.objectContaining({ sessionId: "dsh-session", data: expect.objectContaining({ tool_input: "a", tool_output: "a-result" }) }),
      expect.objectContaining({ sessionId: "other", data: expect.objectContaining({ tool_input: "other", tool_output: "other-result" }) }),
    ]));
  });

  it("filters synthetic messages, own MCP calls, images, private text and JSON credentials", async () => {
    const h = harness();
    h.emit("user/message", 1, { source: { kind: "compaction" }, content: "synthetic" });
    h.emit("user/message", 2, { content: [{ type: "image", data: "image-secret" }] });
    h.emit("tool/call", 3, { callId: "self", name: "mcp__agentmemory__memory_save", arguments: "self" });
    h.emit("tool/result", 4, { message: { toolCallId: "self", content: "self" } });
    h.emit("tool/call", 5, { callId: "read", name: "read", arguments: JSON.stringify({ token: "short-secret", nested: { password: "hidden", client_secret: "client-value", private_key: "private-value", aws_secret_access_key: "aws-value", auth_token: "auth-value", max_tokens: 4096 }, path: "a.ts" }) });
    h.emit("tool/result", 6, { message: { toolCallId: "read", isError: true, content: [{ type: "image", data: "image-secret" }, { type: "text", text: "<private>" + "private-value".repeat(1000) + "</private> useful" }] } });
    h.emit("compaction/summary", 7, { summary: [{ type: "text", text: "summary" }], rawOutput: "raw-secret" });
    h.emit("approval/asked", 8, { toolName: "bash", callId: "c", reason: "permission", raw: "raw-secret" });
    h.emit("assistant/message", 9, { message: { content: [{ type: "thinking", text: "reasoning-secret" }, { type: "image", data: "image-secret" }, { type: "tool-call", name: "read" }] } });
    h.emit("assistant/message", 10, { message: { content: [{ type: "text", text: "<private>private-value</private> public reply" }] } });
    await h.stop();
    expect(observations().map(r => r.hookType)).toEqual(["post_tool_failure", "pre_compact", "notification", "stop"]);
    expect(observations()[3].data.last_assistant_message).toBe("[REDACTED] public reply");
    const captured = JSON.stringify(observations());
    for (const secret of ["synthetic", "image-secret", "short-secret", "hidden", "private-value", "raw-secret", "reasoning-secret", "client-value", "aws-value", "auth-value"]) expect(captured).not.toContain(secret);
    expect(observations()[0].data.tool_output).toBe("[REDACTED] useful");
    expect(observations()[0].data.tool_input).toContain("a.ts");
    expect(JSON.parse(String(observations()[0].data.tool_input)).nested.max_tokens).toBe(4096);
  });

  it("honors shared capture filters and the configured output limit", async () => {
    vi.stubEnv("AGENTMEMORY_CAPTURE_DENY", "bash");
    vi.stubEnv("AGENTMEMORY_CAPTURE_OUTPUT_MAX", "16000");
    const h = harness();
    h.emit("tool/call", 1, { callId: "denied", name: "bash", arguments: "private command" });
    h.emit("tool/result", 2, { message: { toolCallId: "denied", content: "private output" } });
    h.emit("tool/call", 3, { callId: "large", name: "read", arguments: "file" });
    h.emit("tool/result", 4, { message: { toolCallId: "large", content: "x".repeat(17000) } });
    h.emit("assistant/message", 5, { message: { content: "y".repeat(17000) } });
    await h.stop();
    expect(observations()).toHaveLength(2);
    expect(observations()[1].data.last_assistant_message).toHaveLength(16000);
    expect(observations()[0].data.tool_output).toHaveLength(16000);
    expect(observations()[0].data.tool_output).toMatch(/\[\.\.\.truncated\]$/);
  });

  it("injects reference context once without changing the decision or capturing it", async () => {
    const h = harness();
    const result = await h.step();
    expect(result.startsRequestSeries).toBe(true);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[1]).toMatchObject({ role: "user", source: { kind: "agentmemory" }, content: [{ type: "text", text: expect.stringContaining("Saved project facts") }] });
    h.emit("user/message", 1, result.messages[1]);
    expect((await h.step()).messages).toHaveLength(1);
    await h.stop();
    expect(observations()).toEqual([]);
  });

  it("preserves rejected, empty and cancelled steps", async () => {
    const h = harness();
    for (const decision of [{ kind: "reject" }, { kind: "enter", messages: [] }]) expect(await h.step(decision)).toBe(decision);
    const decision = { kind: "enter", messages: [{}] };
    expect(await h.step(decision, AbortSignal.abort())).toBe(decision);
    expect(requests).toEqual([]);
  });

  it("retries unavailable context and ignores capture backlog when preparing a model request", async () => {
    let release!: () => void;
    reply = async path => {
      if (path === "/session/start") return Response.json({ context: "rejected response" }, { status: 403 });
      if (path === "/context") return Response.json({ context: "late memory" });
      if (path === "/observe") await new Promise<void>(resolve => { release = resolve; });
      return Response.json({});
    };
    const h = harness();
    h.emit("user/message", 1, { content: "prompt" });
    const result = await h.step();
    release();
    await h.stop();
    expect(result.messages[1].content[0].text).toContain("late memory");
    const scope = { agentId: "dsh", contextScope: "default", sessionId: h.session.id, project: "dsh-test" };
    expect(requests.find(r => r.path === "/session/start")?.body).toEqual({ ...scope, cwd: home });
    expect(requests.find(r => r.path === "/context")?.body).toEqual(scope);
  });

  it.each([200, 503])("backs off empty context after HTTP %s and retries later in the same session", async status => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      reply = async path => path === "/context"
        ? Response.json(status === 200 ? {} : { context: "unavailable" }, { status })
        : Response.json({});
      const h = harness();
      expect((await h.step()).messages).toHaveLength(1);
      expect((await h.step()).messages).toHaveLength(1);
      expect(requests.filter(r => r.path === "/context")).toHaveLength(1);
      clock.mockReturnValue(11_001);
      reply = async () => Response.json({ context: "new memory" });
      expect((await h.step()).messages[1].content[0].text).toContain("new memory");
      expect(requests.filter(r => r.path === "/context")).toHaveLength(2);
      await h.stop();
    } finally {
      clock.mockRestore();
    }
  });

  it("uses saved local credentials and refreshes them between requests", async () => {
    mkdirSync(join(home, ".agentmemory"));
    const secretFile = join(home, ".agentmemory", "secret");
    writeFileSync(secretFile, "first-test-secret");
    const h = harness();
    await h.step();
    writeFileSync(secretFile, "rotated-test-secret");
    await h.stop();
    expect(requests[0].headers.get("authorization")).toBe("Bearer first-test-secret");
    expect(requests.at(-1)!.headers.get("authorization")).toBe("Bearer rotated-test-secret");
  });

  it("uses explicit remote HTTPS credentials without following redirects", async () => {
    const h = harness({ url: "https://memory.example.test", secret: "remote-test-secret" });
    await h.step();
    expect(requests[0].headers.get("authorization")).toBe("Bearer remote-test-secret");
    expect(fetch).toHaveBeenCalledWith("https://memory.example.test/agentmemory/session/start", expect.objectContaining({ redirect: "error" }));
  });

  it.each(["", "remote-test-secret"])("blocks remote HTTP and redacts warnings (secret %s)", async secret => {
    const h = harness({ url: "http://memory.example.test", secret });
    await h.step();
    await h.stop();
    expect(fetch).not.toHaveBeenCalled();
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain("remote-test-secret");
  });

  it.each(["retry count", "previous boot ID"])("replays a boundary capture when only the %s exceeds the record limit", async metadata => {
    const dir = endpointSpoolDir(url);
    const eventId = "evc_boundary0001";
    const body = { pad: "" };
    const reason = metadata === "retry count" ? "unreachable" : "sent";
    const line = { v: 1, eventId, spooledAt: new Date().toISOString(), reason, attempts: 0, body };
    body.pad = "x".repeat(16384 - Buffer.byteLength(JSON.stringify(line)) - 1);
    const mark = { bootId: "currentBoot", durableAfterMs: 60000 };
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
    if (metadata === "retry count") {
      appendSpool(url, eventId, body, reason, { dir });
      for (let i = 0; i < 10; i++) await drainSpool(url, async () => "retry", { dir });
      expect(nativeSpool(url).bytes).toBe(16385);
    } else {
      vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "131072");
      retainSent(url, eventId, body, { ...mark, bootId: "previousBoot" }, { dir });
      expect(nativeSpool(url).retainedBytes).toBeGreaterThan(16384);
      vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
    }
    reply = async path => path === "/capture" ? Response.json({ capture: { durability: mark } }) : Response.json(mark);
    await harness().stop();
    await harness().stop();
    expect(observations().map(r => r.eventId)).toEqual([eventId]);
    expect(nativeSpool(url)).toMatchObject({ records: 0, retained: 1 });
    expect(nativeSpool(url).retainedBytes).toBeLessThanOrEqual(16384);
  });

  it.each(["Harness restart", "capture --drain", "shared capture --drain"])("recovers an image larger than the new spool limit on %s", async mode => {
    const { runCaptureCommand } = await import("../src/cli/capture.js");
    const dir = mode === "shared capture --drain" ? undefined : endpointSpoolDir(url);
    const drain = async () => {
      if (mode === "Harness restart") await harness().stop();
      else await runCaptureCommand({ base: url, args: ["--drain", "--json"], log: () => {} });
    };
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "524288");
    const image = "i".repeat(70 * 1024);
    appendSpool(url, "image", { data: { image_data: image } }, "unreachable", { dir });
    appendSpool(url, "small", {}, "unreachable", { dir });
    const admitted = spoolSummary(url, { dir }).bytes;
    const mark = { bootId: "syntheticBoot", durableAfterMs: 60000 };
    reply = async path => path === "/capture" ? Response.json({ capture: { durability: mark } }) : Response.json(mark);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
    await drain();
    await drain();
    expect(observations().map(r => r.eventId)).toEqual(["image", "small"]);
    const kept = spoolSummary(url, { dir });
    expect(kept).toMatchObject({ records: 0, retained: 2 });
    expect(kept.retainedBytes).toBeGreaterThan(65536);
    expect(kept.retainedBytes).toBeLessThanOrEqual(admitted);
    const fresh = () => appendSpool(url, "fresh", { pad: "x".repeat(1024) }, "unreachable", { dir });
    expect(fresh()).toEqual({ spooled: false, dropped: "full" });
    mark.bootId = "afterCrash";
    if (!dir) reconcileSent(url, mark.bootId);
    await drain();
    expect(observations().filter(r => r.eventId === "image").map(r => r.data.image_data)).toEqual([image, image]);
    expect(spoolSummary(url, { dir }).retainedBytes).toBeLessThanOrEqual(kept.retainedBytes);
    const online = reply;
    reply = async () => { throw new Error("offline"); };
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + mark.durableAfterMs + 1000);
    try {
      await drain();
      expect(fresh()).toEqual({ spooled: false, dropped: "full" });
      expect(spoolSummary(url, { dir })).toMatchObject({ records: 0, retained: 2, stats: { lastDropReason: "full" } });
      reply = online;
      await drain();
      expect(fresh().spooled).toBe(true);
      expect(spoolSummary(url, { dir })).toMatchObject({ records: 1, retained: 0 });
    } finally { clock.mockRestore(); }
  });

  it.each(["offline", "unauthorized"])("warns once when a full spool protects an unconfirmed copy while %s", async mode => {
    const dir = endpointSpoolDir(url);
    const mark = { bootId: "currentBoot", durableAfterMs: 60000 };
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "524288");
    expect(retainSent(url, "old", { pad: "x".repeat(70 * 1024) }, mark, { dir, now: Date.now() - 62000 })).toBe(true);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
    reply = async () => {
      if (mode === "offline") throw new Error("offline");
      return Response.json({ capture: { durability: mark } }, { status: 401 });
    };
    const h = harness();
    h.emit("user/message", 1, { content: "private prompt" });
    h.emit("assistant/message", 2, { message: { content: "private response" } });
    await h.stop();
    expect(requests.some(r => r.path === "/capture")).toBe(true);
    expect(nativeSpool(url)).toMatchObject({ retained: 1, records: 0, stats: { dropped: 2, lastDropReason: "full" } });
    expect(h.warn.mock.calls.filter(([message]) => /spool is full/i.test(message))).toHaveLength(1);
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain("private");
  });

  it("defers oversized images moving to a different spool folder until that folder can hold them", async () => {
    const { runCaptureCommand } = await import("../src/cli/capture.js");
    const current = join(home, "spool");
    const earlier = join(home, "earlier");
    const drain = () => runCaptureCommand({ base: url, args: ["--drain", "--json"], dirs: [current, earlier], log: () => {} });
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "524288");
    const image = "i".repeat(70 * 1024);
    appendSpool(url, "image", { data: { image_data: image } }, "unreachable", { dir: earlier });
    appendSpool(url, "small", {}, "unreachable", { dir: earlier });
    reply = async () => Response.json({ bootId: "currentBoot", durableAfterMs: 60000 });
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
    await drain();
    expect(observations().map(r => r.eventId)).toEqual(["small"]);
    expect(spoolSummary(url, { dir: earlier }).records).toBe(1);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "524288");
    await drain();
    expect(observations()[1].data.image_data).toBe(image);
    expect(spoolSummary(url, { dir: earlier }).records).toBe(0);
    expect(spoolSummary(url, { dir: current }).retained).toBe(2);
  });

  it("retains a fresh acknowledgement once an unrelated replay releases its claim", async () => {
    const dir = endpointSpoolDir(url);
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "524288");
    appendSpool(url, "queued", { pad: "x".repeat(70 * 1024) }, "offline", { dir });
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
    const mark = { bootId: "currentBoot", durableAfterMs: 60000 };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    reply = async (path, body) => {
      if (path === "/capture") return Response.json({ capture: { durability: mark } });
      if (path !== "/observe") return Response.json({});
      if (body.eventId === "queued") {
        await gate;
        return Response.json({}, { status: 201 });
      }
      return Response.json(mark, { status: 201 });
    };
    const h = harness();
    h.emit("user/message", 1, { content: "fresh" });
    try {
      await vi.waitFor(() => expect(observations()).toHaveLength(2));
      expect(nativeSpool(url)).toMatchObject({ records: 1, retained: 0 });
    } finally { release(); }
    await h.stop();
    const fresh = observations()[1];
    expect(observations().map(r => r.eventId)).toEqual(["queued", fresh.eventId]);
    expect(h.warn).not.toHaveBeenCalled();
    expect(nativeSpool(url)).toMatchObject({ records: 0, retained: 1 });
    mark.bootId = "differentBoot";
    await harness().stop();
    expect(observations().slice(1)).toEqual([fresh, { ...fresh, spooledAt: replayTime }]);
  });

  it("warns when fresh acknowledgements cannot be retained without resending them", async () => {
    const h = harness();
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "524288");
    appendSpool(url, "queued", { pad: "x".repeat(70 * 1024) }, "offline", { dir: endpointSpoolDir(url) });
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
    reply = async () => Response.json({ bootId: "currentBoot", durableAfterMs: 60000 });
    h.emit("user/message", 1, { content: "private prompt" });
    await h.stop();
    expect(observations()).toHaveLength(1);
    expect(h.warn).toHaveBeenCalledWith(expect.stringMatching(/recovery copy/i));
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain("private prompt");
    expect(nativeSpool(url)).toMatchObject({ records: 1, retained: 0 });
  });

  it("keeps the original capture queued when the native drain cannot write a recovery copy", async () => {
    const dir = endpointSpoolDir(url);
    const eventId = "evc_drain0000001";
    appendSpool(url, eventId, { eventId }, "unreachable", { dir });
    const mark = { bootId: "syntheticBoot", durableAfterMs: 60000 };
    reply = async path => path === "/capture"
      ? Response.json({ capture: { durability: mark } })
      : Response.json(mark, { status: observations().length === 1 ? 201 : 200 });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const due = Math.ceil((now + mark.durableAfterMs) / 1000) * 1000;
      const blocked = join(dir, `local-43111.sent-${mark.bootId}-${due}.jsonl`);
      mkdirSync(blocked);
      await harness().stop();
      expect(nativeSpool(url)).toMatchObject({ records: 1, retained: 0 });
      rmSync(blocked, { recursive: true });
      await harness().stop();
      expect(nativeSpool(url)).toMatchObject({ records: 0, retained: 1 });
      await harness().stop();
      expect(observations().map(r => r.eventId)).toEqual([eventId, eventId]);
    } finally {
      clock.mockRestore();
    }
  });

  it("spools transient failures and replays the same event ID after restart", async () => {
    reply = async () => { throw new Error("offline"); };
    const h = harness();
    h.emit("user/message", 1, { content: "offline fact <private>hidden</private>" });
    h.emit("assistant/message", 2, { message: { content: "offline reply <private>hidden</private>" } });
    await h.stop();
    const original = observations();
    expect(nativeSpool(url).records).toBe(2);
    expect(original[0]).toMatchObject({ agentId: "dsh", project: "dsh-test" });
    const queued = readFileSync(nativeSpool(url).path, "utf8");
    expect(queued).not.toContain("hidden");
    const times = queued.trim().split("\n").map(line => (JSON.parse(line) as { spooledAt: string }).spooledAt);
    expect(times).toEqual([replayTime, replayTime]);
    reply = async () => Response.json({}, { status: 201 });
    const recovered = harness();
    await recovered.stop();
    expect(nativeSpool(url).records).toBe(0);
    expect(observations().slice(2)).toEqual(original.map((item, i) => ({ ...item, spooledAt: times[i] })));
  });

  it("tags captures queued before Harness sent its agent, in both the native and CLI drains", async () => {
    const dir = endpointSpoolDir(url);
    const queue = () => {
      appendSpool(url, "evc_legacy000001", { sessionId: "old", project: "dsh-test" }, "unreachable", { dir });
      appendSpool(url, "evc_tagged000001", { sessionId: "old", project: "dsh-test", agentId: "reviewer" }, "unreachable", { dir });
    };
    const sent = [["evc_legacy000001", "dsh"], ["evc_tagged000001", "reviewer"]];
    queue();
    await harness().stop();
    expect(observations().map(r => [r.eventId, r.agentId])).toEqual(sent);
    requests = [];
    queue();
    appendSpool(url, "evc_shared000001", { sessionId: "other" }, "unreachable");
    const { runCaptureCommand } = await import("../src/cli/capture.js");
    await runCaptureCommand({ base: url, args: ["--drain", "--json"], log: () => {} });
    expect(observations().map(r => [r.eventId, r.agentId])).toEqual([["evc_shared000001", undefined], ...sent]);
  });

  it.each([400, 422])("does not retry an agentmemory rejection with HTTP %s", async status => {
    reply = async () => Response.json({ status: "rejected", error: "invalid" }, { status });
    const h = harness();
    h.emit("user/message", 1, { content: "prompt" });
    await h.stop();
    expect(nativeSpool(url).records).toBe(0);
  });

  it.each([401, 403, 404])("keeps the capture for a later retry on HTTP %s", async status => {
    reply = async () => Response.json({}, { status });
    const h = harness();
    h.emit("user/message", 1, { content: "prompt" });
    await h.stop();
    expect(nativeSpool(url).records).toBeGreaterThan(0);
  });

  it("bounds shutdown even when the daemon hangs with queued observations", async () => {
    reply = (_path, _body, signal) => new Promise((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const h = harness();
    for (let seq = 0; seq < 8; seq++) h.emit("user/message", seq, { content: `prompt ${seq}` });
    const started = Date.now();
    await h.stop();
    expect(Date.now() - started).toBeLessThan(6500);
    expect(nativeSpool(url).records).toBe(8);
    expect(requests.at(-1)?.path).toBe("/session/end");
  }, 10_000);
});
