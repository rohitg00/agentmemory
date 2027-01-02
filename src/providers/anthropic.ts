import Anthropic from '@anthropic-ai/sdk'
import type { MemoryProvider } from '../types.js'
import { getEnvVar } from '../config.js'
import { reportMaintenanceUsage } from '../maintenance/meter.js'
import {
  assertHeaderText, HARD_BUDGET_CAP_MS, llmTimeoutBudgetMs, MAX_RETRY_DELAY_MS, parseRetryAfter,
  RETRIES_BY_STATUS, withinDeadline,
} from './_fetch.js'

// The SDK allows two retries whatever the status is, and waits as long as the server
// asks. The header by which a server can forbid a retry applies the limits of the
// fetch-based providers to it.
async function fetchWithRetryLimit(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init)
  const retried = Number(new Headers(init?.headers).get('X-Stainless-Retry-Count') ?? 0)
  // The SDK prefers the header in milliseconds.
  const wait = Number.parseFloat(response.headers.get('retry-after-ms') ?? '') || (parseRetryAfter(response.headers.get('retry-after')) ?? 0)
  if (response.ok || (retried < (RETRIES_BY_STATUS[response.status] ?? 1) && wait <= MAX_RETRY_DELAY_MS)) return response
  const headers = new Headers(response.headers)
  headers.set('x-should-retry', 'false')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

export class AnthropicProvider implements MemoryProvider {
  name = 'anthropic'
  private client: Anthropic
  private model: string
  private maxTokens: number

  constructor(private apiKey: string, model: string, maxTokens: number, baseURL?: string) {
    this.client = new Anthropic({ apiKey, fetch: fetchWithRetryLimit, ...(baseURL ? { baseURL } : {}) })
    this.model = model
    this.maxTokens = maxTokens
  }

  async compress(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.call(systemPrompt, userPrompt)
  }

  async summarize(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.call(systemPrompt, userPrompt)
  }

  async describeImage(imageData: string, mimeType: string, prompt: string): Promise<string> {
    const response = await this.create({
      model: this.model,
      max_tokens: this.maxTokens,
      messages: [{
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: mimeType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp', data: imageData },
          },
          { type: 'text', text: prompt },
        ],
      }],
    })

    const textBlock = response.content.find((b) => b.type === 'text')
    return textBlock?.text ?? ''
  }

  // The SDK waits ten minutes per attempt, long past the 180 s invocation timeout,
  // so one signal bounds every attempt. It does not look at the signal while it
  // waits before a retry, so the deadline ends that wait as well.
  private async create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> {
    assertHeaderText('x-api-key', this.apiKey)
    const budgetMs = getEnvVar('AGENTMEMORY_LLM_TIMEOUT_MS')
      ? llmTimeoutBudgetMs()
      : HARD_BUDGET_CAP_MS
    const deadline = Date.now() + budgetMs
    const response = await withinDeadline(
      this.client.messages.create(params, { signal: AbortSignal.timeout(budgetMs) }),
      deadline,
    )
    reportMaintenanceUsage(response.usage)
    return response
  }

  private async call(systemPrompt: string, userPrompt: string): Promise<string> {
    const response = await this.create({
      model: this.model,
      max_tokens: this.maxTokens,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    })

    const textBlock = response.content.find((b) => b.type === 'text')
    return textBlock?.text ?? ''
  }
}
