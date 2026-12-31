import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexEvent, deriveEventId, legacyTurnPromptId } from "../src/capture/event-id.js";
import {
  appendSpool,
  drainSpool,
  observePath,
  parseSentMark,
  sendOutcome,
  reconcileSent,
  retainSent,
  spoolHasRecords,
  spoolPaths,
  spoolPolicy,
  spoolSummary,
  spoolTargetName,
  type SpoolPolicy,
  type SpoolRecord,
} from "../src/capture/spool.js";

const URL = "http://localhost:4811";

function body(marker: string, extra: Record<string, unknown> = {}) {
  return {
    hookType: "post_tool_use",
    sessionId: "ses_spool",
    project: "proj",
    cwd: "/work/proj",
    timestamp: new Date().toISOString(),
    data: { tool_name: "Bash", tool_input: { command: `echo ${marker}` }, tool_output: marker, ...extra },
  };
}

function lines(path: string): SpoolRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as SpoolRecord);
}

describe("capture spool", () => {
  let dir: string;
  const policy: SpoolPolicy = { enabled: true, maxBytes: 64 * 1024, maxAgeMs: 3600_000, maxRecordBytes: 16 * 1024 };

  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), "am-spool-")), "capture-spool");
  });

  it("names the spool by host and port and treats loopback names alike", () => {
    expect(spoolTargetName("http://localhost:3111")).toBe("local-3111");
    expect(spoolTargetName("http://127.0.0.1:3111/")).toBe("local-3111");
    expect(spoolTargetName("https://mem.example.com")).toBe("mem.example.com-443");
    // A valid host can leave too little space for a UUID suffix on the queue
    // basename. Expiry still needs a same-directory atomic replacement.
    const url = "https://" + Array(4).fill("a".repeat(51)).join(".");
    const { file } = spoolPaths(url, dir);
    mkdirSync(dir, { recursive: true });
    const stale = { v: 1, eventId: "old", spooledAt: new Date(0).toISOString(), body: body("old".repeat(300)) };
    writeFileSync(file, JSON.stringify(stale) + "\n");
    const budget = { ...policy, maxBytes: statSync(file).size };
    expect(appendSpool(url, "new", body("new"), "offline", { dir, policy: budget }).spooled).toBe(true);
    expect(lines(file).map(rec => rec.eventId)).toEqual(["new"]);
  });

  it("appends records to a private file in a private folder", () => {
    expect(appendSpool(URL, "evc_aaaaaaaaaaaa", body("m1"), "unreachable", { dir, policy }).spooled).toBe(true);
    const paths = spoolPaths(URL, dir);
    if (process.platform !== "win32") {
      expect(statSync(paths.file).mode & 0o777).toBe(0o600);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
    const [rec] = lines(paths.file);
    expect(rec!.eventId).toBe("evc_aaaaaaaaaaaa");
    expect(rec!.reason).toBe("unreachable");
    expect((rec!.body.data as Record<string, unknown>).tool_output).toBe("m1");
  });

  it("redacts secrets before they reach disk", () => {
    const secret = "sk-ant-" + "a".repeat(30);
    appendSpool(URL, "evc_bbbbbbbbbbbb", body(`token ${secret}`), "timeout", { dir, policy });
    const text = readFileSync(spoolPaths(URL, dir).file, "utf-8");
    expect(text).not.toContain(secret);
    expect(text).toContain("[REDACTED_SECRET]");
  });

  it.each([
    ['return "<private x">"CANARY"</private>"', "return"],
    ['Summarize "<private>show "literal </private>" CANARY', "Summarize"],
    ['Summarize "<private>show "literal </private>" CANARY</private>" public', "public"],
    ['keep <private note="C:\\tmp\\"> </private> CANARY "flag>hidden"', "keep [REDACTED]"],
    ['<private note="C:\\tmp\\"></private> CANARY" <private>hidden</private></private> public', "public"],
    ['<private path="C:\\tmp\\">example</private> CANARY" <private>hidden</private></private> public', "public"],
    [String.raw`<private note="a>b <private> a\" > </private> CANARY">hidden</private> public`, "public"],
    [String.raw`<private note="C:\tmp\"></private> CANARY" flag>hidden</private> public`, "public"],
    [String.raw`<private note='C:\tmp\'> </private> CANARY' owner=a"b>hidden</private> public`, "public"],
    [String.raw`<private note="C:\tmp\"> </private> CANARY" owner=x 用户'标>hidden</private> public`, "public"],
  ])("keeps quoted private content off disk for %s", (input, visible) => {
    expect(appendSpool(URL, "quoted", body(input), "offline", { dir, policy }).spooled).toBe(true);
    const raw = readFileSync(spoolPaths(URL, dir).file, "utf-8");
    expect(raw).not.toMatch(/CANARY|hidden/);
    expect(JSON.parse(raw).body.data.tool_output).toContain(visible);
  });

  it("drops image data before dropping an oversized record, and counts drops", () => {
    const image = "data:image/png;base64," + "A".repeat(20 * 1024);
    expect(appendSpool(URL, "evc_cccccccccccc", body("img", { image_data: image }), "timeout", { dir, policy }).spooled).toBe(true);
    const [rec] = lines(spoolPaths(URL, dir).file);
    expect((rec!.body.data as Record<string, unknown>).image_data).toBe("[image dropped from capture spool]");
    const huge = appendSpool(URL, "evc_dddddddddddd", body("x".repeat(20 * 1024)), "timeout", { dir, policy });
    expect(huge).toEqual({ spooled: false, dropped: "too-large" });
    expect(spoolSummary(URL, { dir, policy }).stats.dropped).toBe(1);
  });

  it("stops at the byte limit and reports the overflow", () => {
    const append = (id: string, limits: SpoolPolicy) =>
      appendSpool(URL, id, body("café"), "unreachable", { dir, policy: limits });

    expect(append("evc_000000000001", policy).spooled).toBe(true);
    const recordBytes = statSync(spoolPaths(URL, dir).file).size;
    const limits = { ...policy, maxBytes: 2 * recordBytes, maxRecordBytes: recordBytes };
    expect(append("evc_000000000002", limits).spooled).toBe(true);
    for (const id of ["evc_000000000003", "evc_000000000004"]) {
      expect(append(id, limits)).toEqual({ spooled: false, dropped: "full" });
    }

    expect(spoolSummary(URL, { dir, policy: limits })).toMatchObject({
      bytes: limits.maxBytes,
      records: 2,
      stats: { spooled: 2, dropped: 2, droppedBytes: 2 * recordBytes, lastDropReason: "full" },
    });
  });

  it("flags a spool it cannot read instead of reporting it empty", () => {
    expect(spoolSummary(URL, { dir: join(dir, "missing"), policy }).unreadable).toBe(0);
    mkdirSync(spoolPaths(URL, dir).file, { recursive: true });
    const summary = spoolSummary(URL, { dir, policy });
    expect(summary.records).toBe(0);
    expect(summary.unreadable).toBe(1);
  });

  it("does nothing when the spool is disabled", () => {
    const r = appendSpool(URL, "evc_eeeeeeeeeeee", body("off"), "unreachable", { dir, policy: { ...policy, enabled: false } });
    expect(r).toEqual({ spooled: false, dropped: "disabled" });
    expect(existsSync(dir)).toBe(false);
  });

  it("reads its limits from the environment", () => {
    const p = spoolPolicy({ AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES: "1048576", AGENTMEMORY_CAPTURE_SPOOL_MAX_AGE_HOURS: "2" });
    expect(p).toMatchObject({ enabled: true, maxBytes: 1048576, maxAgeMs: 2 * 3600_000 });
    expect(spoolPolicy({ AGENTMEMORY_CAPTURE_SPOOL: "false" }).enabled).toBe(false);
    expect(spoolPolicy({ AGENTMEMORY_CAPTURE_SPOOL_MAX_BYTES: "10" }).maxBytes).toBe(64 * 1024);
  });

  it("drains in order, removes delivered records and keeps the rest after a failure", async () => {
    for (let i = 0; i < 5; i++) appendSpool(URL, `evc_${String(i).padStart(12, "0")}`, body(`m${i}`), "unreachable", { dir, policy });
    const sent: string[] = [];
    const result = await drainSpool(
      URL,
      async (rec) => {
        sent.push(rec.eventId);
        if (sent.length === 3) return "retry";
        return sent.length === 2 ? "duplicate" : "delivered";
      },
      { dir, policy },
    );
    expect(result).toMatchObject({ claimed: 5, delivered: 1, duplicates: 1, remaining: 3 });
    const left = lines(spoolPaths(URL, dir).file);
    expect(left.map((r) => r.eventId)).toEqual(["evc_000000000002", "evc_000000000003", "evc_000000000004"]);
    expect(left[0]!.attempts).toBe(1);
    const second = await drainSpool(URL, async () => "delivered", { dir, policy });
    expect(second).toMatchObject({ claimed: 3, delivered: 3, remaining: 0 });
    expect(spoolSummary(URL, { dir, policy })).toMatchObject({ records: 0 });
    expect(spoolSummary(URL, { dir, policy }).stats.lastDrainDelivered).toBe(3);
  });

  function followup() {
    const data = { turn_id: "turn", prompt: "follow up" };
    const { eventId, legacyEventId } = codexEvent("proj", "ses_spool", "prompt_submit", data)!;
    return { eventId, legacyEventId, payload: { ...body("prompt"), eventId, hookType: "prompt_submit", data } };
  }

  it.each([200, 201, 202])("refuses a %i acknowledgment for the wrong Codex prompt", status => {
    const { eventId, legacyEventId, payload } = followup();
    for (const reply of [{ eventId: legacyEventId }, {}, { eventId: "evc_another_prompt" }]) {
      expect(sendOutcome(status, JSON.stringify(reply), payload)).toBe("retry-record");
      expect(sendOutcome(status, reply, payload)).toBe("retry-record");
    }
    expect(sendOutcome(status, { eventId }, payload)).toBe(status === 200 ? "duplicate" : "delivered");
    expect(sendOutcome(200, { eventId: legacyEventId }, body("ordinary"))).toBe("duplicate");
  });

  it.each([
    [URL, "workerAAA"],
    ["https://" + Array(4).fill("a".repeat(49)).join("."), "b".repeat(24)],
    ["https://" + [63, 63, 63, 61].map(n => "a".repeat(n)).join("."), "b".repeat(64)],
  ])("shares quota and safely replays isolated prompt files for %s", async (url, bootId) => {
    const { eventId, payload } = followup();
    const paths = spoolPaths(url, dir);
    const visibleToOldReaders = () => readdirSync(dir).filter(name => name === paths.name + ".jsonl" ||
      name.startsWith(paths.name + ".sent-") || name.startsWith(paths.name + ".draining-"));
    expect(appendSpool(url, eventId, payload, "offline", { dir, policy })).toEqual({ spooled: true });
    expect(visibleToOldReaders()).toEqual([]);
    const summary = spoolSummary(url, { dir, policy });
    expect(summary.records).toBe(1);
    expect(summary.bytes).toBeGreaterThan(0);
    expect(spoolHasRecords(url, dir)).toBe(true);
    const exact = { ...policy, maxBytes: summary.bytes };
    expect(appendSpool(url, "other", body("fresh"), "offline", { dir, policy: exact })).toMatchObject({ dropped: "full" });
    const mark = { bootId, durableAfterMs: 10_000 };
    const pending = await drainSpool(url, async rec => ({
      outcome: sendOutcome(200, { eventId: "wrong" }, rec.body), mark: null,
    }), { dir, policy });
    expect(pending).toMatchObject({ remaining: 1, delivered: 0, duplicates: 0 });
    expect(visibleToOldReaders()).toEqual([]);
    expect(await drainSpool(url, async () => ({ outcome: "delivered", mark }), { dir, policy }))
      .toMatchObject({ delivered: 1, remaining: 0 });
    expect(visibleToOldReaders()).toEqual([]);
    expect(spoolSummary(url, { dir, policy })).toMatchObject({ retained: 1, records: 0 });
    expect(reconcileSent(url, "workerBBB", { dir, policy }).requeued).toBe(1);
    expect(visibleToOldReaders()).toEqual([]);
    const delivered: string[] = [];
    const recovered = await drainSpool(url, async rec => {
      delivered.push(rec.eventId);
      return "delivered";
    }, { dir, policy });
    expect(recovered).toMatchObject({ delivered: 1, remaining: 0 });
    expect(delivered).toEqual([eventId]);
    expect(spoolSummary(url, { dir, policy })).toMatchObject({ records: 0, retained: 0, bytes: 0 });
  });

  it("counts both existing 255-byte and shortened recovery names for the same target", () => {
    const url = "https://" + Array(4).fill("a".repeat(49)).join(".");
    const now = 1_800_000_000_000;
    const { eventId, payload } = followup();
    const oldBoot = "a".repeat(18);
    const legacy = `${spoolTargetName(url)}.prompts.sent-${oldBoot}-${now}.jsonl`;
    expect(Buffer.byteLength(legacy)).toBe(255);
    for (const bootId of [oldBoot, oldBoot + "b"]) {
      expect(retainSent(url, eventId, payload, { bootId, durableAfterMs: 0 }, { dir, policy, now })).toBe(true);
    }
    expect(readdirSync(dir)).toContain(legacy);
    const { retained, retainedBytes } = spoolSummary(url, { dir, policy });
    expect(retained).toBe(2);
    expect(spoolSummary(url + ":8443", { dir, policy }).retained).toBe(0);
    const full = { ...policy, maxBytes: retainedBytes };
    expect(retainSent(url, "other", body("more"), { bootId: oldBoot, durableAfterMs: 0 }, { dir, policy: full })).toBe(false);
    expect(reconcileSent(url, oldBoot, { dir, policy, now })).toEqual({ released: 1, requeued: 1 });
  });

  it.each([[" proj ", "ses_spool"], ["proj", " ses_spool "], [" proj ", " ses_spool "]])(
    "isolates raw prompt addresses on enqueue and boot replay (%j, %j)", async (project, sessionId) => {
      const data = { turn_id: "t", prompt: "hello" };
      const eventId = legacyTurnPromptId(project, sessionId, data.turn_id);
      const current = codexEvent("proj", "ses_spool", "prompt_submit", data)!.eventId;
      const payload = { ...body("queued"), project, sessionId, eventId, hookType: "prompt_submit", data };
      const { file, name } = spoolPaths(URL, dir);
      expect(appendSpool(URL, eventId, payload, "offline", { dir, policy }).spooled).toBe(true);
      expect.soft(existsSync(file)).toBe(false);
      const mark = { bootId: "workerAAA", durableAfterMs: 10_000 };
      expect(await drainSpool(URL, async () => ({ outcome: "delivered", mark }), { dir, policy }))
        .toMatchObject({ delivered: 1, remaining: 0 });
      expect.soft(readdirSync(dir).some(path => path.startsWith(name + ".sent-"))).toBe(false);
      expect(reconcileSent(URL, "workerBBB", { dir, policy }).requeued).toBe(1);
      const replay = vi.fn(async (rec: SpoolRecord) => sendOutcome(404, null, rec.body));
      expect(await drainSpool(URL, replay, { dir, policy })).toMatchObject({ remaining: 1, rejected: 0 });
      const [record] = replay.mock.calls[0];
      expect(record.body).toMatchObject({ project, sessionId, eventId });
      expect(observePath(record.body)).toBe("/codex/observe");
      for (const status of [404, 405]) expect(sendOutcome(status, null, payload)).toBe("retry-record");
      expect(sendOutcome(200, { eventId }, payload)).toBe("retry-record");
      expect(sendOutcome(200, { eventId: current }, payload)).toBe("duplicate");
      expect(sendOutcome(202, JSON.stringify({ eventId: current }), payload)).toBe("delivered");
    },
  );

  it("deduplicates old spooled Codex prompts by content even when their turn address is shared", async () => {
    const key = legacyTurnPromptId("proj", "ses_spool", "old");
    for (const prompt of ["first", "next", "first"]) {
      appendSpool(URL, key, { ...body(prompt), hookType: "prompt_submit", data: { turn_id: "old", prompt } }, "offline", { dir, policy });
    }
    const sent: unknown[] = [];
    const result = await drainSpool(URL, async rec => {
      sent.push(rec.body.data);
      return "delivered";
    }, { dir, policy });
    expect(sent).toEqual([{ turn_id: "old", prompt: "first" }, { turn_id: "old", prompt: "next" }]);
    expect(result).toMatchObject({ delivered: 2, duplicates: 1 });
  });

  it.each(["legacy", "fresh"])("keeps a post-forget %s delivery eligible after a rejected legacy copy", async version => {
    const old = legacyTurnPromptId("proj", "ses_spool", "old");
    const data = { turn_id: "old", prompt: "same" };
    const fresh = codexEvent("proj", "ses_spool", "prompt_submit", data)!.eventId;
    for (const id of [old, version === "legacy" ? old : fresh]) {
      appendSpool(URL, id, { ...body(id), hookType: "prompt_submit", data }, "offline", { dir, policy });
    }
    const { file, name } = spoolPaths(URL, dir);
    const other = version === "fresh" ? join(dir, name + ".prompts.jsonl") : file;
    const [before, after] = other === file ? lines(file) : [...lines(file), ...lines(other)];
    expect(after?.eventId).toBe(version === "fresh" ? fresh : old);
    const fence = Date.now() - 1000;
    const record = (row: SpoolRecord, at: number) => JSON.stringify({ ...row, spooledAt: new Date(at).toISOString() }) + "\n";
    writeFileSync(file, record(before!, fence - 1));
    writeFileSync(other, record(after!, fence + 1), { flag: other === file ? "a" : "w" });
    const result = await drainSpool(URL, async rec => Date.parse(rec.spooledAt) <= fence ? "rejected" : "delivered", { dir, policy });
    expect(result).toMatchObject({ delivered: 1, rejected: 1, duplicates: 0, corrupt: 0 });
  });

  it("keeps ordinary content hashes in the legacy file after retry", async () => {
    const data = { prompt: "ordinary" };
    const eventId = deriveEventId("prompt_submit", "ses_spool", {}, data);
    expect(eventId).toMatch(/^evc_/);
    appendSpool(URL, eventId, { ...body(eventId), hookType: "prompt_submit", data }, "offline", { dir, policy });
    await drainSpool(URL, async () => "retry", { dir, policy });
    expect(lines(spoolPaths(URL, dir).file)).toMatchObject([{ eventId }]);
  });

  it("rotates a deferred old prompt behind a new prompt across queue files", async () => {
    const old = legacyTurnPromptId("proj", "ses_spool", "old");
    const first = { ...body(old), hookType: "prompt_submit", data: { turn_id: "old", prompt: "clipped" } };
    const { eventId, payload } = followup();
    appendSpool(URL, old, first, "offline", { dir, policy });
    appendSpool(URL, eventId, payload, "offline", { dir, policy });
    const sent: string[] = [];
    const next = () => drainSpool(URL, async rec => {
      sent.push(rec.eventId);
      return rec.eventId === old ? "retry-record" : "delivered";
    }, { dir, policy, maxRecords: 1 });
    await next();
    await next();
    expect(sent).toEqual([old, eventId]);
    expect(spoolSummary(URL, { dir, policy }).records).toBe(1);
  });

  it("rotates an ambiguous prompt behind unsent work when just one send fits", async () => {
    for (const id of ["uncertain", "healthy"]) appendSpool(URL, id, body(id), "timeout", { dir, policy });
    const seen: string[] = [];
    for (let i = 0; i < 2; i++) await drainSpool(URL, async rec => {
      seen.push(rec.eventId);
      return rec.eventId === "uncertain" ? "retry-record" : "delivered";
    }, { dir, policy, maxRecords: 1 });
    expect(seen).toEqual(["uncertain", "healthy"]);
    expect(lines(spoolPaths(URL, dir).file).map(r => r.eventId)).toEqual(["uncertain"]);
  });

  it.each(["delivered", "duplicate"] as const)("renews a %s recovery copy without moving its forget fence", async outcome => {
    const policy = { enabled: true, maxBytes: 64 * 1024, maxAgeMs: 5_000, maxRecordBytes: 16 * 1024 };
    const start = Date.now();
    const original = new Date(start - policy.maxAgeMs + 500).toISOString();
    const key = legacyTurnPromptId("proj", "ses_spool", "old");
    const payload = { ...body("queued"), hookType: "prompt_submit", spooledAt: new Date(start + 90_000).toISOString(),
      data: { turn_id: "old", prompt: "question" } };
    appendSpool(URL, key, payload, "offline", { dir, policy });
    const file = spoolPaths(URL, dir).file;
    writeFileSync(file, JSON.stringify({ ...lines(file)[0], spooledAt: original }) + "\n");
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const mark = { bootId: "oldWorker", durableAfterMs: 60_000 };
      const accepted = await drainSpool(URL, async () => {
        clock.mockReturnValue(start + 2_000);
        return { outcome, mark };
      }, { dir, policy });
      expect(accepted.remaining).toBe(0);
      clock.mockReturnValue(start + 3_000);
      expect(reconcileSent(URL, "newWorker", { dir, policy }).requeued).toBe(1);
      const seen: unknown[] = [];
      const retry = await drainSpool(URL, async rec => {
        seen.push(rec.body.spooledAt);
        return "retry";
      }, { dir, policy });
      expect(retry).toMatchObject({ expired: 0, remaining: 1 });
      clock.mockReturnValue(start + policy.maxAgeMs + 1_000);
      const replay = await drainSpool(URL, async rec => {
        seen.push(rec.body.spooledAt);
        return "delivered";
      }, { dir, policy });
      expect(replay).toMatchObject({ expired: 0, delivered: 1 });
      expect(seen).toEqual([original, original]);
    } finally { clock.mockRestore(); }
  });

  it.each(["delivered", "duplicate"] as const)("keeps a %s recovery readable by a pre-upgrade hook", async outcome => {
    const now = Date.now();
    const original = new Date(now - policy.maxAgeMs + 500).toISOString();
    const file = spoolPaths(URL, dir).file;
    appendSpool(URL, "evc_old_reader", body("pending"), "offline", { dir, policy });
    writeFileSync(file, JSON.stringify({ ...lines(file)[0], spooledAt: original }) + "\n");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const mark = { bootId: "oldWorker", durableAfterMs: 60_000 };
      await drainSpool(URL, async () => ({ outcome, mark }), { dir, policy });
      const [segment] = readdirSync(dir).filter(name => name.includes(".sent-"));
      const [copy] = lines(join(dir, segment!));
      expect(copy).toMatchObject({ v: 1, attempts: 0, reason: "sent" });
      // v1 readers expire a recovery solely from the top-level spooledAt.
      expect(now + 1_000 - Date.parse(copy!.spooledAt)).toBeLessThan(policy.maxAgeMs);
      expect(reconcileSent(URL, "newWorker", { dir, policy }).requeued).toBe(1);
      clock.mockReturnValue(now + 1_000);
      let fence: unknown;
      const retry = await drainSpool(URL, async rec => {
        fence = rec.body.spooledAt;
        return "delivered";
      }, { dir, policy });
      expect(retry).toMatchObject({ expired: 0, delivered: 1 });
      expect(fence).toBe(original);
    } finally { clock.mockRestore(); }
  });

  it.each(["sent", "held"])("reads the earlier packed %s time after restart", async reason => {
    const now = Date.now();
    const original = new Date(now - policy.maxAgeMs - 100).toISOString();
    mkdirSync(dir, { recursive: true });
    const old = { v: 1, eventId: "evc_preview", body: body("replay"), spooledAt: original, [reason]: now, n: 3 };
    writeFileSync(spoolPaths(URL, dir).file, JSON.stringify(old) + "\n");
    const seen: SpoolRecord[] = [];
    const drain = await drainSpool(URL, async rec => { seen.push(rec); return "delivered"; }, { dir, policy });
    expect(drain).toMatchObject({ expired: 0, delivered: 1 });
    expect(seen).toMatchObject([{ reason, attempts: 3, spooledAt: original, body: { spooledAt: original } }]);
  });

  it.each(["sent", "held"])("replaces a tightly packed %s line without a second drain", async reason => {
    const now = Date.now();
    const file = spoolPaths(URL, dir).file;
    const original = new Date(now - policy.maxAgeMs + 100).toISOString();
    const row = { v: 1, eventId: "evc_preview", body: body("fit"), spooledAt: original, [reason]: now, n: 0 };
    const line = JSON.stringify(row) + "\n";
    const bytes = Buffer.byteLength(line);
    const limits = { ...policy, maxRecordBytes: bytes, maxBytes: bytes };
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, line);
    const mark = { bootId: "workerOne", durableAfterMs: 60_000 };
    const result = await drainSpool(URL, async () => ({ outcome: "delivered", mark }), { dir, policy: limits });
    expect(result).toMatchObject({ delivered: 1, remaining: 0 });
    expect(spoolSummary(URL, { dir, policy: limits }).retainedBytes).toBeLessThanOrEqual(limits.maxRecordBytes);
    expect(reconcileSent(URL, "workerTwo", { dir, policy: limits }).requeued).toBe(1);
    const available = () => spoolSummary(URL, { dir, policy: limits }).bytes;
    const firstSize = available();
    await drainSpool(URL, async () => "delivered", { dir, policy: limits, eligible: async () => false });
    expect(available()).toBe(firstSize);
    const retry = await drainSpool(URL, async () => "retry", { dir, policy: limits });
    expect(retry.remaining).toBe(1);
    expect(available()).toBeLessThanOrEqual(limits.maxBytes);
    const copies: SpoolRecord[] = [];
    const replay = await drainSpool(URL, async rec => {
      copies.push(rec);
      return { outcome: "delivered", mark: { ...mark, bootId: "workerTwo" } };
    }, { dir, policy: limits });
    expect(replay).toMatchObject({ delivered: 1, remaining: 0 });
    expect(copies).toMatchObject([{ spooledAt: original, reason, attempts: 1 }]);
    expect(spoolSummary(URL, { dir, policy: limits }).retainedBytes).toBeLessThanOrEqual(bytes);
  });

  it("preserves the v1 retry counter before spending space on the optional boot ID", async () => {
    const paths = spoolPaths(URL, dir);
    const mark = { bootId: "oldWorker", durableAfterMs: 60_000 };
    const at = new Date().toISOString();
    const row = { v: 1, eventId: "tight", body: body("fit"), reason: "sent", attempts: 0, spooledAt: at };
    const original = JSON.stringify(row) + "\n";
    const room = Buffer.byteLength(original) + Buffer.byteLength(',"attempts":0');
    mkdirSync(dir, { recursive: true });
    writeFileSync(paths.file, original);
    const limits = { ...policy, maxBytes: room, maxRecordBytes: room };
    await drainSpool(URL, async () => ({ outcome: "delivered", mark }), { dir, policy: limits });
    const [segment] = readdirSync(dir).filter(name => name.includes(".sent-"));
    const [copy] = lines(join(dir, segment!));
    expect(copy).toMatchObject({ attempts: 0, reason: "sent" });
    expect(copy!.bootId).toBeUndefined();
    expect(statSync(join(dir, segment!)).size).toBeLessThanOrEqual(room);
  });

  it("expires a lost recovery copy relative to acknowledgment even after a failed retry", async () => {
    const policy = { enabled: true, maxBytes: 64 * 1024, maxAgeMs: 5_000, maxRecordBytes: 16 * 1024 };
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      appendSpool(URL, "queued", body("old"), "offline", { dir, policy });
      const mark = { bootId: "oldWorker", durableAfterMs: 60_000 };
      await drainSpool(URL, async () => ({ outcome: "delivered", mark }), { dir, policy });
      reconcileSent(URL, null, { dir, policy });
      clock.mockReturnValue(now + 2_000);
      expect((await drainSpool(URL, async () => "retry", { dir, policy })).remaining).toBe(1);
      clock.mockReturnValue(now + policy.maxAgeMs + 1);
      expect((await drainSpool(URL, async () => "delivered", { dir, policy })).expired).toBe(1);
    } finally { clock.mockRestore(); }
  });

  it("replays an exact-fit recovery twice under a smaller limit after worker changes", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const at = new Date(start - policy.maxAgeMs + 500).toISOString();
      const target = spoolPaths(URL, dir);
      mkdirSync(dir, { recursive: true });
      const row = { v: 1, eventId: "tight", body: body("exact"), reason: "sent", attempts: 0, spooledAt: at };
      const line = JSON.stringify(row) + "\n";
      const size = Buffer.byteLength(line);
      writeFileSync(target.file, line);
      const small = { ...policy, maxBytes: size, maxRecordBytes: size - 1 };
      for (const bootId of ["oldWorker", "newWorker"]) {
        const result = await drainSpool(URL, async rec => {
          expect(rec.spooledAt).toBe(at);
          return { outcome: "delivered", mark: { bootId, durableAfterMs: 60_000 } };
        }, { dir, policy: small });
        expect(result).toMatchObject({ delivered: 1, remaining: 0, expired: 0 });
        expect(spoolSummary(URL, { dir, policy: small }).retainedBytes).toBeLessThanOrEqual(size);
        const held = readdirSync(dir).find(name => name.endsWith(".held.jsonl"));
        const [copy] = lines(join(dir, held!));
        expect(copy!.reason).toBe("held");
        // A v1 reader must have enough replacement credit to recreate its own envelope.
        expect(statSync(join(dir, held!)).size).toBe(size);
        clock.mockReturnValue(start + 1_000);
        expect(reconcileSent(URL, null, { dir, policy: small }).requeued).toBe(1);
      }
    } finally { clock.mockRestore(); }
  });

  it("sheds a legacy retry counter that exceeded the original replacement budget", async () => {
    const paths = spoolPaths(URL, dir);
    const mark = { bootId: "newWorker", durableAfterMs: 60_000 };
    const now = Date.now();
    const row = { eventId: "tight", body: body("retry"), reason: "held",
      spooledAt: new Date(now).toISOString(), at: now - 60_000 };
    const maxBytes = Buffer.byteLength(JSON.stringify(row) + "\n");
    const limits = { ...policy, maxBytes, maxRecordBytes: maxBytes - 1 };
    mkdirSync(dir, { recursive: true });
    // A v1 drainer always adds attempts when requeueing a failed replay.
    writeFileSync(paths.file, JSON.stringify({ ...row, attempts: 1 }) + "\n");
    const result = await drainSpool(URL, async () => ({ outcome: "duplicate", mark }), { dir, policy: limits });
    expect(result).toMatchObject({ duplicates: 1, remaining: 0 });
    expect(spoolSummary(URL, { dir, policy: limits }).retainedBytes).toBeLessThanOrEqual(maxBytes);
  });

  it("keeps the original spool time across a replay, lost process and second drain", async () => {
    const key = legacyTurnPromptId("proj", "ses_spool", "old");
    appendSpool(URL, key, { ...body("turn"), hookType: "prompt_submit", data: { turn_id: "old", prompt: "question" } },
      "offline", { dir, policy });
    const paths = spoolPaths(URL, dir);
    const at = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(paths.file, JSON.stringify({ ...lines(paths.file)[0], spooledAt: at }) + "\n");
    const mark = { bootId: "oldWorker", durableAfterMs: 60_000 };
    await drainSpool(URL, async () => ({ outcome: "duplicate", mark }), { dir, policy });
    expect(reconcileSent(URL, "newWorker", { dir, policy }).requeued).toBe(1);
    const seen: unknown[] = [];
    await drainSpool(URL, async rec => { seen.push(rec.body.spooledAt); return "delivered"; }, { dir, policy });
    expect(seen).toEqual([at]);
  });

  it("defers just the ambiguous prompt and keeps ordinary server failures retryable in order", async () => {
    for (const id of ["uncertain", "healthy", "offline", "later"]) appendSpool(URL, id, body(id), "timeout", { dir, policy });
    const seen: string[] = [];
    const result = await drainSpool(URL, async rec => {
      seen.push(rec.eventId);
      if (rec.eventId === "uncertain") return sendOutcome(503, JSON.stringify({
        status: "rejected", retryable: true, code: "ambiguous_prompt",
      }));
      return rec.eventId === "offline" ? sendOutcome(503, "{}") : "delivered";
    }, { dir, policy });
    expect(seen).toEqual(["uncertain", "healthy", "offline"]);
    expect(result).toMatchObject({ delivered: 1, remaining: 3 });
  });

  it("sends a spooled event id once even if it was spooled twice", async () => {
    appendSpool(URL, "evc_ffffffffffff", body("dup"), "timeout", { dir, policy });
    appendSpool(URL, "evc_ffffffffffff", body("dup"), "timeout", { dir, policy });
    let calls = 0;
    const result = await drainSpool(URL, async () => (calls++, "delivered"), { dir, policy });
    expect(calls).toBe(1);
    expect(result).toMatchObject({ delivered: 1, duplicates: 1 });
  });

  it("drops records older than the age limit instead of sending them", async () => {
    appendSpool(URL, "evc_gggggggggggg", body("old"), "timeout", { dir, policy });
    const paths = spoolPaths(URL, dir);
    const [rec] = lines(paths.file);
    writeFileSync(paths.file, JSON.stringify({ ...rec, spooledAt: new Date(Date.now() - 2 * 3600_000).toISOString() }) + "\n");
    let calls = 0;
    const result = await drainSpool(URL, async () => (calls++, "delivered"), { dir, policy });
    expect(calls).toBe(0);
    expect(result.expired).toBe(1);
  });

  it("keeps records appended while a drain is running", async () => {
    appendSpool(URL, "evc_hhhhhhhhhhh1", body("first"), "timeout", { dir, policy });
    const result = await drainSpool(
      URL,
      async () => {
        appendSpool(URL, "evc_hhhhhhhhhhh2", body("during"), "timeout", { dir, policy });
        return "retry";
      },
      { dir, policy },
    );
    expect(result.remaining).toBe(1);
    expect(lines(spoolPaths(URL, dir).file).map((r) => r.eventId).sort()).toEqual(["evc_hhhhhhhhhhh1", "evc_hhhhhhhhhhh2"]);
  });

  it("refuses a second concurrent drain", async () => {
    appendSpool(URL, "evc_iiiiiiiiiiii", body("one"), "timeout", { dir, policy });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const first = drainSpool(URL, async () => (await gate, "delivered"), { dir, policy });
    await new Promise((r) => setTimeout(r, 20));
    const second = await drainSpool(URL, async () => "delivered", { dir, policy });
    expect(second.skipped).toBe("locked");
    release();
    expect((await first).delivered).toBe(1);
  });

  it("commits a slow batch before its lease expires and resumes at the first unsent record", async () => {
    const mark = { bootId: "slowBoot", durableAfterMs: 240_000 };
    retainSent(URL, "accepted", body("accepted"), mark, { dir, policy });
    const ids = Array.from({ length: 13 }, (_, i) => `slow-${i}`);
    for (const id of ids) appendSpool(URL, id, body(id), "timeout", { dir, policy });
    const sent: string[] = [];
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const first = await drainSpool(URL, async rec => {
        sent.push(rec.eventId);
        now += 9500;
        return { outcome: "delivered", mark };
      }, { dir, policy, readCaptureStatus: async () => {
        now += 5000;
        return { capture: { durability: mark } };
      } });
      expect(first).toMatchObject({ delivered: 10, remaining: 3 });
      expect(lines(spoolPaths(URL, dir).file).map(r => r.eventId)).toEqual(ids.slice(10));
      expect(existsSync(spoolPaths(URL, dir).drainLock)).toBe(false);
    } finally {
      clock.mockRestore();
    }
    await drainSpool(URL, async rec => {
      sent.push(rec.eventId);
      return { outcome: "delivered", mark };
    }, { dir, policy });
    expect(sent).toEqual(ids);
    expect(spoolSummary(URL, { dir, policy })).toMatchObject({ records: 0, retained: 14 });
  });

  it("recovers records from a drain that crashed mid-way", async () => {
    appendSpool(URL, "evc_jjjjjjjjjjjj", body("orphan"), "timeout", { dir, policy });
    const paths = spoolPaths(URL, dir);
    const orphan = join(dir, `${paths.name}.draining-99999-1.jsonl`);
    writeFileSync(orphan, readFileSync(paths.file, "utf-8"));
    writeFileSync(paths.file, "");
    const old = new Date(Date.now() - 10 * 60_000);
    const { utimesSync } = await import("node:fs");
    utimesSync(orphan, old, old);
    const seen: string[] = [];
    await drainSpool(URL, async (rec) => (seen.push(rec.eventId), "delivered"), { dir, policy });
    expect(seen).toEqual(["evc_jjjjjjjjjjjj"]);
    expect(existsSync(orphan)).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a claimed file it cannot read and reports it",
    async () => {
      appendSpool(URL, "evc_kkkkkkkkkkkk", body("locked"), "timeout", { dir, policy });
      const paths = spoolPaths(URL, dir);
      const blocked = join(dir, `${paths.name}.draining-99998-1.jsonl`);
      writeFileSync(blocked, readFileSync(paths.file, "utf-8"));
      writeFileSync(paths.file, "");
      appendSpool(URL, "evc_llllllllllll", body("readable"), "timeout", { dir, policy });
      const { chmodSync } = await import("node:fs");
      const old = new Date(Date.now() - 10 * 60_000);
      utimesSync(blocked, old, old);
      chmodSync(blocked, 0o000);
      try {
        const seen: string[] = [];
        const result = await drainSpool(URL, async (rec) => (seen.push(rec.eventId), "delivered"), { dir, policy });
        expect(seen).toEqual(["evc_llllllllllll"]);
        expect(result).toMatchObject({ delivered: 1, unreadable: 1 });
        expect(existsSync(blocked)).toBe(true);
        expect(spoolSummary(URL, { dir, policy }).stats.lastDrainUnreadable).toBe(1);
        expect(spoolSummary(URL, { dir, policy }).unreadable).toBe(1);

        const fresh = new Date();
        utimesSync(blocked, fresh, fresh);
        appendSpool(URL, "evc_mmmmmmmmmmmm", body("later"), "timeout", { dir, policy });
        await drainSpool(URL, async () => "delivered", { dir, policy });
        const summary = spoolSummary(URL, { dir, policy });
        expect(summary.stats.lastDrainUnreadable).toBe(0);
        expect(summary.unreadable).toBe(1);

        chmodSync(blocked, 0o600);
        utimesSync(blocked, old, old);
        seen.length = 0;
        await drainSpool(URL, async (rec) => (seen.push(rec.eventId), "delivered"), { dir, policy });
        expect(seen).toEqual(["evc_kkkkkkkkkkkk"]);
        expect(existsSync(blocked)).toBe(false);
      } finally {
        if (existsSync(blocked)) chmodSync(blocked, 0o600);
      }
    },
  );
});

describe("capture spool retained claims", () => {
  let dir: string;
  const policy: SpoolPolicy = { enabled: true, maxBytes: 64 * 1024, maxAgeMs: 3600_000, maxRecordBytes: 16 * 1024 };

  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), "am-spool-claims-")), "capture-spool");
  });

  function writeClaim(name: string, content: string, ageMs: number): string {
    const paths = spoolPaths(URL, dir);
    mkdirSync(dir, { recursive: true });
    const claim = join(dir, `${paths.name}.draining-${name}.jsonl`);
    writeFileSync(claim, content);
    const at = new Date(Date.now() - ageMs);
    utimesSync(claim, at, at);
    return claim;
  }

  it("reports records waiting when only an eligible retained claim is left", () => {
    expect(spoolHasRecords(URL, dir)).toBe(false);
    const claim = writeClaim("99997-1", "", 0);
    writeFileSync(claim, `${JSON.stringify({ v: 1, eventId: "evc_nnnnnnnnnnnn", spooledAt: new Date().toISOString(), reason: "timeout", attempts: 0, body: body("n") })}\n`);
    expect(spoolHasRecords(URL, dir)).toBe(false);
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(claim, old, old);
    expect(spoolHasRecords(URL, dir)).toBe(true);
  });

  it("counts retained claim bytes against the spool size limit and keeps the claim", () => {
    const claim = writeClaim("99996-1", "x".repeat(policy.maxBytes - 100), 10 * 60_000);
    const result = appendSpool(URL, "evc_oooooooooooo", body("over"), "timeout", { dir, policy });
    expect(result).toEqual({ spooled: false, dropped: "full" });
    expect(existsSync(claim)).toBe(true);
    expect(existsSync(spoolPaths(URL, dir).file)).toBe(false);
  });

  it("keeps a delivered record's backup even when the claim being drained nearly fills the spool", async () => {
    const now = new Date().toISOString();
    const records = Array.from({ length: 6 }, (_, i) =>
      `${JSON.stringify({ v: 1, eventId: `evc_drn${String(i).padStart(9, "0")}`, spooledAt: now, reason: "timeout", attempts: 0, body: body(`d${i}`, { pad: "p".repeat(10 * 1024) }) })}\n`).join("");
    writeClaim("99995-1", records, 10 * 60_000);
    const kept: boolean[] = [];
    const result = await drainSpool(URL, async (rec) => {
      kept.push(retainSent(URL, rec.eventId, { hookType: "post_tool_use", sessionId: "ses_spool", marker: rec.eventId }, { bootId: "aaaaaaaaaaaaaaaaaaaaaaaa", durableAfterMs: 60_000 }, { dir, policy }));
      return "delivered";
    }, { dir, policy });
    expect(result.delivered).toBe(6);
    expect(kept).toEqual([true, true, true, true, true, true]);
  });

  it("counts a claim no drain is reading against the limit for sent backups", () => {
    writeClaim("99996-1", "x".repeat(60 * 1024), 10 * 60_000);
    let kept = 0;
    for (let i = 0; i < 20; i++) {
      if (retainSent(URL, `evc_u${String(i).padStart(11, "0")}`, body(`u${i}`), { bootId: "aaaaaaaaaaaaaaaaaaaaaaaa", durableAfterMs: 60_000 }, { dir, policy })) kept++;
    }
    const held = readdirSync(dir).reduce((n, f) => n + statSync(join(dir, f)).size, 0);
    expect(kept).toBeLessThan(20);
    expect(held).toBeLessThanOrEqual(policy.maxBytes + 1024);
  });

  it("reserves only the queued line for replacement, never a fresh write during its send", async () => {
    const eventId = "evc_claim0000001";
    const mark = { bootId: "claimBoot", durableAfterMs: 60_000 };
    const large = { ...policy, maxBytes: 512 * 1024, maxRecordBytes: 128 * 1024 };
    appendSpool(URL, eventId, body("oversized", { pad: "p".repeat(70 * 1024) }), "timeout", { dir, policy: large });
    let saved: boolean | undefined;
    const result = await drainSpool(URL, async () => {
      saved = retainSent(URL, eventId, body("unrelated"), mark, { dir, policy });
      return { outcome: "delivered", mark };
    }, { dir, policy });
    expect(saved).toBe(false);
    expect(result).toMatchObject({ delivered: 1, remaining: 0 });
    expect(spoolSummary(URL, { dir, policy })).toMatchObject({ records: 0, retained: 1 });
  });

  it.each(["replaced claim", "expired lock", "replaced lock"])("stops a stale drain after a %s", async race => {
    const paths = spoolPaths(URL, dir);
    const rec = { v: 1, eventId: "evc_stale0000001", spooledAt: new Date().toISOString(), reason: "offline", attempts: 0, body: body("stale") };
    const claim = writeClaim("old", JSON.stringify(rec) + "\n", 10 * 60_000);
    const result = await drainSpool(URL, async () => {
      if (race === "expired lock") utimesSync(paths.drainLock, 0, 0);
      else if (race === "replaced lock") writeFileSync(paths.drainLock, "new owner\n");
      else writeFileSync(claim, JSON.stringify({ ...rec, eventId: "different" }) + "\n");
      return { outcome: "delivered", mark: { bootId: "claimBoot", durableAfterMs: 60_000 } };
    }, { dir, policy });
    expect(result.error).toContain("claim changed");
    expect(lines(claim)[0]!.eventId).toBe(race === "replaced claim" ? "different" : rec.eventId);
    if (race === "replaced lock") expect(readFileSync(paths.drainLock, "utf8")).toBe("new owner\n");
    expect(spoolSummary(URL, { dir, policy }).retained).toBe(0);
  });

  it("keeps sent backups when evicting them cannot make room for the new record", () => {
    writeClaim("99994-1", "x".repeat(59 * 1024), 10 * 60_000);
    let sentBytes = 0;
    for (let i = 0; sentBytes < 4 * 1024; i++) {
      expect(retainSent(URL, `evc_q${String(i).padStart(11, "0")}`, body(`q${i}`), { bootId: "aaaaaaaaaaaaaaaaaaaaaaaa", durableAfterMs: 60_000 }, { dir, policy })).toBe(true);
      sentBytes = readdirSync(dir).filter((f) => f.includes(".sent-")).reduce((n, f) => n + statSync(join(dir, f)).size, 0);
    }
    const result = appendSpool(URL, "evc_qqqqqqqqqqqq", body("big", { pad: "y".repeat(5 * 1024) }), "timeout", { dir, policy });
    expect(result).toEqual({ spooled: false, dropped: "full" });
    const after = readdirSync(dir).filter((f) => f.includes(".sent-")).reduce((n, f) => n + statSync(join(dir, f)).size, 0);
    expect(after).toBe(sentBytes);
  });

  it("prunes expired live records when retained claims cause the overflow", () => {
    writeClaim("99993-1", "x".repeat(60 * 1024), 10 * 60_000);
    const old = new Date(Date.now() - 2 * policy.maxAgeMs).toISOString();
    const expired = Array.from({ length: 3 }, (_, i) =>
      `${JSON.stringify({ v: 1, eventId: `evc_exp${String(i).padStart(9, "0")}`, spooledAt: old, reason: "timeout", attempts: 0, body: body(`e${i}`, { pad: "z".repeat(800) }) })}\n`).join("");
    writeFileSync(spoolPaths(URL, dir).file, expired);
    const result = appendSpool(URL, "evc_rrrrrrrrrrrr", body("fresh", { pad: "w".repeat(1500) }), "timeout", { dir, policy });
    expect(result).toEqual({ spooled: true });
    expect(lines(spoolPaths(URL, dir).file).map((r) => r.eventId)).toEqual(["evc_rrrrrrrrrrrr"]);
  });
});

describe("capture spool retention until durable", () => {
  let dir: string;
  const policy: SpoolPolicy = { enabled: true, maxBytes: 64 * 1024, maxAgeMs: 3600_000, maxRecordBytes: 16 * 1024 };
  const BOOT_A = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const BOOT_B = "bbbbbbbbbbbbbbbbbbbbbbbb";

  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), "am-spool-")), "capture-spool");
  });

  function sentFiles(): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => f.includes(".sent-"));
  }

  it("keeps an over-budget copy through an offline interval until a surviving boot confirms it", async () => {
    const large = { ...policy, maxBytes: 512 * 1024, maxRecordBytes: 128 * 1024 };
    const image = "x".repeat(70 * 1024);
    appendSpool(URL, "image", body("image", { image_data: image }), "unreachable", { dir, policy: large });
    const mark = { bootId: BOOT_A, durableAfterMs: 60_000 };
    await drainSpool(URL, async () => ({ outcome: "delivered", mark }), { dir, policy });
    expect(spoolSummary(URL, { dir, policy }).retainedBytes).toBeGreaterThan(policy.maxBytes);
    const fresh = () => appendSpool(URL, "fresh", body("offline", { pad: "p".repeat(1024) }), "timeout", { dir, policy });
    expect(fresh()).toEqual({ spooled: false, dropped: "full" });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 62_000);
    try {
      expect(fresh()).toEqual({ spooled: false, dropped: "full" });
      expect(spoolSummary(URL, { dir, policy })).toMatchObject({ retained: 1, stats: { dropped: 2, lastDropReason: "full" } });
      expect(reconcileSent(URL, BOOT_B, { dir, policy })).toEqual({ released: 0, requeued: 1 });
      const replayed: SpoolRecord[] = [];
      await drainSpool(URL, async rec => {
        replayed.push(rec);
        return { outcome: "delivered", mark: { ...mark, bootId: BOOT_B } };
      }, { dir, policy });
      expect(replayed).toMatchObject([{ eventId: "image", body: { data: { image_data: image } } }]);
      expect(reconcileSent(URL, BOOT_B, { dir, policy }).released).toBe(0);
      expect(reconcileSent(URL, BOOT_B, { dir, policy, now: Date.now() + 62_000 }).released).toBe(1);
      expect(fresh().spooled).toBe(true);
      expect(spoolSummary(URL, { dir, policy })).toMatchObject({ records: 1, retained: 0 });
    } finally {
      clock.mockRestore();
    }
  });

  it("protects an oversized recovery copy when an offline writer restores the larger limit", async () => {
    const large = { ...policy, maxBytes: 512 * 1024, maxRecordBytes: 128 * 1024 };
    const image = "i".repeat(70 * 1024);
    const mark = { bootId: BOOT_A, durableAfterMs: 60_000 };
    appendSpool(URL, "image", body("image", { image_data: image }), "unreachable", { dir, policy: large });
    await drainSpool(URL, async () => ({ outcome: "delivered", mark }), { dir, policy });

    const append = (id: string, kb: number) =>
      appendSpool(URL, id, body(id, { pad: "x".repeat(kb * 1024) }), "offline", { dir, policy: large });
    for (let i = 0; i < 4; i++) expect(append(`pending-${i}`, 100).spooled).toBe(true);
    expect(append("pressure", 60)).toEqual({ spooled: false, dropped: "full" });
    expect(reconcileSent(URL, BOOT_B, { dir, policy: large }).requeued).toBe(1);
    const replayed: SpoolRecord[] = [];
    await drainSpool(URL, async rec => {
      replayed.push(rec);
      return { outcome: "delivered", mark: { ...mark, bootId: BOOT_B } };
    }, { dir, policy: large, maxRecords: 1 });
    expect(replayed).toMatchObject([{ eventId: "image", body: { data: { image_data: image } } }]);
    expect(append("pressure", 60)).toEqual({ spooled: false, dropped: "full" });
    expect(reconcileSent(URL, BOOT_B, { dir, policy: large, now: Date.now() + 62_000 }).released).toBe(1);
    expect(append("after-checkpoint", 60).spooled).toBe(true);
  });

  it.each(["first", "last"])("can evict ordinary copies from the same drain with the protected image %s", async position => {
    const large = { ...policy, maxBytes: 512 * 1024, maxRecordBytes: 128 * 1024 };
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const ids = position === "first" ? ["image", "ordinary"] : ["ordinary", "image"];
      for (const id of ids) {
        const data = id === "image" ? { image_data: "i".repeat(70 * 1024) } : { pad: "p".repeat(14 * 1024) };
        expect(appendSpool(URL, id, body(id, data), "offline", { dir, policy: large }).spooled).toBe(true);
      }
      const mark = { bootId: BOOT_A, durableAfterMs: 60_000 };
      const result = await drainSpool(URL, async () => ({ outcome: "delivered", mark }), { dir, policy });
      expect(result.delivered).toBe(2);
      // A downgraded writer treats every segment it recognizes as evictable.
      const legacy = sentFiles().filter(file => /\.sent-[A-Za-z0-9]{8,64}-\d+\.jsonl$/.test(file));
      expect(legacy.flatMap(file => lines(join(dir, file))).map(r => r.eventId)).toEqual(["ordinary"]);
      expect(reconcileSent(URL, BOOT_A, { dir, policy, now: now + 59_999 }).released).toBe(0);
      const append = (id: string, kb: number) =>
        appendSpool(URL, id, body(id, { pad: "x".repeat(kb * 1024) }), "offline", { dir, policy: large });
      for (let i = 0; i < 4; i++) expect(append(`pending-${i}`, 105).spooled).toBe(true);
      expect(append("fresh", 10).spooled).toBe(true);
      expect(spoolSummary(URL, { dir, policy: large })).toMatchObject({ retained: 1, records: 5 });
      expect(lines(join(dir, sentFiles()[0]!)).map(r => r.eventId)).toEqual(["image"]);
      expect(reconcileSent(URL, BOOT_A, { dir, policy: large, now: now + 61_000 }).released).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("does not evict a replacement while the drain still holds its original", async () => {
    for (const id of ["first", "second", "third"]) {
      appendSpool(URL, id, body(id, { pad: "x".repeat(13000) }), "timeout", { dir, policy });
    }
    const fresh = () => appendSpool(URL, "fresh", body("fresh", { pad: "p".repeat(15000) }), "timeout", { dir, policy });
    let during;
    await drainSpool(URL, async rec => {
      if (rec.eventId === "first") return { outcome: "delivered", mark: { bootId: BOOT_A, durableAfterMs: 60_000 } };
      during = fresh();
      return "retry";
    }, { dir, policy });
    expect(during).toEqual({ spooled: false, dropped: "full" });
    expect(fresh().spooled).toBe(true);
    expect(spoolSummary(URL, { dir, policy })).toMatchObject({ records: 3, retained: 1 });
  });

  it("protects an oversized line during a partial drain and past its deadline without confirmation", async () => {
    const larger = { ...policy, maxBytes: 128 * 1024, maxRecordBytes: 32 * 1024 };
    const image = "i".repeat(20 * 1024);
    appendSpool(URL, "image", body("image", { image_data: image }), "unreachable", { dir, policy: larger });
    appendSpool(URL, "tail", body("tail", { pad: "t".repeat(13000) }), "unreachable", { dir, policy });
    const append = (id: string) => appendSpool(URL, id, body(id, { pad: "p".repeat(15000) }), "timeout", { dir, policy });
    let during;
    const result = await drainSpool(URL, async rec => {
      if (rec.eventId === "image") return { outcome: "delivered", mark: { bootId: BOOT_A, durableAfterMs: 60_000 } };
      during = append("during");
      return "retry";
    }, { dir, policy });
    expect(result).toMatchObject({ delivered: 1, remaining: 1 });
    expect(during).toEqual({ spooled: false, dropped: "full" });
    expect(append("first").spooled).toBe(true);
    expect(append("second").spooled).toBe(true);
    expect(append("pressure")).toEqual({ spooled: false, dropped: "full" });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 62_000);
    try {
      expect(append("offline")).toEqual({ spooled: false, dropped: "full" });
    } finally {
      clock.mockRestore();
    }
    expect(reconcileSent(URL, BOOT_B, { dir, policy }).requeued).toBe(1);
    const replayed: SpoolRecord[] = [];
    await drainSpool(URL, async rec => (replayed.push(rec), "delivered"), { dir, policy });
    expect(replayed.map(r => r.eventId)).toEqual(["image", "tail", "first", "second"]);
    expect(replayed[0]!.body.data).toMatchObject({ image_data: image });
  });

  it("reads the durability mark from a response and ignores responses without one", () => {
    expect(parseSentMark({ status: "accepted", bootId: BOOT_A, durableAfterMs: 3500 })).toEqual({ bootId: BOOT_A, durableAfterMs: 3500 });
    expect(parseSentMark({ status: "accepted" })).toBeNull();
    expect(parseSentMark({ bootId: "../etc", durableAfterMs: 1 })).toBeNull();
    expect(parseSentMark({ bootId: BOOT_A, durableAfterMs: -1 })).toBeNull();
    expect(parseSentMark({ bootId: BOOT_A, durableAfterMs: 1e12 })!.durableAfterMs).toBe(61 * 60_000);
    expect(parseSentMark(null)).toBeNull();
  });

  it("keeps a sent record until the window passes, then releases it without sending", async () => {
    const now = 1_700_000_000_000;
    expect(retainSent(URL, "evc_keep00000001", body("kept"), { bootId: BOOT_A, durableAfterMs: 3500 }, { dir, policy, now })).toBe(true);
    expect(sentFiles()).toHaveLength(1);
    expect(spoolSummary(URL, { dir, policy })).toMatchObject({ records: 0, retained: 1 });
    expect(reconcileSent(URL, BOOT_A, { dir, policy, now: now + 1000 })).toEqual({ released: 0, requeued: 0 });
    expect(sentFiles()).toHaveLength(1);
    expect(reconcileSent(URL, BOOT_A, { dir, policy, now: now + 5000 })).toEqual({ released: 1, requeued: 0 });
    expect(sentFiles()).toHaveLength(0);
    let calls = 0;
    await drainSpool(URL, async () => (calls++, "delivered"), { dir, policy });
    expect(calls).toBe(0);
  });

  it("retains a capture through the longest supported state flush interval", () => {
    const now = 1_700_000_000_000;
    const mark = parseSentMark({ bootId: BOOT_A, durableAfterMs: 3_600_000 + 1500 })!;
    expect(retainSent(URL, "evc_slowflush001", body("slow-flush"), mark, { dir, policy, now })).toBe(true);
    expect(reconcileSent(URL, BOOT_A, { dir, policy, now: now + 600_000 })).toEqual({ released: 0, requeued: 0 });
    expect(reconcileSent(URL, BOOT_A, { dir, policy, now: now + 3_600_000 })).toEqual({ released: 0, requeued: 0 });
    expect(reconcileSent(URL, BOOT_A, { dir, policy, now: now + 3_602_000 })).toEqual({ released: 1, requeued: 0 });
  });

  it("re-sends a kept record with the same event id once the server restarted", async () => {
    const now = Date.now();
    retainSent(URL, "evc_restart00001", body("before-restart"), { bootId: BOOT_A, durableAfterMs: 60_000 }, { dir, policy, now });
    expect(reconcileSent(URL, BOOT_B, { dir, policy, now })).toEqual({ released: 0, requeued: 1 });
    expect(sentFiles()).toHaveLength(0);
    const sent: SpoolRecord[] = [];
    const result = await drainSpool(URL, async (rec) => (sent.push(rec), "duplicate"), { dir, policy });
    expect(result).toMatchObject({ claimed: 1, duplicates: 1, remaining: 0 });
    expect(sent.map((r) => r.eventId)).toEqual(["evc_restart00001"]);
    expect((sent[0]!.body.data as Record<string, unknown>).tool_output).toBe("before-restart");
  });

  it("does nothing when the spool is disabled", () => {
    const off = { ...policy, enabled: false };
    expect(retainSent(URL, "evc_off000000001", body("off"), { bootId: BOOT_A, durableAfterMs: 0 }, { dir, policy: off })).toBe(false);
    expect(reconcileSent(URL, BOOT_B, { dir, policy: off })).toEqual({ released: 0, requeued: 0 });
    expect(existsSync(dir)).toBe(false);
  });

  it("keeps kept records inside the spool byte limit and gives way to unsent records", () => {
    let retained = 0;
    for (let i = 0; i < 400; i++) {
      if (retainSent(URL, `evc_r${String(i).padStart(11, "0")}`, body(`r${i}`), { bootId: BOOT_A, durableAfterMs: 60_000 }, { dir, policy })) retained++;
    }
    expect(retained).toBeGreaterThan(0);
    expect(retained).toBeLessThan(400);
    const before = spoolSummary(URL, { dir, policy });
    expect(before.retainedBytes).toBeLessThanOrEqual(policy.maxBytes);
    expect(appendSpool(URL, "evc_unsent000001", body("unsent"), "unreachable", { dir, policy }).spooled).toBe(true);
    const after = spoolSummary(URL, { dir, policy });
    expect(after.records).toBe(1);
    expect(after.retained).toBeLessThan(before.retained);
    expect(after.bytes + after.retainedBytes).toBeLessThanOrEqual(policy.maxBytes);
  });

  it("keeps ineligible records queued without spending the batch on them", async () => {
    const url = "http://localhost:4899";
    for (let i = 0; i < 5; i++) appendSpool(url, `blocked-${i}`, { sessionId: "blocked" }, "offline", { dir });
    for (let i = 0; i < 3; i++) appendSpool(url, `open-${i}`, { sessionId: "open" }, "offline", { dir });
    const sent: string[] = [];
    const drain = () => drainSpool(url, async record => { sent.push(record.eventId); return "delivered"; }, {
      dir, maxRecords: 2, eligible: async record => record.body.sessionId !== "blocked",
    });
    const first = await drain();
    expect(first).toMatchObject({ delivered: 2, remaining: 6 });
    expect(first.error).toBeUndefined();
    await drain();
    expect(sent).toEqual(["open-0", "open-1", "open-2"]);
    expect(lines(spoolPaths(url, dir).file).map(record => record.eventId)).toEqual([0, 1, 2, 3, 4].map(i => `blocked-${i}`));
  });
});
