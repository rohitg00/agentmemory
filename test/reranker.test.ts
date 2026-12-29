import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HybridSearchResult } from "../src/types.js";

const transformers = await vi.importActual<typeof import("@huggingface/transformers")>("@huggingface/transformers").catch(() => null);

function result(id: string, combinedScore = 0.5, narrative = ""): HybridSearchResult {
  return {
    observation: { id, title: id, narrative, sessionId: "session", timestamp: "2026-01-01T00:00:00Z", type: "other", facts: [], concepts: [], files: [], importance: 5 },
    bm25Score: 0.3, vectorScore: 0.4, graphScore: 0, combinedScore, sessionId: "session",
  };
}

class Tensor {
  constructor(public type: string, public data: ArrayLike<number | bigint>, public dims: number[]) {}
}

function fixture() {
  const tokenizer = vi.fn((query: string, options: { text_pair: string }) => {
    const ids = (text: string) => text.trim() ? text.trim().split(/\s+/).map((token) => ({ relevant: 5, irrelevant: 6, query: 7, "[CLS]": 1, "[SEP]": 2 }[token] ?? 8)) : [];
    const queryIds = ids(query), documentIds = ids(options.text_pair);
    const input_ids = [1, ...queryIds, 2, ...documentIds, 2];
    return { input_ids, attention_mask: input_ids.map(() => 1), token_type_ids: [...Array(queryIds.length + 2).fill(0), ...Array(documentIds.length + 1).fill(1)] };
  });
  const model = vi.fn(async (inputs: Record<string, Tensor>) => {
    const ids = Array.from(inputs.input_ids.data, Number);
    const types = Array.from(inputs.token_type_ids.data, Number);
    const document = ids.filter((_, i) => types[i] === 1);
    return { logits: new Tensor("float32", [document.includes(5) ? 8 : -9], [1, 1]) };
  });
  const loadTokenizer = vi.fn(async () => tokenizer);
  const loadModel = vi.fn(async () => model);
  vi.doMock("@huggingface/transformers", () => ({
    AutoTokenizer: { from_pretrained: loadTokenizer },
    AutoModelForSequenceClassification: { from_pretrained: loadModel },
    Tensor,
  }));
  return { tokenizer, model, loadTokenizer, loadModel };
}

const RERANK_ENV_KEYS = ["RERANK_BASE_URL", "RERANK_API_KEY", "RERANK_MODEL", "RERANK_TIMEOUT_MS", "OPENAI_API_KEY", "OPENAI_BASE_URL"] as const;
const ORIGINAL_RERANK_ENV = new Map(RERANK_ENV_KEYS.map((key) => [key, process.env[key]]));

function resetRerankEnvironment(): void {
  for (const key of RERANK_ENV_KEYS) delete process.env[key];
}

function restoreRerankEnvironment(): void {
  for (const key of RERANK_ENV_KEYS) {
    const value = ORIGINAL_RERANK_ENV.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

beforeEach(() => {
  vi.resetModules();
  resetRerankEnvironment();
});
afterEach(() => {
  vi.doUnmock("@huggingface/transformers");
  restoreRerankEnvironment();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("cross-encoder reranker", () => {
  it("uses a configured Cohere-compatible endpoint", async () => {
    process.env.RERANK_BASE_URL = "http://localhost:4000";
    process.env.RERANK_API_KEY = "rerank-secret";
    process.env.RERANK_MODEL = "bge-reranker-v2-m3";
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      results: [
        { index: 1, relevance_score: 0.9 },
        { index: 0, relevance_score: 0.1 },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerank, isRerankerAvailable } = await import("../src/state/reranker.js");
    const input = [result("irrelevant", 0.99), result("relevant", 0.1), result("tail")];

    const output = await rerank("query", input, 2);

    expect(output.map((item) => item.observation.id)).toEqual(["relevant", "irrelevant", "tail"]);
    expect(output[2]).toBe(input[2]);
    expect(output.map((item) => [item.rerankScore, item.rerankPosition])).toEqual([[0.9, 1], [0.1, 2], [undefined, undefined]]);
    expect(fetchMock).toHaveBeenCalledWith("http://localhost:4000/rerank", expect.objectContaining({ method: "POST", redirect: "error" }));
    const request = fetchMock.mock.calls[0][1] as RequestInit;
    expect(request.headers).toEqual({ authorization: "Bearer rerank-secret", "content-type": "application/json" });
    expect(JSON.parse(request.body as string)).toEqual({
      model: "bge-reranker-v2-m3",
      query: "query",
      documents: ["irrelevant", "relevant"],
      top_n: 2,
    });
    expect(isRerankerAvailable()).toBe(true);
  });

  it("treats an empty configured API key as absent", async () => {
    process.env.RERANK_BASE_URL = "https://reranker.test";
    process.env.RERANK_API_KEY = "";
    process.env.OPENAI_BASE_URL = "https://api.openai.com";
    process.env.OPENAI_API_KEY = "openai-secret";
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.1 }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerank } = await import("../src/state/reranker.js");

    await rerank("query", [result("first"), result("second")]);

    expect(fetchMock.mock.calls[0][1]?.headers).toEqual({ "content-type": "application/json" });
  });

  it("supports unauthenticated endpoints and never forwards a different provider key", async () => {
    process.env.RERANK_BASE_URL = "http://localhost:4000";
    process.env.OPENAI_BASE_URL = "https://api.openai.com";
    process.env.OPENAI_API_KEY = "openai-secret";
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      results: [
        { index: 1, score: 0.9 },
        { index: 0, score: 0.1 },
      ],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerank } = await import("../src/state/reranker.js");
    const output = await rerank("query", [result("first"), result("second")]);

    expect(output[0].observation.id).toBe("second");
    expect(fetchMock.mock.calls[0][1]?.headers).toEqual({ "content-type": "application/json" });
  });

  it("preserves API version paths on the configured endpoint", async () => {
    process.env.RERANK_BASE_URL = "https://reranker.test/v2";
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerank } = await import("../src/state/reranker.js");

    await rerank("query", [result("first"), result("second")]);

    expect(fetchMock).toHaveBeenCalledWith("https://reranker.test/v2/rerank", expect.any(Object));
  });

  it("reuses OPENAI_API_KEY only when the endpoint matches OPENAI_BASE_URL", async () => {
    process.env.RERANK_BASE_URL = "https://api.openai.com/";
    process.env.OPENAI_BASE_URL = "https://api.openai.com";
    process.env.OPENAI_API_KEY = "openai-secret";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      results: [{ index: 0, relevance_score: 0.1 }, { index: 1, relevance_score: 0.9 }],
    }), { status: 200 })));
    const { rerank } = await import("../src/state/reranker.js");

    await rerank("query", [result("first"), result("second")]);

    expect((vi.mocked(fetch).mock.calls[0][1]?.headers as Record<string, string>).authorization).toBe("Bearer openai-secret");
  });

  it("rejects external rerank URLs with embedded credentials", async () => {
    const baseUrl = "http://user:password@reranker.test";
    process.env.RERANK_BASE_URL = baseUrl;
    vi.doMock("@huggingface/transformers", () => { throw new Error("not installed"); });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("first"), result("second")];

    expect(await rerank("query", input)).toBe(input);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects non-loopback HTTP when a bearer key is configured", async () => {
    process.env.RERANK_BASE_URL = "http://192.168.3.22:7838/v1";
    process.env.RERANK_API_KEY = "rerank-secret";
    vi.doMock("@huggingface/transformers", () => { throw new Error("not installed"); });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("first"), result("second")];

    expect(await rerank("query", input)).toBe(input);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not forward OPENAI_API_KEY to an HTTP rerank endpoint", async () => {
    process.env.RERANK_BASE_URL = "http://localhost:4000";
    process.env.OPENAI_BASE_URL = "http://localhost:4000";
    process.env.OPENAI_API_KEY = "openai-secret";
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.1 }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerank } = await import("../src/state/reranker.js");

    await rerank("query", [result("first"), result("second")]);

    expect(fetchMock.mock.calls[0][1]?.headers).toEqual({ "content-type": "application/json" });
  });

  it("allows remote HTTP rerank endpoints by default", async () => {
    process.env.RERANK_BASE_URL = "http://reranker.test";
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerank } = await import("../src/state/reranker.js");
    const ranked = await rerank("query", [result("first"), result("second")]);

    expect(ranked.map((item) => item.observation.id)).toEqual(["second", "first"]);
    expect(fetchMock).toHaveBeenCalledWith("http://reranker.test/rerank", expect.objectContaining({ redirect: "error" }));
  });

  it("allows short ordinary rerank budgets without applying a response reserve", async () => {
    process.env.RERANK_BASE_URL = "http://localhost:4000";
    process.env.RERANK_TIMEOUT_MS = "200";
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerank } = await import("../src/state/reranker.js");

    const ranked = await rerank("query", [result("first"), result("second")], 20);

    expect(ranked[0].observation.id).toBe("second");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(timeout).toHaveBeenCalledWith(200);
  });

  it("falls back to the local scorer after an immediate external failure", async () => {
    process.env.RERANK_BASE_URL = "http://localhost:4000";
    const { loadTokenizer } = fixture();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })));
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant", 0.5, "relevant")];

    expect((await rerank("query", input, 20, Date.now() + 30_000))[0].observation.id).toBe("relevant");
    expect(loadTokenizer).toHaveBeenCalledOnce();
  });

  it("keeps local reranking when a request carries a deadline", async () => {
    const { loadTokenizer } = fixture();
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant", 0.5, "relevant")];

    expect((await rerank("query", input, 20, Date.now() + 5000))[0].observation.id).toBe("relevant");
    expect(loadTokenizer).toHaveBeenCalledOnce();
  });

  it("returns original results when a hard deadline expires during local inference", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { model } = fixture();
    const { rerank } = await import("../src/state/reranker.js");
    model.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { logits: new Tensor("float32", [8], [1, 1]) };
    });
    const input = [result("first"), result("second")];
    const pending = rerank("query", input, 20, Date.now() + 200, true, [], true);
    await vi.advanceTimersByTimeAsync(160);
    const output = await pending;
    expect(model).toHaveBeenCalledOnce();
    expect(output).toBe(input);
  });

  it("preserves time for local scoring when a provider never responds", async () => {
    vi.useFakeTimers();
    process.env.RERANK_BASE_URL = "https://reranker.test";
    const { model } = fixture();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant")];
    const pending = rerank("query", input, 20, Date.now() + 200, true, input, true);
    await vi.advanceTimersByTimeAsync(149);
    expect(fetch).toHaveBeenCalledOnce();
    expect(timeout).toHaveBeenCalledWith(150);
    expect(model).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending)[0].observation.id).toBe("relevant");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("skips loading a local model once only the response reserve remains", async () => {
    const { loadTokenizer } = fixture();
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant")];
    expect(await rerank("query", input, 20, Date.now() + 100)).toBe(input);
    await vi.dynamicImportSettled();
    expect(loadTokenizer).not.toHaveBeenCalled();
  });

  it("falls back to local scoring after a bounded provider outage without retrying each search", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    process.env.RERANK_BASE_URL = "http://192.168.3.22:7838/v1";
    fixture();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("connection stalled"));
    vi.stubGlobal("fetch", fetchMock);
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("first"), result("second")];

    expect((await rerank("query", input))[0].observation.id).toBe("first");
    expect((await rerank("query", input))[0].observation.id).toBe("first");
    expect(fetchMock).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(60_001);
    await rerank("query", input);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects oversized provider responses before JSON parsing", async () => {
    process.env.RERANK_BASE_URL = "http://192.168.3.22:7838/v1";
    vi.doMock("@huggingface/transformers", () => { throw new Error("not installed"); });
    const response = new Response("{}", {
      status: 200,
      headers: { "content-length": String(256 * 1024 + 1) },
    });
    const cancel = vi.spyOn(response.body!, "cancel");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("first"), result("second")];

    expect(await rerank("query", input)).toBe(input);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("uses the local model after an immediate HTTP error while budget remains", async () => {
    process.env.RERANK_BASE_URL = "http://192.168.3.22:7838/v1";
    const { loadTokenizer } = fixture();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })));
    const { rerank } = await import("../src/state/reranker.js");

    const input = [result("irrelevant"), result("relevant", 0.5, "relevant")];
    expect((await rerank("query", input, 20, Date.now() + 5000, true, input, true))[0].observation.id).toBe("relevant");
    expect(fetch).toHaveBeenCalledOnce();
    expect(loadTokenizer).toHaveBeenCalledOnce();
  });

  it("calls an external HTTP reranker through the configured endpoint", async () => {
    process.env.RERANK_BASE_URL = "http://192.168.3.22:7838/v1";
    process.env.RERANK_MODEL = "Qwen3-Reranker-0.6B";
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      model: "Qwen3-Reranker-0.6B",
      results: [{ index: 1, relevance_score: 0.97 }, { index: 0, relevance_score: 0.02 }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { rerank } = await import("../src/state/reranker.js");
    const input = [
      result("wrong", 0.9, "The reranker matches documents against a query."),
      result("right", 0.2, "AgentMemory persists sessions in the configured state backend."),
    ];

    const output = await rerank("Where does AgentMemory persist sessions?", input);

    expect(fetchMock).toHaveBeenCalledWith("http://192.168.3.22:7838/v1/rerank", expect.objectContaining({
      method: "POST",
      redirect: "error",
      signal: expect.any(AbortSignal),
      body: JSON.stringify({
        model: "Qwen3-Reranker-0.6B",
        query: "Where does AgentMemory persist sessions?",
        documents: [
          "wrong The reranker matches documents against a query.",
          "right AgentMemory persists sessions in the configured state backend.",
        ],
        top_n: 2,
      }),
    }));
    expect(output.map((item) => item.observation.id)).toEqual(["right", "wrong"]);
    expect(output[0].rerankScore).toBe(0.97);
    expect(output.map((item) => item.rerankPosition)).toEqual([1, 2]);
  });

  it("falls back to original results when local reranking is unavailable", async () => {
    process.env.RERANK_BASE_URL = "http://localhost:4000";
    vi.doMock("@huggingface/transformers", () => { throw new Error("not installed"); });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })));
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant")];

    const output = await rerank("query", input);

    expect(output).toBe(input);
  });

  it.each([
    { name: "missing results", response: {} },
    { name: "out-of-range index", response: { results: [{ index: 2, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }] } },
    { name: "duplicate index", response: { results: [{ index: 0, relevance_score: 0.9 }, { index: 0, relevance_score: 0.1 }] } },
    { name: "non-finite score", response: { results: [{ index: 0, relevance_score: "high" }, { index: 1, relevance_score: 0.1 }] } },
  ])("fails open for invalid external response: $name", async ({ response }) => {
    process.env.RERANK_BASE_URL = "http://localhost:4000";
    vi.doMock("@huggingface/transformers", () => { throw new Error("not installed"); });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(response), { status: 200 })));
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("first"), result("second")];

    expect(await rerank("query", input)).toBe(input);
  });

  it("fails open on an external network error", async () => {
    process.env.RERANK_BASE_URL = "http://localhost:4000";
    vi.doMock("@huggingface/transformers", () => { throw new Error("not installed"); });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("first"), result("second")];

    expect(await rerank("query", input)).toBe(input);
  });

  it("uses the configured external timeout", async () => {
    process.env.RERANK_BASE_URL = "http://localhost:4000";
    process.env.RERANK_TIMEOUT_MS = "7500";
    vi.doMock("@huggingface/transformers", () => { throw new Error("not installed"); });
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })));
    const { rerank } = await import("../src/state/reranker.js");

    await rerank("query", [result("first"), result("second")]);

    expect(timeout).toHaveBeenCalledWith(7500);
  });

  it("normalizes oversized finite external timeouts", async () => {
    process.env.RERANK_BASE_URL = "http://localhost:4000";
    process.env.RERANK_TIMEOUT_MS = "250000";
    vi.doMock("@huggingface/transformers", () => { throw new Error("not installed"); });
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })));
    const { rerank } = await import("../src/state/reranker.js");

    await rerank("query", [result("first"), result("second")]);

    expect(timeout).toHaveBeenCalledWith(30_000);
  });

  it.each(["invalid", "0", "-1", "Infinity", "170001"])("normalizes invalid external timeout %s", async (configuredTimeout) => {
    process.env.RERANK_BASE_URL = "http://localhost:4000";
    process.env.RERANK_TIMEOUT_MS = configuredTimeout;
    vi.doMock("@huggingface/transformers", () => { throw new Error("not installed"); });
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })));
    const { rerank } = await import("../src/state/reranker.js");

    await rerank("query", [result("first"), result("second")]);

    expect(timeout).toHaveBeenCalledWith(30_000);
  });

  it("falls back when the optional dependency is unavailable", async () => {
    vi.doMock("@huggingface/transformers", () => { throw new Error("not installed"); });
    const { rerank, isRerankerAvailable } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant")];
    expect(await rerank("query", input)).toBe(input);
    expect(isRerankerAvailable()).toBe(false);
  });

  it("does not load for empty/single results, blank queries or unusable windows", async () => {
    const { loadTokenizer } = fixture();
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant")];
    expect(await rerank("query", [])).toEqual([]);
    expect(await rerank("query", input.slice(0, 1))).toEqual(input.slice(0, 1));
    expect(await rerank(" \n", input)).toBe(input);
    for (const topK of [0, 1, -1, 1.5, NaN, Infinity]) expect(await rerank("query", input, topK)).toBe(input);
    expect(loadTokenizer).not.toHaveBeenCalled();
  });

  it("ranks raw single logits without replacing hybrid scores or mutating inputs", async () => {
    const { loadModel, tokenizer } = fixture();
    const { rerank, isRerankerAvailable } = await import("../src/state/reranker.js");
    const input = [result("irrelevant", 0.99), result("relevant", 0.1)];
    const before = structuredClone(input);
    const output = await rerank("query", input);
    expect(output.map((item) => [item.observation.id, item.rerankScore, item.combinedScore, item.rerankPosition]))
      .toEqual([["relevant", 8, 0.1, 1], ["irrelevant", -9, 0.99, 2]]);
    expect(input).toEqual(before);
    expect(loadModel).toHaveBeenCalledWith("Xenova/ms-marco-MiniLM-L-6-v2", { dtype: "q8" });
    expect(tokenizer).toHaveBeenCalledWith("query", { text_pair: "relevant", return_tensor: false, return_token_type_ids: true });
    expect(isRerankerAvailable()).toBe(true);
  });

  it("keeps every tail candidate in its original order", async () => {
    const { model } = fixture();
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant"), result("tail-a"), result("tail-b")];
    const output = await rerank("query", input, 2);
    expect(output.map((item) => item.observation.id)).toEqual(["relevant", "irrelevant", "tail-a", "tail-b"]);
    expect(output.slice(2)).toEqual(input.slice(2));
    expect(output[2]).toBe(input[2]);
    expect(model).toHaveBeenCalledTimes(2);
  });

  it("preserves ties and supports a window larger than the result set", async () => {
    fixture();
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("second", 0.1), result("first", 0.99)];
    expect((await rerank("query", input, 100)).map((item) => item.observation.id)).toEqual(["second", "first"]);
  });

  it("falls back as a whole on partial failure and recovers on the next request", async () => {
    const { model } = fixture();
    model.mockResolvedValueOnce({ logits: new Tensor("float32", [9], [1, 1]) }).mockRejectedValueOnce(new Error("inference failed"));
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant"), result("tail")];
    expect(await rerank("query", input, 2)).toBe(input);
    expect((await rerank("query", input, 2))[0].observation.id).toBe("relevant");
  });

  it.each([
    { logits: new Tensor("float32", [NaN], [1, 1]) },
    { logits: new Tensor("float32", [Infinity], [1, 1]) },
    { logits: new Tensor("float32", [-Infinity], [1, 1]) },
    { logits: new Tensor("float32", [], [1, 1]) },
    { logits: new Tensor("float32", [1, 2], [1, 2]) },
    { logits: new Tensor("float32", [1], [1]) },
    { logits: null },
    {},
  ])("rejects invalid model output without dropping candidates (%#)", async (output) => {
    const { model } = fixture();
    model.mockResolvedValue(output as never);
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant"), result("tail")];
    expect(await rerank("query", input, 2)).toBe(input);
  });

  it("shares model loading across concurrent queries without sharing their tokens", async () => {
    const { loadModel, tokenizer } = fixture();
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant")];
    const outputs = await Promise.all([rerank("query one", input), rerank("query two", input)]);
    expect(loadModel).toHaveBeenCalledTimes(1);
    expect(outputs.map((items) => items[0].observation.id)).toEqual(["relevant", "relevant"]);
    expect(new Set(tokenizer.mock.calls.map(([query]) => query))).toEqual(new Set(["query one", "query two"]));
  });

  it.each(["loadTokenizer", "loadModel"] as const)("retries %s after a cooldown while coalescing concurrent retries", async (stage) => {
    vi.useFakeTimers();
    const loaders = fixture();
    const failedLoad = loaders[stage];
    failedLoad.mockRejectedValueOnce(new Error("download unavailable"));
    const { rerank, isRerankerAvailable } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant")];
    expect(await Promise.all([rerank("query", input), rerank("query", input)])).toEqual([input, input]);
    expect(await rerank("query", input)).toBe(input);
    expect(failedLoad).toHaveBeenCalledTimes(1);
    expect(isRerankerAvailable()).toBe(false);
    vi.advanceTimersByTime(60_000);
    const outputs = await Promise.all([rerank("query", input), rerank("query", input)]);
    expect(failedLoad).toHaveBeenCalledTimes(2);
    expect(outputs[0][0].observation.id).toBe("relevant");
  });

  it("isolates an inference failure from a concurrent query", async () => {
    const { model } = fixture();
    model.mockRejectedValueOnce(new Error("one request failed"));
    const { rerank } = await import("../src/state/reranker.js");
    const input = [result("irrelevant"), result("relevant")];
    const outputs = await Promise.all([rerank("query one", input), rerank("query two", input)]);
    expect(outputs[0]).toBe(input);
    expect(outputs[1][0].observation.id).toBe("relevant");
  });

  it("retains both segments and separators for long queries and documents", async () => {
    const { model } = fixture();
    const { rerank } = await import("../src/state/reranker.js");
    await rerank("query ".repeat(700), [result("relevant", 0.1, "word ".repeat(700)), result("irrelevant")]);
    for (const [inputs] of model.mock.calls) {
      const ids = Array.from(inputs.input_ids.data, Number), types = Array.from(inputs.token_type_ids.data, Number);
      expect(ids).toHaveLength(512);
      expect(ids[0]).toBe(1);
      expect(ids.at(-1)).toBe(2);
      const boundary = types.indexOf(1);
      expect(boundary).toBeGreaterThan(1);
      expect(ids[boundary - 1]).toBe(2);
      expect(ids[boundary]).toBe(inputs === model.mock.calls[0][0] ? 5 : 6);
      expect(inputs.attention_mask.dims).toEqual(inputs.input_ids.dims);
    }
  });

  it("keeps literal special tokens in the correct segment and handles empty documents", async () => {
    const { model } = fixture();
    const { rerank } = await import("../src/state/reranker.js");
    await rerank("[SEP] query [CLS]", [result("relevant", 0.5, "[CLS] [SEP]"), result("")]);
    const first = model.mock.calls[0][0];
    expect(Array.from(first.input_ids.data, Number)).toEqual([1, 2, 7, 1, 2, 5, 1, 2, 2]);
    expect(Array.from(first.token_type_ids.data, Number)).toEqual([0, 0, 0, 0, 0, 1, 1, 1, 1]);
    expect(Array.from(model.mock.calls[1][0].input_ids.data, Number)).toEqual([1, 2, 7, 1, 2, 2]);
  });

  it("passes evidence beyond 512 characters to tokenization", async () => {
    const { tokenizer } = fixture();
    const { rerank } = await import("../src/state/reranker.js");
    const narrative = "context ".repeat(100) + "relevant";
    expect((await rerank("query", [result("irrelevant"), result("", 0.5, narrative)]))[0].observation.narrative).toBe(narrative);
    expect(tokenizer.mock.calls[1][1].text_pair).toBe(narrative);
  });
});

it.skipIf(!transformers)("uses the real paired tokenizer and raw logits without the classification pipeline", async () => {
  const actual = transformers!;
  const vocab = { "[PAD]": 0, "[UNK]": 1, "[CLS]": 2, "[SEP]": 3, "[MASK]": 4, query: 5, relevant: 6, irrelevant: 7 };
  const tokenizer = new actual.BertTokenizer({
    added_tokens: Object.entries(vocab).slice(0, 5).map(([content, id]) => ({ content, id, special: true, normalized: false, single_word: false, lstrip: false, rstrip: false })),
    normalizer: { type: "BertNormalizer", lowercase: true, strip_accents: true, handle_chinese_chars: true, clean_text: true },
    pre_tokenizer: { type: "BertPreTokenizer" },
    post_processor: { type: "BertProcessing", sep: ["[SEP]", 3], cls: ["[CLS]", 2] },
    decoder: { type: "WordPiece", prefix: "##", cleanup: true },
    model: { type: "WordPiece", vocab, unk_token: "[UNK]", continuing_subword_prefix: "##", max_input_chars_per_word: 100 },
  }, { model_max_length: 512, cls_token: "[CLS]", sep_token: "[SEP]", pad_token: "[PAD]", unk_token: "[UNK]", mask_token: "[MASK]" });
  const nativeModel = Object.assign(vi.fn(async (inputs: Record<string, InstanceType<typeof actual.Tensor>>) => ({
    logits: new actual.Tensor("float32", new Float32Array([Array.from(inputs.input_ids.data, Number).includes(6) ? 8 : -9]), [1, 1]),
  })), { config: { id2label: { 0: "LABEL_0" } } });
  // Transformers.js 4.4 changed single-label classification scores. Check the
  // reranker's use of raw logits independently of the pipeline's normalization.
  const pipeline = vi.fn(async () => new actual.TextClassificationPipeline({
    task: "text-classification", tokenizer, model: nativeModel as never,
  }));
  vi.doMock("@huggingface/transformers", () => ({
    AutoTokenizer: { from_pretrained: async () => tokenizer },
    AutoModelForSequenceClassification: { from_pretrained: async () => nativeModel },
    Tensor: actual.Tensor,
    pipeline,
  }));
  const { rerank } = await import("../src/state/reranker.js");
  const output = await rerank("query", [result("irrelevant"), result("relevant")]);
  expect(pipeline).not.toHaveBeenCalled();
  expect(output.map((item) => item.rerankScore)).toEqual([8, -9]);
  expect(output[0].observation.id).toBe("relevant");
  nativeModel.mockClear();
  await rerank("[SEP] [CLS] " + "query ".repeat(700), [result("relevant", 0.5, "[SEP] [CLS] " + "query ".repeat(700)), result("")]);
  for (const [inputs] of nativeModel.mock.calls) {
    const ids = Array.from(inputs.input_ids.data, Number), types = Array.from(inputs.token_type_ids.data, Number);
    expect(ids).toHaveLength(512);
    expect(ids.slice(0, 3)).toEqual([2, 3, 2]);
    expect(ids.at(-1)).toBe(3);
    const boundary = types.indexOf(1);
    expect(boundary).toBeGreaterThan(2);
    expect(ids[boundary - 1]).toBe(3);
  }
  expect(Array.from(nativeModel.mock.calls[0][0].input_ids.data, Number).slice(257, 260)).toEqual([6, 3, 2]);
});
