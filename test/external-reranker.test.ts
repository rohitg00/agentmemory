import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HybridSearchResult } from "../src/types.js";

function result(id: string, combinedScore = 0.5, narrative = ""): HybridSearchResult {
  return {
    observation: {
      id,
      title: id,
      narrative,
      sessionId: "session",
      timestamp: "2026-01-01T00:00:00Z",
      type: "other",
      facts: [],
      concepts: [],
      files: [],
      importance: 5,
    },
    bm25Score: 0.3,
    vectorScore: 0.4,
    graphScore: 0,
    combinedScore,
    sessionId: "session",
  };
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const ENV_KEYS = [
  "RERANK_PROVIDER",
  "RERANK_URL",
  "RERANK_API_KEY",
  "RERANK_MODEL",
  "RERANK_TIMEOUT_MS",
] as const;

function setHttpConfig(url = "https://rerank.example/v1/rerank"): void {
  process.env.RERANK_PROVIDER = "http";
  process.env.RERANK_URL = url;
  process.env.RERANK_API_KEY = "test-key";
  process.env.RERANK_MODEL = "test-rerank";
}

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) delete process.env[key];
});

describe("HTTP reranker", () => {
  it("sorts the candidate window by remote relevance and keeps the tail", async () => {
    setHttpConfig();
    const fetchMock = vi.fn(async () => response({
      output: {
        results: [
          { index: 1, relevance_score: 0.9 },
          { index: 0, relevance_score: 0.1 },
          { index: 2, relevance_score: 0.5 },
        ],
      },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const { rerank, isRerankerAvailable } = await import("../src/state/reranker.js");
    const input = [result("a", 0.9), result("b", 0.1), result("c", 0.5), result("tail", 0.2)];
    const output = await rerank("query", input, 3);

    expect(output.map((item) => [item.observation.id, item.rerankScore, item.combinedScore, item.rerankPosition]))
      .toEqual([["b", 0.9, 0.1, 1], ["c", 0.5, 0.5, 2], ["a", 0.1, 0.9, 3], ["tail", undefined, 0.2, undefined]]);
    expect(isRerankerAvailable()).toBe(true);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://rerank.example/v1/rerank");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
    expect(JSON.parse(String(init.body))).toEqual({
      model: "test-rerank",
      input: { query: "query", documents: ["a", "b", "c"] },
      parameters: { return_documents: false, top_n: 3 },
    });
  });

  it("accepts top-level results with score fields", async () => {
    setHttpConfig();
    vi.stubGlobal("fetch", vi.fn(async () => response({
      results: [
        { index: 0, score: 0.2 },
        { index: 1, score: 0.8 },
      ],
    })));

    const { rerank } = await import("../src/state/reranker.js");
    const output = await rerank("query", [result("a"), result("b")]);
    expect(output.map((item) => item.observation.id)).toEqual(["b", "a"]);
  });

  it("keeps hybrid ordering when the remote call fails or returns incomplete scores", async () => {
    setHttpConfig();
    const input = [result("a"), result("b")];

    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    const { rerank } = await import("../src/state/reranker.js");
    expect(await rerank("query", input)).toBe(input);

    vi.stubGlobal("fetch", vi.fn(async () => response({ output: { results: [{ index: 0, relevance_score: 1 }] } })));
    expect(await rerank("query", input)).toBe(input);

    vi.stubGlobal("fetch", vi.fn(async () => response({ error: "bad request" }, 400)));
    expect(await rerank("query", input)).toBe(input);
  });

  it("does not call the remote API when the configuration is incomplete", async () => {
    process.env.RERANK_PROVIDER = "http";
    process.env.RERANK_URL = "https://rerank.example/v1/rerank";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { rerank, isRerankerAvailable } = await import("../src/state/reranker.js");
    const input = [result("a")];
    expect(await rerank("query", input)).toBe(input);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(isRerankerAvailable()).toBe(false);
  });
});
