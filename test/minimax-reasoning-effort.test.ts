import { afterEach, describe, expect, it, vi } from "vitest";
import { createFallbackProvider } from "../src/providers/index.js";
import { MinimaxProvider } from "../src/providers/minimax.js";

describe("MiniMax reasoning effort", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    ["summarize", "MiniMax-M4", "max", { effort: "max" }],
    ["compress", "MiniMax-M4", "low", { effort: "low" }],
    ["compress", "MiniMax-M4", "", undefined],
    ["compress", "MiniMax-M3.1-Flash", "low", { effort: "low" }],
    ["summarize", "MiniMax-M3.1-Flash", "xhigh", { effort: "xhigh" }],
    ["compress", "MiniMax-M3.1-Flash", "", undefined],
    ["summarize", "MiniMax-M3", "low", undefined],
  ] as const)("sends the configured effort for %s with %s and %j", async (method, model, effort, expected) => {
    vi.stubEnv("MINIMAX_REASONING_EFFORT", effort);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ content: [{ type: "text", text: "result" }] }),
    );
    const provider = new MinimaxProvider("test-key", model, 800);
    await expect(provider[method]("system", "prompt")).resolves.toBe("result");
    const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
    expect(body.model).toBe(model);
    expect(body.output_config).toEqual(expected);
  });

  it("warns when invalid effort removes a configured M4 fallback", () => {
    vi.stubEnv("MINIMAX_API_KEY", "test-minimax-fallback-key");
    vi.stubEnv("MINIMAX_MODEL", "MiniMax-M4");
    vi.stubEnv("MINIMAX_REASONING_EFFORT", "unsupported");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    createFallbackProvider({ provider: "noop", model: "noop", maxTokens: 800 }, { providers: ["minimax"] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Skipping MiniMax fallback: MINIMAX_REASONING_EFFORT"));
  });

  it("rejects an unsupported effort before sending a request", () => {
    vi.stubEnv("MINIMAX_REASONING_EFFORT", "unsupported");
    expect(() => new MinimaxProvider("test-key", "MiniMax-M3.1-Flash", 800))
      .toThrow("MINIMAX_REASONING_EFFORT");
  });
});
