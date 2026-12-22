import Anthropic from '@anthropic-ai/sdk'
import type { MemoryProvider } from '../types.js'
import { getEnvVar } from '../config.js'
import { assertHeaderText, HARD_BUDGET_CAP_MS, llmTimeoutBudgetMs } from './_fetch.js'

// The SDK waits ten minutes per attempt, long past the 180 s invocation timeout.
// One signal bounds every attempt, so a caller never outlives its own request.
function requestOptions() {
  const budgetMs = getEnvVar('AGENTMEMORY_LLM_TIMEOUT_MS')
    ? llmTimeoutBudgetMs()
    : HARD_BUDGET_CAP_MS
  return { signal: AbortSignal.timeout(budgetMs), maxRetries: 1 }
}

export class AnthropicProvider implements MemoryProvider {
  name = 'anthropic'
  private client: Anthropic
  private model: string
  private maxTokens: number

  constructor(private apiKey: string, model: string, maxTokens: number, baseURL?: string) {
    this.client = new Anthropic({ apiKey, ...(baseURL ? { baseURL } : {}) })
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
    const response = await this.client.messages.create({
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
    }, requestOptions())

    const textBlock = response.content.find((b) => b.type === 'text')
    return textBlock?.text ?? ''
  }

  private async call(systemPrompt: string, userPrompt: string): Promise<string> {
    assertHeaderText('x-api-key', this.apiKey)
    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: this.maxTokens,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    }, requestOptions())

    const textBlock = response.content.find((b) => b.type === 'text')
    return textBlock?.text ?? ''
  }
}
