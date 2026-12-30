import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerReplayFunctions } from "../src/functions/replay.js";
import { registerSessionFinalizeFunction } from "../src/functions/session-finalize.js";
import { KV } from "../src/state/schema.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import type { CompressedObservation, Crystal, Session } from "../src/types.js";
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
  const send = (payload: { path?: string; maxFiles?: number; rebindProfile?: boolean; rebindSessionId?: string; agentId?: string }) =>
    sdk.trigger("mem::replay::import-jsonl", payload);
  const replay = (path?: string) => send({ path });
  const session = () => kv.get<Session>(KV.sessions, sessionId);
  const start = (project = "app", dir = cwd) =>
    sdk.trigger("api::session::start", { body: { sessionId, project, cwd: dir } });
  const end = (final: boolean) => sdk.trigger("api::session::end", { body: { sessionId, final } });
  return { kv, sdk, send, replay, session, start, end, stopped };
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

it.each([false, true])("recognizes the original editor prompt order when binding history (move: %s)", async move => {
  const { kv, replay, session, send } = setup();
  const prompt = "<ide_selection>const x = 1;</ide_selection>\nFix the cart";
  expect(await replay(transcript(".claude", [prompt]))).toMatchObject({ success: true });
  const scope = KV.observations(sessionId);
  const [row] = await kv.list<CompressedObservation>(scope);
  expect(row!.narrative).toMatch(/^Fix the cart/);
  await kv.set(scope, row!.id, { ...row!, narrative: prompt });
  if (!move) {
    const legacy = { ...(await session())! };
    delete legacy.replayProfileId;
    await kv.set(KV.sessions, sessionId, legacy);
  }
  const before = structuredClone(kv.store);
  const bind = (text: string) => send({ path: transcript("custom", [text]), rebindProfile: move });
  expect(await bind(prompt.replace("1", "2"))).toMatchObject({ success: false });
  expect(kv.store).toEqual(before);
  expect(await bind(prompt)).toMatchObject({ success: true, observations: 0 });
  expect((await session())?.replayProfileId).toBeTruthy();
  expect(await kv.list(scope)).toMatchObject([{ id: row!.id, narrative: row!.narrative }]);
});

it.each(["note", "request", "search excerpt"])("rejects a changed %s behind the same shortened replay text", async change => {
  const { kv, replay, send } = setup();
  const note = "<ide_selection>const x = 1;" + (change === "search excerpt" ? "x".repeat(20_000) : "") + "</ide_selection>\n";
  const prompt = note + "detail ".repeat(3000);
  expect(await replay(transcript(".claude", [prompt]))).toMatchObject({ success: true });
  const [stored] = await kv.list<CompressedObservation>(KV.observations(sessionId));
  expect(stored!.source?.truncated).toBe(true);
  expect(stored!.narrative).toMatch(/^detail /);
  const offset = note.length + 900;
  const other = change === "note" ? prompt.replace("1", "2") : prompt.slice(0, offset) + "other!" + prompt.slice(offset + 6);
  if (change === "search excerpt") {
    expect(other.startsWith(stored!.source!.userPrompt!)).toBe(true);
    expect(stored!.source!.searchPrompt!.length).toBeGreaterThan(906);
  }
  const move = (text: string) => send({ path: transcript("custom", [text]), rebindProfile: true });
  const before = structuredClone(kv.store);
  expect(await move(other)).toMatchObject({ success: false });
  expect(kv.store).toEqual(before);
  expect(await move(prompt)).toMatchObject({ success: true, observations: 0 });
});

it("does not bind an editor prompt by its old clipped prefix alone", async () => {
  const { kv, replay, session } = setup();
  const prompt = "<ide_selection>" + "x".repeat(600) + "</ide_selection>\nFix the cart";
  expect(await replay(transcript(".claude", [prompt]))).toMatchObject({ success: true });
  const legacy = { ...(await session())! };
  delete legacy.replayProfileId;
  await kv.set(KV.sessions, sessionId, legacy);
  const scope = KV.observations(sessionId);
  const [row] = await kv.list<CompressedObservation>(scope);
  const original = { ...row!, narrative: prompt.slice(0, 399) + "…" };
  await kv.set(scope, row!.id, original);
  const other = transcript("custom", [prompt.replace("cart", "menu")]);
  expect(await replay(other)).toMatchObject({ success: false });
  await kv.set(scope, row!.id, { ...original, source: undefined });
  expect(await replay(other)).toMatchObject({ success: false });
  expect((await session())?.replayProfileId).toBeUndefined();
  await kv.set(scope, row!.id, original);
  expect(await replay(transcript("custom", [prompt]))).toMatchObject({ success: true });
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

it("requires an explicit file and consistent history to rebind a moved profile", async () => {
  const { kv, send, replay, session } = setup();
  const second = "same prefix ".repeat(60);
  const original = transcript(".claude", ["one", second + "a"]);
  await replay(original);
  const before = structuredClone(kv.store);
  const moved = transcript("custom", ["one", "altered", "three"]);
  expect(await send({ rebindProfile: true })).toMatchObject({ success: false });
  expect(await send({ path: join(home, "custom", "projects"), rebindProfile: true })).toMatchObject({ success: false });
  expect(await send({ path: moved, rebindProfile: true })).toMatchObject({ success: false });
  transcript("custom", ["one", second + "b", "three"]);
  expect(await send({ path: moved, rebindProfile: true })).toMatchObject({ success: false });
  transcript("custom", ["one", second + "a", "three"]);
  expect(await replay(moved)).toMatchObject({ success: false });
  expect(kv.store).toEqual(before);
  expect(await send({ path: moved, rebindProfile: true })).toMatchObject({ success: true, observations: 1 });
  expect(await replay(original)).toMatchObject({ success: false });
  expect(await replay(transcript("custom", ["one", second + "a", "three", "four"]))).toMatchObject({ success: true, observations: 1 });
  expect((await session())?.observationCount).toBe(4);
});

async function legacyParent() {
  const tools = setup();
  const parent = transcript("custom", ["original"], sessionId);
  await tools.replay(parent);
  const legacy = { ...(await tools.session())! };
  delete legacy.replayProfileId;
  await tools.kv.set(KV.sessions, sessionId, legacy);
  const dir = join(home, "custom", "projects", "work-app", sessionId, "subagents");
  mkdirSync(dir, { recursive: true });
  const child = join(dir, "agent-one.jsonl");
  renameSync(transcript("custom", ["new task"], "other"), child);
  return { ...tools, parent, child };
}

it.each(["file", "directory"])("verifies an upgraded subagent via its parent on %s import", async mode => {
  const { replay, session, child } = await legacyParent();
  expect(await replay(mode === "file" ? child : undefined)).toMatchObject({
    success: true, observations: 1, imported: mode === "file" ? 1 : 2, sessionIds: [sessionId],
  });
  expect((await session())?.replayProfileId).toBeTruthy();
  expect((await session())?.observationCount).toBe(2);
});

it.skipIf(process.platform === "win32")("does not trust a mismatched or linked parent for a new subagent", async () => {
  const { kv, replay, parent, child } = await legacyParent();
  const before = structuredClone(kv.store);
  const outside = transcript(".claude", ["original"], sessionId);
  transcript("custom", ["different"], sessionId);
  expect(await replay(child)).toMatchObject({ success: false });
  rmSync(parent);
  symlinkSync(outside, parent, "file");
  expect(await replay(child)).toMatchObject({ success: false });
  expect(kv.store).toEqual(before);
});

it("keeps the isolated hook owner and alias for an authenticated import from its directory", async () => {
  vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
  vi.stubEnv("AGENT_ID", "daemon");
  const { kv, sdk, send, session } = setup();
  const path = transcript("custom", ["alias"]);
  await sdk.trigger("api::session::start", { body: { sessionId, project: "billing", cwd, agentId: "hook" } });
  expect(await send({ path })).toMatchObject({ success: false });
  expect(await send({ path, agentId: "unrelated" })).toMatchObject({ success: false });
  expect(await send({ path, agentId: "hook" })).toMatchObject({ success: true, observations: 1 });
  expect(await session()).toMatchObject({ agentId: "hook", project: "billing", status: "active" });
  expect(await kv.list(KV.observations(sessionId))).toMatchObject([{ agentId: "hook" }]);
  expect(await kv.list(KV.crystals)).toMatchObject([{ project: "billing" }]);
});

it("skips a conflicting file and still commits and reports both valid neighbors", async () => {
  const { kv, replay, session } = setup();
  await replay(transcript(".claude", ["existing"]));
  const before = await session();
  transcript("custom", ["conflict"], "b");
  for (const id of ["a", "c"]) {
    const file = transcript("custom", [], id);
    writeFileSync(file, JSON.stringify({ type: "user", sessionId: id, cwd, uuid: id, message: { role: "user", content: id } }));
  }
  for (const observations of [2, 0]) {
    expect(await replay()).toMatchObject({ success: true, imported: 2, observations, conflicts: 1, discovered: 3 });
    expect(await session()).toEqual(before);
    expect(await kv.list(KV.observations(sessionId))).toHaveLength(1);
    for (const id of ["a", "c"]) expect(await kv.list(KV.observations(id))).toHaveLength(1);
  }
});

it("keeps scans resumable when the first batch is entirely conflicted", async () => {
  const { send, replay } = setup();
  await replay(transcript(".claude", ["stored"]));
  transcript("custom", ["collision"], "a");
  transcript("custom", ["collision"], "b");
  expect(await send({ maxFiles: 1 })).toMatchObject({
    success: false, imported: 0, conflicts: 1, maxFiles: 1, discovered: 2, truncated: true,
  });
});

it("can retry a bound transcript without cwd but cannot claim a native session via a fallback directory", async () => {
  const { start, replay } = setup();
  const file = transcript("custom", []);
  writeFileSync(file, JSON.stringify({ sessionId, type: "user", uuid: "first", message: { role: "user", content: "first" } }));
  expect(await replay(file)).toMatchObject({ success: true, observations: 1 });
  expect(await replay(file)).toMatchObject({ success: true, observations: 0 });
  await start("billing", process.cwd());
  expect(await replay(file)).toMatchObject({ success: false });
});

it.each(["undated", "mixed"])("reuses stable evidence and original times for %s legacy events", async mode => {
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
  const { kv, session, replay } = setup();
  const file = transcript(".claude", []);
  const put = (timestamp: string) => writeFileSync(file, ["first", "second"].map((content, i) => JSON.stringify({
    sessionId, cwd, uuid: "event-" + i, type: "user", message: { role: "user", content },
    ...(i && mode === "mixed" ? { timestamp } : {}),
  })).join("\n"));
  put("2026-01-02T00:00:00.000Z");
  const clock = vi.useFakeTimers({ toFake: ["Date"] });
  try {
    clock.setSystemTime(new Date("2026-01-03"));
    await replay();
    const legacy = { ...(await session())! };
    delete legacy.replayProfileId;
    await kv.set(KV.sessions, sessionId, legacy);
    const times = async () => (await kv.list<{timestamp: string}>(KV.observations(sessionId))).map(row => row.timestamp);
    const initial = await times();
    clock.setSystemTime(new Date("2026-01-04"));
    if (mode === "mixed") {
      put("2026-01-02T01:00:00.000Z");
      expect(await replay()).toMatchObject({ success: false });
      put("2026-01-02T00:00:00.000Z");
    }
    expect(await replay()).toMatchObject({ success: true, observations: 0 });
    expect(await times()).toEqual(initial);
    expect((await session())?.replayProfileId).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("rejects divergent branches that share only a prefix on upgrade or explicit migration", async () => {
  const { kv, session, replay, send } = setup();
  await replay(transcript(".claude", ["common", "original continuation"]));
  const path = transcript("custom", ["common"]);
  const branch = { sessionId, cwd, uuid: "branch", timestamp: "2026-07-23T10:00:00.000Z", type: "user",
    message: { role: "user", content: "new branch" } };
  writeFileSync(path, "\n" + JSON.stringify(branch), { flag: "a" });
  expect(await send({ path, rebindProfile: true })).toMatchObject({ success: false });
  const legacy = { ...(await session())! };
  delete legacy.replayProfileId;
  await kv.set(KV.sessions, sessionId, legacy);
  const before = structuredClone(kv.store);
  expect(await replay(path)).toMatchObject({ success: false });
  expect(kv.store).toEqual(before);
  expect(await replay(transcript(".claude", ["common", "original continuation", "next"]))).toMatchObject({ observations: 1 });
});

it("does not claim the profile or advance the session count on a failed observation write", async () => {
  const { kv, session, replay, start } = setup();
  const file = transcript("custom", ["first", "second"]);
  await start();
  const before = await session();
  const set = kv.set;
  let failed = false;
  kv.set = async (scope, key, value) => {
    if (scope === KV.observations(sessionId) && !failed) {
      failed = true;
      throw new Error("write interrupted");
    }
    return set(scope, key, value);
  };
  await expect(replay(file)).rejects.toThrow("write interrupted");
  expect(await session()).toEqual(before);
  expect(await replay(file)).toMatchObject({ success: true });
  expect((await session())?.observationCount).toBe(2);
});

it("extends a summarized historical session and refreshes the summary", async () => {
  const { kv, replay, session } = setup();
  const file = transcript("custom", ["first"]);
  await replay(file);
  await kv.set(KV.summaries, sessionId, { sessionId, project: "app" });
  const timestamp = "2026-07-23T10:15:00.000Z";
  writeFileSync(file, "\n" + JSON.stringify({ sessionId, cwd, timestamp, type: "user", uuid: "later",
    message: { role: "user", content: "second" } }), { flag: "a" });
  expect(await replay(file)).toMatchObject({ success: true, observations: 1 });
  expect((await session())?.endedAt).toBe(timestamp);
  expect(await kv.get(KV.summaryRepairs, sessionId)).toMatchObject({ sessionId });
});

it("keeps the native end time when the only observations were replayed and stop work is done", async () => {
  const { kv, start, end, replay, session } = setup();
  await start();
  const file = transcript("custom", ["first"]);
  await replay(file);
  await end(true);
  const endedAt = (await session())?.endedAt;
  expect(endedAt).toBeTruthy();
  await kv.delete(KV.summaryRepairs, sessionId);
  writeFileSync(file, "\n" + JSON.stringify({ sessionId, cwd, timestamp: "2099-07-23T10:00:00.000Z", type: "user",
    uuid: "more", message: { role: "user", content: "later" } }), { flag: "a" });
  expect(await replay(file)).toMatchObject({ success: true, observations: 1 });
  expect((await session())?.endedAt).toBe(endedAt);
  expect(await kv.get(KV.summaryRepairs, sessionId)).toMatchObject({ sessionId });
});

it("preserves the parent's tool, file and lesson evidence when importing a separate subagent", async () => {
  const { kv, replay, parent, child } = await legacyParent();
  writeFileSync(parent, "\n" + JSON.stringify({ sessionId, cwd, type: "assistant", uuid: "edit",
    timestamp: "2026-07-23T10:01:00.000Z", message: { role: "assistant", content: [
      { type: "text", text: "Always run the smoke test before deploying." },
      { type: "tool_use", id: "tool", name: "Edit", input: { file_path: "src/app.ts" } },
    ] } }), { flag: "a" });
  expect(await replay(parent)).toMatchObject({ success: true });
  const [crystal] = await kv.list<Crystal>(KV.crystals);
  expect(crystal!.lessons).toHaveLength(1);
  expect(crystal!.keyOutcomes).toContain("Edit");
  expect(await replay(child)).toMatchObject({ success: true });
  expect(await kv.list(KV.crystals)).toMatchObject([{
    filesAffected: ["src/app.ts"], keyOutcomes: crystal!.keyOutcomes, lessons: crystal!.lessons,
  }]);
  await kv.delete(KV.lessons, crystal!.lessons[0]!);
  await replay(child);
  expect(await kv.list(KV.crystals)).toMatchObject([{ lessons: [] }]);
});

it("moves a path-derived session only by explicit ID and reuses it on ordinary retries", async () => {
  const { kv, send, replay, sdk } = setup();
  const original = transcript(".claude", []);
  const path = transcript("custom", []);
  const line = (content: string) => JSON.stringify({ type: "user", uuid: "original", cwd,
    message: { role: "user", content } });
  writeFileSync(original, line("first"));
  await replay(original);
  const [saved] = await kv.list<Session>(KV.sessions);
  const rebindSessionId = saved!.id;
  const move = { path, rebindProfile: true, rebindSessionId };
  const before = structuredClone(kv.store);
  writeFileSync(path, line("edited"));
  expect(await send(move)).toMatchObject({ success: false });
  writeFileSync(path, line("first"));
  expect(await send({ path, rebindSessionId })).toMatchObject({ success: false });
  expect(await send({ ...move, rebindSessionId: "not-a-path-id" })).toMatchObject({ success: false });
  expect(await send({ ...move, path: transcript("custom", ["first"], "embedded") })).toMatchObject({ success: false });
  expect(kv.store).toEqual(before);
  expect(await send(move)).toMatchObject({ success: true, observations: 0, sessionIds: [rebindSessionId] });
  expect(await replay(original)).toMatchObject({ success: false });
  writeFileSync(path, "\n" + JSON.stringify({ type: "user", cwd, uuid: "extra",
    message: { role: "user", content: "later" } }), { flag: "a" });
  expect(await replay(path)).toMatchObject({ success: true, observations: 1, sessionIds: [rebindSessionId] });
  expect(await kv.list(KV.sessions)).toHaveLength(1);
  const loaded = await sdk.trigger("mem::replay::load", { sessionId: rebindSessionId });
  expect(JSON.stringify(loaded)).not.toContain("replaySourceId");
  expect(await kv.list(KV.observations(rebindSessionId))).toMatchObject([
    { sessionId: rebindSessionId }, { sessionId: rebindSessionId },
  ]);
});
