import { describe, expect, it } from "vitest";
import { azureOrigin, parseDolphinArgs, retrievedHistory } from "../eval/runner/dolphinbench.js";

describe("DolphinBench runner", () => {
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
