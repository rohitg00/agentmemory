import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createEmbeddingProvider,
  withDimensionGuard,
} from "../src/providers/embedding/index.js";
import { GeminiEmbeddingProvider } from "../src/providers/embedding/gemini.js";
import { OpenAIEmbeddingProvider } from "../src/providers/embedding/openai.js";
import type { EmbeddingProvider } from "../src/types.js";

it.each([
  ["", "", "gemini-embedding-001", 768, 0.6, 0.8],
  ["gemini-embedding-001", "1536", "gemini-embedding-001", 1536, 0.6, 0.8],
  ["gemini-embedding-2", "", "gemini-embedding-2", 3072, 3, 4],
  ["gemini-embedding-2", "128", "gemini-embedding-2", 128, 3, 4],
] as const)("requests the Gemini model and width and normalizes only legacy vectors (%s, %s)", async (model, width, expected, dimensions, first, second) => {
  vi.stubEnv("GEMINI_EMBEDDING_MODEL", model);
  vi.stubEnv("GEMINI_EMBEDDING_DIMENSIONS", width);
  const provider = new GeminiEmbeddingProvider("fixture");
  expect(provider.embeddingModel).toBe(expected);
  const values = Array(provider.dimensions).fill(0);
  values[0] = 3;
  values[1] = 4;
  const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({ embeddings: [{ values }] }),
  );
  try {
    const vector = await provider.embed("sample");
    const [url, init] = request.mock.calls[0];
    const { requests } = JSON.parse(String(init?.body));
    expect(requests).toHaveLength(1);
    expect(requests[0].model).toBe(`models/${expected}`);
    expect(requests[0].outputDimensionality).toBe(dimensions);
    expect(new URL(String(url)).pathname.endsWith(`/${requests[0].model}:batchEmbedContents`)).toBe(true);
    expect(vector).toHaveLength(dimensions);
    expect(vector[0]).toBeCloseTo(first);
    expect(vector[1]).toBeCloseTo(second);
  } finally {
    request.mockRestore();
    vi.unstubAllEnvs();
  }
});

it.each([
  ["GEMINI_EMBEDDING_MODEL", "unknown"],
  ["GEMINI_EMBEDDING_DIMENSIONS", "127"],
  ["GEMINI_EMBEDDING_DIMENSIONS", "3073"],
  ["GEMINI_EMBEDDING_DIMENSIONS", "768.5"],
  ["GEMINI_EMBEDDING_DIMENSIONS", "768px"],
])("rejects invalid %s before sending a request (%s)", (key, value) => {
  vi.stubEnv(key, value);
  try {
    expect(() => new GeminiEmbeddingProvider("fixture")).toThrow(key);
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("createEmbeddingProvider", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env["GEMINI_API_KEY"];
    delete process.env["OPENAI_API_KEY"];
    delete process.env["VOYAGE_API_KEY"];
    delete process.env["COHERE_API_KEY"];
    delete process.env["OPENROUTER_API_KEY"];
    delete process.env["EMBEDDING_PROVIDER"];
    process.env["OPENAI_EMBEDDING_MODEL"] = "text-embedding-3-small";
    process.env["OPENAI_EMBEDDING_DIMENSIONS"] = "";
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("returns null when no API keys are set", async () => {
    const provider = await createEmbeddingProvider();
    expect(provider).toBeNull();
  });

  it("returns no provider when only a cloud key is set", async () => {
    process.env["GEMINI_API_KEY"] = "test-key-123";
    process.env["OPENAI_API_KEY"] = "test-key-456";
    expect(await createEmbeddingProvider()).toBeNull();
  });

  it("returns GeminiEmbeddingProvider when EMBEDDING_PROVIDER=gemini", async () => {
    process.env["EMBEDDING_PROVIDER"] = "gemini";
    process.env["GEMINI_API_KEY"] = "test-key-123";
    const provider = await createEmbeddingProvider();
    expect(provider).toBeInstanceOf(GeminiEmbeddingProvider);
    expect(provider!.name).toBe("gemini");
  });

  it("returns OpenAIEmbeddingProvider when EMBEDDING_PROVIDER=openai", async () => {
    process.env["EMBEDDING_PROVIDER"] = "openai";
    process.env["OPENAI_API_KEY"] = "test-key-456";
    const provider = await createEmbeddingProvider();
    expect(provider).toBeInstanceOf(OpenAIEmbeddingProvider);
    expect(provider!.name).toBe("openai");
  });

  it("EMBEDDING_PROVIDER override takes precedence", async () => {
    process.env["GEMINI_API_KEY"] = "test-key-123";
    process.env["OPENAI_API_KEY"] = "test-key-456";
    process.env["EMBEDDING_PROVIDER"] = "openai";
    const provider = await createEmbeddingProvider();
    expect(provider).toBeInstanceOf(OpenAIEmbeddingProvider);
  });
});

describe("OpenAIEmbeddingProvider", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env["OPENAI_BASE_URL"];
    delete process.env["OPENAI_EMBEDDING_BASE_URL"];
    delete process.env["OPENAI_EMBEDDING_API_KEY"];
    delete process.env["OPENAI_EMBEDDING_MODEL"];
    delete process.env["OPENAI_EMBEDDING_DIMENSIONS"];
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("uses default base URL and model when env vars are not set", () => {
    const provider = new OpenAIEmbeddingProvider("test-key");
    expect(provider.name).toBe("openai");
    expect(provider.dimensions).toBe(1536);
  });

  it("throws when no API key is provided", () => {
    delete process.env["OPENAI_API_KEY"];
    delete process.env["OPENAI_EMBEDDING_API_KEY"];
    expect(() => new OpenAIEmbeddingProvider()).toThrow(/API key is required.*OPENAI_EMBEDDING_API_KEY.*OPENAI_API_KEY/);
  });

  it("respects OPENAI_BASE_URL env var", async () => {
    process.env["OPENAI_BASE_URL"] = "https://my-proxy.example.com";
    const provider = new OpenAIEmbeddingProvider("test-key");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), { status: 200 }),
    );

    await provider.embed("hello");
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://my-proxy.example.com/v1/embeddings",
      expect.any(Object),
    );

    fetchSpy.mockRestore();
  });

  it("respects OPENAI_EMBEDDING_MODEL env var", async () => {
    process.env["OPENAI_EMBEDDING_MODEL"] = "text-embedding-3-large";
    const provider = new OpenAIEmbeddingProvider("test-key");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), { status: 200 }),
    );

    await provider.embed("hello");
    const body = JSON.parse((fetchSpy.mock.calls[0][1] as RequestInit).body as string);
    expect(body.model).toBe("text-embedding-3-large");

    fetchSpy.mockRestore();
  });

  it("derives dimensions from model in the known-models table", () => {
    process.env["OPENAI_EMBEDDING_MODEL"] = "text-embedding-3-large";
    const large = new OpenAIEmbeddingProvider("test-key");
    expect(large.dimensions).toBe(3072);

    process.env["OPENAI_EMBEDDING_MODEL"] = "text-embedding-ada-002";
    const ada = new OpenAIEmbeddingProvider("test-key");
    expect(ada.dimensions).toBe(1536);

    process.env["OPENAI_EMBEDDING_MODEL"] = "text-embedding-3-small";
    const small = new OpenAIEmbeddingProvider("test-key");
    expect(small.dimensions).toBe(1536);
  });

  it("OPENAI_EMBEDDING_DIMENSIONS overrides the model-derived dimensions", () => {
    process.env["OPENAI_EMBEDDING_MODEL"] = "text-embedding-3-large";
    process.env["OPENAI_EMBEDDING_DIMENSIONS"] = "768";
    const provider = new OpenAIEmbeddingProvider("test-key");
    expect(provider.dimensions).toBe(768);
  });

  it("leaves unknown widths unresolved until the startup probe", () => {
    process.env["OPENAI_EMBEDDING_MODEL"] = "mystery-self-hosted-model";
    const provider = new OpenAIEmbeddingProvider("test-key");
    expect(provider.dimensions).toBeUndefined();
  });

  it("rejects invalid OPENAI_EMBEDDING_DIMENSIONS values", () => {
    process.env["OPENAI_EMBEDDING_DIMENSIONS"] = "not-a-number";
    expect(() => new OpenAIEmbeddingProvider("test-key")).toThrow(
      /OPENAI_EMBEDDING_DIMENSIONS must be a positive integer/,
    );

    process.env["OPENAI_EMBEDDING_DIMENSIONS"] = "-5";
    expect(() => new OpenAIEmbeddingProvider("test-key")).toThrow(
      /OPENAI_EMBEDDING_DIMENSIONS must be a positive integer/,
    );

    process.env["OPENAI_EMBEDDING_DIMENSIONS"] = "0";
    expect(() => new OpenAIEmbeddingProvider("test-key")).toThrow(
      /OPENAI_EMBEDDING_DIMENSIONS must be a positive integer/,
    );
  });
});

describe("withDimensionGuard", () => {
  function fakeProvider(opts: {
    dimensions: number;
    embed: () => Float32Array;
    batch?: () => Float32Array[];
    image?: () => Float32Array;
  }): EmbeddingProvider {
    const provider: EmbeddingProvider = {
      name: "fake",
      dimensions: opts.dimensions,
      embed: async () => opts.embed(),
      embedBatch: async () => opts.batch?.() ?? [opts.embed()],
    };
    if (opts.image) provider.embedImage = async () => opts.image!();
    return provider;
  }

  it("preserves the wrapped provider's prototype so instanceof keeps working", async () => {
    class FakeProvider implements EmbeddingProvider {
      readonly name = "fake-class";
      readonly dimensions = 4;
      async embed(): Promise<Float32Array> {
        return new Float32Array([1, 2, 3, 4]);
      }
      async embedBatch(): Promise<Float32Array[]> {
        return [new Float32Array([1, 2, 3, 4])];
      }
    }
    const guarded = withDimensionGuard(new FakeProvider());
    expect(guarded).toBeInstanceOf(FakeProvider);
    expect(guarded.name).toBe("fake-class");
    expect(guarded.dimensions).toBe(4);
  });

  it("passes through vectors that match the declared dimensions", async () => {
    const guarded = withDimensionGuard(
      fakeProvider({
        dimensions: 4,
        embed: () => new Float32Array([1, 2, 3, 4]),
        batch: () => [new Float32Array([1, 2, 3, 4]), new Float32Array([5, 6, 7, 8])],
      }),
    );
    await expect(guarded.embed("x")).resolves.toEqual(new Float32Array([1, 2, 3, 4]));
    await expect(guarded.embedBatch(["a", "b"])).resolves.toHaveLength(2);
  });

  it("throws when embed() returns the wrong dimension", async () => {
    const guarded = withDimensionGuard(
      fakeProvider({
        dimensions: 4,
        embed: () => new Float32Array([1, 2, 3]),
      }),
    );
    await expect(guarded.embed("x")).rejects.toThrow(
      /dimension mismatch in fake\.embed: expected 4, got 3/,
    );
  });

  it("throws when any vector in embedBatch() returns the wrong dimension", async () => {
    const guarded = withDimensionGuard(
      fakeProvider({
        dimensions: 4,
        embed: () => new Float32Array([1, 2, 3, 4]),
        batch: () => [new Float32Array([1, 2, 3, 4]), new Float32Array([1, 2])],
      }),
    );
    await expect(guarded.embedBatch(["a", "b"])).rejects.toThrow(
      /dimension mismatch in fake\.embedBatch\[1\]: expected 4, got 2/,
    );
  });

  it("guards embedImage when present and omits it when absent", async () => {
    const withImage = withDimensionGuard(
      fakeProvider({
        dimensions: 4,
        embed: () => new Float32Array([1, 2, 3, 4]),
        image: () => new Float32Array([1, 2]),
      }),
    );
    expect(withImage.embedImage).toBeDefined();
    await expect(withImage.embedImage!("/tmp/x")).rejects.toThrow(
      /dimension mismatch in fake\.embedImage: expected 4, got 2/,
    );

    const withoutImage = withDimensionGuard(
      fakeProvider({
        dimensions: 4,
        embed: () => new Float32Array([1, 2, 3, 4]),
      }),
    );
    expect(withoutImage.embedImage).toBeUndefined();
  });
});
