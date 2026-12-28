import type {
  MemoryProvider,
  ProviderConfig,
  FallbackConfig,
} from "../types.js";
import { AgentSDKProvider } from "./agent-sdk.js";
import { AnthropicProvider } from "./anthropic.js";
import { MinimaxProvider } from "./minimax.js";
import { NoopProvider } from "./noop.js";
import { OpenAIProvider } from "./openai.js";
import { OpenRouterProvider } from "./openrouter.js";
import { RequestyProvider } from "./requesty.js";
import { ResilientProvider } from "./resilient.js";
import { FallbackChainProvider } from "./fallback-chain.js";
import { getEnvVar, getProviderKey } from "../config.js";

export { createEmbeddingProvider, createImageEmbeddingProvider } from "./embedding/index.js";

function requireEnvVar(key: string): string {
  const value = getProviderKey(key);
  if (!value) {
    throw new Error(
      `Missing required environment variable: ${key}. Set it in ~/.agentmemory/.env or as an environment variable.`,
    );
  }
  return value;
}

function defaultModelFor(providerType: ProviderConfig["provider"]): string {
  switch (providerType) {
    case "openai":
      return getEnvVar("OPENAI_MODEL") || "gpt-5.6-luna";
    case "anthropic":
      return getEnvVar("ANTHROPIC_MODEL") || "claude-sonnet-5";
    case "gemini":
      return getEnvVar("GEMINI_MODEL") || "gemini-3.7-flash";
    case "openrouter":
      return getEnvVar("OPENROUTER_MODEL") || "anthropic/claude-sonnet-5";
    case "requesty":
      return getEnvVar("REQUESTY_MODEL") || "openai/gpt-4o-mini";
    case "minimax":
      return getEnvVar("MINIMAX_MODEL") || "MiniMax-M3";
    case "agent-sdk":
      return getEnvVar("ANTHROPIC_MODEL")?.trim() || "claude-sonnet-5";
    case "noop":
    default:
      return "noop";
  }
}

// Include request settings read directly by the providers, outside ProviderConfig.
export function extractionProviderIdentity(config: ProviderConfig, fallbacks: FallbackConfig) {
  const names = new Set([config.provider, ...fallbacks.providers]);
  return {
    config,
    fallbacks: fallbacks.providers.map(name => [name, defaultModelFor(name)]),
    // Without an explicit endpoint the Anthropic SDK reads the process environment.
    anthropic: names.has("anthropic") &&
      ((config.provider === "anthropic" && config.baseURL) || process.env["ANTHROPIC_BASE_URL"]),
    openai: names.has("openai") && {
      baseURL: (config.provider === "openai" && config.baseURL) || getEnvVar("OPENAI_BASE_URL"),
      apiVersion: getEnvVar("OPENAI_API_VERSION"),
      reasoningEffort: getEnvVar("OPENAI_REASONING_EFFORT"),
    },
    minimax: names.has("minimax") && getEnvVar("MINIMAX_BASE_URL"),
    openrouter: names.has("openrouter") && {
      reasoningEffort: getEnvVar("OPENROUTER_REASONING_EFFORT"),
      includeReasoning: getEnvVar("OPENROUTER_INCLUDE_REASONING"),
      retryIncomplete: getEnvVar("OPENROUTER_RETRY_INCOMPLETE"),
    },
  };
}

export function createProvider(config: ProviderConfig): ResilientProvider {
  return new ResilientProvider(createBaseProvider(config));
}

export function createFallbackProvider(
  config: ProviderConfig,
  fallbackConfig: FallbackConfig,
): ResilientProvider {
  if (fallbackConfig.providers.length === 0) {
    return createProvider(config);
  }

  const providers: MemoryProvider[] = [createBaseProvider(config)];
  for (const providerType of fallbackConfig.providers) {
    if (providerType === config.provider) continue;
    try {
      const fbConfig: ProviderConfig = {
        provider: providerType,
        model: defaultModelFor(providerType),
        maxTokens: config.maxTokens,
      };
      providers.push(createBaseProvider(fbConfig));
    } catch {
      // skip unavailable fallback providers
    }
  }

  if (providers.length > 1) {
    return new ResilientProvider(new FallbackChainProvider(providers));
  }
  return new ResilientProvider(providers[0]);
}

function createBaseProvider(config: ProviderConfig): MemoryProvider {
  switch (config.provider) {
    case "minimax":
      return new MinimaxProvider(
        requireEnvVar("MINIMAX_API_KEY"),
        config.model,
        config.maxTokens,
      );
    case "anthropic":
      return new AnthropicProvider(
        requireEnvVar("ANTHROPIC_API_KEY"),
        config.model,
        config.maxTokens,
        config.baseURL,
      );
    case "gemini": {
      const geminiKey =
        getProviderKey("GEMINI_API_KEY") || getProviderKey("GOOGLE_API_KEY");
      if (!geminiKey) {
        throw new Error(
          "GEMINI_API_KEY (or GOOGLE_API_KEY) is required for the gemini provider",
        );
      }
      return new OpenRouterProvider(
        geminiKey,
        config.model,
        config.maxTokens,
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      );
    }
    case "openrouter":
      return new OpenRouterProvider(
        requireEnvVar("OPENROUTER_API_KEY"),
        config.model,
        config.maxTokens,
        "https://openrouter.ai/api/v1/chat/completions",
      );
    case "requesty":
      return new RequestyProvider(
        requireEnvVar("REQUESTY_API_KEY"),
        config.model,
        config.maxTokens,
      );
    case "openai": {
      const openaiKey = getProviderKey("OPENAI_API_KEY");
      if (!openaiKey) {
        throw new Error(
          "OPENAI_API_KEY is required for the openai provider",
        );
      }
      return new OpenAIProvider(
        openaiKey,
        config.model,
        config.maxTokens,
        config.baseURL,
      );
    }
    case "noop":
      return new NoopProvider();
    case "agent-sdk":
    default:
      return new AgentSDKProvider(config.model);
  }
}
