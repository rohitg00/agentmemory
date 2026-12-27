import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerReplayFunctions } from "../src/functions/replay.js";
import { registerSessionFinalizeFunction } from "../src/functions/session-finalize.js";
import { KV } from "../src/state/schema.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import type { Session } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

vi.mock("../src/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

let home: string;
const sessionId = "shared-id";
const cwd = "/work/app";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "am-profile-owner-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "custom"));
  vi.stubEnv("AGENTMEMORY_FINALIZE_IDLE_MS", "10000");
  vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", undefined);
  vi.stubEnv("AGENT_ID", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function transcript(profile: string, messages: string[], name = "main") {
  const folder = join(home, profile, "projects", "work-app");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, name + ".jsonl");
  writeFileSync(file, messages.map((content, i) => JSON.stringify({
    sessionId, cwd, type: "user", uuid: name + i, timestamp: "2026-07-23T10:00:00.000Z",
    message: { role: "user", content },
  })).join("\n"));
  return file;
}

function setup() {
  const kv = mockKV();
  const sdk = mockSdk({ looseTrigger: true });
  const stopped = vi.fn(async () => ({}));
  sdk.registerFunction("event::session::stopped", stopped);
  sdk.registerFunction("mem::context", async () => ({ context: "" }));
  registerApiTriggers(sdk as never, kv as never);
  registerReplayFunctions(sdk as never, kv as never);
  registerSessionFinalizeFunction(sdk as never, kv as never);
  const replay = (path?: string) => sdk.trigger("mem::replay::import-jsonl", { path });
  const session = () => kv.get<Session>(KV.sessions, sessionId);
  const start = (project = "app", dir = cwd) =>
    sdk.trigger("api::session::start", { body: { sessionId, project, cwd: dir } });
  const end = (final: boolean) => sdk.trigger("api::session::end", { body: { sessionId, final } });
  return { kv, sdk, replay, session, start, end, stopped };
}

it.each(["explicit", "idle"])("leaves a live session for %s finalization after replay", async mode => {
  transcript("custom", ["Explain the next release"]);
  const { kv, sdk, start, end, replay, session, stopped } = setup();
  await start();
  if (mode === "idle") expect(await end(false)).toMatchObject({ body: { reason: "deferred" } });
  expect(await replay()).toMatchObject({ success: true, observations: 1 });
  expect(await session()).toMatchObject({ status: "active", observationCount: 1, firstPrompt: "Explain the next release" });
  expect((await session())?.endedAt).toBeUndefined();
  expect(stopped).not.toHaveBeenCalled();
  if (mode === "idle") {
    expect(await sdk.trigger("mem::session-finalize", { now: Date.now() + 60000 })).toMatchObject({ finalized: 1, dropped: 0 });
  } else {
    expect(await end(true)).toMatchObject({ body: { ended: true } });
  }
  expect(await session()).toMatchObject({ status: "completed" });
  expect(await kv.get(KV.summaryRepairs, sessionId)).toMatchObject({ sessionId });
  expect(await end(true)).toMatchObject({ body: { reason: "already_completed" } });
  expect(stopped).toHaveBeenCalledTimes(1);
});

it.each(["custom", ".claude"])("rejects collisions after importing %s even across a native resume", async first => {
  const { kv, sdk, start, replay, session } = setup();
  const a = transcript(first, ["original"]);
  const b = transcript(first === "custom" ? ".claude" : "custom", ["replacement", "new row"]);
  expect(await replay(a)).toMatchObject({ success: true, observations: 1 });
  expect(await session()).toMatchObject({ status: "completed" });
  const before = structuredClone(kv.store);
  expect(await replay(b)).toMatchObject({ success: false, imported: 0, observations: 0 });
  expect(kv.store).toEqual(before);
  const owner = (await session())?.replayProfileId;
  expect(owner).toBeTruthy();
  expect(owner).not.toContain(home);
  expect(JSON.stringify(await start())).not.toContain(owner!);
  expect((await session())?.replayProfileId).toBe(owner);
  expect(JSON.stringify(await sdk.trigger("mem::replay::load", { sessionId }))).not.toContain(owner!);
  expect(await replay(b)).toMatchObject({ success: false });
  expect(await replay(a)).toMatchObject({ success: true, observations: 0 });
  expect(await replay(transcript(first, ["continued"], "subagent"))).toMatchObject({ success: true, observations: 1 });
});

it("gives only one profile the first write when concurrent imports share a session ID", async () => {
  const { kv, replay } = setup();
  const files = [transcript("custom", ["custom"]), transcript(".claude", ["home"], "other")];
  const results = await Promise.all(files.map(replay));
  expect(results).toContainEqual(expect.objectContaining({ success: true, observations: 1 }));
  expect(results).toContainEqual(expect.objectContaining({ success: false, observations: 0 }));
  expect(await kv.list(KV.observations(sessionId))).toHaveLength(1);
});

it.each(["original", "resumed"])("requires a shared event before binding a %s legacy import", async mode => {
  const { kv, session, replay, start } = setup();
  const original = transcript(".claude", ["existing event"]);
  expect(await replay(original)).toMatchObject({ success: true, observations: 1 });
  const legacy = { ...(await session())! };
  delete legacy.replayProfileId;
  await kv.set(KV.sessions, sessionId, legacy);
  if (mode === "resumed") await start();
  const before = structuredClone(kv.store);
  const other = transcript("custom", ["different content with the same event ID"]);
  expect(await replay(other)).toMatchObject({ success: false, observations: 0 });
  expect(kv.store).toEqual(before);
  expect(await replay(transcript(".claude", ["existing event", "follow-up"]))).toMatchObject({
    success: true, observations: 1,
  });
  expect((await session())?.replayProfileId).toBeTruthy();
});

it("rejects a different live project or isolated agent before writing anything", async () => {
  transcript("custom", ["new prompt"]);
  const { kv, start, replay } = setup();
  await start("another", "/work/another");
  const before = structuredClone(kv.store);
  expect(await replay()).toMatchObject({ success: false });
  expect(kv.store).toEqual(before);
  vi.stubEnv("AGENT_ID", "other-agent");
  await start();
  vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
  vi.stubEnv("AGENT_ID", "importer");
  const isolated = structuredClone(kv.store);
  expect(await replay()).toMatchObject({ success: false });
  expect(kv.store).toEqual(isolated);
});
