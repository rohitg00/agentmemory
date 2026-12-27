import { afterEach, expect, it, vi } from "vitest";
import { extractionProviderIdentity } from "../src/providers/index.js";
import type { ProviderType } from "../src/types.js";

function identity(provider: ProviderType, ...providers: ProviderType[]) {
  return extractionProviderIdentity({ provider, model: "test", maxTokens: 512 }, { providers });
}

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["anthropic", "ANTHROPIC_BASE_URL"],
  ["openai", "OPENAI_REASONING_EFFORT"],
  ["openai", "OPENAI_BASE_URL"],
  ["openai", "OPENAI_API_VERSION"],
  ["minimax", "MINIMAX_BASE_URL"],
  ["openrouter", "OPENROUTER_REASONING_EFFORT"],
  ["openrouter", "OPENROUTER_INCLUDE_REASONING"],
  ["openrouter", "OPENROUTER_RETRY_INCOMPLETE"],
] as const)("invalidates %s extraction on a change to %s, including fallbacks", (provider, setting) => {
  vi.stubEnv(setting, "first");
  const primary = identity(provider);
  const fallback = identity("gemini", provider);
  const unrelated = identity("gemini");
  vi.stubEnv(setting, "second");
  expect(identity(provider)).not.toEqual(primary);
  expect(identity("gemini", provider)).not.toEqual(fallback);
  expect(identity("gemini")).toEqual(unrelated);
});

it("excludes credentials while tracking changes to the fallback model", () => {
  vi.stubEnv("OPENAI_MODEL", "first");
  const previous = identity("minimax", "openai");
  vi.stubEnv("OPENAI_API_KEY", "unused");
  vi.stubEnv("MINIMAX_API_KEY", "unused");
  expect(identity("minimax", "openai")).toEqual(previous);
  vi.stubEnv("OPENAI_MODEL", "second");
  expect(identity("minimax", "openai")).not.toEqual(previous);
});
