import { afterEach, expect, it, vi } from "vitest";
import { createFallbackProvider } from "../src/providers/index.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  ["openai", "anthropic"],
  ["anthropic", "openai"],
] as const)("keeps independent routes and credentials when %s falls back to %s", async (primary, fallback) => {
  const openaiKey = crypto.randomUUID();
  const anthropicKey = crypto.randomUUID();
  vi.stubEnv("OPENAI_API_KEY", openaiKey);
  vi.stubEnv("ANTHROPIC_API_KEY", anthropicKey);
  vi.stubEnv("ANTHROPIC_AUTH_TOKEN", undefined);
  vi.stubEnv("OPENAI_BASE_URL", "https://chat.invalid/v1");
  vi.stubEnv("ANTHROPIC_BASE_URL", "https://messages.invalid/gateway");

  const requests: Request[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    if (requests.length === 1) return Response.json({ error: { message: "denied" } }, { status: 401 });
    return Response.json(fallback === "anthropic"
      ? { content: [{ type: "text", text: "ok" }] }
      : { choices: [{ message: { content: "ok" } }] });
  });

  const chain = createFallbackProvider(
    { provider: primary, maxTokens: 64, model: "primary" },
    { providers: [fallback] },
  );
  expect(await chain.compress("system", "prompt")).toBe("ok");
  expect(requests).toHaveLength(2);
  const chat = requests[primary === "openai" ? 0 : 1];
  const messages = requests[primary === "anthropic" ? 0 : 1];
  expect(chat.url).toBe("https://chat.invalid/v1/chat/completions");
  expect(chat.headers.get("authorization")).toBe("Bearer " + openaiKey);
  expect(chat.headers.has("x-api-key")).toBe(false);
  expect(messages.url).toBe("https://messages.invalid/gateway/v1/messages");
  expect(messages.headers.get("x-api-key")).toBe(anthropicKey);
  expect(messages.headers.has("authorization")).toBe(false);
});
