import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { evidenceAdapter } from "../eval/runner/adapters/evidence.js";
import { azureOrigin, parseDolphinArgs, retrievedHistory, superviseDolphinWorker } from "../eval/runner/dolphinbench.js";
import { countInput } from "../eval/runner/qa/compact-text.js";
import { packHistory } from "../eval/runner/qa/dolphinbench/history.js";
import { calendarEvidence } from "../eval/runner/qa/dolphinbench/calendar.js";
import { ensureEngine } from "../eval/runner/qa/dolphinbench/release.js";
import { III_PINNED_VERSION } from "../src/version.js";

describe("DolphinBench runner", () => {
  it.skipIf(process.platform === "win32")("stops the worker and aborts sandbox work on a parent-only signal", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], { stdio: "ignore" });
    const exited = once(child, "exit");
    const worker = superviseDolphinWorker(child);
    try {
      process.emit("SIGTERM", "SIGTERM");
      expect(worker.interruptedBy).toBe("SIGTERM");
      expect(worker.signal.aborted).toBe(true);
      expect(await exited).toEqual([null, "SIGTERM"]);
    } finally {
      worker.terminate();
      worker.dispose();
    }
  });

  it.skipIf(process.platform === "win32")("uses cached pinned iii instead of a stale default, but respects overrides", () => {
    const temporary = mkdtempSync(join(tmpdir(), "dolphinbench-engine-"));
    const writeEngine = (path: string, version: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "#!/bin/sh\necho " + version + "\n", { mode: 0o755 });
    };
    const defaultEngine = join(temporary, ".agentmemory/bin/iii");
    const cache = join(temporary, "cache");
    const cachedEngine = join(cache, "iii-" + III_PINNED_VERSION, "iii");
    try {
      vi.stubEnv("HOME", temporary);
      vi.stubEnv("AGENTMEMORY_EVAL_III", undefined);
      writeEngine(defaultEngine, III_PINNED_VERSION);
      writeEngine(cachedEngine, III_PINNED_VERSION);
      ensureEngine(cache);
      expect(process.env.AGENTMEMORY_EVAL_III).toBeUndefined();

      writeEngine(defaultEngine, "0.24.0");
      ensureEngine(cache);
      expect(process.env.AGENTMEMORY_EVAL_III).toBe(cachedEngine);

      vi.stubEnv("AGENTMEMORY_EVAL_III", defaultEngine);
      ensureEngine(cache);
      expect(process.env.AGENTMEMORY_EVAL_III).toBe(defaultEngine);
    } finally {
      vi.unstubAllEnvs();
      rmSync(temporary, { recursive: true, force: true });
    }
  });

  it("runs the full pinned suite by default and explicitly selects keyless smoke", () => {
    expect(parseDolphinArgs([])).toEqual({ smoke: false, k: 10, out: undefined });
    expect(parseDolphinArgs(["--smoke", "--k", "5", "--out", "eval/reports/example"])).toEqual({
      smoke: true, k: 5, out: "eval/reports/example",
    });
    for (const k of ["0", "1.5", "101", "not-a-number"]) {
      expect(() => parseDolphinArgs(["--k", k])).toThrow("--k must be an integer");
    }
  });

  it("selects complete messages in rank order and measures the chronological JSON lines", () => {
    const later = { id: "b", content: "two\nlines \"quoted\" 東京", timestamp: "2026-08-06", rank: 1, score: .9 };
    const huge = { ...later, id: "long", content: "long message ".repeat(1024), rank: 2 };
    const earlier = { ...later, id: "a", content: "🙂 first", timestamp: "2026-08-05", rank: 3 };
    const last = { ...earlier, id: "c", content: "same day", rank: 4 };
    const hits = [later, huge, earlier, last];
    const text = [earlier, last, later].map(hit =>
      JSON.stringify({ date: hit.timestamp, message: hit.content }) + "\n").join("");
    const limit = countInput(text);
    expect(packHistory(hits, limit)).toEqual({
      items: [earlier, last, later],
      history: { tokens: limit, limit, sha256: createHash("sha256").update(text).digest("hex") },
    });
    expect(packHistory(hits, limit - 1).items).toEqual([earlier, later]);
    expect(hits.map(hit => hit.id)).toEqual(["b", "long", "a", "c"]);
  });

  it("uses lossless ISO timestamps to backfill without displacing shorter matches", () => {
    const hits = [
      { timestamp: "2026-10-07T04:05:06-03:30", content: "/東京\n\"first\" <|endoftext|>" },
      { timestamp: "2026-06-03T01:00:00+05:45", content: "🙂 " + "longer ".repeat(12) },
      { timestamp: "2026-06-02T00:00:00+00:00", content: "last" },
      { timestamp: "2026-06-01", content: "////\n日本語" },
    ].map((row, i) => ({ ...row, id: String(i), rank: i + 1, score: 1 }));
    const line = (row: { timestamp?: string; content: string }) => JSON.stringify({ date: row.timestamp, message: row.content }) + "\n";
    const full = hits.map(line).join("");
    let gained = false;
    for (let limit = 1; limit <= countInput(full); limit++) {
      const original: string[] = [];
      let used = 0;
      for (const hit of hits) {
        const cost = countInput(line(hit));
        if (used + cost <= limit) {
          original.push(hit.id);
          used += cost;
        }
      }
      const { items, history } = packHistory(hits, limit);
      expect(items.map(hit => hit.id)).toEqual(expect.arrayContaining(original));
      gained ||= items.length > original.length;
      const text = items.map(line).join("");
      expect(history).toEqual({ limit, tokens: countInput(text), sha256: createHash("sha256").update(text).digest("hex") });
      expect(history.tokens).toBeLessThanOrEqual(limit);
    }
    expect(gained).toBe(true);
    expect(packHistory(hits, countInput(full)).items.map(hit => hit.timestamp)).toEqual([
      "2026-06-01", "20260602T000000+0000", "20260603T010000+0545", "20261007T040506-0330",
    ]);
    expect(hits.map(line).join("")).toBe(full);
  });

  it("accepts empty selections and rejects invalid history budgets", () => {
    expect(parseDolphinArgs(["--history-tokens", "4950", "--retrieval-only"])).toMatchObject({
      k: 10, historyTokens: 4950, retrievalOnly: true,
    });
    for (const value of ["0", "1.25", "NaN", "9007199254740992"]) {
      expect(() => parseDolphinArgs(["--history-tokens", value])).toThrow(/positive integer/);
      expect(() => packHistory([], Number(value))).toThrow(/token budget/);
    }
    const row = { id: "a", content: "<|endoftext|>", rank: 1, score: 1 };
    expect(packHistory([row], 1)).toEqual({
      items: [], history: { limit: 1, tokens: 0, sha256: createHash("sha256").digest("hex") },
    });
    expect(packHistory([row], 64).items).toEqual([row]);
  });

  it("accepts a shared Azure resource origin but rejects insecure URLs and embedded secrets", () => {
    expect(azureOrigin("https://benchmark.openai.azure.com/")).toBe("https://benchmark.openai.azure.com");
    for (const url of ["http://example.com", "https://user:pass@example.com", "https://example.com/openai/v1",
      "https://example.com?api-key=secret", "https://example.com/#fragment"]) {
      expect(() => azureOrigin(url)).toThrow("must be an HTTPS resource origin");
    }
  });

  it("finds local month names without treating clock digits or quoted headers as source dates", async () => {
    expect(parseDolphinArgs(["--adapter", "evidence-calendar", "--retrieval-only"])).toMatchObject({
      mode: "evidence-calendar", retrievalOnly: true, k: 10,
    });
    const sessions = [
      { id: "october", timestamp: "2024-09-30T23:45:00-07:00", content: "Booking confirmed" },
      { id: "september", timestamp: "2024-10-01T00:15:00-07:00", content: "Booking confirmed" },
      { id: "missing", content: "Booking confirmed" },
      { id: "invalid", timestamp: "2024-09-31", content: "Booking confirmed" },
      { id: "clock", timestamp: "2024-11-05T11:09:00-07:00", content: "Booking confirmed" },
      { id: "quoted", content: "[Source session date: 2024-09-17]\nBooking confirmed" },
    ];
    const corpus = new Map(sessions.map(s => [s.id, s]));
    const index = await calendarEvidence.init(sessions);
    for (const month of ["September", "Sep"]) {
      const hits = await calendarEvidence.query(month, index, 10);
      expect(hits.map(hit => hit.sessionId)).toEqual(["october"]);
      expect(retrievedHistory(hits, corpus)).toEqual([{
        id: "october", timestamp: "2024-09-30T23:45:00-07:00", content: "Booking confirmed", rank: 1, score: hits[0].score,
      }]);
    }
    expect((await calendarEvidence.query("October booking", index, 1)).map(r => r.sessionId)).toEqual(["september"]);
  });

  it("resolves named and numeric dates against the local day and year", async () => {
    const index = await calendarEvidence.init([
      { id: "prior", timestamp: "2023-09-03T08:00:00+02:00", content: "Design review" },
      { id: "near", timestamp: "2024-09-02T08:00:00+02:00", content: "Design review" },
      { id: "exact", timestamp: "2024-09-03T00:05:00+02:00", content: "Design review final venue and accessibility checklist" },
      { id: "report", content: "Monthly revenue report" },
      { id: "invoice", content: "Invoice ready for payment" },
    ]);
    for (const date of ["3 September 2024", "Sept. 3rd, 2024", "2024-09-03", "Sept 3 (2024-09-03)"]) {
      for (const depth of [1, 2]) {
        const hits = await calendarEvidence.query("Design review on " + date, index, depth);
        expect(hits[0].sessionId).toBe("exact");
      }
    }
  });

  it("uses adjacent lexical hits without indexing aliases or changing the requested depth", async () => {
    const sessions = ["01", "15", "16", "17"].map(day => ({
      id: day, timestamp: "2024-03-" + day, content: "Invoice ready",
    }));
    const index = await calendarEvidence.init(sessions);
    expect(await calendarEvidence.query("March", index, 4)).toHaveLength(4);
    expect(await evidenceAdapter.query("March", index, 4)).toEqual([]);
    const ids = async (adapter: typeof evidenceAdapter) => (await adapter.query("Invoice", index, 3)).map(hit => hit.sessionId);
    expect(await ids(calendarEvidence)).toEqual(["15", "16", "17"]);
    expect(await ids(evidenceAdapter)).toEqual(["01", "15", "16"]);
  });

  it("preserves lexical rankings when there is no calendar evidence", async () => {
    const index = await calendarEvidence.init([
      { id: "summer", timestamp: "2024-05-09", content: "Renew the pass" },
      { id: "spring", timestamp: "2024-03-17", content: "Renew the pass" },
    ]);
    const query = "May I renew the pass?";
    expect(await calendarEvidence.query(query, index, 2)).toEqual(await evidenceAdapter.query(query, index, 2));
  });

  it.each([
    ["Locate Orion notes", "ORION notes", "Orion notes"],
    ["Find sample-box", "sample box", "sample-box"],
    ["Confirm shipment on April 4, 2025", "Shipment on Apr. 3rd, 2025", "Shipment on Apr. 4th, 2025"],
  ])("keeps exact wording in a single bounded search for %s", async (query, other, exact) => {
    const index = await calendarEvidence.init([
      { id: "other", content: other }, { id: "exact", content: exact },
    ]);
    const search = vi.spyOn(index, "search");
    const hits = await calendarEvidence.query(query, index, 1);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith(query, 6);
    expect(hits.map(hit => hit.sessionId)).toEqual(["exact"]);
  });

  it("excludes partial names and conflicting years from the exact match boost", async () => {
    const index = await calendarEvidence.init([{ id: "old", content: "Invoice for Annette on April 4, 2023" }]);
    const query = "Find Ann invoice for April 4, 2025";
    expect(await calendarEvidence.query(query, index, 1)).toEqual(await evidenceAdapter.query(query, index, 1));
  });

  it("returns original history content in retrieval order without trusting adapter snippets", () => {
    const one = { id: "000001", timestamp: "2023-01-01", content: "First" };
    const two = { id: "000002", timestamp: "2023-01-02", content: "Second" };
    const corpus = new Map([[one.id, one], [two.id, two]]);
    expect(retrievedHistory([{ sessionId: two.id, score: 0.9, content: "Truncated" }, { sessionId: one.id, score: 0.4 }], corpus))
      .toEqual([{ ...two, rank: 1, score: 0.9 }, { ...one, rank: 2, score: 0.4 }]);
    expect(() => retrievedHistory([{ sessionId: "not-in-this-persona", score: 1 }], corpus)).toThrow("invalid retrieval");
    expect(() => retrievedHistory([{ sessionId: one.id, score: NaN }], corpus)).toThrow("invalid retrieval");
  });
});
