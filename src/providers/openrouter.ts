import { getEnvVar } from "../config.js";
import type { MemoryProvider } from "../types.js";
import { fetchWithTimeout } from "./_fetch.js";

export class OpenRouterProvider implements MemoryProvider {
  name: string;
  private apiKey: string;
  private model: string;
  private maxTokens: number;
  private baseUrl: string;

  constructor(
    apiKey: string,
    model: string,
    maxTokens: number,
    baseUrl: string,
  ) {
    this.apiKey = apiKey;
    this.model = model;
    this.maxTokens = maxTokens;
    this.baseUrl = baseUrl;
    this.name = baseUrl.includes("openrouter") ? "openrouter" : "gemini";
  }

  async compress(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.call(systemPrompt, userPrompt);
  }

  async summarize(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.call(systemPrompt, userPrompt);
  }

  private async call(
    systemPrompt: string,
    userPrompt: string,
  ): Promise<string> {
    let budget = this.maxTokens;
    const configuredMs = Number.parseInt(
      getEnvVar("AGENTMEMORY_LLM_TIMEOUT_MS") ?? "60000",
      10,
    );
    const deadline = AbortSignal.timeout(
      Math.max(
        1,
        Math.floor(
          Math.min(
            Number.isFinite(configuredMs) && configuredMs > 0
              ? configuredMs
              : 60000,
            170000,
          ),
        ),
      ),
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetchWithTimeout(this.baseUrl, {
        signal: deadline,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          ...(this.baseUrl.includes("openrouter")
            ? { "HTTP-Referer": "https://github.com/rohitg00/agentmemory" }
            : {}),
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: budget,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
      });

      if (!response.ok) {
        const text = await response.text();
        throw new Error(`${this.name} API error (${response.status}): ${text}`);
      }

      const data = (await response.json()) as Record<string, unknown>;
      const choices = data.choices as
        | Array<{
            finish_reason?: string;
            message?: {
              content?: string | null;
              refusal?: string | null;
              reasoning?: string;
              reasoning_content?: string;
            };
          }>
        | undefined;
      const choice = choices?.[0];
      const content = choice?.message?.content;
      const truncated = choice?.finish_reason === "length";
      if (content?.trim() && !truncated) return content;
      const usage = data.usage as
        | {
            prompt_tokens?: number;
            completion_tokens?: number;
            completion_tokens_details?: { reasoning_tokens?: number };
          }
        | undefined;
      const metadata = JSON.stringify({
        model: data.model,
        finishReason: choice?.finish_reason,
        maxTokens: budget,
        promptTokens: usage?.prompt_tokens,
        completionTokens: usage?.completion_tokens,
        reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens,
      });
      if (
        this.name === "openrouter" &&
        attempt === 0 &&
        budget < 16384 &&
        choice &&
        !choice.message?.refusal &&
        (truncated || (!content?.trim() && choice.finish_reason === "stop"))
      ) {
        console.warn(
          `[agentmemory] OpenRouter incomplete completion; retrying ${metadata}`,
        );
        budget = Math.min(16384, Math.max(4096, budget * 2));
        continue;
      }
      if (truncated) {
        throw new Error(
          `${this.name} response hit max_tokens (${budget}) before a complete answer. Raise MAX_TOKENS. ${metadata}`,
        );
      }
      if (
        choice?.message?.reasoning?.trim() ||
        choice?.message?.reasoning_content?.trim()
      ) {
        throw new Error(
          `${this.name} returned reasoning but no answer. Raise MAX_TOKENS or use a model that returns content.`,
        );
      }
      throw new Error(`${this.name} returned unexpected response: ${metadata}`);
    }
    throw new Error(`${this.name} incomplete completion`);
  }
}
