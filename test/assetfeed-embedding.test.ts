import { describe, it, expect, vi, afterEach } from "vitest";
import { AssetFeedEmbeddingProvider } from "../src/providers/embedding/assetfeed.js";
import { createEmbeddingProvider } from "../src/providers/embedding/index.js";

function mockFetch() {
  const sizes: number[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as { model: string; input: string[] };
    expect(body.model).toBe("assetfeed/assetfeed-embed-v1");
    sizes.push(body.input.length);
    // Return out of order to check the index sort.
    const data = body.input.map((t, i) => ({ index: i, embedding: [Number(t)] })).reverse();
    return new Response(JSON.stringify({ data }), { status: 200 });
  }) as typeof fetch);
  return sizes;
}

describe("AssetFeedEmbeddingProvider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env["EMBEDDING_PROVIDER"];
    delete process.env["ASSETFEED_API_KEY"];
  });

  it("splits input into requests of at most 64 and keeps order", async () => {
    const sizes = mockFetch();
    const texts = Array.from({ length: 150 }, (_, i) => String(i));
    const out = await new AssetFeedEmbeddingProvider("k").embedBatch(texts);
    expect(sizes).toEqual([64, 64, 22]);
    expect(out.map((v) => v[0])).toEqual(texts.map(Number));
  });

  it("surfaces HTTP errors", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 402 }));
    await expect(new AssetFeedEmbeddingProvider("k").embed("x")).rejects.toThrow(/402/);
  });

  it("rejects a response with the wrong number of vectors", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: [{ index: 0, embedding: [1] }] }), { status: 200 }),
    );
    await expect(new AssetFeedEmbeddingProvider("k").embedBatch(["a", "b"])).rejects.toThrow(/1 vectors for 2/);
  });

  it("is selected by EMBEDDING_PROVIDER=assetfeed", () => {
    process.env["EMBEDDING_PROVIDER"] = "assetfeed";
    process.env["ASSETFEED_API_KEY"] = "k";
    expect(createEmbeddingProvider()!.name).toBe("assetfeed");
  });
});
