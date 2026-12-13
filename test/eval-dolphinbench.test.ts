import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { azureOrigin, parseDolphinArgs, retrievedHistory, superviseDolphinWorker } from "../eval/runner/dolphinbench.js";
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

  it("accepts a shared Azure resource origin but rejects insecure URLs and embedded secrets", () => {
    expect(azureOrigin("https://benchmark.openai.azure.com/")).toBe("https://benchmark.openai.azure.com");
    for (const url of ["http://example.com", "https://user:pass@example.com", "https://example.com/openai/v1",
      "https://example.com?api-key=secret", "https://example.com/#fragment"]) {
      expect(() => azureOrigin(url)).toThrow("must be an HTTPS resource origin");
    }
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
