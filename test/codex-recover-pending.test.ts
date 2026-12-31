import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureKey, codexEvent, legacyTurnPromptId } from "../src/capture/event-id.js";
import { captureEventScope } from "../src/capture/event-record.js";
import { appendSpool, drainSpool, reconcileSent, retainSentOutcome, spoolPaths, spoolPolicy, spoolSummary } from "../src/capture/spool.js";
import { runFileImport } from "../src/cli/import-files.js";
import { registerCaptureFunctions } from "../src/functions/capture.js";
import { registerObserveFunction } from "../src/functions/observe.js";
import { scrubHookPrompt, stripPrivateData } from "../src/functions/privacy.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { KV } from "../src/state/schema.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

const base = "http://127.0.0.1:4847";
// Model short writes, unreadable claims and a lock handoff during expiry.
const fault = vi.hoisted(() => ({ replaceLock: "", unreadable: "" }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: (...args: unknown[]) => {
      if (fault.unreadable && args[0] === fault.unreadable) {
        throw Object.assign(new Error("unreadable claim"), { code: "EACCES" });
      }
      return Reflect.apply(fs.readFileSync, fs, args);
    },
    utimesSync: (...args: Parameters<typeof fs.utimesSync>) => {
      fs.utimesSync(...args);
      if (fault.replaceLock && String(args[0]).endsWith(".tmp")) {
        fs.writeFileSync(fault.replaceLock, "next owner\n");
      }
    },
    writeSync: (...args: unknown[]) => {
      if (typeof args[1] === "string" && args[1].includes("short-write-fixture")) {
        args[1] = args[1].slice(0, 20);
      }
      return Reflect.apply(fs.writeSync, fs, args);
    },
  };
});
const timestamp = "2026-10-01T00:00:00.000Z";
const original = "inspect APP_TOKEN=" + "x".repeat(32) + " next";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "recover-held-"));
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_DIR", dir);
  vi.stubEnv("AGENTMEMORY_CODEX_TURNS", "true");
  vi.stubEnv("AGENT_ID", "");
});
afterEach(() => {
  fault.replaceLock = "";
  fault.unreadable = "";
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function fixture(message = original, project = "p", sessionId = "s", firstAt = timestamp, from = timestamp) {
  const kv = mockKV(), sdk = mockSdk({ looseTrigger: true });
  registerObserveFunction(sdk as never, kv as never, undefined, 5000);
  registerRememberFunction(sdk as never, kv as never);
  registerApiTriggers(sdk as never, kv as never);
  registerCaptureFunctions(sdk as never, kv as never, { durableAfterMs: 60_000 });
  const post = (body: unknown) => sdk.trigger("api::observe", { body, headers: {}, query_params: {} }) as
    Promise<{ status_code: number; body: Record<string, unknown> }>;
  const request = vi.fn<typeof fetch>(async (url, init) => {
    const result = await post(JSON.parse(String(init?.body)));
    return Response.json(result.body, { status: result.status_code });
  });
  const eventId = legacyTurnPromptId(project, sessionId, "t");
  const data = { turn_id: "t", prompt: stripPrivateData(message) };
  const body = { hookType: "prompt_submit", cwd: "/work", project, sessionId, timestamp, eventId, data };
  const target = codexEvent(project.trim(), sessionId.trim(), body.hookType, { turn_id: "t", prompt: message })!.eventId;
  const path = join(dir, "input.jsonl");
  const row = (text: string, at = timestamp) => JSON.stringify({
    type: "event_msg", timestamp: at, payload: { type: "user_message", turn_id: "t", message: text },
  }) + "\n";
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id: sessionId } }) + "\n" + row(message, firstAt));
  const args = [path, "--reconcile-turns", "--project", project, "--session", sessionId, "--from", from,
    "--to", "2026-10-02T00:00:00Z"];
  const output: string[] = [];
  const run = (extra: string[], url = base, secret = "local-token", shellEnv = process.env) => runFileImport({
    base: url, source: "codex", args: [...args, ...extra], secret, request, shellEnv,
    log: s => output.push(s), error: s => output.push(s),
  });
  async function preview() {
    expect(await run([])).toBe(0);
    const result = JSON.parse(output.at(-1)!);
    expect(result).toMatchObject({ dryRun: true, confirmed: 0 });
    return ["--recover-pending", "--expect-preview", result.fingerprint];
  }
  const enqueue = (overrides = {}) => expect(appendSpool(base, eventId, { ...body, ...overrides }, "offline").spooled).toBe(true);
  return { kv, sdk, post, request, eventId, data, body, target, path, row, run, output, preview, enqueue };
}

it.each([["p", "s"], [" p ", " s "]])("recovers a held masked turn through the exclusion owner at %j / %j", async (p, s) => {
  const f = fixture(original, p, s);
  expect(f.data.prompt).toBe("inspect APP_[REDACTED_SECRET] next");
  f.enqueue();
  const before = spoolSummary(base);
  await drainSpool(base, async record => {
    const response = await f.post(record.body);
    expect(response.body).toMatchObject({ code: "ambiguous_prompt", retryable: true });
    return "retry-record";
  });
  const flags = await f.preview();
  expect(f.request).not.toHaveBeenCalled();
  expect(await f.kv.listKeys(KV.observations("s"))).toHaveLength(0);
  f.enqueue({ data: { ...f.data, prompt: "another follow-up" } });
  expect(await f.run(flags), f.output.join("\n")).toBe(0);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ confirmed: 1, dryRun: false });
  expect(f.request).toHaveBeenCalledTimes(1);
  const [url, init] = f.request.mock.calls[0]!;
  expect(url).toBe(base + "/agentmemory/codex/observe");
  expect(init?.redirect).toBe("error");
  expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer local-token");
  const sent = JSON.parse(String(init?.body));
  expect(sent).toMatchObject({ eventId: f.target, sessionId: "s", project: p, data: { ...scrubHookPrompt(original), turn_id: "t" } });
  expect(Date.parse(sent.spooledAt)).toBeLessThanOrEqual(Date.parse(before.oldestAt!));
  if (s !== "s") expect(sent.legacySessionJson).toBe(JSON.stringify(s));
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 1 });
  expect(await f.kv.listKeys(KV.observations("s"))).toEqual(["obs_turn_" + captureKey("p", "s", f.target).slice(4)]);
  expect(await f.run(flags)).toBe(1);
  expect(f.request).toHaveBeenCalledTimes(1);
  reconcileSent(base, "anotherBoot");
  const ids: string[] = [];
  await drainSpool(base, async rec => {
    ids.push(rec.eventId);
    if (rec.eventId === f.target) expect((await f.post(rec.body)).body).toMatchObject({ status: "duplicate", eventId: f.target });
    return "retry-record";
  });
  expect(ids.sort()).toEqual([f.eventId, f.target].sort());
  expect(await f.kv.listKeys(KV.observations("s"))).toHaveLength(1);
});

it.each([
  [{}, undefined],
  [{ AGENT_ID: " shell " }, "shell"],
  [{ AGENT_ID: "shell", CLAUDE_PLUGIN_OPTION_AGENT_ID: " plugin " }, "plugin"],
] as const)("recovers the original hook agent with a separate daemon setting (%#)", async (shell, agentId) => {
  // The CLI has already hydrated process.env from the settings file.
  vi.stubEnv("AGENT_ID", "daemon");
  const f = fixture();
  f.enqueue({ agentId: "other" });
  f.enqueue(agentId ? { agentId } : {});
  expect(await f.run(await f.preview(), base, "local-token", shell)).toBe(0);
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(f.request.mock.calls[0]![1]?.body)).agentId).toBe(agentId);
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 1 });
});

it("requires a matching preview, a local target and the original queue entry before any send", async () => {
  const f = fixture();
  const flags = await f.preview();
  expect(await f.run(flags)).toBe(1);
  f.enqueue();
  expect(await f.run(flags, "https://example.com")).toBe(1);
  expect(await f.run(["--recover-pending"])).toBe(1);
  expect(await f.run([...flags, "--dry-run"])).toBe(1);
  appendFileSync(f.path, "\n");
  expect(await f.run(flags)).toBe(1);
  expect(f.output.at(-1)).toMatch(/preview/i);
  expect(f.request).not.toHaveBeenCalled();
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
});

it("does not send a prompt or claim a queue without a local credential", async () => {
  const f = fixture();
  f.enqueue();
  const path = spoolSummary(base).path;
  const bytes = readFileSync(path);
  expect(await f.run(await f.preview(), base, "")).toBe(1);
  expect(f.request).not.toHaveBeenCalled();
  expect(readFileSync(path)).toEqual(bytes);
});

it("preserves unrelated rows even if a single write would be short", async () => {
  const f = fixture();
  f.enqueue();
  const other = { ...f.body, data: { ...f.data, prompt: "short-write-fixture" } };
  appendFileSync(spoolSummary(base).path, JSON.stringify({
    v: 1, spooledAt: new Date().toISOString(), eventId: f.eventId, body: other, reason: "offline", attempts: 0,
  }) + "\n");
  expect(await f.run(await f.preview())).toBe(0);
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 1 });
});

it("keeps two follow-ups quoting a private prefix distinct within one turn", async () => {
  const f = fixture('Explain "<private " alpha');
  const other = 'Explain "<private " beta';
  const followUp = codexEvent("p", "s", "prompt_submit", { turn_id: "t", ...scrubHookPrompt(other) });
  expect(followUp!.eventId).not.toBe(f.target);
  appendFileSync(f.path, f.row(other));
  await f.preview();
  expect(JSON.parse(f.output.at(-1)!).candidates).toBe(2);
});

const privateSource = 'a <private note="a>b</private>SECRET-TAIL">x</private> z';
const privateV1 = 'a [REDACTED]SECRET-TAIL">x</private> z';
const codeSource = original + ' compare "<private " when a > b';
const codeV1 = 'inspect APP_[REDACTED_SECRET] next compare "[REDACTED]';

it.each([
  [false, 65536, "p", "s", privateSource, privateV1],
  [true, 65536, " p ", " s ", privateSource, privateV1],
  [false, 1048576, "p", "s", codeSource, codeV1],
  [true, 65536, " p ", " s ", codeSource, codeV1],
] as const)("retains a private replay at the exact v1 record limit (%#)", async (retain, cap, p, s, source, v1) => {
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", String(cap));
  vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", String(retain));
  const limit = spoolPolicy().maxRecordBytes;
  const seed = fixture(source, p, s);
  const line = { v: 1, eventId: seed.eventId, spooledAt: timestamp, reason: "offline", attempts: 0,
    body: { ...seed.body, data: { ...seed.data, prompt: v1 } } };
  const pad = "pad ".repeat(limit / 4).slice(0, limit - Buffer.byteLength(JSON.stringify(line)) - 1);
  const f = fixture(pad + source, p, s);
  f.enqueue({ data: { ...f.data, prompt: pad + v1 } });
  expect(spoolSummary(base).bytes).toBe(limit);
  expect(await f.run(await f.preview()), f.output.join("\n")).toBe(0);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ matched: 1, confirmed: 1 });
  expect(f.request).toHaveBeenCalledTimes(1);
  const sent = JSON.parse(String(f.request.mock.calls[0]![1]?.body));
  expect(sent.data.queuedPrivateHint).toBeDefined();
  expect(sent.data.prompt).toBe(scrubHookPrompt(pad + source).prompt);
  const after = spoolSummary(base);
  expect(after).toMatchObject({ records: 0, retained: 1 });
  expect(after.retainedBytes).toBeLessThanOrEqual(limit);
  reconcileSent(base, "nextBoot");
  const attempts: unknown[] = [];
  await drainSpool(base, async rec => { attempts.push(rec.body); return "retry-record"; });
  expect(spoolSummary(base).bytes).toBeLessThanOrEqual(after.retainedBytes);
  await drainSpool(base, async rec => { attempts.push(rec.body); return "duplicate"; });
  expect(attempts).toEqual([sent, sent]);
  expect((await f.post(attempts[1])).body).toMatchObject({ status: "duplicate", eventId: f.target });
  expect(await f.kv.listKeys(KV.observations("s"))).toHaveLength(1);
});

it("keeps the v1 line when the safe private prompt itself exceeds the record limit", async () => {
  vi.stubEnv("AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES", "65536");
  vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", "false");
  const f = fixture(codeSource + "extra ".repeat(3000));
  f.enqueue({ data: { ...f.data, prompt: codeV1 } });
  expect(await f.run(await f.preview())).toBe(1);
  expect(f.request).not.toHaveBeenCalled();
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
});

async function publishV1(f: ReturnType<typeof fixture>, prompt: string) {
  const { project, sessionId } = f.body;
  const key = captureKey(project, sessionId, f.eventId);
  const observationId = "obs_turn_" + key.slice(4);
  const data = { ...f.data, prompt };
  const codexTurn = codexEvent(project, sessionId, "prompt_submit", data)!.turn;
  await f.sdk.trigger("mem::observe", { ...f.body, data, codexTurn, captureKey: key, observationId });
  expect(await f.kv.listKeys(KV.observations(sessionId))).toEqual([observationId]);
  return observationId;
}

it.each([
  [codeSource, codeV1, false, "p", "s"],
  [codeSource, codeV1, true, " p ", " s "],
  [privateSource, privateV1, true, "p", "s"],
  [privateSource, privateV1, false, " p ", " s "],
] as const)("confirms a saved v1 private spelling on recovery and replay (%#)", async (message, prompt, retain, p, s) => {
  vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", String(retain));
  const f = fixture(message, p, s);
  const id = await publishV1(f, prompt);
  f.enqueue({ data: { ...f.data, prompt } });
  expect(await f.run(await f.preview()), f.output.join("\n")).toBe(0);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ matched: 1, confirmed: 1 });
  const sent = JSON.parse(String(f.request.mock.calls[0]![1]?.body));
  expect(sent.data.prompt).toBe(scrubHookPrompt(message).prompt);
  expect((await f.post(sent)).body).toMatchObject({ status: "duplicate", observationId: id, eventId: f.target });
  expect(await f.kv.listKeys(KV.observations(s))).toEqual([id]);
  if (s !== "s") expect(await f.kv.listKeys(KV.observations("s"))).toEqual([]);
  expect(spoolSummary(base)).toMatchObject({ records: 0, retained: 1 });
  const copies = readdirSync(dir).filter(name => name.includes(".sent-")).map(name => readFileSync(join(dir, name), "utf8"));
  expect(JSON.stringify([f.request.mock.calls, f.output, copies])).not.toMatch(/SECRET-TAIL|x{32}/);
});

it.each([
  '"<private note=\'example\' "', "'<private note=\"example\"'", '" <private note=\'example\' "',
  '"<private note=example" when a > b', "'<private note=demo' when x > y",
])(
  "preserves follow-up identity after a quoted tag fragment (%#)", async fragment => {
    const prompts = ["first", "second"].map(which => "Compare " + fragment + " in the " + which + " file");
    expect(prompts.map(prompt => stripPrivateData(prompt))).toEqual(prompts);
    const f = fixture(prompts[0]);
    for (const prompt of prompts) {
      const data = { turn_id: "t", ...scrubHookPrompt(prompt) };
      const eventId = codexEvent("p", "s", "prompt_submit", data)!.eventId;
      expect((await f.post({ ...f.body, data, eventId })).body).toMatchObject({ status: "accepted", eventId });
    }
    expect(await f.kv.listKeys(KV.observations("s"))).toHaveLength(2);
  },
);

it("keeps distinct follow-ups after a quoted private value and real closing tag", async () => {
  const f = fixture("first");
  for (const which of ["first", "second"]) {
    const data = { turn_id: "t", ...scrubHookPrompt('<private>"secret"</private>"' + which + '"') };
    expect(data.prompt).toBe('[REDACTED]"' + which + '"');
    const eventId = codexEvent("p", "s", "prompt_submit", data)!.eventId;
    expect((await f.post({ ...f.body, data, eventId })).body).toMatchObject({ status: "accepted", eventId });
  }
  expect(await f.kv.listKeys(KV.observations("s"))).toHaveLength(2);
});

it.each([
  [false, "", ""], [true, "", ""], [false, "\nnext", "\r\nnext"], [true, "\uac00", "\u1100\u1161"],
] as const)("reuses a saved v1 private spelling across whitespace variants (%#)", async (retain, saved, queued) => {
  vi.stubEnv("AGENTMEMORY_RETAIN_TURN_TEXT", String(retain));
  const f = fixture(privateSource + saved);
  const id = await publishV1(f, retain ? " " + privateV1 + saved + " \t" : privateV1 + saved);
  for (const suffix of ["\t", " "]) {
    appendFileSync(f.path, f.row(privateSource + queued + suffix, "2026-10-01T00:00:03.000Z"));
    f.enqueue({ data: { ...f.data, prompt: privateV1 + queued + suffix } });
    expect(await f.run(await f.preview())).toBe(0);
    expect(await f.kv.listKeys(KV.observations("s"))).toEqual([id]);
    expect(spoolSummary(base).records).toBe(0);
    const sent = JSON.parse(String(f.request.mock.calls.at(-1)![1]?.body));
    expect(sent.eventId).toBe(f.target);
    expect(JSON.stringify(sent)).not.toContain("SECRET-TAIL");
    expect((await f.post(sent)).body).toMatchObject({ status: "duplicate", observationId: id });
  }
});

it("does not alias a different follow-up through a saved v1 private spelling", async () => {
  const f = fixture(privateSource);
  await publishV1(f, privateV1);
  f.enqueue({ data: { ...f.data, prompt: privateV1 } });
  expect(await f.run(await f.preview())).toBe(0);
  const sent = JSON.parse(String(f.request.mock.calls[0]![1]?.body));
  const data = { ...sent.data, prompt: "a [REDACTED] different" };
  const eventId = codexEvent("p", "s", "prompt_submit", data)!.eventId;
  const followUp = await f.post({ ...sent, eventId, data });
  expect(followUp.body).toMatchObject({ observationId: "obs_turn_" + captureKey("p", "s", eventId).slice(4) });
  expect(await f.kv.listKeys(KV.observations("s"))).toHaveLength(2);
  expect(JSON.stringify(await f.kv.list(KV.observations("s")))).not.toContain("queuedPrivateHint");
});

it.each([
  [false, "unrelated question "],
  [true, "unrelated question "],
  [false, "inspect [REDACTED] first "],
] as const)("recovers a distinct private follow-up past an unrelated clipped v1 prompt (%#)", async (withId, prefix) => {
  const f = fixture(codeSource);
  const id = await publishV1(f, prefix.repeat(2000));
  const scope = KV.observations("s");
  const row = await f.kv.get<{ source: { truncated: boolean } }>(scope, id);
  expect(row!.source.truncated).toBe(true);
  if (!withId) await f.kv.set(scope, id, { ...row, codexTurn: { turnId: "t", role: "user", event: "prompt_submit" } });
  f.enqueue({ data: { ...f.data, prompt: codeV1 } });
  expect(await f.run(await f.preview()), f.output.join("\n")).toBe(0);
  expect((await f.kv.listKeys(scope)).sort()).toEqual([id, "obs_turn_" + captureKey("p", "s", f.target).slice(4)].sort());
  expect(spoolSummary(base)).toMatchObject({ records: 0, retained: 1 });
});

const urlSource = 'connect https://reader:<private note="a>b</private>SECRET-TAIL">x</private>@example.test/path';
const urlV1 = 'connect https://reader:[REDACTED]SECRET-TAIL">x</private>@example.test/path';

it.each(["user", "marker", "tail", "long"])("holds a v1 URL credential clipped at the %s", async cut => {
  const suffix = cut === "long" ? " details".repeat(3000) : "";
  const f = fixture(urlSource + suffix);
  const id = await publishV1(f, urlV1 + suffix);
  const scope = KV.observations("s");
  const row = await f.kv.get<{ source: { truncated: boolean; userPrompt: string } }>(scope, id);
  if (cut === "long") {
    expect(row!.source.truncated).toBe(true);
  } else {
    const stop = cut === "user" ? "der:" : cut === "marker" ? "CTED]" : "-TAIL";
    const userPrompt = urlV1.slice(0, urlV1.indexOf(stop));
    await f.kv.set(scope, id, { ...row, source: { ...row!.source, truncated: true, userPrompt } });
  }
  f.enqueue({ data: { ...f.data, prompt: urlV1 + suffix } });
  expect(await f.run(await f.preview())).toBe(1);
  expect(await f.kv.listKeys(scope)).toEqual([id]);
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
  expect(f.request).toHaveBeenCalledOnce();
  expect(JSON.stringify([f.output, f.request.mock.calls])).not.toMatch(/reader|SECRET-TAIL/);
});

it.each(["saved", "distinct"])("recovers a %s v1 URL without exposing its credentials", async kind => {
  const f = fixture(urlSource);
  const id = await publishV1(f, kind === "saved" ? urlV1 : urlV1.replace("reader", "writer") + " more".repeat(4000));
  f.enqueue({ data: { ...f.data, prompt: urlV1 } });
  expect(await f.run(await f.preview())).toBe(0);
  const ids = await f.kv.listKeys(KV.observations("s"));
  const target = kind === "saved" ? id : "obs_turn_" + captureKey("p", "s", f.target).slice(4);
  expect(ids).toHaveLength(kind === "saved" ? 1 : 2);
  expect(ids).toContain(target);
  reconcileSent(base, "anotherBoot");
  const retries: string[] = [];
  await drainSpool(base, async record => {
    retries.push(JSON.stringify(record.body));
    expect((await f.post(record.body)).body).toMatchObject({ status: "duplicate", observationId: target });
    return "retry-record";
  });
  expect(retries).toHaveLength(1);
  expect(retries[0]).toContain("connect https://[REDACTED_SECRET]@example.test/path");
  expect(JSON.stringify([retries, f.output, f.request.mock.calls])).not.toMatch(/reader|writer|SECRET-TAIL/);
});

it.each(["[REDA", "[REDACTED]"])("holds a clipped quoted code prefix ending in %s", async marker => {
  const f = fixture(codeSource);
  const id = await publishV1(f, codeV1);
  const scope = KV.observations("s");
  const row = await f.kv.get<{ source: { userPrompt: string } }>(scope, id);
  const userPrompt = codeV1.replace("[REDACTED]", marker);
  await f.kv.set(scope, id, { ...row, source: { ...row!.source, truncated: true, userPrompt } });
  f.enqueue({ data: { ...f.data, prompt: codeV1 } });
  expect(await f.run(await f.preview())).toBe(1);
  expect(await f.kv.listKeys(scope)).toEqual([id]);
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
});

it.each(["clipped", "deleted", "padded preview"])("holds a %s saved v1 private spelling", async kind => {
  const f = fixture(privateSource);
  const id = await publishV1(f, privateV1);
  const scope = KV.observations("s");
  if (kind !== "deleted") {
    const row = await f.kv.get<{ source: { userPrompt: string } }>(scope, id);
    const userPrompt = (kind === "padded preview" ? " " : "") + "a [REDACTED]SEC";
    await f.kv.set(scope, id, { ...row, source: { ...row!.source, truncated: true, userPrompt } });
  } else {
    const key = captureKey("p", "s", f.eventId);
    await f.kv.set(captureEventScope(key), key, { key, state: "deleted", observationId: id });
  }
  f.enqueue({ data: { ...f.data, prompt: privateV1 } });
  expect(await f.run(await f.preview())).toBe(1);
  expect(await f.kv.listKeys(scope)).toEqual([id]);
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
});

it.each(['"', "'"])("recovers the v1 mask before a quoted code prefix (%s)", async quote => {
  const snippet = ' compare ' + quote + '<private ' + quote + ' when a > b';
  const f = fixture(original + snippet, "p", "s", "2026-10-01T12:00:00Z");
  // V1 masked the whole suffix, so equivalent deliveries have the same queue key.
  appendFileSync(f.path, f.row(original + snippet + " ", timestamp));
  const prompt = 'inspect APP_[REDACTED_SECRET] next compare ' + quote + '[REDACTED]';
  f.enqueue({ data: { ...f.data, prompt } });
  expect(await f.run(await f.preview())).toBe(0);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ matched: 1, confirmed: 1 });
  const sent = JSON.parse(String(f.request.mock.calls[0]![1]?.body));
  expect(sent).toMatchObject({ eventId: f.target, spooledAt: timestamp, data: { prompt: 'inspect [REDACTED_SECRET] next' + snippet } });
  expect(spoolSummary(base)).toMatchObject({ records: 0, retained: 1 });
  expect(JSON.stringify([f.request.mock.calls, f.output, await f.kv.list(KV.observations("s"))])).not.toContain("x".repeat(32));
});

it.each(["c", "b "])("holds a v1 quoted prefix shared with a distinct out-of-window copy (%#)", async tail => {
  const prefix = original + ' compare "<private " when a > ';
  const f = fixture(prefix + "b");
  appendFileSync(f.path, f.row(prefix + tail, "2026-10-03T00:00:00Z"));
  f.enqueue({ data: { ...f.data, prompt: 'inspect APP_[REDACTED_SECRET] next compare "[REDACTED]' } });
  expect(await f.run(await f.preview())).toBe(1);
  expect(f.request).not.toHaveBeenCalled();
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
});

it.each(["", " " + original])("uses the v1 private spelling only for queue lookup (%#)", async suffix => {
  const message = privateSource + suffix;
  const f = fixture(message, "p", "s", "2026-10-01T12:00:00Z");
  appendFileSync(f.path, f.row(message + " ", timestamp));
  f.enqueue({ data: { ...f.data, prompt: privateV1 + stripPrivateData(suffix) } });
  expect(await f.run(await f.preview())).toBe(0);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ matched: 1, confirmed: 1 });
  expect(f.request).toHaveBeenCalledOnce();
  const sent = JSON.parse(String(f.request.mock.calls[0]![1]?.body));
  expect(sent).toMatchObject({ eventId: f.target, spooledAt: timestamp,
    data: { turn_id: "t", prompt: "a [REDACTED] z" + (suffix ? " inspect [REDACTED_SECRET] next" : "") } });
  expect(spoolSummary(base)).toMatchObject({ records: 0, retained: 1 });
  const copies = readdirSync(dir).filter(name => name.includes(".sent-")).map(name => readFileSync(join(dir, name), "utf8"));
  expect(copies).toHaveLength(1);
  const stored = await f.kv.list(KV.observations("s"));
  expect(stored).toHaveLength(1);
  expect(JSON.stringify([f.request.mock.calls, f.output, copies, stored])).not.toMatch(/SECRET-TAIL|x{32}/);
  expect(await f.run(await f.preview())).toBe(1);
  expect(f.request).toHaveBeenCalledOnce();
});

it("recovers a secret mask now entirely inside a private attribute", async () => {
  const f = fixture(privateSource.replace("SECRET-TAIL", "sk-" + "x".repeat(32)));
  f.enqueue({ data: { ...f.data, prompt: privateV1.replace("SECRET-TAIL", "[REDACTED_SECRET]") } });
  expect(await f.run(await f.preview())).toBe(0);
  expect(JSON.parse(String(f.request.mock.calls[0]![1]?.body)).data).toEqual({
    turn_id: "t", prompt: "a [REDACTED] z",
    queuedPrivateHint: { shared: 12, end: 12, digest: expect.stringMatching(/^[a-f0-9]{64}$/), prefix: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
  expect(spoolSummary(base)).toMatchObject({ records: 0, retained: 1 });
});

it.each([privateV1, privateV1 + " ", privateSource.replace("a>b", "different>b"), privateSource.replace("note=", "")])("holds ambiguous v1 private spellings (%#)", async other => {
  const f = fixture(privateSource);
  f.enqueue({ data: { ...f.data, prompt: privateV1 } });
  appendFileSync(f.path, f.row(other, "2026-10-03T00:00:00Z"));
  expect(await f.run(await f.preview())).toBe(1);
  expect(f.request).not.toHaveBeenCalled();
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
});

it("does not cross a deletion fence when recovering an old private spelling", async () => {
  const f = fixture(privateSource);
  f.enqueue({ data: { ...f.data, prompt: privateV1 } });
  const flags = await f.preview();
  await f.sdk.trigger("mem::forget", { sessionId: "s" });
  expect(await f.run(flags)).toBe(1);
  expect(f.request).toHaveBeenCalledOnce();
  expect(await f.kv.listKeys(KV.observations("s"))).toHaveLength(0);
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
});

it("does not reveal a partial v1 credential tail in the request, output or boot copy", async () => {
  const f = fixture('inspect password="' + "x".repeat(32) + ' canary now" then continue');
  expect(f.data.prompt).toContain("canary");
  f.enqueue();
  expect(await f.run(await f.preview())).toBe(0);
  const copies = readdirSync(dir).filter(name => name.includes(".sent-")).map(name => readFileSync(join(dir, name), "utf8"));
  expect(copies).toHaveLength(1);
  expect(JSON.stringify([f.request.mock.calls, f.output, copies, await f.kv.list(KV.observations("s"))])).not.toMatch(/canary|x{32}/);
});

it.each(["v1", "v2", "original session", "canonical session"] as const)("respects the %s deletion while recovering", async kind => {
  const f = fixture(original, " p ", " s ");
  f.enqueue();
  const flags = await f.preview();
  if (kind === "v1" || kind === "v2") {
    const key = kind === "v1" ? captureKey(" p ", " s ", f.eventId) : captureKey("p", "s", f.target);
    await f.kv.set(captureEventScope(key), key, { key, state: "deleted", observationId: "obs_turn_" + key.slice(4) });
  } else {
    await f.sdk.trigger("mem::forget", { sessionId: kind === "canonical session" ? "s" : " s " });
  }
  expect(await f.run(flags)).toBe(1);
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(await f.kv.listKeys(KV.observations("s"))).toHaveLength(0);
  expect(await f.kv.listKeys(KV.observations(" s "))).toHaveLength(0);
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
});

it.each(["missing route", "wrong ID", "wrong row", "accepted v1", "missing mark", "pending", "unavailable", "bad JSON"])("keeps the original hold on %s", async kind => {
  const f = fixture();
  f.enqueue();
  f.request.mockImplementationOnce(async () => {
    if (kind === "unavailable") throw new Error("private network detail");
    if (kind === "bad JSON") return new Response("private network detail", { status: 401 });
    return Response.json({
      eventId: kind === "wrong ID" ? f.eventId : f.target, status: "accepted",
      observationId: "obs_turn_" + captureKey("p", "s", kind === "wrong row" ? "elsewhere" : kind === "accepted v1" ? f.eventId : f.target).slice(4),
      state: kind === "pending" ? "retrying" : "completed",
      ...(kind === "missing mark" ? {} : { bootId: "testBootId", durableAfterMs: 60_000 }),
    }, { status: kind === "missing route" ? 404 : 201 });
  });
  const flags = await f.preview();
  expect(await f.run(flags)).toBe(1);
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.output.join(" ")).not.toContain("private network detail");
  expect(JSON.stringify(spoolSummary(base))).not.toContain("private network");
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
  expect(await f.run(flags)).toBe(0);
});

it.each([{}, { v: 3 }, { v: 3, at: 1798000000000 }])("preserves unknown formats %j through failed recovery and expiry", async header => {
  const f = fixture();
  f.enqueue();
  const path = spoolSummary(base).path;
  const live = readFileSync(path, "utf8");
  const record = JSON.parse(live);
  const stale = JSON.stringify({
    ...record, spooledAt: "2001-01-01T00:00:00.000Z", body: { data: { text: "old ".repeat(600) } },
  }) + "\n";
  delete record.v;
  const unknown = JSON.stringify({ ...record, ...header }) + "\n";
  writeFileSync(path, unknown + stale + live);
  expect(await f.run(await f.preview())).toBe(1);
  expect(f.request).not.toHaveBeenCalled();
  const before = spoolSummary(base);
  expect(before).toMatchObject({ records: 3, retained: 0 });
  // A failed repair leaves an ordinary claim. It must stay intact until
  // eligible, then release only the expired v1 line under byte pressure.
  const claim = join(dir, readdirSync(dir).find(name => name.includes(".draining-"))!);
  const policy = { ...spoolPolicy(), maxBytes: before.bytes };
  const append = () => appendSpool(base, "fresh", { data: {} }, "offline", { policy });
  expect(append()).toMatchObject({ dropped: "full" });
  expect(readFileSync(claim, "utf8")).toBe(unknown + stale + live);
  utimesSync(claim, 0, 0);
  expect(append()).toEqual({ spooled: true });
  expect(readFileSync(claim, "utf8")).toBe(unknown + live);
  expect(spoolSummary(base)).toMatchObject({ records: 3, retained: 0, stats: { expired: 1 } });
});

it("leaves the same queued copy available after rejected URL suffixes", async () => {
  const f = fixture();
  f.enqueue();
  const flags = await f.preview();
  for (const suffix of ["?x=1", "#", "?"]) {
    expect(await f.run(flags, base + "/agentmemory/observe" + suffix), suffix).toBe(1);
    expect(f.request).not.toHaveBeenCalled();
    expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
  }
  expect(await f.run(flags)).toBe(0);
  expect(f.request).toHaveBeenCalledTimes(1);
});

it("only accepts a completed duplicate at an attested v1 observation", async () => {
  const f = fixture();
  const flags = await f.preview();
  f.enqueue();
  f.request.mockImplementationOnce(async () => Response.json({
    eventId: f.target, status: "duplicate", state: "completed", bootId: "testBootId", durableAfterMs: 60_000,
    observationId: "obs_turn_" + captureKey("p", "s", f.eventId).slice(4),
  }));
  expect(await f.run(flags)).toBe(0);
  expect(spoolSummary(base)).toMatchObject({ records: 0, retained: 1 });
});

it("does not treat a pre-masked excerpt containing a possible credential suffix as the original", async () => {
  const f = fixture("inspect APP_[REDACTED_SECRET]!canary now");
  f.enqueue();
  expect(await f.run(await f.preview())).toBe(1);
  expect(f.request).not.toHaveBeenCalled();
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
});

it("isolates unverifiable prompts to their own pending copies, even within one turn", async () => {
  const f = fixture();
  const literal = "explain [REDACTED_SECRET] in this output";
  appendFileSync(f.path, f.row(literal));
  const flags = await f.preview();
  f.enqueue();
  expect(await f.run(flags), f.output.join("\n")).toBe(0);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ matched: 1, confirmed: 1 });
  // If both are queued the verified prompt can still complete, but the
  // literal must remain pending and the CLI must report partial recovery.
  f.enqueue({ data: { ...f.data, prompt: literal } });
  f.enqueue();
  expect(await f.run(flags)).toBe(1);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ matched: 2, confirmed: 1 });
  expect(f.request).toHaveBeenCalledTimes(2);
  for (const [, init] of f.request.mock.calls) expect(JSON.parse(String(init?.body)).eventId).toBe(f.target);
  expect(spoolSummary(base).records).toBe(1);
});

it("refuses two possible identities for the queued spelling even outside the time window", async () => {
  const f = fixture();
  f.enqueue();
  appendFileSync(f.path, f.row(f.data.prompt, "2026-10-03T00:00:00Z"));
  expect(await f.run(await f.preview())).toBe(1);
  expect(f.request).not.toHaveBeenCalled();
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
});

const staging = original.replace("APP_TOKEN", "staging_token");
const production = original.replace("APP_TOKEN", "production_token");
it.for([
  { kind: "repeat", first: original, next: original, distinct: false },
  { kind: "reordered", first: original + " ", next: original, distinct: false, reversed: true },
  { kind: "different prompt", first: "unrelated", next: original, distinct: true },
  { kind: "different legacy prefix", first: staging, next: production, distinct: true },
  { kind: "reordered legacy prefix", first: staging, next: production, distinct: true, reversed: true },
  { kind: "same legacy prefix", first: production.replace("x".repeat(32), "y".repeat(32)), next: production, distinct: false, ambiguous: true },
])("preserves the original Forget cutoff across a narrower preview ($kind)",
  async ({ first, next, distinct, reversed, ambiguous }, { onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-10-01T01:00:00Z") });
    onTestFinished(() => { vi.useRealTimers(); });
    const later = "2026-10-01T03:00:00.000Z";
    const f = fixture(reversed ? next : first, "p", "s", reversed ? later : timestamp, "2026-10-01T02:00:00Z");
    appendFileSync(f.path, reversed ? f.row(first) : f.row(next, later));
    await f.sdk.trigger("mem::forget", { sessionId: "s" });
    vi.setSystemTime(Date.parse("2026-10-01T04:00:00Z"));
    f.enqueue({ timestamp: later, data: { turn_id: "t", prompt: stripPrivateData(next) } });
    const flags = await f.preview();
    expect(JSON.parse(f.output.at(-1)!).candidates).toBe(1);
    expect(await f.run(flags)).toBe(distinct ? 0 : 1);
    if (ambiguous) expect(f.request).not.toHaveBeenCalled();
    else expect(JSON.parse(String(f.request.mock.calls[0]![1]?.body)).spooledAt).toBe(distinct ? later : timestamp);
    expect(await f.kv.listKeys(KV.observations("s"))).toHaveLength(distinct ? 1 : 0);
    expect(spoolSummary(base).records).toBe(distinct ? 0 : 1);
  },
);

it("only recovers the selected owner's exact mask and leaves unrelated rows alone", async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-10-01T22:00:00Z") });
  onTestFinished(() => { vi.useRealTimers(); });
  const later = "2026-10-01T12:00:00Z";
  const f = fixture(original, "p", "s", later);
  for (const override of [{ agentId: "another" }, { project: "other" }, { sessionId: "other" },
    { data: { ...f.data, turn_id: "wrong" } }, { data: { ...f.data, prompt: f.data.prompt + "!" } },
    { eventId: f.target }, { data: { ...f.data, internal: true } }]) f.enqueue(override);
  f.enqueue();
  // One preview event can represent several old, byte-distinct queue keys.
  for (const suffix of [" ", "\n", "\r\n"]) {
    appendFileSync(f.path, f.row(original + suffix, suffix === "\n" ? timestamp : later));
    f.enqueue({ data: { ...f.data, prompt: stripPrivateData(original + suffix) } });
  }
  appendFileSync(f.path, f.row(original + "  ", "2026-10-02T00:00:00Z"));
  f.enqueue({ data: { ...f.data, prompt: stripPrivateData(original + "  ") } });
  const flags = await f.preview();
  expect(JSON.parse(f.output.at(-1)!).candidates).toBe(1);
  expect(await f.run(flags)).toBe(0);
  expect(JSON.parse(f.output.at(-1)!)).toMatchObject({ matched: 4, confirmed: 4 });
  expect(f.request).toHaveBeenCalledTimes(4);
  for (const [, init] of f.request.mock.calls) {
    expect(JSON.parse(String(init?.body)).spooledAt).toBe(timestamp);
  }
  expect(await f.kv.listKeys(KV.observations("s"))).toHaveLength(1);
  expect(spoolSummary(base)).toMatchObject({ records: 8, retained: 4 });
});

it.each(["dbpassword=", "password=\n"])("blocks credentials that only the prefix scrubber recognizes (%j)", async field => {
  const f = fixture("inspect " + field + '"' + "x".repeat(32) + ' canary now" then continue');
  expect(f.data.prompt).toContain("canary");
  f.enqueue();
  expect(await f.run(await f.preview())).toBe(1);
  expect(f.request).not.toHaveBeenCalled();
  expect(await f.kv.listKeys(KV.observations("s"))).toHaveLength(0);
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
});

it("recovers an intact standalone token from its original text", async () => {
  const f = fixture("inspect sk-" + "x".repeat(32) + " next");
  f.enqueue();
  expect(await f.run(await f.preview())).toBe(0);
  expect(String(f.request.mock.calls[0]![1]?.body)).not.toContain("sk-");
});

it.each(["is_internal", "is_subagent", "parentThreadId", "subagent"])("rejects an internal session (%s)", async flag => {
  const f = fixture();
  f.enqueue();
  writeFileSync(f.path, JSON.stringify({ type: "session_meta", payload: { id: "s", [flag]: true } }) + "\n" + f.row(original));
  expect(await f.run([])).toBe(1);
  expect(f.request).not.toHaveBeenCalled();
});

it.each(["cwd", "timestamp", "spooledAt"])("rejects malformed %s before transmission", async key => {
  const f = fixture();
  f.enqueue();
  const path = spoolSummary(base).path;
  const record = JSON.parse(readFileSync(path, "utf8"));
  if (key === "spooledAt") record[key] = new Date().toISOString().slice(0, 10);
  else record.body[key] = { unrelated: "canary" };
  writeFileSync(path, JSON.stringify(record) + "\n");
  expect(await f.run(await f.preview())).toBe(1);
  expect(f.request).not.toHaveBeenCalled();
  expect(spoolSummary(base)).toMatchObject({ records: 1, retained: 0 });
});

it("preserves concurrent writes to a fresh queue while retrying only the matching hold", async () => {
  const f = fixture();
  f.enqueue();
  f.enqueue({ data: { ...f.data, prompt: "elsewhere" } });
  const path = spoolSummary(base).promptPath!;
  const expired = { v: 1, spooledAt: "2001-01-01T00:00:00.000Z", eventId: f.target, body: f.body };
  // A torn write must not hide an independently expired row or be transcoded
  // during compaction, even if it ends partway through a UTF-8 code point.
  const prefix = Buffer.from('{"torn":\n' + JSON.stringify({ ...expired, v: 3 }) + "\r\n");
  const stale = Buffer.from(JSON.stringify({ ...expired, body: { data: { text: "stale ".repeat(500) } } }) + "\n");
  const tail = Buffer.concat([Buffer.from('{"v":1,"eventId":"unfinished'), Buffer.from([0xe2, 0x82])]);
  const partial = Buffer.concat([prefix, stale, tail]);
  f.request.mockImplementationOnce(async (_url, init) => {
    const result = await f.post(JSON.parse(String(init?.body)));
    appendFileSync(path, partial);
    return Response.json(result.body, { status: result.status_code });
  });
  expect(await f.run(await f.preview())).toBe(0);
  expect(readFileSync(path)).toEqual(partial);
  const snapshot = spoolSummary(base);
  expect(snapshot).toMatchObject({ records: 3, retained: 1 });
  const policy = { ...spoolPolicy(), maxBytes: snapshot.bytes };
  // A previous process using this PID may have left its exclusive temp file.
  const staleTmp = path + "." + process.pid + ".tmp";
  writeFileSync(staleTmp, "earlier writer", { flag: "wx" });
  expect(appendSpool(base, "fresh", { data: {} }, "offline", { policy })).toEqual({ spooled: true });
  expect(readFileSync(staleTmp, "utf8")).toBe("earlier writer");
  expect(readFileSync(path)).toEqual(Buffer.concat([prefix, tail]));
  expect(spoolSummary(base)).toMatchObject({ records: 3, retained: 1, stats: { expired: 1 } });
  // Evicting the only ACK would pay for the row, but not its delimiter.
  const body = { data: { text: "fresh ".repeat(350) } };
  const size = Buffer.byteLength(JSON.stringify({
    v: 1, eventId: "new", spooledAt: timestamp, reason: "offline", attempts: 0, body,
  })) + 1;
  appendFileSync(snapshot.path, '{"v":1,"eventId":"unfinished');
  const held = spoolSummary(base);
  expect(held.retainedBytes).toBeLessThan(size);
  policy.maxBytes = held.bytes + size;
  expect(appendSpool(base, "new", body, "offline", { policy })).toMatchObject({ dropped: "full" });
  expect(spoolSummary(base).retained).toBe(1);
  policy.maxBytes++;
  expect(appendSpool(base, "new", body, "offline", { policy })).toEqual({ spooled: true });
  expect(spoolSummary(base)).toMatchObject({ retained: 0, records: 4, bytes: policy.maxBytes });
});

it.each(["append", "ack", "handoff"])("protects live leftovers during scoped expiry under pressure (%s)", async mode => {
  const f = fixture();
  f.enqueue();
  f.enqueue({ data: { ...f.data, prompt: "keep this" } });
  // This independent prompt is live at recovery and expires during an outage.
  const clock = Date.now();
  const aging = { ...f.body, data: { ...f.data, prompt: "aging ".repeat(800) } };
  const line = (body: object, eventId: string, remaining: number) => JSON.stringify({
    v: 1, eventId, reason: "offline", body, attempts: 0,
    spooledAt: new Date(clock - spoolPolicy().maxAgeMs + remaining).toISOString(),
  }) + "\n";
  const malformed = JSON.parse(line(f.body, f.eventId, -1));
  malformed.spooledAt = "2001-01-01";
  const kept = mode === "append" ? 2 : 1;
  appendFileSync(spoolSummary(base).path,
    line(f.body, f.eventId, -1) + line(aging, f.eventId, 5_000) + line({ data: {} }, "ordinary", 5_000) +
    (mode === "append" ? JSON.stringify(malformed) + "\n" : ""));
  expect(await f.run(await f.preview())).toBe(0);
  // This orphan is charged to the same quota, but cannot be inspected.
  const blocked = join(dir, spoolPaths(base).name + ".draining-99998-1.jsonl");
  const opaque = "unreadable ".repeat(400);
  writeFileSync(blocked, opaque);
  utimesSync(blocked, 0, 0);
  const before = spoolSummary(base);
  expect(before).toMatchObject({ records: kept + 2, retained: 1, stats: { expired: 1 } });
  fault.unreadable = blocked;
  expect(f.request).toHaveBeenCalledTimes(1);
  const policy = { ...spoolPolicy(), maxBytes: before.bytes + before.retainedBytes };
  const fresh = { data: { text: "fresh ".repeat(350) } };
  const append = () => appendSpool(base, "new-capture", fresh, "offline", { policy });
  const { drainLock, lock } = spoolPaths(base);
  writeFileSync(drainLock, "busy\n");
  const now = vi.spyOn(Date, "now").mockReturnValue(clock + 6_000);
  try {
    expect(append()).toMatchObject({ dropped: "full" });
    expect(spoolSummary(base).records).toBe(kept + 2);
    rmSync(drainLock);
    if (mode === "handoff") {
      fault.replaceLock = lock;
      expect(append().spooled).toBe(false);
      expect(readFileSync(lock, "utf8")).toBe("next owner\n");
      expect(spoolSummary(base).records).toBeGreaterThanOrEqual(2);
      return;
    }
    if (mode === "ack") {
      const mark = { bootId: "localBoot", durableAfterMs: 60_000 };
      const due = Math.ceil((clock + 6_000 + mark.durableAfterMs) / 1_000) * 1_000;
      const segment = join(dir, `${spoolPaths(base).name}.sent-${mark.bootId}-${due}.jsonl`);
      writeFileSync(segment, '{"v":1,"eventId":"unfinished');
      expect(retainSentOutcome(base, "new-capture", fresh, mark, { policy })).toBe("retained");
    } else {
      // New data must still have its own line if expiry freed space while
      // the file receiving the append ended with an interrupted write.
      writeFileSync(before.path, '{"v":1,"eventId":"unfinished');
      expect(append()).toEqual({ spooled: true });
    }
  } finally {
    now.mockRestore();
    fault.unreadable = "";
  }
  expect(readFileSync(blocked, "utf8")).toBe(opaque);
  expect(spoolSummary(base)).toMatchObject({
    records: kept + (mode === "ack" ? 0 : 1), retained: mode === "ack" ? 2 : 1, stats: { expired: 3 },
  });
  const prompts: unknown[] = [];
  await drainSpool(base, async rec => {
    prompts.push((rec.body.data as Record<string, unknown>).prompt ?? rec.eventId);
    return "retry-record";
  });
  expect(prompts.sort()).toEqual(mode === "ack" ? ["keep this"] : ["keep this", "new-capture"]);
});
