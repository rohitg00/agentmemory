import { getEnvVar } from "../config.js";
import { reportMaintenanceUsage } from "../maintenance/meter.js";
import { CompressOutputSchema, SummaryOutputSchema } from "../eval/schemas.js";
import { parseCompressionXml } from "../prompts/compression-output.js";
import { COMPRESSION_SYSTEM } from "../prompts/compression.js";
import { parseRecoveredSummary, REDUCE_SYSTEM, SUMMARY_SYSTEM } from "../prompts/summary.js";
import { scrubRecord } from "../functions/privacy.js";
import type { MemoryProvider } from "../types.js";
import {
  fetchWithTimeout,
  llmCallerDeadline,
  llmFallbackPending,
  llmTimeoutBudgetMs,
} from "./_fetch.js";

const RETRY_BUDGET_FLOOR = 4096;
const RETRY_BUDGET_CEILING = 16384;
const MIN_RETRY_WINDOW_MS = 1000;
const CALLER_RESERVE_MS = 2000;
const REASONING_EFFORTS = new Set([
  "max",
  "xhigh",
  "high",
  "medium",
  "low",
  "minimal",
  "none",
]);

type Choice = {
  finish_reason?: string;
  message?: {
    content?: string | null;
    refusal?: string | null;
    reasoning?: string;
    reasoning_content?: string;
    reasoning_details?: unknown[];
  };
};

type Completion = {
  model?: unknown;
  choices?: Choice[];
  usage?: {
    completion_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
};

export function incompleteRetryBudget(maxTokens: number): number | undefined {
  if (!Number.isFinite(maxTokens) || maxTokens >= RETRY_BUDGET_CEILING) {
    return undefined;
  }
  return Math.min(
    RETRY_BUDGET_CEILING,
    Math.max(RETRY_BUDGET_FLOOR, maxTokens * 2),
  );
}

function resolveReasoningEffort(): string | undefined {
  const raw = getEnvVar("OPENROUTER_REASONING_EFFORT")?.trim().toLowerCase();
  if (!raw) return undefined;
  if (REASONING_EFFORTS.has(raw)) return raw;
  console.warn(
    `[agentmemory] Ignoring OPENROUTER_REASONING_EFFORT=${JSON.stringify(raw)}; expected one of ${[...REASONING_EFFORTS].join(", ")}`,
  );
  return undefined;
}

function includeReasoning(): boolean | undefined {
  const value = getEnvVar("OPENROUTER_INCLUDE_REASONING")?.trim().toLowerCase();
  if (!value) return undefined;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  console.warn("[agentmemory] Ignoring OPENROUTER_INCLUDE_REASONING. Expected true, false, 1 or 0.");
  return undefined;
}

// Some endpoints put the requested XML in a reasoning field. Never use
// free-form reasoning, or extract a possible draft from surrounding prose.
function recoverStructuredAnswer(choice: Choice | undefined, systemPrompt: string): string | undefined {
  const message = choice?.message;
  if (!message || message.content?.trim() || message.refusal ||
      (choice.finish_reason != null && choice.finish_reason !== "stop")) return;
  // Workflow compression also uses <summary>, but has its own format and retry policy.
  const root = systemPrompt === SUMMARY_SYSTEM || systemPrompt === REDUCE_SYSTEM
    ? "summary"
    : systemPrompt.startsWith(COMPRESSION_SYSTEM) ? "observation" : undefined;
  if (!root) return;
  let invalidDraft = false;
  for (const field of [message.reasoning, message.reasoning_content]) {
    if (typeof field !== "string") continue;
    const xml = field.trim();
    if (!xml.startsWith(`<${root}>`)) continue;
    const end = `</${root}>`;
    if (!xml.endsWith(end) || xml.indexOf(end) !== xml.length - end.length) continue;
    // A partial draft would stop the fallback chain before downstream validation.
    const complete = root === "observation"
      ? CompressOutputSchema.safeParse(scrubRecord(parseCompressionXml(xml))).success
      : SummaryOutputSchema.safeParse(scrubRecord(parseRecoveredSummary(xml))).success;
    if (complete) return xml;
    invalidDraft = true;
  }
  // Let the next provider try first. At the end of the chain an empty result
  // requests a corrective prompt without passing the draft to the caller.
  if (invalidDraft && !llmFallbackPending()) return "";
}

export class OpenRouterProvider implements MemoryProvider {
  name: string;
  private apiKey: string;
  private model: string;
  private maxTokens: number;
  private baseUrl: string;
  private isOpenRouter: boolean;
  private retryIncomplete: boolean;
  private reasoningEffort?: string;
  private includeReasoning?: boolean;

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
    this.isOpenRouter = new URL(baseUrl).hostname === "openrouter.ai";
    this.name = this.isOpenRouter ? "openrouter" : "gemini";
    const retrySetting = getEnvVar("OPENROUTER_RETRY_INCOMPLETE")?.trim().toLowerCase();
    this.retryIncomplete =
      this.isOpenRouter && retrySetting !== "false" && retrySetting !== "0";
    if (this.isOpenRouter) {
      this.reasoningEffort = resolveReasoningEffort();
      this.includeReasoning = includeReasoning();
    }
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
    const deadline = Date.now() + llmTimeoutBudgetMs();
    const { data: first, recovered } = await this.request(
      systemPrompt,
      userPrompt,
      this.maxTokens,
      deadline,
    );
    if (recovered !== undefined) return recovered;
    const choice = first.choices?.[0];
    const partial = choice?.message?.content?.trim() ? choice.message.content : undefined;
    const retryBudget = this.retryBudgetFor(choice, partial);
    const caller = llmCallerDeadline();
    const retryDeadline =
      caller === undefined ? deadline : Math.min(deadline, caller - CALLER_RESERVE_MS);

    if (
      retryBudget !== undefined &&
      retryDeadline - Date.now() >= MIN_RETRY_WINDOW_MS
    ) {
      console.warn(
        `[agentmemory] OpenRouter completion incomplete; retrying once ${JSON.stringify({
          model: first.model,
          finishReason: choice?.finish_reason,
          maxTokens: this.maxTokens,
          retryMaxTokens: retryBudget,
          completionTokens: first.usage?.completion_tokens,
          reasoningTokens: first.usage?.completion_tokens_details?.reasoning_tokens,
        })}`,
      );
      try {
        const { data: second, recovered: retryAnswer } = await this.request(
          systemPrompt,
          userPrompt,
          retryBudget,
          retryDeadline,
        );
        if (retryAnswer !== undefined) return retryAnswer || partial || "";
        if (!partial || this.improves(second.choices?.[0], partial)) {
          return this.extract(second, retryBudget);
        }
      } catch (err) {
        if (!partial) throw err;
      }
    }

    return this.extract(first, this.maxTokens);
  }

  private improves(retry: Choice | undefined, partial: string): boolean {
    const content = retry?.message?.content;
    if (!content?.trim()) return false;
    if (retry?.finish_reason === "length") return content.length >= partial.length;
    return retry?.finish_reason === "stop" || retry?.finish_reason == null;
  }

  private retryBudgetFor(
    choice: Choice | undefined,
    partial: string | undefined,
  ): number | undefined {
    if (!this.retryIncomplete || !choice || choice.message?.refusal) {
      return undefined;
    }
    if (!partial && llmFallbackPending()) return undefined;
    const incomplete =
      choice.finish_reason === "length" ||
      (choice.finish_reason === "stop" && !partial);
    return incomplete ? incompleteRetryBudget(this.maxTokens) : undefined;
  }

  private async request(
    systemPrompt: string,
    userPrompt: string,
    maxTokens: number,
    deadline: number,
  ): Promise<{ data: Completion; recovered: string | undefined }> {
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    };
    if (this.reasoningEffort || this.includeReasoning !== undefined) {
      body.reasoning = {
        ...(this.reasoningEffort && { effort: this.reasoningEffort }),
        ...(this.includeReasoning !== undefined && { exclude: !this.includeReasoning }),
      };
    }

    const response = await fetchWithTimeout(
      this.baseUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          ...(this.isOpenRouter
            ? { "HTTP-Referer": "https://github.com/rohitg00/agentmemory" }
            : {}),
        },
        body: JSON.stringify(body),
      },
      Math.max(1, deadline - Date.now()),
    );

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`${this.name} API error (${response.status}): ${text}`);
    }

    const data = (await response.json()) as Completion;
    reportMaintenanceUsage(data.usage);
    const recovered = this.includeReasoning
      ? recoverStructuredAnswer(data.choices?.[0], systemPrompt)
      : undefined;
    return { data, recovered };
  }

  private extract(data: Completion, maxTokens: number): string {
    const choice = data.choices?.[0];
    const content = choice?.message?.content;
    if (content?.trim()) return content;
    if (choice?.finish_reason === "length") {
      throw new Error(
        `${this.name} response hit max_tokens (${maxTokens}) before any content. Raise MAX_TOKENS.`,
      );
    }
    if (choice?.message?.reasoning || choice?.message?.reasoning_content || choice?.message?.reasoning_details?.length) {
      throw new Error(
        `${this.name} returned reasoning but no answer. Raise MAX_TOKENS or use a model that returns content.`,
      );
    }
    throw new Error(
      `${this.name} returned unexpected response. Expected a non-empty message.content.`,
    );
  }
}
