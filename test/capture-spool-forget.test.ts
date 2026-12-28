import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { appendSpool, drainSpool, parseSentMark, sendOutcome, spoolSummary } from "../src/capture/spool.js";
import { registerCaptureFunctions, type InboxRecord } from "../src/functions/capture.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { captureKey, codexEvent, legacyTurnPromptId } from "../src/capture/event-id.js";
import { captureEventScope } from "../src/capture/event-record.js";
import { runCaptureCommand } from "../src/cli/capture.js";
import { isKeyedLockHeld } from "../src/state/keyed-mutex.js";
import { SAFE_PAYLOAD_BYTES } from "../src/state/frame-guard.js";
import { STATE_SCOPE_SAVE_LIMIT_BYTES } from "../src/state/scope-size.js";
import { KV } from "../src/state/schema.js";
import { safeSessionId } from "../src/utils/utf16.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const url = "http://127.0.0.1:4847";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function setup(dir?: string) {
  if (dir) vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", dir);
  vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "true");
  vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", "true");
  vi.stubEnv("AGENTMEMORY_CAPTURE_DEDUP_HOURS", "1");
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_AGE_HOURS", "4");
  const sdk = mockSdk({ looseTrigger: true });
  const kv = mockKV();
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerRememberFunction(sdk as never, kv as never);
  registerApiTriggers(sdk as never, kv as never);
  const controller = registerCaptureFunctions(sdk as never, kv as never, { restPort: 4847, durableAfterMs: 0 });
  const post = (body: Record<string, unknown>) =>
    sdk.trigger("api::observe", { body, headers: {}, query_params: {} }) as Promise<{ status_code: number; body: unknown }>;
  return { sdk, kv, controller, post };
}

it("keeps the Codex prompt route behind the observe authentication middleware", () => {
  const { sdk } = setup();
  expect(sdk.registerTrigger).toHaveBeenCalledWith({
    type: "http", function_id: "api::observe",
    config: { api_path: "/agentmemory/codex/observe", http_method: "POST", middleware_function_ids: ["middleware::api-auth"] },
  });
});

it.each([[" p ", "s"], ["p", " s "], [" p ", " s "]])(
  "replays a padded legacy prompt from project %j and session %j over HTTP", async (project, sessionId) => {
    const { kv, post } = setup();
    const data = { turn_id: "t", prompt: "first" };
    const timestamp = new Date().toISOString();
    const body = { project, sessionId, timestamp, spooledAt: timestamp, cwd: "/p", hookType: "prompt_submit" };
    const eventId = codexEvent(project, sessionId, body.hookType, data)!.legacyEventId!;
    const current = codexEvent("p", "s", body.hookType, data)!.eventId;
    const result = await post({ ...body, data, eventId });
    expect(result).toMatchObject({ status_code: 201, body: { eventId: current } });
    expect(await post({ ...body, project: "p", sessionId: "s", data, eventId: current }))
      .toMatchObject({ status_code: 200, body: { status: "duplicate", eventId: current } });
    const next = { ...data, prompt: "second" };
    expect(await post({ ...body, data: next, eventId })).toMatchObject({
      status_code: 201, body: { eventId: codexEvent("p", "s", body.hookType, next)!.eventId },
    });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
    expect(await kv.listKeys(KV.observations(" s "))).toEqual([]);
  },
);

it.each([
  ["s\ud800", "p", "t"], ["s", "p\udfff", "t"], ["s", "p", "t\ud800"],
])("matches the UTF-16 receiver across offline drain and HTTP retry (%j, %j, %j)", async (sessionId, project, turn_id) => {
  const dir = mkdtempSync(join(tmpdir(), "turn-utf16-"));
  try {
    const { controller, kv, post } = setup(dir);
    const data = { turn_id, prompt: "hello" };
    const body = { sessionId, project, cwd: "/p", timestamp: new Date().toISOString(), hookType: "prompt_submit", data };
    const eventId = codexEvent(project, sessionId, body.hookType, data)!.eventId;
    expect(appendSpool(url, eventId, body, "offline", { dir }).spooled).toBe(true);
    expect((await controller.drainLocalSpool())[0]).toMatchObject({ delivered: 1, remaining: 0 });
    expect(await post({ ...body, eventId })).toMatchObject({ status_code: 200, body: { status: "duplicate", eventId } });
    expect(await kv.listKeys(KV.observations(safeSessionId(sessionId)))).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ["s\ud800", "p", "t"], ["s", "p\udfff", "t"], ["s", "p", "t\ud800"],
  [" s\ud800 ", " p ", "t\ud800"],
])("checks the v1 slot before UTF-16 repair (%j, %j, %j)", async (sessionId, project, turn_id) => {
  const dir = mkdtempSync(join(tmpdir(), "v1-utf16-"));
  try {
    const { controller, kv, post, sdk } = setup(dir);
    const data = { turn_id, prompt: "legacy" };
    const timestamp = new Date().toISOString();
    const body = { sessionId, project, cwd: "/p", timestamp, spooledAt: timestamp, hookType: "prompt_submit", data };
    const eventId = legacyTurnPromptId(project, sessionId, turn_id);
    const wrong = legacyTurnPromptId(project, sessionId, turn_id + "other");
    expect(await post({ ...body, eventId: wrong })).toMatchObject({ status_code: 503, body: { code: "prompt_identity" } });
    const canonical = safeSessionId(sessionId.trim());
    const current = codexEvent(project.trim(), canonical, body.hookType, data)!.eventId;
    expect(await post({ ...body, eventId })).toMatchObject({ status_code: 201, body: { eventId: current } });
    expect(appendSpool(url, eventId, body, "offline", { dir }).spooled).toBe(true);
    expect((await controller.drainLocalSpool())[0]).toMatchObject({ duplicates: 1, remaining: 0 });
    expect(await kv.listKeys(KV.observations(canonical))).toHaveLength(1);
    await sdk.trigger("mem::forget", { sessionId: canonical });
    expect(await post({ ...body, eventId })).toMatchObject({ status_code: 422, body: { retryable: false } });
    expect(await kv.listKeys(KV.observations(canonical))).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("honors the old local UTF-16 session fence before replaying a padded legacy record", async () => {
  const { kv, post } = setup();
  const sessionId = " s\ud800 ";
  const timestamp = new Date().toISOString();
  await kv.set(KV.captureSessionForgotten, safeSessionId(sessionId), { sessionId: safeSessionId(sessionId), forgottenAtMs: Date.now() });
  expect(await post({ sessionId, project: "p", cwd: "/p", timestamp, spooledAt: timestamp, hookType: "prompt_submit",
    eventId: legacyTurnPromptId("p", sessionId, "t"), data: { turn_id: "t", prompt: "old" } }))
    .toMatchObject({ status_code: 422, body: { retryable: false } });
  expect(await kv.listKeys(KV.observations(safeSessionId(sessionId.trim())))).toEqual([]);
});

it("rejects a forged or malformed UTF-16 legacy session spelling", async () => {
  const { sdk, kv } = setup();
  const payload = { sessionId: "s", project: "p", cwd: "/p", timestamp: new Date().toISOString(),
    hookType: "prompt_submit", data: { turn_id: "t", prompt: "hello" } };
  for (const legacySessionJson of ["invalid", "null", JSON.stringify(" other\ud800 ")]) {
    expect(await sdk.trigger("mem::capture", { payload, eventId: legacyTurnPromptId("p", "s", "t"), legacySessionJson }))
      .toMatchObject({ status: "rejected", retryable: false });
  }
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
});

it("keeps padded legacy prompt masks guarded and rejects unrelated turn and content IDs", async () => {
  const { kv, post } = setup();
  const data = { turn_id: "t", prompt: "API_[REDACTED_SECRET] trailing" };
  const body = { project: " p ", sessionId: "s", timestamp: new Date().toISOString(), cwd: "/p",
    hookType: "prompt_submit", data };
  const eventId = codexEvent(body.project, "s", body.hookType, data)!.legacyEventId!;
  expect(await post({ ...body, eventId }))
    .toMatchObject({ status_code: 503, body: { code: "ambiguous_prompt" } });
  const unrelated = codexEvent("other", "s", body.hookType, data)!;
  for (const wrong of [unrelated.legacyEventId, unrelated.eventId, codexEvent("p", "s", body.hookType,
    { ...data, prompt: "other" })!.eventId]) {
    expect(await post({ ...body, eventId: wrong }))
      .toMatchObject({ status_code: 503, body: { code: "prompt_identity", retryable: true } });
  }
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
});

it.each(["legacy", "new", "both padded", "agent", "project", "changed", "deleted"])(
  "checks the exact isolated owner of a padded final (%s)", async state => {
    const { sdk, kv, post } = setup();
    vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
    const owner = { id: "s", project: " p ", agentId: "same" };
    await kv.set(KV.sessions, "s", owner);
    const timestamp = new Date().toISOString();
    const data = { turn_id: "t", last_assistant_message: "answer" };
    const payload = { sessionId: "s", project: owner.project, agentId: "same", cwd: "/p", timestamp, hookType: "stop", data };
    const { eventId, turn } = codexEvent(owner.project, "s", "stop", data)!;
    const key = captureKey(owner.project, "s", eventId);
    const prior = "obs_turn_" + key.slice(4);
    const current = codexEvent("p", "s", "stop", data)!.eventId;
    const canonical = "obs_turn_" + captureKey("p", "s", current).slice(4);
    const legacy = state === "legacy" || state === "both padded";
    if (legacy) {
      expect(await sdk.trigger("mem::observe", { ...payload, captureKey: key, eventId, codexTurn: turn, observationId: prior }))
        .toMatchObject({ observationId: prior });
    }
    if (state === "changed") {
      const observe = sdk.fns.get("mem::observe")!;
      sdk.fns.set("mem::observe", async input => {
        await kv.set(KV.sessions, "s", { ...owner, project: "p " });
        return observe(input);
      });
    }
    if (state === "deleted") await kv.set(captureEventScope(key), key, { state: "deleted" });
    const project = state === "project" ? "p " : owner.project;
    const sessionId = state === "both padded" || state === "deleted" ? " s " : "s";
    const request = { ...payload, project, sessionId, agentId: state === "agent" ? "other" : "same",
      eventId: codexEvent(project, sessionId, "stop", data)!.eventId, spooledAt: timestamp };
    if (legacy || state === "new") {
      const ack = { eventId: current, observationId: legacy ? prior : canonical };
      expect(await post(request)).toMatchObject({ status_code: legacy ? 200 : 201, body: ack });
      expect(await post(request)).toMatchObject({ status_code: 200, body: ack });
      expect(await kv.listKeys(KV.observations("s"))).toEqual([ack.observationId]);
      expect(await kv.get(KV.sessions, "s")).toMatchObject(owner);
      expect(await post({ ...request, sessionId: "s", project: "p", eventId: current })).toMatchObject({ status_code: 422 });
    } else {
      expect(await post(request)).toMatchObject({ status_code: 422, body: { retryable: false } });
      expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
    }
    expect(await kv.listKeys(KV.observations(" s "))).toEqual([]);
    expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  },
);

it.each(["local", "http", "deleted", "disabled"])("guards a padded final on a v1 spool retry (%s)", async path => {
  const dir = mkdtempSync(join(tmpdir(), "padded-stop-"));
  try {
    const { controller, kv, post } = setup(dir);
    const data = { turn_id: "t", last_assistant_message: "original final" };
    const body = { sessionId: " s ", project: " p ", cwd: "/p", timestamp: new Date().toISOString(), hookType: "stop", data };
    const eventId = codexEvent(body.project, body.sessionId, "stop", data)!.eventId;
    const current = codexEvent("p", "s", "stop", data)!.eventId;
    const request = { ...body, eventId, spooledAt: body.timestamp };
    const key = captureKey(body.project, body.sessionId, eventId);
    if (path === "deleted") {
      await kv.set(captureEventScope(key), key, { state: "deleted" });
      expect(await post(request)).toMatchObject({ status_code: 422 });
    } else if (path === "disabled") {
      vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "false");
      expect(await post(request)).toMatchObject({ status_code: 503, body: { retryable: true } });
    } else {
      const canonical = { ...body, project: "p", sessionId: "s", eventId: current };
      expect(await post(canonical)).toMatchObject({ status_code: 201 });
      if (path === "local") {
        expect(appendSpool(url, eventId, body, "offline", { dir }).spooled).toBe(true);
        expect((await controller.drainLocalSpool())[0]).toMatchObject({ duplicates: 1, remaining: 0 });
      } else {
        expect(await post(request)).toMatchObject({ status_code: 200, body: { eventId: current } });
        expect(sendOutcome(200, { eventId }, request)).toBe("retry-record");
        expect(sendOutcome(200, { eventId: current }, request)).toBe("duplicate");
      }
    }
    expect(await kv.listKeys(KV.observations(body.sessionId))).toEqual([]);
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(path === "http" || path === "local" ? 1 : 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("uses one identity for a padded legacy prompt across the local spool, HTTP and Forget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "padded-prompt-"));
  try {
    const { sdk, kv, controller, post } = setup(dir);
    const data = { turn_id: "t", prompt: "from the old hook" };
    const body = { sessionId: " s ", project: " p ", cwd: "/p",
      timestamp: new Date().toISOString(), hookType: "prompt_submit", data };
    const eventId = codexEvent(body.project, body.sessionId, body.hookType, data)!.legacyEventId!;
    const current = codexEvent("p", "s", body.hookType, data)!.eventId;
    expect(appendSpool(url, eventId, body, "offline", { dir }).spooled).toBe(true);
    expect((await controller.drainLocalSpool())[0]).toMatchObject({ delivered: 1, remaining: 0 });
    expect(await post({ ...body, project: "p", sessionId: "s", eventId: current }))
      .toMatchObject({ status_code: 200, body: { status: "duplicate", eventId: current } });
    expect(await kv.listKeys(KV.observations(body.sessionId))).toEqual([]);
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
    await sdk.trigger("mem::forget", { sessionId: "s" });
    expect(await post({ ...body, eventId, spooledAt: body.timestamp }))
      .toMatchObject({ status_code: 422, body: { retryable: false } });
    expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function oldPaddedTurn() {
  const { kv, post, sdk, controller } = setup();
  const sessionId = " s ", project = " p ";
  const data = { turn_id: "t", prompt: "old local worker" };
  const time = new Date().toISOString();
  const payload = { project, sessionId, timestamp: time, cwd: "/p", hookType: "prompt_submit", data };
  const turn = codexEvent(project, sessionId, payload.hookType, data)!;
  const eventId = turn.legacyEventId!;
  const key = captureKey(project, sessionId, eventId);
  const observationId = "obs_turn_" + key.slice(4);
  const replay = () => post({ ...payload, eventId, spooledAt: time });
  return { kv, sdk, controller, post, replay, eventId, key, sessionId, project, observationId, payload, codexTurn: turn.turn };
}

it.each([
  ["http", " p", "s"], ["http", "p", " s "], ["http", " p ", " s\ud800 "],
  ["local", " p ", " s "], ["cli", " p ", " s "],
])("matches a locally stored v1 prompt on a v2 %s replay of %j / %j", async (path, project, session) => {
  const dir = mkdtempSync(join(tmpdir(), "v2-prompt-"));
  try {
    const { kv, controller, post } = setup(dir);
    const data = { turn_id: "t", prompt: "first" };
    const sessionId = safeSessionId(session);
    const canonical = safeSessionId(session.trim());
    const legacy = codexEvent(project, sessionId, "prompt_submit", data)!;
    const key = captureKey(project, sessionId, legacy.legacyEventId!);
    const id = "obs_turn_" + key.slice(4);
    await kv.set(KV.observations(sessionId), id, { id, sessionId, captureKey: key,
      codexTurn: legacy.turn, source: { userPrompt: data.prompt } });
    const eventId = codexEvent("p", canonical, "prompt_submit", data)!.eventId;
    const body = { project, sessionId: canonical, hookType: "prompt_submit", data, eventId,
      ...(session !== session.trim() ? { legacySessionJson: JSON.stringify(session) } : {}),
      timestamp: new Date().toISOString(), cwd: "/p" };
    if (path === "http") {
      const result = await post(body);
      expect(result).toMatchObject({ status_code: 200, body: { status: "duplicate", observationId: id, eventId } });
      expect(sendOutcome(result.status_code, result.body, body)).toBe("duplicate");
    } else {
      expect(appendSpool(url, eventId, body, "offline", { dir }).spooled).toBe(true);
      if (path === "local") {
        expect((await controller.drainLocalSpool())[0]).toMatchObject({ duplicates: 1, remaining: 0 });
      } else {
        const observed: string[] = [];
        vi.stubGlobal("fetch", async (target: string, req: RequestInit) => {
          if (req.method !== "POST") return Response.json({});
          const result = await post(JSON.parse(String(req.body)));
          observed.push(target.replace(url, "") + "/" + result.status_code);
          return Response.json(result.body, { status: result.status_code });
        });
        expect(await runCaptureCommand({ base: url, args: ["--drain", "--json"], dirs: [dir], log: () => {} })).toBe(0);
        expect(observed).toEqual(["/agentmemory/codex/observe/200"]);
      }
    }
    expect(await kv.listKeys(KV.observations(canonical))).toEqual(sessionId === canonical ? [id] : []);
    const next = { ...data, prompt: "follow-up" };
    const follow = { ...body, data: next, eventId: codexEvent("p", canonical, body.hookType, next)!.eventId };
    expect(await post(follow)).toMatchObject({ status_code: 201, body: { eventId: follow.eventId } });
    expect(await post(follow)).toMatchObject({ status_code: 200, body: { eventId: follow.eventId } });
    expect(await kv.listKeys(KV.observations(canonical))).toHaveLength(sessionId === canonical ? 2 : 1);
  } finally {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["slot", "session", "pending", "wrong ID"])("checks the original v2 prompt address before admission (%s)", async state => {
  const { kv, post, payload, sessionId, project, key, eventId, observationId, codexTurn } = oldPaddedTurn();
  const current = codexEvent("p", "s", payload.hookType, payload.data)!.eventId;
  if (state === "slot") await kv.set(captureEventScope(key), key, { state: "deleted", observationId });
  if (state === "session") await kv.set(KV.captureSessionForgotten, sessionId, { sessionId, forgottenAtMs: Date.parse(payload.timestamp) });
  if (state === "pending") await kv.set(KV.captureCodexInbox, key, { key, project, sessionId, observationId, eventId,
    payload: { ...payload, codexTurn }, status: "retrying", acceptedAt: payload.timestamp, codexTurn: true });
  const other = codexEvent("elsewhere", "s", payload.hookType, payload.data)!.eventId;
  const replay = await post({ ...payload, eventId: state === "wrong ID" ? other : current, spooledAt: payload.timestamp });
  expect(replay.status_code).toBe(state === "session" || state === "slot" ? 422 : 503);
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
});

it("retires a matching uncommitted canonical copy on a verified v2 replay", async () => {
  const { sdk, kv, payload, post, sessionId, observationId, key, codexTurn } = oldPaddedTurn();
  const eventId = codexEvent("p", "s", payload.hookType, payload.data)!.eventId;
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn().mockRejectedValueOnce(new Error("retry")));
  expect((await post({ ...payload, sessionId: "s", project: "p", eventId })).body).toMatchObject({ state: "retrying" });
  sdk.fns.set("mem::observe", observe);
  const canonical = captureKey("p", "s", eventId);
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([canonical]);
  await kv.set(KV.observations(sessionId), observationId, { id: observationId, captureKey: key, sessionId,
    codexTurn, source: { userPrompt: payload.data.prompt } });
  const replay = { ...payload, sessionId: "s", legacySessionJson: JSON.stringify(sessionId), eventId };
  expect(await post(replay)).toMatchObject({ status_code: 200, body: { status: "duplicate", observationId } });
  await sdk.trigger("mem::capture-retry", { key: canonical });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
});

it.each(["wrong text", "guarded", "missing pin"])("leaves an unverified %s canonical retry alone", async state => {
  const { kv, post, payload, sessionId, key, observationId, codexTurn } = oldPaddedTurn();
  const eventId = codexEvent("p", "s", payload.hookType, payload.data)!.eventId;
  const canonical = captureKey("p", "s", eventId);
  const recovery = state !== "wrong text";
  const scope = recovery ? KV.captureRecoveryInbox : KV.captureCodexInbox;
  const copy = { key: canonical, project: "p", sessionId: "s", eventId, recovery, codexTurn: true,
    status: "retrying", observationId: "obs_turn_" + canonical.slice(4), acceptedAt: payload.timestamp,
    payload: { ...payload, codexTurn, sessionId: "s", project: "p",
      ...(recovery ? { captureOrigin: { project: payload.project, sessionId, prior: key,
        queuedAt: payload.timestamp, guarded: state === "guarded", pin: "gone" } }
        : { data: { ...payload.data, prompt: "another prompt" } }) } };
  await kv.set(scope, canonical, copy);
  await kv.set(KV.observations(sessionId), observationId, { id: observationId, captureKey: key, sessionId,
    codexTurn, source: { userPrompt: payload.data.prompt } });
  const replay = { ...payload, sessionId: "s", legacySessionJson: JSON.stringify(sessionId), eventId };
  expect(await post(replay)).toMatchObject({ status_code: 503, body: { code: "ambiguous_prompt" } });
  expect(await kv.get(scope, canonical)).toEqual(copy);
});

it("rejects a v2 session hint that only agrees before trimming", async () => {
  const { kv, post } = setup();
  const original = " s\ud800 ", project = "p";
  const data = { turn_id: "t", prompt: "first" };
  const sessionId = safeSessionId(original);
  const canonical = safeSessionId(original.trim());
  const eventId = codexEvent(project, canonical, "prompt_submit", data)!.eventId;
  const response = await post({ project, sessionId, eventId, data, hookType: "prompt_submit",
    timestamp: new Date().toISOString(), cwd: "/p", legacySessionJson: JSON.stringify(original) });
  expect(response.status_code).toBe(422);
  expect(await kv.listKeys(KV.observations(canonical))).toEqual([]);
});

it("rejects contradictory v2 prompt addresses before repairing a malformed session", async () => {
  const { kv, post } = setup();
  const sessionId = " s\ud800 ", project = "p";
  const data = { turn_id: "t", prompt: "first" };
  const hash = safeSessionId(sessionId);
  const eventId = codexEvent(project, hash, "prompt_submit", data)!.eventId;
  const body = { project, sessionId, data, eventId, hookType: "prompt_submit", cwd: "/p",
    timestamp: new Date().toISOString(), legacySessionJson: JSON.stringify(hash) };
  expect((await post(body)).status_code).toBe(422);
  expect(await kv.listKeys(KV.observations(hash))).toEqual([]);
});

it.each(["slot", "session"])("checks a padded legacy prompt's original %s deletion before storing", async kind => {
  const { kv, replay, key, sessionId, observationId, payload } = oldPaddedTurn();
  if (kind === "slot") await kv.set(captureEventScope(key), key, { state: "deleted", observationId });
  else await kv.set(KV.captureSessionForgotten, sessionId, { sessionId, forgottenAtMs: Date.parse(payload.timestamp) });
  expect(await replay()).toMatchObject({ status_code: 422, body: { retryable: false } });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
});

it("respects a padded legacy prompt held in the original inbox and then stored without a receipt", async () => {
  const { kv, replay, eventId, key, project, sessionId, observationId, payload, codexTurn } = oldPaddedTurn();
  await kv.set(KV.captureCodexInbox, key, { key, project, sessionId, observationId, eventId,
    payload: { ...payload, codexTurn }, status: "retrying", acceptedAt: payload.timestamp, codexTurn: true });
  expect(await replay()).toMatchObject({ status_code: 503, body: { retryable: true } });
  await kv.delete(KV.captureCodexInbox, key);
  await kv.set(KV.observations(sessionId), observationId, { id: observationId, captureKey: key, sessionId,
    codexTurn, source: { userPrompt: payload.data.prompt } });
  expect(await replay()).toMatchObject({ status_code: 200, body: { status: "duplicate", observationId } });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
});

it.each(["p", " p "])("holds each padded legacy prompt on a disabled worker (project=%j)", async project => {
  const dir = mkdtempSync(join(tmpdir(), "disabled-legacy-"));
  try {
    const { kv, post, controller } = setup(dir);
    vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "false");
    for (const prompt of ["first", "second"]) {
      const data = { turn_id: "t", prompt };
      const eventId = codexEvent(project, "s", "prompt_submit", data)!.legacyEventId!;
      const body = { project, sessionId: "s", cwd: "/p", hookType: "prompt_submit",
        timestamp: new Date().toISOString(), data };
      expect(await post({ ...body, eventId })).toMatchObject({
        status_code: 503, body: { code: "prompt_identity", retryable: true },
      });
      expect(appendSpool(url, eventId, body, "offline", { dir }).spooled).toBe(true);
    }
    expect((await controller.drainLocalSpool())[0]).toMatchObject({ delivered: 0, remaining: 2 });
    expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
    vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "true");
    expect((await controller.drainLocalSpool())[0]).toMatchObject({ delivered: 2, remaining: 0 });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not admit a padded legacy prompt if Forget wins after the lookup", async () => {
  const { replay, kv, sdk, sessionId } = oldPaddedTurn();
  const read = kv.get;
  let raced = false;
  kv.get = async (scope, key) => {
    if (!raced && scope === KV.sessions && key === "s") {
      raced = true;
      await sdk.trigger("mem::forget", { sessionId });
    }
    return read(scope, key);
  };
  const result = await replay();
  expect(raced).toBe(true);
  expect(result).toMatchObject({ status_code: 422 });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
});

it("cancels a padded legacy prompt when its original session is forgotten during a retry", async () => {
  const { replay, kv, sdk, sessionId } = oldPaddedTurn();
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn(observe).mockResolvedValueOnce({ code: "session_capacity" }));
  expect(await replay()).toMatchObject({ body: { state: "retrying" } });
  await sdk.trigger("mem::forget", { sessionId });
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  await sdk.trigger("mem::capture-retry", { all: true });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
});

it.each(["forget", "retry"])("does not block a valid canonical prompt after a padded session deletion (%s)", async action => {
  const { replay, kv, sdk, sessionId, payload, post } = oldPaddedTurn();
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn(observe).mockResolvedValueOnce({ code: "session_capacity" }));
  expect(await replay()).toMatchObject({ body: { state: "retrying" } });
  if (action === "forget") await sdk.trigger("mem::forget", { sessionId });
  else {
    await kv.set(KV.captureSessionForgotten, sessionId, { sessionId, forgottenAtMs: Date.now() });
    await sdk.trigger("mem::capture-retry", { all: true });
  }
  expect(await replay()).toMatchObject({ status_code: 422 });
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  const eventId = codexEvent("p", "s", payload.hookType, payload.data)!.eventId;
  const key = captureKey("p", "s", eventId);
  expect(await kv.get(captureEventScope(key), key)).toBeNull();
  const current = { ...payload, eventId, sessionId: "s", project: "p" };
  expect(await post(current)).toMatchObject({ status_code: 201 });
  expect(await post(current)).toMatchObject({ status_code: 200, body: { status: "duplicate" } });
  expect(await kv.listKeys(KV.observations("s"))).toEqual(["obs_turn_" + key.slice(4)]);
});

it("does not acknowledge a valid canonical prompt against a cancellable padded copy", async () => {
  const { replay, kv, sdk, sessionId, payload, post } = oldPaddedTurn();
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn(observe).mockResolvedValueOnce({ code: "session_capacity" }));
  expect(await replay()).toMatchObject({ body: { state: "retrying" } });
  const eventId = codexEvent("p", "s", payload.hookType, payload.data)!.eventId;
  const current = { ...payload, eventId, sessionId: "s", project: "p" };
  expect(await post(current)).toMatchObject({ status_code: 503, body: { retryable: true } });
  // Crash after publishing the original session's fence but before cancelling its inbox record.
  await kv.set(KV.captureSessionForgotten, sessionId, { sessionId, forgottenAtMs: Date.now() });
  expect(await post(current)).toMatchObject({ status_code: 201 });
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
});

it.each(["ahead", "missing"])("blocks only the cancelled padded prompt (client clock %s)", async clock => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { kv, sdk, sessionId, payload, post, eventId } = oldPaddedTurn();
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn(observe).mockResolvedValueOnce({ code: "session_capacity" }));
  const body = { ...payload, eventId, ...(clock === "ahead" ? { spooledAt: new Date(Date.now() + 60_000).toISOString() } : {}) };
  expect(await post(body)).toMatchObject({ body: { state: "retrying" } });
  vi.setSystemTime(Date.now() + 1000);
  await sdk.trigger("mem::forget", { sessionId });
  vi.setSystemTime(Date.now() + 1000);
  expect(await post(body)).toMatchObject(clock === "ahead" ? { status_code: 422 } :
    { status_code: 200, body: { status: "duplicate", deleted: true } });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
  expect(await post({ ...body, data: { ...body.data, prompt: "new sibling" } })).toMatchObject({ status_code: 201 });
  const current = codexEvent("p", "s", payload.hookType, payload.data)!.eventId;
  expect(await post({ ...payload, project: "p", sessionId: "s", eventId: current })).toMatchObject({ status_code: 201 });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
  // A later independent canonical write must not erase the original cancellation.
  expect(parseSentMark((await post(body)).body)).toBeNull();
});

it("does not prune a dead record retried while checking deleted legacy slots", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { kv, sdk, controller, replay } = oldPaddedTurn();
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn(observe).mockResolvedValueOnce({ error: "failed" })
    .mockResolvedValueOnce({ code: "session_capacity" }));
  await replay();
  const key = (await kv.listKeys(KV.captureRecoveryInbox)).find(k => k.startsWith("cap_"))!;
  expect(await sdk.trigger("mem::capture-list", { status: "dead" })).toMatchObject({
    total: 1, items: [{ key, status: "dead" }],
  });
  vi.setSystemTime(Date.now() + 10 * 24 * 3600_000);
  const list = kv.list;
  let raced = false;
  kv.list = async <T>(scope: string) => {
    if (!raced && scope === KV.captureEvents("00")) {
      raced = true;
      await sdk.trigger("mem::capture-retry", { key });
    }
    return list<T>(scope);
  };
  await controller.prune();
  expect(raced).toBe(true);
  expect(await sdk.trigger("mem::capture-list", { status: "retrying" })).toMatchObject({
    total: 1, items: [{ key, status: "retrying", capacityBlocked: true }],
  });
  await sdk.trigger("mem::capture-retry", { key });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
});

it("retains a deleted legacy slot created during a prune under shard pressure", async () => {
  vi.stubEnv("AGENTMEMORY_CAPTURE_EVENTS_MAX", "256");
  vi.useFakeTimers({ toFake: ["Date"] });
  const { kv, sdk, controller, post } = setup();
  const sessionId = "s", project = "p", hookType = "prompt_submit";
  const data = { turn_id: "t", prompt: "after the scan" };
  const { eventId, legacyEventId } = codexEvent(project, sessionId, hookType, data)!;
  const prior = captureKey(project, sessionId, legacyEventId!);
  const shard = captureEventScope(prior);
  const list = kv.list;
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn(observe).mockResolvedValueOnce({ code: "session_capacity" }));
  let raced = false;
  kv.list = async <T>(scope: string) => {
    if (!raced && scope === shard) {
      raced = true;
      const timestamp = new Date().toISOString();
      await post({ project, sessionId, hookType, eventId, data, cwd: "/p", timestamp });
      await kv.set(shard, prior, { key: prior, sessionId, project, state: "deleted", deletedAt: timestamp,
        observationId: "obs_turn_" + prior.slice(4), completedAt: timestamp });
      const next = prior.slice(0, -1) + (prior.endsWith("0") ? "1" : "0");
      vi.setSystemTime(Date.now() + 1000);
      await kv.set(shard, next, { key: next, sessionId, project, completedAt: new Date().toISOString() });
    }
    return list<T>(scope);
  };
  await controller.prune();
  expect(raced).toBe(true);
  expect(await kv.listKeys(KV.captureCodexInbox)).toHaveLength(1);
  await sdk.trigger("mem::capture-retry", { all: true });
  expect(await kv.listKeys(KV.observations(sessionId))).toEqual([]);
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  await controller.prune();
  expect(await kv.get(shard, prior)).toBeNull();
});

it.each(["retry", "prune", "arrival"])("retires a deleted legacy slot in a full session before it can resume (%s)", async action => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { kv, sdk, controller, post } = setup();
  const sessionId = "s", project = "p", hookType = "prompt_submit";
  const data = { turn_id: "t", prompt: "queued follow-up" };
  const { eventId, legacyEventId } = codexEvent(project, sessionId, hookType, data)!;
  const prior = captureKey(project, sessionId, legacyEventId!);
  const mark = async () => {
    const now = new Date().toISOString();
    await kv.set(captureEventScope(prior), prior, { key: prior, sessionId, project, state: "deleted",
      observationId: "obs_turn_" + prior.slice(4), completedAt: now, deletedAt: now });
  };
  const list = kv.list;
  kv.list = async <T>(scope: string) => scope === KV.observations(sessionId) ? Array<T>(5000) : list<T>(scope);
  if (action === "arrival") {
    const observe = sdk.fns.get("mem::observe")!;
    sdk.fns.set("mem::observe", async request => { await mark(); return observe(request); });
  }
  const result = await post({ project, sessionId, hookType, eventId, data, cwd: "/p", timestamp: new Date().toISOString() });
  if (action !== "arrival") {
    expect(result).toMatchObject({ body: { state: "retrying" } });
    await mark();
    if (action === "prune") {
      vi.setSystemTime(Date.now() + 10 * 24 * 3600_000);
      await controller.prune();
    }
    await sdk.trigger("mem::capture-retry", { all: true });
  }
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  kv.list = list;
  vi.setSystemTime(Date.now() + 10 * 24 * 3600_000);
  await controller.prune();
  await sdk.trigger("mem::capture-retry", { all: true });
  expect(await kv.listKeys(KV.observations(sessionId))).toEqual([]);
});

it("keeps the old deletion cutoff while a padded legacy prompt is queued past spool expiry", async () => {
  const { replay, kv, sdk, controller, sessionId } = oldPaddedTurn();
  vi.useFakeTimers({ toFake: ["Date"] });
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn(observe).mockResolvedValueOnce({ code: "session_capacity" }));
  expect(await replay()).toMatchObject({ body: { state: "retrying" } });
  // Simulate an interruption between the fence write and inbox cancellation.
  await kv.set(KV.captureSessionForgotten, sessionId, { sessionId, forgottenAtMs: Date.now() });
  vi.setSystemTime(Date.now() + 10 * 24 * 3600_000);
  await controller.prune();
  await sdk.trigger("mem::capture-retry", { all: true });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
});

it.each(["resume", "forgotten", "replaced", "interrupted", "canonical"])(
  "guards both sessions across a daemon rollback (%s)", async path => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { kv, sdk, replay, sessionId, payload, post } = oldPaddedTurn();
    const observe = sdk.fns.get("mem::observe")!;
    sdk.fns.set("mem::observe", vi.fn(observe).mockResolvedValueOnce({ code: "session_capacity" }));
    expect(await replay()).toMatchObject({ body: { state: "retrying" } });
    const key = captureKey("p", "s", codexEvent("p", "s", payload.hookType, payload.data)!.eventId);
    // Older workers skip recovery rows, even for an explicit retry. They
    // retain a session's deletion fence only while an inbox header names it.
    const scope = KV.captureRecoveryInbox;
    expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
    const records = await kv.list<InboxRecord>(scope);
    expect(records).toHaveLength(2);
    expect(records.every(row => row.recovery)).toBe(true);
    const pin = records.find(row => row.sessionId === sessionId)!;
    expect(pin).toBeDefined();
    expect(pin).not.toHaveProperty("payload");
    expect(await kv.get(scope, key)).toMatchObject({ sessionId: "s", recovery: true });
    expect(await sdk.trigger("mem::capture-list", {})).toMatchObject({ total: 1, items: [{ key }] });
    expect(await sdk.trigger("mem::capture-retry", { key: pin.key })).toMatchObject({ matched: 0 });
    vi.setSystemTime(Date.now() + 1000);
    if (path === "forgotten") await kv.delete(scope, pin.key); // v1 forget, then its tombstone expires
    if (path === "replaced") await kv.set(scope, pin.key, { ...pin, nonce: "different admission" });
    if (path === "interrupted") {
      await kv.set(KV.captureSessionForgotten, sessionId, { sessionId, forgottenAtMs: Date.now() });
    }
    if (path === "canonical") await kv.delete(scope, key);
    vi.setSystemTime(Date.now() + 10 * 24 * 3600_000);
    const up = registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 0 });
    await up.prune();
    await up.sweep();
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(path === "resume" ? 1 : 0);
    expect(await kv.listKeys(scope)).toEqual([]);
    if (path === "forgotten" || path === "replaced") {
      expect(await replay()).toMatchObject({ status_code: 422 });
      const current = codexEvent("p", "s", payload.hookType, payload.data)!.eventId;
      expect(await post({ ...payload, sessionId: "s", project: "p", eventId: current })).toMatchObject({ status_code: 201 });
    }
  },
);

it("reserves inbox bytes for an unrelated session when a padded prompt must wait on rollback", async () => {
  vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES", "8192");
  const { post, payload, kv, sdk } = oldPaddedTurn();
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn().mockResolvedValue({ code: "session_capacity" }));
  const queue = (sessionId: string) => {
    const data = { turn_id: "old", prompt: "legacy " + "x".repeat(1700) };
    const eventId = codexEvent(payload.project, sessionId, payload.hookType, data)!.legacyEventId!;
    return post({ ...payload, data, sessionId, eventId, spooledAt: payload.timestamp });
  };
  expect(await queue(" first ")).toMatchObject({ status_code: 202 });
  const held = await queue(" second ");
  expect(held).toMatchObject({ status_code: 503, body: { code: "handoff_capacity", retryable: true } });
  expect(sendOutcome(held.status_code, held.body)).toBe("retry-record");
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toHaveLength(2); // No pin left for the refused prompt.
  sdk.fns.set("mem::observe", observe);
  const other = { ...payload, project: "p", sessionId: "other", data: { turn_id: "new", prompt: "y".repeat(3400) } };
  expect(await post(other)).toMatchObject({ status_code: 201 });
});

it("charges both handoff rows and leaves a file header and one frame available on rollback", async () => {
  vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES", String(STATE_SCOPE_SAVE_LIMIT_BYTES));
  const { kv, replay } = oldPaddedTurn();
  // Simulate an orphan pin after a crash, with the remaining byte budget
  // just large enough for the two new headers but not the next ordinary one.
  const pin = "origin:" + captureKey("elsewhere", "other", "old");
  const remaining = SAFE_PAYLOAD_BYTES + 3 * 4096 + 2048;
  await kv.set(KV.captureRecoveryInbox, pin, { payloadBytes: STATE_SCOPE_SAVE_LIMIT_BYTES / 2 - remaining });
  expect(await replay()).toMatchObject({ status_code: 503, body: { code: "handoff_capacity" } });
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([pin]);
  await kv.delete(KV.captureRecoveryInbox, pin);
  expect(await replay()).toMatchObject({ status_code: 201 });
});

it("reuses only its own interrupted pin before the next prune at the exact handoff limit", async () => {
  const probe = oldPaddedTurn();
  probe.sdk.fns.set("mem::observe", vi.fn().mockResolvedValue({ code: "session_capacity" }));
  await probe.replay();
  const scope = KV.captureRecoveryInbox;
  const rows = await probe.kv.list<InboxRecord>(scope);
  expect(rows).toHaveLength(2);
  const bytes = rows.reduce((total, row) => total + row.payloadBytes!, 0);
  vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES", String(2 * bytes));
  const { kv, replay } = oldPaddedTurn();
  const write = kv.set;
  kv.set = async (target, key, value) => {
    if (target === scope && key.startsWith("cap_")) throw new Error("payload write interrupted");
    return write(target, key, value);
  };
  await expect(replay()).rejects.toThrow("payload write interrupted");
  kv.set = write;
  expect(await kv.listKeys(scope)).toHaveLength(1);
  expect(await replay()).toMatchObject({ status_code: 201 });
  expect(await kv.listKeys(scope)).toEqual([]);
});

it.each(["admission", "status"])("accounts for restored pins after a cached empty inbox (%s)", async path => {
  vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES", "4096");
  const { kv, replay, post, controller, payload } = oldPaddedTurn();
  Object.assign(kv, { captureInboxRevision: 0 });
  // A rejected submission establishes an empty inventory without writing.
  const large = { ...payload, project: "p", sessionId: "other", data: { turn_id: "new", prompt: "x".repeat(5200) } };
  expect(await post(large)).toMatchObject({ status_code: 503 });
  const pin = "origin:" + captureKey("other", "pending", "other");
  await kv.set(KV.captureRecoveryInbox, pin, { payloadBytes: 1990 });
  if (path === "status") {
    await controller.status();
    expect(await post({ ...large, data: { turn_id: "new", prompt: "x".repeat(2400) } })).toMatchObject({ status_code: 503 });
  } else {
    expect(await replay()).toMatchObject({ status_code: 503, body: { code: "handoff_capacity" } });
  }
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([pin]);
});

it("drains past a padded prompt that cannot use the rollback reserve even in an empty inbox", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capture-reserve-"));
  try {
    vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", dir);
    vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX_BYTES", "4096");
    const { controller, payload, eventId, kv, post } = oldPaddedTurn();
    Object.assign(kv, { captureInboxRevision: 0 });
    const data = { ...payload.data, prompt: "x".repeat(2300) };
    const large = { ...payload, eventId, data };
    expect(await post(large)).toMatchObject({ status_code: 503, body: { code: "handoff_capacity" } });
    const next = { ...payload, project: "p", sessionId: "new", data };
    const nextId = codexEvent("p", "new", next.hookType, data)!.eventId;
    expect(appendSpool(url, eventId, large, "offline", { dir }).spooled).toBe(true);
    expect(appendSpool(url, nextId, { ...next, eventId: nextId }, "offline", { dir }).spooled).toBe(true);
    expect((await controller.drainLocalSpool())[0]).toMatchObject({ delivered: 1, remaining: 1, rejected: 0 });
    expect(await kv.listKeys(KV.observations("new"))).toHaveLength(1);
    expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps rollback reservations off the v1 active queue without losing the current retry state", async () => {
  vi.stubEnv("AGENTMEMORY_CAPTURE_INBOX_MAX", "1");
  const { kv, sdk, replay, post, payload } = oldPaddedTurn();
  const scope = KV.captureRecoveryInbox;
  const other = () => post({ ...payload, sessionId: "other", project: "p" });
  const write = kv.set;
  kv.set = async (target, key, value) => {
    const result = await write(target, key, value);
    if (target === scope && key.startsWith("cap_")) throw new Error("interrupted after admission");
    return result;
  };
  await expect(replay()).rejects.toThrow("interrupted after admission");
  kv.set = write;

  async function check(status: InboxRecord["status"], blocked = false) {
    // V1 counts every header except capacity-blocked retries as active,
    // even when it cannot drain the recovery queue.
    const rows = await kv.list<InboxRecord>(scope);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).toMatchObject({ recovery: true, status: "retrying", capacityBlocked: true });
    const list = await sdk.trigger("mem::capture-list", { status }) as { items: Pick<InboxRecord, "capacityBlocked">[] };
    expect(list).toMatchObject({ total: 1, items: [{ status, sessionId: "s" }] });
    expect(list.items[0]).not.toHaveProperty("handoffState");
    expect(Boolean(list.items[0]?.capacityBlocked)).toBe(blocked);
    expect(await other()).toMatchObject({ status_code: blocked ? 201 : 503 });
  }
  await check("pending");
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", vi.fn(observe).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ error: "rejected" }).mockResolvedValueOnce({ code: "session_capacity" }));
  const retry = () => sdk.trigger("mem::capture-retry", { all: true });
  await retry();
  await check("retrying");
  await retry();
  await check("dead");
  await retry();
  await check("retrying", true);
  expect(await retry()).toMatchObject({ recovered: 1 });
  expect(await kv.listKeys(scope)).toEqual([]);
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
});

it("cleans an interrupted origin reservation without delivering a phantom prompt", async () => {
  const { kv, controller, replay } = oldPaddedTurn();
  const set = kv.set;
  kv.set = async (scope, key, row) => {
    if (scope === KV.captureRecoveryInbox && key.startsWith("cap_")) throw new Error("no space");
    return set(scope, key, row);
  };
  await replay().catch(() => {});
  kv.set = set;
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
  await controller.prune();
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  expect(await replay()).toMatchObject({ status_code: 201 });
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
});

it("rechecks a padded legacy prompt's source after admission and before committing", async () => {
  const { replay, kv, sdk, sessionId } = oldPaddedTurn();
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", async request => {
    await kv.set(KV.captureSessionForgotten, sessionId, { sessionId, forgottenAtMs: Date.now() });
    return observe(request);
  });
  expect(await replay()).toMatchObject({ status_code: 422 });
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
});

it("acknowledges a padded legacy prompt already committed before its original session was forgotten", async () => {
  const { replay, kv, sdk, sessionId } = oldPaddedTurn();
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", async request => {
    const result = await observe(request);
    await kv.set(KV.captureSessionForgotten, sessionId, { sessionId, forgottenAtMs: Date.now() });
    return result;
  });
  expect(await replay()).toMatchObject({ status_code: 201 });
  expect(await kv.listKeys(KV.observations("s"))).toHaveLength(1);
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
});

it("locks both sessions until a padded legacy prompt has been stored", async () => {
  const { replay, kv, sessionId } = oldPaddedTurn();
  const write = kv.set;
  let protectedWrite = false;
  kv.set = async (scope, key, row) => {
    if (scope === KV.observations("s")) {
      protectedWrite = isKeyedLockHeld(`obs:${sessionId}`) && isKeyedLockHeld("obs:s");
    }
    return write(scope, key, row);
  };
  expect(await replay()).toMatchObject({ status_code: 201 });
  expect(protectedWrite).toBe(true);
});

it.each(["forget", "retry"])("keeps the committed padded legacy prompt receipt when inbox cleanup fails (%s)", async action => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { replay, post, kv, sdk, sessionId, payload, eventId } = oldPaddedTurn();
  const remove = kv.delete;
  kv.delete = async (scope, id) => {
    if (scope === KV.captureRecoveryInbox) throw new Error("cleanup interrupted");
    return remove(scope, id);
  };
  await replay().catch(() => {});
  kv.delete = remove;
  const key = captureKey("p", "s", codexEvent("p", "s", payload.hookType, payload.data)!.eventId);
  expect((await kv.listKeys(KV.captureRecoveryInbox)).sort()).toEqual([key, "origin:" + key]);
  const receipt = await kv.get(captureEventScope(key), key);
  expect(receipt).toMatchObject({ key, sessionId: "s", observationId: "obs_turn_" + key.slice(4) });
  vi.setSystemTime(Date.now() + 1000);
  if (action === "forget") await sdk.trigger("mem::forget", { sessionId });
  else {
    await kv.set(KV.captureSessionForgotten, sessionId, { sessionId, forgottenAtMs: Date.now() });
    await sdk.trigger("mem::capture-retry", { all: true });
  }
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  expect(await kv.get(captureEventScope(key), key)).toEqual(receipt);
  vi.setSystemTime(Date.now() + 1000);
  expect(await replay()).toMatchObject({ status_code: 422 });
  for (const clock of [{}, { spooledAt: new Date().toISOString() }]) {
    const result = await post({ ...payload, eventId, ...clock });
    expect(result).toMatchObject({ status_code: 200, body: { status: "duplicate", observationId: "obs_turn_" + key.slice(4) } });
    expect(parseSentMark(result.body)).not.toBeNull();
  }
  expect(await kv.listKeys(KV.observations("s"))).toEqual(["obs_turn_" + key.slice(4)]);
});

it.each(["missing", "later"])("uses the padded replay's own clock after a committed handoff (%s)", async clock => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { replay, post, kv, sdk, sessionId, payload, eventId } = oldPaddedTurn();
  expect(await replay()).toMatchObject({ status_code: 201 });
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  vi.setSystemTime(Date.now() + 1000);
  await sdk.trigger("mem::forget", { sessionId });
  vi.setSystemTime(Date.now() + 1000);
  const body = { ...payload, eventId, ...(clock === "later" ? { spooledAt: new Date().toISOString() } : {}) };
  const result = await post(body);
  expect(result).toMatchObject({ status_code: 200, body: { status: "duplicate" } });
  expect(parseSentMark(result.body)).not.toBeNull();
  await sdk.trigger("mem::forget", { sessionId: "s" });
  expect(parseSentMark((await post(body)).body)).toBeNull();
  expect(await kv.listKeys(KV.observations("s"))).toEqual([]);
});

async function interruptCompletionReceipt() {
  vi.useFakeTimers({ toFake: ["Date"] });
  const turn = oldPaddedTurn();
  const { replay, kv, payload } = turn;
  const key = captureKey("p", "s", codexEvent("p", "s", payload.hookType, payload.data)!.eventId);
  const id = "obs_turn_" + key.slice(4);
  const write = kv.set;
  kv.set = async (scope, k, value) => {
    if (scope === captureEventScope(key) && k === key) throw new Error("receipt interrupted");
    return write(scope, k, value);
  };
  await replay().catch(() => {});
  kv.set = write;
  expect(await kv.get(captureEventScope(key), key)).toBeNull();
  expect((await kv.listKeys(KV.captureRecoveryInbox)).sort()).toEqual([key, "origin:" + key]);
  expect(await kv.get(KV.observations("s"), id)).toMatchObject({ id, captureKey: key, sessionId: "s" });
  vi.setSystemTime(Date.now() + 1000);
  return { ...turn, id };
}

it.each(["retry", "sweep", "forget", "canonical"])(
  "does not renew an unverified committed handoff after losing the origin pin (%s)", async path => {
    const { kv, sdk, controller, sessionId, post, payload, eventId, id } = await interruptCompletionReceipt();
    const key = captureKey("p", "s", codexEvent("p", "s", payload.hookType, payload.data)!.eventId);
    const pages = KV.turnText("s", id);
    const [page] = await kv.listKeys(pages);
    const saved = await kv.get(pages, page);
    expect(saved).toBeTruthy();
    await kv.delete(pages, page);
    if (path === "forget") await sdk.trigger("mem::forget", { sessionId });
    else await kv.delete(KV.captureRecoveryInbox, "origin:" + key);
    if (path === "sweep") await controller.sweep();
    vi.setSystemTime(Date.now() + 1000);
    const target = path === "canonical" ? { ...payload, sessionId: "s", project: "p",
      eventId: codexEvent("p", "s", payload.hookType, payload.data)!.eventId } : { ...payload, eventId };
    const replay = () => post({ ...target, spooledAt: new Date().toISOString() });
    const result = await replay();
    expect(result).toMatchObject({ status_code: 503, body: { retryable: true, code: "prompt_identity" } });
    expect(parseSentMark(result.body)).toBeNull();
    expect(await kv.get(captureEventScope(key), key)).toMatchObject({ key, sessionId: "s", observationId: id });
    expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
    await kv.set(pages, page, saved);
    const repaired = await replay();
    expect(repaired).toMatchObject({ status_code: 200, body: { status: "duplicate", observationId: id } });
    expect(parseSentMark(repaired.body)).not.toBeNull();
    expect(await kv.listKeys(KV.observations("s"))).toEqual([id]);
  },
);

it.each(["matching", "unrelated"])("checks the committed handoff before a completion receipt exists (%s row)", async identity => {
  const { post, kv, sdk, sessionId, payload, eventId, id } = await interruptCompletionReceipt();
  if (identity === "unrelated") await kv.set(KV.observations("s"), id, { id, sessionId: "s", captureKey: "elsewhere" });
  await sdk.trigger("mem::forget", { sessionId });
  vi.setSystemTime(Date.now() + 1000);
  const result = await post({ ...payload, eventId, spooledAt: new Date().toISOString() });
  if (identity === "matching") expect(parseSentMark(result.body)).not.toBeNull();
  else expect(result).toMatchObject({ status_code: 422 });
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  expect(await kv.listKeys(KV.observations("s"))).toEqual([id]);
});

it.each(["missing", "later", "damaged"])("verifies a committed handoff between the deletion fence and inbox cleanup (%s)", async mode => {
  const { post, kv, sessionId, payload, eventId, id, replay } = await interruptCompletionReceipt();
  await kv.set(KV.captureSessionForgotten, sessionId, { sessionId, forgottenAtMs: Date.now() });
  vi.setSystemTime(Date.now() + 1000);
  expect(await replay()).toMatchObject({ status_code: 422 });
  if (mode === "damaged") {
    const pages = KV.turnText("s", id);
    const [page] = await kv.listKeys(pages);
    expect(page).toBeDefined();
    await kv.delete(pages, page);
  }
  const result = await post({ ...payload, eventId, ...(mode === "missing" ? {} : { spooledAt: new Date().toISOString() }) });
  if (mode === "damaged") {
    expect(result).toMatchObject({ status_code: 503, body: { retryable: true } });
    expect(parseSentMark(result.body)).toBeNull();
  } else {
    expect(result).toMatchObject({ status_code: 200, body: { status: "duplicate", observationId: id } });
    expect(parseSentMark(result.body)).not.toBeNull();
  }
  expect(await kv.listKeys(KV.observations("s"))).toEqual([id]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toHaveLength(2);
});

it.each(["missing", "later", "damaged", "different"])("verifies a committed handoff in a queued turn-wide slot (%s)", async mode => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { writeTurnText } = await import("../src/functions/observation-source.js");
  const { post, kv, sdk, sessionId, payload, eventId, codexTurn, replay } = oldPaddedTurn();
  // The old HTTP receiver normalized both names before persisting a turn-wide key.
  const normalized = { ...payload, project: "p", sessionId: "s", codexTurn };
  const prior = codexEvent("p", "s", payload.hookType, payload.data)!.legacyEventId!;
  const key = captureKey("p", "s", prior);
  const id = "obs_turn_" + key.slice(4);
  await kv.set(KV.captureCodexInbox, key, {
    key, sessionId: "s", project: "p", observationId: id, eventId: prior, payload: normalized,
    status: "pending", acceptedAt: payload.timestamp, codexTurn: true,
  });
  const prompt = mode === "different" ? "first in turn" : payload.data.prompt;
  const row = { id, sessionId: "s", captureKey: key, codexTurn, source: { userPrompt: prompt } };
  await writeTurnText(kv as never, row, prompt);
  await kv.set(KV.observations("s"), id, row);
  if (mode === "damaged") {
    const pages = KV.turnText("s", id);
    await kv.delete(pages, (await kv.listKeys(pages))[0]!);
  }

  vi.setSystemTime(Date.now() + 1000);
  await sdk.trigger("mem::forget", { sessionId });
  vi.setSystemTime(Date.now() + 1000);
  expect(await replay()).toMatchObject({ status_code: 422 });
  const result = await post({ ...payload, eventId, ...(mode === "missing" ? {} : { spooledAt: new Date().toISOString() }) });
  if (mode === "damaged" || mode === "different") {
    const current = codexEvent("p", "s", payload.hookType, payload.data)!.eventId;
    for (const reply of [result, await post({ ...normalized, eventId: current })]) {
      expect(reply).toMatchObject({ status_code: 503, body: { retryable: true } });
      expect(parseSentMark(reply.body)).toBeNull();
    }
  } else {
    expect(result).toMatchObject({ status_code: 200, body: { status: "duplicate", observationId: id } });
    expect(parseSentMark(result.body)).not.toBeNull();
  }
  expect(await kv.listKeys(KV.observations("s"))).toEqual([id]);
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([key]);
});

it.each(["same", "other"])("rechecks a padded legacy prompt's isolated owner after admission (%s)", async agentId => {
  const { post, kv, sdk } = setup();
  vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
  const project = " p ", sessionId = "s", hookType = "prompt_submit";
  const data = { turn_id: "t", prompt: "after admission" };
  const eventId = codexEvent(project, sessionId, hookType, data)!.legacyEventId!;
  const observe = sdk.fns.get("mem::observe")!;
  sdk.fns.set("mem::observe", async request => {
    await kv.set(KV.sessions, sessionId, { id: sessionId, project, agentId: "same" });
    return observe(request);
  });
  const result = await post({ eventId, project, sessionId, hookType, agentId, cwd: "/p", data, timestamp: new Date().toISOString() });
  expect(result).toMatchObject(agentId === "same" ? { status_code: 503, body: { retryable: true } } :
    { status_code: 422, body: { code: "session_conflict" } });
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  expect(await kv.listKeys(KV.captureRecoveryInbox)).toEqual([]);
  expect(await kv.listKeys(KV.observations(sessionId))).toEqual([]);
});

it("checks the canonical session owner before acknowledging a padded legacy prompt", async () => {
  const { kv, replay, key, sessionId, project, observationId, payload, codexTurn } = oldPaddedTurn();
  vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
  await kv.set(KV.sessions, sessionId, { id: sessionId, project });
  await kv.set(KV.sessions, "s", { id: "s", project: "elsewhere" });
  await kv.set(KV.observations(sessionId), observationId, { id: observationId, captureKey: key, sessionId,
    codexTurn, source: { userPrompt: payload.data.prompt } });
  expect(await replay()).toMatchObject({ status_code: 422, body: { code: "session_conflict" } });
});

it("only acknowledges a v2 replay at the exact isolated project and agent of a stored v1 prompt", async () => {
  const { kv, post } = setup();
  vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
  const project = " p", sessionId = "s", agentId = "same";
  await kv.set(KV.sessions, sessionId, { id: sessionId, project, agentId });
  const data = { turn_id: "t", prompt: "first" };
  const original = codexEvent(project, sessionId, "prompt_submit", data)!;
  const key = captureKey(project, sessionId, original.legacyEventId!);
  const id = "obs_turn_" + key.slice(4);
  const eventId = codexEvent("p", sessionId, "prompt_submit", data)!.eventId;
  const body = { project, sessionId, agentId, eventId, data, hookType: "prompt_submit", timestamp: new Date().toISOString(), cwd: "/p" };
  expect((await post(body)).status_code).toBe(503);
  await kv.set(KV.observations(sessionId), id, { id, sessionId, captureKey: key, codexTurn: original.turn,
    source: { userPrompt: data.prompt } });
  expect(await post({ ...body, agentId: "other" })).toMatchObject({ status_code: 422 });
  expect(await post({ ...body, project: "p " })).toMatchObject({ status_code: 422 });
  expect(await post(body)).toMatchObject({ status_code: 200, body: { status: "duplicate", observationId: id } });
  expect(await kv.listKeys(KV.observations(sessionId))).toEqual([id]);
});

it("holds a padded legacy prompt under its matching isolated owner without crossing projects", async () => {
  const { kv, post } = setup();
  vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "isolated");
  const project = " p ", sessionId = "s", agentId = "same";
  await kv.set(KV.sessions, sessionId, { id: sessionId, project, agentId });
  const data = { turn_id: "next", prompt: "later" };
  const eventId = codexEvent(project, sessionId, "prompt_submit", data)!.legacyEventId!;
  const body = { eventId, project, sessionId, hookType: "prompt_submit", cwd: "/p", data, timestamp: new Date().toISOString() };
  expect(await post({ ...body, agentId })).toMatchObject({ status_code: 503, body: { retryable: true } });
  expect(await post({ ...body, agentId: "different" })).toMatchObject({ status_code: 422, body: { code: "session_conflict" } });
  expect(await kv.listKeys(KV.observations(sessionId))).toEqual([]);
  expect(await kv.get(KV.sessions, sessionId)).toMatchObject({ project, agentId });
});

it("keeps a mismatched content address out of both the HTTP and local worker queues", async () => {
  const { kv, post, sdk } = setup();
  const data = { turn_id: "a", prompt: "original" };
  const eventId = codexEvent("p", "s", "prompt_submit", data)!.eventId;
  const payload = { project: "p", sessionId: "s", timestamp: new Date().toISOString(), cwd: "/p",
    hookType: "prompt_submit", data: { ...data, prompt: "other" } };
  const result = await post({ ...payload, eventId });
  expect(result).toMatchObject({ status_code: 503, body: { status: "rejected", code: "prompt_identity" } });
  expect(sendOutcome(result.status_code, result.body)).toBe("retry-record");
  expect(await sdk.trigger("mem::capture", { payload, eventId, spooledAt: payload.timestamp }))
    .toMatchObject({ status: "rejected", retryable: true, code: "prompt_identity" });
  for (const scope of [KV.captureInbox, KV.captureCodexInbox, KV.captureRecoveryInbox, KV.observations("s")]) expect(await kv.listKeys(scope)).toEqual([]);
});

for (const path of ["queued", "completed", "legacy", "offline", "legacy-offline"] as const) {
  it.each(["http", "daemon"])(`drains past only record-specific turn failures (${path}, %s)`, async route => {
    const dir = mkdtempSync(join(tmpdir(), "capture-damage-"));
    try {
      vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", dir);
      const turn = path === "queued" ? await interruptCompletionReceipt() : oldPaddedTurn();
      const { post, controller, kv, payload, codexTurn } = turn;
      const blocked = path.endsWith("offline");
      const legacy = path.startsWith("legacy");
      const current = { ...payload, sessionId: "s", project: "p", data: { ...payload.data } };
      if (path === "legacy-offline") current.data.prompt = "x".repeat(3000) + "\ny";
      const binding = codexEvent("p", "s", current.hookType, current.data)!;
      const eventId = legacy ? binding.legacyEventId! : binding.eventId;
      const key = captureKey("p", "s", eventId);
      const id = "obs_turn_" + key.slice(4);
      if (legacy) {
        const { writeTurnText } = await import("../src/functions/observation-source.js");
        // The old row can have different bytes but the same normalized identity.
        const text = current.data.prompt.replace("\n", "\r\n");
        const source = { userPrompt: text.slice(0, 2000), truncated: text.length > 2000 };
        const row = { id, sessionId: "s", captureKey: key, codexTurn, source };
        await writeTurnText(kv as never, row, text);
        await kv.set(KV.observations("s"), id, row);
      } else if (path !== "queued") {
        expect(await post({ ...current, eventId })).toMatchObject({ status_code: 201 });
      }
      const pages = KV.turnText("s", id);
      const page = (await kv.listKeys(pages))[0]!;
      const value = await kv.get(pages, page);
      expect(value).toBeTruthy();
      const read = kv.get;
      if (blocked) {
        kv.get = async (scope, k) => {
          if (scope === pages) throw new Error("Missing or invalid turn text page");
          return read(scope, k);
        };
      } else await kv.delete(pages, page);

      const first = path === "queued" ? { ...payload, eventId: turn.eventId } : { ...current, eventId: binding.eventId };
      const next = { ...current, data: { turn_id: "next", prompt: "healthy" } };
      const nextId = codexEvent("p", "s", next.hookType, next.data)!.eventId;
      expect(appendSpool(url, first.eventId, first, "offline", { dir }).spooled).toBe(true);
      expect(appendSpool(url, nextId, { ...next, eventId: nextId }, "offline", { dir }).spooled).toBe(true);
      const drain = async () => route === "daemon" ? (await controller.drainLocalSpool())[0] :
        drainSpool(url, async record => {
          const body = { ...record.body, eventId: record.eventId };
          const response = await post(body);
          return { outcome: sendOutcome(response.status_code, response.body, body), mark: parseSentMark(response.body) };
        }, { dir });
      expect(await drain()).toMatchObject({ delivered: blocked ? 0 : 1, remaining: blocked ? 2 : 1, rejected: 0 });
      expect(await kv.listKeys(KV.observations("s"))).toHaveLength(blocked ? 1 : 2);
      kv.get = read;
      await kv.set(pages, page, value);
      expect(await drain()).toMatchObject({ remaining: 0, duplicates: 1, delivered: blocked ? 1 : 0 });
      expect(await kv.listKeys(KV.observations("s"))).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

it("defers only the mismatched queued handoff without acknowledging it", async () => {
  const { post, kv, payload, eventId, id } = await interruptCompletionReceipt();
  await kv.set(KV.observations("s"), id, { id, sessionId: "s", captureKey: "somewhere-else" });
  const response = await post({ ...payload, eventId });
  expect(response.status_code).toBe(503);
  expect(sendOutcome(response.status_code, response.body)).toBe("retry-record");
  expect(parseSentMark(response.body)).toBeNull();
});

it("drains healthy work around a legacy refusal without handing a separate prompt to a downgraded daemon", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-prompts-"));
  const data = { turn_id: "a", prompt: "first" };
  const base = { project: "p", sessionId: "s", cwd: "/p", timestamp: new Date().toISOString(), hookType: "prompt_submit" };
  const original = codexEvent("p", "s", "prompt_submit", data)!.legacyEventId!;
  const next = { ...data, prompt: "another" };
  const followup = codexEvent("p", "s", "prompt_submit", next)!.eventId;
  const sent: string[] = [];
  let ready = false;
  vi.stubGlobal("fetch", async (target: string, req: RequestInit) => {
    if (req.method !== "POST") return Response.json({});
    const { eventId } = JSON.parse(String(req.body));
    sent.push(target.replace(url, "") + "/" + eventId);
    if (eventId === original && !ready) {
      return Response.json({ status: "rejected", retryable: true, code: "ambiguous_prompt" }, { status: 503 });
    }
    if (target.endsWith("/codex/observe") && !ready) return new Response(null, { status: 404 });
    return Response.json({ status: "accepted", eventId }, { status: 201 });
  });
  const drain = async () => {
    const output: string[] = [];
    expect(await runCaptureCommand({ base: url, args: ["--drain", "--json"], dirs: [dir], log: line => output.push(line) })).toBe(0);
    return JSON.parse(output.join(""));
  };
  try {
    for (const item of [{ ...base, eventId: original, data }, { ...base, eventId: followup, data: next },
      { ...base, eventId: "healthy-event", hookType: "post_tool_use", data: { tool_name: "Read" } }]) {
      expect(appendSpool(url, item.eventId, item, "offline", { dir }).spooled).toBe(true);
    }
    const result = await drain();
    expect(sent).toEqual(["/agentmemory/observe/" + original, "/agentmemory/observe/healthy-event", "/agentmemory/codex/observe/" + followup]);
    expect(result).toMatchObject({ drain: { delivered: 1, remaining: 2 }, spool: { records: 2, promptPath: expect.stringMatching(/\.prompts\.jsonl$/) } });
    ready = true;
    expect(await drain()).toMatchObject({ drain: { delivered: 2, remaining: 0 }, spool: { records: 0 } });
  } finally {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["same", "different"])("retries a blocked turn after project changes only for the same agent (%s agent)", async owner => {
  vi.stubEnv("AGENTMEMORY_AGENT_SCOPE", "shared");
  const { sdk, kv, post } = setup();
  sdk.registerFunction("mem::context", async () => ({ context: "" }));
  const sessionId = "shared-resume";
  const start = async (project: string, agentId = "one") => {
    const result = await sdk.trigger("api::session::start", {
      body: { sessionId, project, cwd: "/" + project, agentId }, headers: {},
    });
    expect(result).toMatchObject({ status_code: 200, body: { session: { project } } });
    expect(result).not.toHaveProperty("body.session.captureSessionFingerprint");
  };
  await start("alpha");
  const scope = KV.observations(sessionId);
  for (let i = 0; i < 5000; i++) await kv.set(scope, String(i), { id: String(i), sessionId });
  const body = {
    sessionId, project: "alpha", cwd: "/alpha", agentId: "one", hookType: "stop", timestamp: new Date().toISOString(),
    data: { turn_id: "blocked", last_assistant_message: "queued fixture" },
  };
  expect(await post(body)).toMatchObject({ status_code: 202 });
  const [queued] = await kv.list<InboxRecord>(KV.captureCodexInbox);
  expect(queued.capacityBlocked).toBe(true);
  expect(queued.sessionFingerprint).toBeTruthy();
  expect(await sdk.trigger("mem::capture-list", {})).not.toHaveProperty("items.0.sessionFingerprint");
  await start("beta");
  await start("beta");
  expect(await sdk.trigger("mem::capture-retry", { key: queued.key })).toMatchObject({ waiting: 1 });
  await start("gamma", owner === "same" ? "one" : "two");
  await kv.delete(scope, "0");
  const retry = await sdk.trigger("mem::capture-retry", { key: queued.key });
  expect(await kv.listKeys(KV.captureCodexInbox)).toEqual([]);
  if (owner === "different") {
    expect(retry).toMatchObject({ recovered: 0 });
    expect(await kv.listKeys(scope)).toHaveLength(4999);
    return;
  }
  expect(retry).toMatchObject({ recovered: 1 });
  expect(await post(body)).toMatchObject({ status_code: 200, body: { status: "duplicate" } });
  expect(await kv.get(KV.sessions, sessionId)).toMatchObject({ project: "gamma", cwd: "/gamma" });
  expect(await kv.get(scope, queued.observationId)).toMatchObject({ captureKey: queued.key });
  expect(await kv.listKeys(scope)).toHaveLength(5000);
});

it("rejects malformed spool times before dispatch even without a deletion fence", async () => {
  const { sdk, post, kv } = setup();
  const body = {
    hookType: "prompt_submit", sessionId: "s", project: "p", cwd: "/p",
    timestamp: new Date().toISOString(), data: { turn_id: "new", prompt: "fresh" },
  };
  const capture = vi.fn(sdk.fns.get("mem::capture")!);
  sdk.fns.set("mem::capture", capture);
  for (const spooledAt of [null, {}, [], 123, "invalid", "2026-02-30T12:00:00.000Z"]) {
    expect(await post({ ...body, spooledAt })).toMatchObject({ status_code: 422, body: { status: "rejected" } });
  }
  expect(capture).not.toHaveBeenCalled();
  expect(await sdk.trigger("mem::capture", { payload: body, spooledAt: {} })).toMatchObject({ status: "rejected" });
  expect(await kv.list(KV.sessions)).toHaveLength(0);
});

it("keeps the deletion cutoff inclusive when the hook clock trails the daemon", async () => {
  const { sdk, post, kv } = setup();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-01T12:00:00Z") });
  await sdk.trigger("mem::forget", { sessionId: "s" });
  vi.setSystemTime(Date.parse("2026-12-01T12:00:05Z"));
  const turn = {
    hookType: "prompt_submit", sessionId: "s", project: "p", cwd: "/p",
    timestamp: new Date().toISOString(), data: { turn_id: "queued", prompt: "queued" },
  };
  for (const spooledAt of ["2026-12-01T11:59:35Z", "2026-12-01T13:00:00+01:00"]) {
    expect(await post({ ...turn, spooledAt })).toMatchObject({
      status_code: 422, body: { retryable: false, error: expect.stringContaining("clock") },
    });
  }
  expect(await kv.list(KV.sessions)).toHaveLength(0);
  expect(await post({ ...turn, spooledAt: "2026-12-01T12:00:00.001Z" })).toMatchObject({ status_code: 201 });
});

it.each(["hook", "daemon"])("does not restore a forgotten turn on first delivery from the %s spool", async route => {
  const dir = mkdtempSync(join(tmpdir(), "capture-forget-"));
  try {
    const { sdk, kv, controller, post } = setup(dir);
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: now - 2 * 3600_000 });
    const body = {
      hookType: "prompt_submit", sessionId: "s", project: "p", cwd: "/p",
      timestamp: new Date().toISOString(), data: { turn_id: "t", prompt: "queued turn" },
    };
    const future = new Date(now + 3 * 3600_000).toISOString();
    const eventId = codexEvent("p", "s", "prompt_submit", body.data)!.eventId;
    expect(appendSpool(url, eventId, { ...body, spooledAt: future }, "large-turn", { dir }).spooled).toBe(true);
    await sdk.trigger("mem::forget", { sessionId: "s" });
    vi.useRealTimers();
    await controller.prune();

    const result = route === "hook"
      ? await drainSpool(url, async record => {
          const response = await post({ ...record.body, eventId: record.eventId });
          return sendOutcome(response.status_code, response.body);
        }, { dir })
      : (await controller.drainLocalSpool())[0];
    expect(result).toMatchObject({ rejected: 1, remaining: 0 });
    expect(spoolSummary(url, { dir })).toMatchObject({ records: 0, retained: 0 });
    expect(await post({ ...body, spooledAt: "invalid" })).toMatchObject({ status_code: 422 });
    expect(await kv.list(KV.captureCodexInbox)).toHaveLength(0);
    expect(await kv.list(KV.observations("s"))).toHaveLength(0);
    expect(await kv.list(KV.sessions)).toHaveLength(0);

    const fresh = { ...body, data: { turn_id: "new", prompt: "fresh turn" } };
    expect(await post({ ...fresh, spooledAt: new Date().toISOString() })).toMatchObject({ status_code: 201 });
    expect(await post({ ...body, data: { turn_id: "live", prompt: "live turn" } })).toMatchObject({ status_code: 201 });
    expect(await kv.list(KV.observations("s"))).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["retrying", "completed"])("withholds recovery marks during session cancellation for %s events", async state => {
  const { sdk, kv, post } = setup();
  if (state === "retrying") sdk.registerFunction("mem::observe", async () => { throw new Error("busy"); });
  const body = {
    eventId: "evc_legacy_ordinary", hookType: "prompt_submit", sessionId: "s", project: "p", cwd: "/p",
    timestamp: new Date().toISOString(), data: { prompt: "no turn identifier" },
  };
  const initial = await post(body);
  expect(initial.body).toMatchObject({ status: "accepted", state });
  expect(parseSentMark((await post(body)).body)).not.toBeNull();

  // Forget writes this fence before cancelling queued events under the capture lock.
  await kv.set(KV.captureSessionForgotten, "s", { sessionId: "s", forgottenAtMs: Date.now() });
  const old = await post(body);
  expect(old.status_code).toBe(200);
  expect(parseSentMark(old.body)).toBeNull();
  const future = new Date(Date.now() + 60_000).toISOString();
  expect(await post({ ...body, spooledAt: future })).toMatchObject({ status_code: 422 });
});

it.each(["hook", "daemon"])("never renews a deleted non-turn event from the %s spool", async route => {
  const dir = mkdtempSync(join(tmpdir(), "capture-replay-"));
  try {
    const { sdk, kv, controller, post } = setup(dir);
    const eventId = "evc_ordinary_prompt";
    const body = {
      hookType: "prompt_submit", sessionId: "s", project: "p", cwd: "/p",
      timestamp: new Date().toISOString(), data: { prompt: "ordinary prompt without a turn id" },
    };
    expect(appendSpool(url, eventId, body, "offline", { dir }).spooled).toBe(true);
    expect(await post({ ...body, eventId })).toMatchObject({ status_code: 201 });
    const ids = await kv.listKeys(KV.observations("s"));
    expect(ids).toHaveLength(1);
    await sdk.trigger("mem::forget", { sessionId: "s", observationIds: ids });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(0);

    // Older hooks send ordinary events without spooledAt and retain any
    // response carrying a durability mark, even on a duplicate.
    const legacy = await post({ ...body, eventId });
    expect(legacy).toMatchObject({ status_code: 200, body: { status: "duplicate" } });
    expect(parseSentMark(legacy.body)).toBeNull();
    const result = route === "hook"
      ? await drainSpool(url, async record => {
          const response = await post({ ...record.body, eventId: record.eventId });
          return { outcome: sendOutcome(response.status_code, response.body), mark: parseSentMark(response.body) };
        }, { dir })
      : (await controller.drainLocalSpool())[0];
    expect(result).toMatchObject({ rejected: 1, duplicates: 0, remaining: 0 });
    expect(spoolSummary(url, { dir })).toMatchObject({ records: 0, retained: 0 });
    expect(await kv.listKeys(KV.observations("s"))).toHaveLength(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
