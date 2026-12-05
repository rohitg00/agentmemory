import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenRouterProvider } from "../src/providers/openrouter.js";

vi.mock("../src/providers/_fetch.js", () => ({
  fetchWithTimeout: (url: string, init: RequestInit) => fetch(url, init),
}));
afterEach(() => vi.restoreAllMocks());
const endpoint = "https://openrouter.ai/api/v1/chat/completions";
const complete = {
  choices: [
    { finish_reason: "stop", message: { content: "<facts>ok</facts>" } },
  ],
};
const cut = {
  model: "synthetic/free",
  choices: [
    {
      finish_reason: "length",
      message: { content: null, reasoning: "PRIVATE REASONING" },
    },
  ],
  usage: {
    completion_tokens: 4096,
    completion_tokens_details: { reasoning_tokens: 4096 },
  },
};
function setup(responses: unknown[], budget = 4096, url = endpoint) {
  const fetch = vi.spyOn(globalThis, "fetch");
  for (const response of responses)
    fetch.mockResolvedValueOnce(
      new Response(JSON.stringify(response), { status: 200 }),
    );
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  return {
    provider: new OpenRouterProvider(
      "synthetic-key",
      "openrouter/free",
      budget,
      url,
    ),
    fetch,
    warn,
  };
}
describe("OpenRouter incomplete completion retry", () => {
  it.each(["compress", "summarize"] as const)(
    "retries %s without changing the router",
    async (method) => {
      const { provider, fetch, warn } = setup([cut, complete]);
      expect(await provider[method]("PRIVATE SYSTEM", "PRIVATE USER")).toBe(
        "<facts>ok</facts>",
      );
      expect(fetch).toHaveBeenCalledTimes(2);
      const bodies = fetch.mock.calls.map(([, init]) =>
        JSON.parse(init!.body as string),
      );
      expect(bodies.map((b) => b.max_tokens)).toEqual([4096, 8192]);
      expect(bodies.every((b) => b.model === "openrouter/free")).toBe(true);
      expect(String(warn.mock.calls)).toContain("synthetic/free");
      expect(String(warn.mock.calls)).not.toMatch(/PRIVATE|synthetic-key/);
    },
  );
  it("does not return nonempty truncated content", async () => {
    const { provider } = setup([
      {
        choices: [
          { finish_reason: "length", message: { content: "<facts>partial" } },
        ],
      },
      complete,
    ]);
    expect(await provider.compress("s", "u")).toBe("<facts>ok</facts>");
  });
  it("stops after one retry and caps the expanded budget", async () => {
    const { provider, fetch } = setup([cut, cut], 12000);
    await expect(provider.summarize("s", "u")).rejects.toThrow(
      /max_tokens.*16384/,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetch.mock.calls[1]![1]!.body as string).max_tokens).toBe(
      16384,
    );
  });
  it("does not lower or retry a budget already above the cap", async () => {
    const { provider, fetch } = setup([cut], 20000);
    await expect(provider.compress("s", "u")).rejects.toThrow(/max_tokens/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("retries whitespace-only stopped answers", async () => {
    const { provider } = setup([
      { choices: [{ finish_reason: "stop", message: { content: "  " } }] },
      complete,
    ]);
    expect(await provider.compress("s", "u")).toBe("<facts>ok</facts>");
  });
  it.each(["content_filter", "tool_calls"])(
    "does not retry %s",
    async (finish_reason) => {
      const { provider, fetch } = setup([
        { choices: [{ finish_reason, message: { content: null } }] },
      ]);
      await expect(provider.compress("s", "u")).rejects.toThrow();
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
  it("does not retry refusals or emit their text", async () => {
    const { provider, fetch, warn } = setup([
      {
        choices: [
          {
            finish_reason: "stop",
            message: { content: null, refusal: "PRIVATE REFUSAL" },
          },
        ],
      },
    ]);
    await expect(provider.compress("s", "u")).rejects.not.toThrow(/PRIVATE/);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
  it("preserves Gemini request count", async () => {
    const { provider, fetch } = setup(
      [cut],
      4096,
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    );
    await expect(provider.compress("s", "u")).rejects.toThrow(/max_tokens/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([401, 429, 503])("does not retry HTTP %s", async (status) => {
    const { provider, fetch } = setup([]);
    fetch.mockResolvedValueOnce(new Response("upstream failure", { status }));
    await expect(provider.compress("s", "u")).rejects.toThrow(String(status));
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
