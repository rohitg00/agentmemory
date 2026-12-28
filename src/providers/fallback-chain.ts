import type { MemoryProvider } from "../types.js";
import { llmCallerDeadline, withFallbackPending } from "./_fetch.js";

type ImageProvider = MemoryProvider &
  Required<Pick<MemoryProvider, "describeImage">>;

export class FallbackChainProvider implements MemoryProvider {
  name: string;
  declare readonly describeImage?: MemoryProvider["describeImage"];

  constructor(private providers: MemoryProvider[]) {
    this.name = `fallback(${providers.map((p) => p.name).join(" -> ")})`;
    const imageProviders = providers.filter(
      (provider): provider is ImageProvider =>
        typeof provider.describeImage === "function",
    );
    if (imageProviders.length > 0) {
      this.describeImage = (imageData, mimeType, prompt) =>
        this.tryAll(
          (provider) => provider.describeImage(imageData, mimeType, prompt),
          imageProviders,
        );
    }
  }

  async compress(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.tryAll((p) => p.compress(systemPrompt, userPrompt), this.providers);
  }

  async summarize(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.tryAll((p) => p.summarize(systemPrompt, userPrompt), this.providers);
  }

  private async tryAll<T extends MemoryProvider>(
    fn: (p: T) => Promise<string>,
    providers: T[],
  ): Promise<string> {
    let lastError: Error | null = null;
    for (const [index, provider] of providers.entries()) {
      // The caller has stopped waiting, so another provider's answer would be thrown away.
      if (lastError && Date.now() >= (llmCallerDeadline() ?? Infinity)) break;
      try {
        return await withFallbackPending(index < providers.length - 1, () => fn(provider));
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastError || new Error("No providers available");
  }
}
