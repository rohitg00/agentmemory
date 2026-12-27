import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { legacyPromptEventId } from "../src/capture/event-id.js";
import { sendOutcome } from "../src/capture/spool.js";
import { registerCaptureFunctions } from "../src/functions/capture.js";
import { DedupMap, getDedupSkippedCount } from "../src/functions/dedup.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { getSearchIndex } from "../src/functions/search.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { KV } from "../src/state/schema.js";
import type { CompressedObservation, Session } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const body = (over: Record<string, unknown> = {}) => ({
  hookType: "post_tool_use", sessionId: "s1", project: "p", cwd: "/p", timestamp: "2026-12-22T10:00:00.000Z",
  data: { tool_name: "Bash", tool_input: { command: "ls" }, tool_output: "ok" }, ...over,
});

afterEach(() => vi.unstubAllEnvs());

describe("agent identity sent with an observation", () => {
  it("passes through the REST endpoint, trimmed and bounded", async () => {
    const sdk = mockSdk({ looseTrigger: true });
    const captured = vi.fn(async (_input: unknown) => ({ status: "accepted" }));
    registerApiTriggers(sdk as never, mockKV() as never);
    sdk.fns.set("mem::capture", captured);
    const observe = sdk.fns.get("api::observe")!;
    await observe({ body: body({ agentId: ` ${"a".repeat(200)} ` }), headers: {}, query_params: {} });
    expect(captured.mock.calls[0]![0]).toMatchObject({ payload: { agentId: "a".repeat(128) } });
    await observe({ body: body({ agentId: 7 }), headers: {}, query_params: {} });
    expect((captured.mock.calls[1]![0] as { payload: object }).payload).not.toHaveProperty("agentId");
  });

  it("tags the observation without changing an existing session's agent", async () => {
    vi.stubEnv("AGENT_ID", "server");
    const kv = mockKV();
    const sdk = mockSdk({ looseTrigger: true });
    registerObserveFunction(sdk as never, kv as never);
    await sdk.trigger("mem::observe", body({ agentId: "laptop" }));
    expect((await kv.list<CompressedObservation>(KV.observations("s1")))[0]!.agentId).toBe("laptop");
    expect((await kv.get<Session>(KV.sessions, "s1"))!.agentId).toBe("laptop");

    await sdk.trigger("mem::observe", body({ agentId: "reviewer", timestamp: "2026-12-22T10:01:00.000Z" }));
    await sdk.trigger("mem::observe", body({ timestamp: "2026-12-22T10:02:00.000Z" }));
    const agents = (await kv.list<CompressedObservation>(KV.observations("s1"))).map((row) => row.agentId);
    expect(agents).toEqual(["laptop", "reviewer", "laptop"]);
    expect((await kv.get<Session>(KV.sessions, "s1"))!.agentId).toBe("laptop");
  });
});

describe("two agents that send the same tool event without an event ID", () => {
  it("each keep their observation, and a repeat from one agent is still dropped", async () => {
    const kv = mockKV();
    const sdk = mockSdk({ looseTrigger: true });
    const dedup = new DedupMap();
    const capture = registerCaptureFunctions(sdk as never, kv as never, {});
    registerObserveFunction(sdk as never, kv as never, dedup);
    registerApiTriggers(sdk as never, kv as never);
    const send = async (agentId?: string) =>
      (await sdk.fns.get("api::observe")!({ body: body({ agentId }), headers: {}, query_params: {} }) as { body: { status: string } }).body.status;
    try {
      expect(await send("alice")).toBe("accepted");
      expect(await send("bob")).toBe("accepted");
      expect(await send()).toBe("accepted");
      expect(await send(" bob ")).toBe("duplicate");
      const rows = await kv.list<CompressedObservation>(KV.observations("s1"));
      expect(rows.map((row) => row.agentId)).toEqual(["alice", "bob", "alice"]);
    } finally {
      dedup.stop();
      capture.stop();
    }
  });
});

describe("observations after an isolated session conflict", () => {
  function setup() {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    vi.stubEnv("AGENT_ID", "");
    const kv = mockKV();
    const sdk = mockSdk({ looseTrigger: true });
    const dedup = new DedupMap();
    const capture = registerCaptureFunctions(sdk as never, kv as never);
    registerObserveFunction(sdk as never, kv as never, dedup, 1);
    registerApiTriggers(sdk as never, kv as never);
    const send = (over: Record<string, unknown>) =>
      sdk.trigger("api::observe", { body: body(over), headers: {}, query_params: {} }) as Promise<{ status_code: number; body: unknown }>;
    return { kv, sdk, dedup, send, stop: () => { dedup.stop(); capture.stop(); } };
  }

  const rejected = { status_code: 422, body: { status: "rejected", retryable: false, code: "session_conflict" } };

  it.each([{ agentId: "bob" }, { agentId: "alice", project: "other" }])(
    "preserves the original observation at the cap and lets the owner reuse a refused event ID (%o)",
    async (conflict) => {
      const { kv, sdk, dedup, send, stop } = setup();
      try {
        expect(await send({ agentId: "alice" })).toMatchObject({ status_code: 201 });
        const before = structuredClone(kv.store);
        const skipped = getDedupSkippedCount();
        expect(await sdk.trigger("api::session::start", { body: body(conflict) })).toMatchObject({ status_code: 409 });
        const response = await send(conflict);
        expect(response).toMatchObject(rejected);
        expect(sendOutcome(response.status_code, JSON.stringify(response.body))).toBe("rejected");
        const eventId = "live-event";
        expect(await send({ ...conflict, hookType: "prompt_submit", data: { prompt: "private" }, eventId })).toMatchObject(rejected);
        expect(await sdk.trigger("mem::observe", body({ project: undefined, agentId: "alice" }))).toMatchObject({ success: false });
        expect(kv.store).toEqual(before);
        expect(dedup.size).toBe(1);
        expect(getDedupSkippedCount()).toBe(skipped);
        const reads = vi.spyOn(kv, "get");
        vi.stubEnv("AGENT_ID", "alice");
        expect(await send({ eventId })).toMatchObject({ status_code: 201 });
        expect(reads.mock.calls.filter(([scope]) => scope === KV.sessions)).toHaveLength(1);
      } finally { stop(); }
    },
  );

  it("blocks stored observations and prompt backfills before restoring indexes or claiming prompts", async () => {
    const { kv, sdk, send, stop } = setup();
    try {
      const data = { prompt: "owner only", prompt_id: "legacy" };
      const eventId = legacyPromptEventId("s1", data.prompt_id);
      const prompt = { hookType: "prompt_submit", eventId, data };
      await send({ ...prompt, agentId: "alice" });
      const [stored] = await kv.list<CompressedObservation>(KV.observations("s1"));
      getSearchIndex().remove(stored!.id);
      const before = structuredClone(kv.store);
      expect(await send({ ...prompt, agentId: "bob" })).toMatchObject(rejected);
      expect(await sdk.trigger("mem::observe", body({ ...prompt, agentId: "bob", observationId: stored!.id })))
        .toMatchObject({ success: false, code: "session_conflict" });
      const replay = { ...prompt, eventId: "backfill-event", data: { ...data, backfill: true }, agentId: "bob" };
      expect(await send(replay)).toMatchObject(rejected);
      expect(await sdk.trigger("mem::observe", body(replay))).toMatchObject({ success: false });
      expect(kv.store).toEqual(before);
      expect(getSearchIndex().has(stored!.id)).toBe(false);
      expect(await send({ ...prompt, agentId: "alice" })).toMatchObject({ body: { status: "duplicate" } });
      expect(getSearchIndex().has(stored!.id)).toBe(true);
    } finally { stop(); }
  });

  it("keeps a previously queued conflict as a dead letter without reporting a duplicate or recovery", async () => {
    const { kv, sdk, send, stop } = setup();
    try {
      const event = { agentId: "bob", eventId: "queued-event" };
      const observe = sdk.fns.get("mem::observe")!;
      sdk.fns.set("mem::observe", async () => { throw new Error("offline"); });
      expect(await send(event)).toMatchObject({ status_code: 202 });
      sdk.fns.set("mem::observe", observe);
      await send({ agentId: "alice" });
      const before = structuredClone(await kv.list(KV.observations("s1")));
      expect(await send(event)).toMatchObject(rejected);
      expect(await sdk.trigger("mem::capture-retry", { eventId: event.eventId })).toMatchObject({ recovered: 0, dead: 1 });
      expect(await kv.list(KV.captureInbox)).toMatchObject([{ status: "dead", eventId: event.eventId }]);
      expect(await kv.list(KV.observations("s1"))).toEqual(before);
    } finally { stop(); }
  });
});

describe("hooks on a machine with its own AGENT_ID", () => {
  async function sent(script: string, input: object, env: Record<string, string>) {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        requests.push({ url: req.url!, body: JSON.parse(raw) });
        res.writeHead(201, { "Content-Type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const home = mkdtempSync(join(tmpdir(), "am-agent-id-"));
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [join(import.meta.dirname, "..", "plugin", "scripts", script)], {
          env: {
            PATH: process.env["PATH"] ?? "", HOME: home, USERPROFILE: home,
            AGENTMEMORY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ...env,
          },
          stdio: ["pipe", "ignore", "ignore"],
        });
        child.on("error", reject);
        child.on("close", () => resolve());
        child.stdin.end(JSON.stringify(input));
      });
      return requests;
    } finally {
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  }
  const tool = { session_id: "s1", cwd: "/p", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: {}, tool_response: {} };

  it("send it with the session and with each observation", async () => {
    const [start] = await sent("session-start.mjs", { session_id: "s1", cwd: "/p" }, { AGENT_ID: "laptop" });
    expect(start).toMatchObject({ url: "/agentmemory/session/start", body: { agentId: "laptop", contextScope: "default" } });
    const [observe] = await sent("post-tool-use.mjs", tool, { AGENT_ID: "laptop" });
    expect(observe).toMatchObject({ url: "/agentmemory/observe", body: { agentId: "laptop" } });
  });

  it("resumes an isolated owner written by older hooks without accepting the untrimmed API key", async () => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    const prefix = "a".repeat(127);
    const env = { AGENT_ID: prefix + " suffix" };
    const [start] = await sent("session-start.mjs", { session_id: "s1", cwd: "/p" }, env);
    const [observe] = await sent("post-tool-use.mjs", tool, env);
    expect(start.body.agentId).toBe(prefix);
    expect(observe.body.agentId).toBe(prefix);
    const sdk = mockSdk({ looseTrigger: true });
    const kv = mockKV();
    registerObserveFunction(sdk as never, kv as never);
    await kv.set(KV.sessions, "s1", {
      id: "s1", project: "p", agentId: prefix, status: "active", observationCount: 0, cwd: "/p",
    });
    await sdk.trigger("mem::observe", body({ agentId: observe.body.agentId }));
    await sdk.trigger("mem::observe", body({ agentId: prefix + " " }));
    const records = await kv.list<CompressedObservation>(KV.observations("s1"));
    expect(records.map((row) => row.agentId)).toEqual([prefix]);
  });

  it("preserves literal star ownership on hook writes without opting into wildcard context", async () => {
    const env = { AGENT_ID: "*" };
    const [start] = await sent("session-start.mjs", { session_id: "s1", cwd: "/p" }, env);
    const [observe] = await sent("post-tool-use.mjs", tool, env);
    expect(start.body).toMatchObject({ agentId: "*", contextScope: "default" });
    expect(observe.body.agentId).toBe("*");
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    vi.stubEnv("AGENT_ID", "daemon");
    const kv = mockKV();
    const sdk = mockSdk({ looseTrigger: true });
    registerApiTriggers(sdk as never, kv as never);
    await kv.set(KV.sessions, "s1", { id: "s1", project: start.body.project, agentId: "*", cwd: "/p" });
    const context = vi.fn(async () => ({ context: "all agents" }));
    sdk.fns.set("mem::context", context);
    const resume = sdk.fns.get("api::session::start")!;
    const result = await resume({ body: start.body, headers: {}, query_params: {} });
    expect(result).toMatchObject({ status_code: 200, body: { context: "", session: { agentId: "*" } } });
    expect(context).not.toHaveBeenCalled();
  });

  it.each(["daemon", "hook"])("keeps shared recall for a literal star supplied by the %s", async origin => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
    vi.stubEnv("AGENT_ID", origin === "daemon" ? "*" : "server");
    const sdk = mockSdk({ looseTrigger: true });
    registerApiTriggers(sdk as never, mockKV() as never);
    const context = vi.fn(async (_input: unknown) => ({ context: "project history" }));
    sdk.fns.set("mem::context", context);
    const request = {
      sessionId: "shared-star", project: "p", cwd: "/p",
      ...(origin === "hook" ? { agentId: "*", contextScope: "default" } : {}),
    };
    const start = sdk.fns.get("api::session::start")!;
    const result = await start({ body: request, headers: {}, query_params: {} });
    expect(result).toMatchObject({ status_code: 200, body: { context: "project history", session: { agentId: "*" } } });
    expect(context).toHaveBeenCalledWith({ sessionId: "shared-star", project: "p" });
  });

  it("keeps literal star context closed on an isolated daemon without its own ID", async () => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    vi.stubEnv("AGENT_ID", undefined);
    const sdk = mockSdk({ looseTrigger: true });
    registerApiTriggers(sdk as never, mockKV() as never);
    const context = vi.fn(async () => ({ context: "all agents" }));
    sdk.fns.set("mem::context", context);
    const start = sdk.fns.get("api::session::start")!;
    const request = { sessionId: "private-star", project: "p", cwd: "/p", agentId: "*", contextScope: "default" };
    const result = await start({ body: request, headers: {}, query_params: {} });
    expect(result).toMatchObject({ status_code: 200, body: { context: "" } });
    expect(context).not.toHaveBeenCalled();
  });

  it("does not treat a star inherited from the daemon as a wildcard context request", async () => {
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    vi.stubEnv("AGENT_ID", "*");
    const sdk = mockSdk({ looseTrigger: true });
    registerApiTriggers(sdk as never, mockKV() as never);
    const context = vi.fn(async () => ({ context: "all agents" }));
    sdk.fns.set("mem::context", context);
    const resume = sdk.fns.get("api::session::start")!;
    const request = { sessionId: "s1", project: "p", cwd: "/p" };
    const result = await resume({ body: request, headers: {}, query_params: {} });
    expect(result).toMatchObject({ status_code: 200, body: { context: "", session: { agentId: "*" } } });
    expect(context).not.toHaveBeenCalled();
    await resume({ body: { ...request, agentId: "*" }, headers: {}, query_params: {} });
    expect(context).toHaveBeenCalledWith(expect.objectContaining({ agentId: "*" }));
  });

  it("leave the identity to the server when none is set", async () => {
    const [start] = await sent("session-start.mjs", { session_id: "s1", cwd: "/p" }, {});
    expect(start!.body).not.toHaveProperty("agentId");
    expect(start!.body).not.toHaveProperty("contextScope");
  });
});
