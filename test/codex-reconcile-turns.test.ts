import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { reconcileTurns, type TurnCheckpoint } from "../src/cli/import-conversations.js";
import { runFileImport } from "../src/cli/import-files.js";
import { registerCaptureFunctions } from "../src/functions/capture.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { KV } from "../src/state/schema.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

let dir: string;
const time = "2026-10-01T00:00:00Z";
const line = (type: string, payload: object) => JSON.stringify({ type, timestamp: time, payload }) + "\n";
const user = (turn_id: string) => line("event_msg", { type: "user_message", turn_id, message: "same question" });
const log = line("session_meta", { id: "s" }) + user("a") +
  line("event_msg", { type: "agent_message", turn_id: "a", phase: "commentary", message: "waiting" }) +
  line("event_msg", { type: "agent_message", turn_id: "a", phase: "final_answer", message: "done" });
function options() {
  return { path: join(dir, "rollout.jsonl"), session: "s", project: "p", from: time, to: "2026-10-02T00:00:00Z" };
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "turn-fixture-"));
  writeFileSync(options().path, log);
  vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "true");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it("previews through the CLI and refuses unguarded writes, missing range, session mismatch and incomplete input", async () => {
  const o = options();
  const report = vi.fn();
  const request = vi.fn();
  expect(await runFileImport({ base: "", source: "codex", args: [o.path, "--reconcile-turns", "--session", o.session,
    "--project", o.project, "--from", o.from, "--to", o.to], log: report, request })).toBe(0);
  expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({ dryRun: true, candidates: 2 });
  expect(request).not.toHaveBeenCalled();
  await expect(reconcileTurns({ ...o, dryRun: false })).rejects.toThrow(/exclusion/);
  for (const patch of [{ from: "" }, { session: "other" }, { path: "" }]) {
    await expect(reconcileTurns({ ...o, ...patch })).rejects.toThrow();
  }
  appendFileSync(o.path, '{"type":"event_msg"');
  await expect(reconcileTurns(o)).rejects.toThrow();
});

it("only checkpoints confirmed events, validates append history and resumes without duplicate writes", async () => {
  const o = { ...options(), dryRun: false };
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  let cursor: TurnCheckpoint | undefined;
  const service = {
    withExclusionGuard: async (_event: unknown, work: () => Promise<void>) => work(),
    invoke: vi.fn(async (id: string, payload: unknown) => sdk.trigger(id, payload)),
    save: vi.fn(async (c: TurnCheckpoint) => { cursor = c; }),
  };
  const invoke = service.invoke.getMockImplementation()!;
  service.invoke.mockImplementationOnce(invoke).mockImplementationOnce(invoke).mockRejectedValueOnce(new Error("interrupted"));
  await expect(reconcileTurns(o, service)).rejects.toThrow("interrupted");
  expect(cursor?.index).toBe(1);
  const saved = cursor;
  await expect(reconcileTurns({ ...o, cursor, path: join(dir, "unreadable") }, service)).rejects.toThrow();
  expect(cursor).toEqual(saved);
  expect(service.save).toHaveBeenCalledTimes(1);
  await reconcileTurns({ ...o, cursor }, service);
  expect((await kv.list(KV.observations("s"))).length).toBe(2);
  appendFileSync(o.path, user("b"));
  await reconcileTurns({ ...o, cursor }, service);
  expect((await kv.list(KV.observations("s"))).length).toBe(3);
  const calls = service.invoke.mock.calls.length;
  await reconcileTurns({ ...o, cursor }, service);
  expect(service.invoke).toHaveBeenCalledTimes(calls);
  writeFileSync(o.path, log.replace("same question", "changed") + user("b"));
  await expect(reconcileTurns({ ...o, cursor }, service)).rejects.toThrow(/changed/);
  expect(service.save).toHaveBeenCalledTimes(3);
});

it.skipIf(!zlib.zstdCompressSync)("reads complete concatenated frames and rejects truncation", async () => {
  const o = { ...options(), path: options().path + ".zst" };
  const input = Buffer.concat([zlib.zstdCompressSync(log), zlib.zstdCompressSync(user("b"))]);
  writeFileSync(o.path, input);
  expect((await reconcileTurns(o)).candidates).toBe(3);
  writeFileSync(o.path, input.subarray(0, -1));
  await expect(reconcileTurns(o)).rejects.toThrow();
});
it("drains only the selected pending event and leaves unrelated events queued", async () => {
  const o = { ...options(), dryRun: false };
  writeFileSync(o.path, line("session_meta", { id: "s" }) + user("a"));
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn(observe).mockRejectedValueOnce(new Error("temporary")));
  await kv.set(KV.captureInbox, "other", { key: "other", status: "retrying" });
  const service = {
    withExclusionGuard: async (_address: unknown, work: () => Promise<void>) => work(),
    invoke: vi.fn(async (id: string, payload: unknown) => sdk.trigger(id, payload)),
    save: vi.fn(async () => {}),
  };
  await expect(reconcileTurns(o, { ...service, withExclusionGuard: async () => {} })).rejects.toThrow(/blocked/);
  expect(service.invoke).not.toHaveBeenCalled();
  expect((await reconcileTurns(o, service)).confirmed).toBe(1);
  expect(service.invoke.mock.calls.map(([id]) => id)).toEqual(["mem::capture", "mem::capture-retry", "mem::capture-drain"]);
  expect(await kv.list(KV.captureInbox)).toEqual([{ key: "other", status: "retrying" }]);
  expect(service.save).toHaveBeenCalledTimes(1);
});

it("uses only explicit context and excludes metadata, discarded turns and non-final messages", async () => {
  const o = options();
  writeFileSync(o.path, line("session_meta", { id: "s" }) +
    line("event_msg", { type: "user_message", message: "no context" }) +
    line("event_msg", { type: "user_message", message: "# AGENTS.md instructions", turn_id: "ignored" }) +
    user("a") + line("event_msg", { type: "turn_aborted", turn_id: "a" }) +
    line("turn_context", { turn_id: "b" }) +
    line("event_msg", { type: "user_message", message: "bound question" }) +
    line("event_msg", { type: "agent_message", message: "progress" }) +
    line("event_msg", { type: "task_complete", last_agent_message: "bound answer" }) +
    line("event_msg", { type: "user_message", message: "removed", deleted: true, turn_id: "c" }));
  expect((await reconcileTurns(o)).candidates).toBe(2);
  expect((await reconcileTurns({ ...o, from: "2026-10-01T00:10:00Z" })).candidates).toBe(0);
});

it.each([false, true])("does not let an unguarded retry finish a historical write after interruption, excluded=%s", async excluded => {
  const o = { ...options(), dryRun: false };
  writeFileSync(o.path, line("session_meta", { id: "s" }) + user("a"));
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  const controller = registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn(observe).mockRejectedValueOnce(new Error("paused")));
  const service = {
    withExclusionGuard: async (_address: unknown, work: () => Promise<void>) => work(),
    invoke: async (id: string, payload: unknown) => sdk.trigger(id, payload),
    save: vi.fn(async () => {}),
  };
  await expect(reconcileTurns(o, { ...service, invoke: async (id, payload) => {
    if (id === "mem::capture-retry") throw new Error("interrupted");
    return sdk.trigger(id, payload);
  } })).rejects.toThrow("interrupted");
  expect(await kv.list(KV.captureInbox)).toHaveLength(0);
  const [queued] = await kv.list<import("../src/functions/capture.js").InboxRecord>(KV.captureRecoveryInbox);
  queued.nextAttemptAt = new Date(0).toISOString();
  await controller.sweep();
  await sdk.trigger("mem::capture-retry", { all: true });
  expect(await kv.list(KV.observations("s"))).toHaveLength(0);
  expect(service.save).not.toHaveBeenCalled();
  if (excluded) {
    expect((await reconcileTurns(o, { ...service, withExclusionGuard: async () => "excluded" as const })).excluded).toBe(1);
    expect(await kv.list(KV.captureRecoveryInbox)).toHaveLength(0);
    expect(service.save).toHaveBeenCalledWith(expect.objectContaining({ index: 1 }));
  } else {
    expect((await reconcileTurns(o, service)).confirmed).toBe(1);
    expect(await kv.list(KV.observations("s"))).toHaveLength(1);
  }
});

it("R1-2 advances through explicit exclusions and keeps the checkpoint on undecided input", async () => {
  const o = { ...options(), dryRun:false };
  writeFileSync(o.path,line("session_meta",{id:"s"})+user("a")+user("b"));
  const kv=mockKV(), sdk=mockSdk({looseTrigger:true});
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never,kv as never,{durableAfterMs:0});
  const service = {
    invoke:async (id:string, input:unknown)=>sdk.trigger(id,input),
    save:vi.fn(async (_c:TurnCheckpoint)=>{}),
    withExclusionGuard:async ({turn}:{turn:string},work:()=>Promise<void>)=>turn==="a" ? "excluded" as const : work(),
  };
  await expect(reconcileTurns(o,{...service,withExclusionGuard:async()=>{}})).rejects.toThrow();
  expect(service.save).not.toHaveBeenCalled();
  expect(await reconcileTurns(o,service)).toMatchObject({confirmed:1,excluded:1});
  expect(service.save.mock.calls.map(([c])=>c.index)).toEqual([1,2]);
  expect(await kv.list(KV.observations("s"))).toHaveLength(1);
});

it("R1-3 accepts whitespace variations but rejects distinct finals", async () => {
  const o=options();
  appendFileSync(o.path,line("event_msg",{type:"task_complete",turn_id:"a",last_agent_message:"done  \n"}));
  expect((await reconcileTurns(o)).candidates).toBe(2);
  appendFileSync(o.path,line("event_msg",{type:"task_complete",turn_id:"a",last_agent_message:"different"}));
  await expect(reconcileTurns(o)).rejects.toThrow(/Conflicting/);
});

it("detects conflicting finals before redaction without exposing either value", async () => {
  const answer = (message: string) => line("event_msg", { type: "task_complete", turn_id: "a", last_agent_message: message });
  writeFileSync(options().path, line("session_meta", { id: "s" }) +
    line("event_msg", { type: "agent_message", turn_id: "a", phase: "final_answer", message: "Use password=canary" }) +
    answer("Use password=canary  \n"));
  expect((await reconcileTurns(options())).candidates).toBe(1);
  appendFileSync(options().path, answer("Use password=finch"));
  await expect(reconcileTurns(options())).rejects.toThrow(/^Conflicting Codex turn records$/);
});

it.skipIf(!zlib.zstdCompressSync)("counts skippable and data frames together", async () => {
  const o = { ...options(), path: options().path + ".zst" };
  const skip = Buffer.from([80, 42, 77, 24, 0, 0, 0, 0]);
  const frames = [zlib.zstdCompressSync(log), ...Array<Buffer>(49).fill(zlib.zstdCompressSync("\n"))];
  writeFileSync(o.path, Buffer.concat(frames));
  expect((await reconcileTurns(o)).candidates).toBe(2);
  writeFileSync(o.path, Buffer.concat([...frames, ...Array<Buffer>(9951).fill(skip)]));
  await expect(reconcileTurns(o)).rejects.toThrow(/Too many Zstandard frames/);
});

it.skipIf(!zlib.zstdCompressSync)("rejects trailing junk after a valid frame", async () => {
  const o = { ...options(), path: options().path + ".zst" };
  writeFileSync(o.path, Buffer.concat([zlib.zstdCompressSync(log), Buffer.from("junk")]));
  await expect(reconcileTurns(o)).rejects.toThrow(/Invalid Zstandard frame/);
});

it.skipIf(!zlib.zstdCompressSync)("bounds decoded bytes across valid frames", async () => {
  const o = { ...options(), path: options().path + ".zst" };
  writeFileSync(o.path, Buffer.concat([zlib.zstdCompressSync(log), zlib.zstdCompressSync("\n".repeat(32 * 1024 * 1024))]));
  await expect(reconcileTurns(o)).rejects.toThrow(/Cannot create a Buffer larger|exceeds 32 MiB|ERR_BUFFER_TOO_LARGE/);
});

it("uses only filtered text in guarded recovery", async () => {
  writeFileSync(options().path, log.replace("same question", "Use password=canary"));
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
  const seen: unknown[] = [];
  await reconcileTurns({ ...options(), dryRun: false }, {
    withExclusionGuard: async (_, work) => work(),
    save: async () => { },
    invoke: async (id, payload) => { seen.push(payload); return sdk.trigger(id, payload); },
  });
  expect(JSON.stringify(seen)).toContain("Use [REDACTED_SECRET]");
  expect(JSON.stringify(seen)).not.toContain("canary");
});
