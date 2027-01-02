import { AsyncLocalStorage } from 'node:async_hooks'
import type { MemoryProvider } from '../types.js'
import { reportMaintenanceUsage } from '../maintenance/meter.js'

const sdkChildContext = new AsyncLocalStorage<true>()

type ClaudeAgentSdkModule = typeof import('@anthropic-ai/claude-agent-sdk')

export class AgentSDKProvider implements MemoryProvider {
  name = 'agent-sdk'

  constructor(private readonly model?: string) {}

  // Memoize the dynamic import so concurrent callers share one resolution
  // instead of racing to resolve the specifier independently. Keeps the
  // SDK out of the cold-start path for users on other providers.
  private sdkPromise: Promise<ClaudeAgentSdkModule> | null = null

  private loadSdk(): Promise<ClaudeAgentSdkModule> {
    if (!this.sdkPromise) {
      this.sdkPromise = import('@anthropic-ai/claude-agent-sdk')
    }
    return this.sdkPromise
  }

  async compress(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.query(systemPrompt, userPrompt)
  }

  async summarize(systemPrompt: string, userPrompt: string): Promise<string> {
    return this.query(systemPrompt, userPrompt)
  }

  private async query(systemPrompt: string, userPrompt: string): Promise<string> {
    // In-process recursion guard. Concurrent sibling calls (chunked
    // summarize via Promise.all) each have their own ALS frame, so they
    // do not poison each other.
    if (sdkChildContext.getStore()) {
      return ''
    }

    return sdkChildContext.run(true, async () => {
      const { query } = await this.loadSdk()

      const messages = query({
        prompt: userPrompt,
        options: {
          systemPrompt,
          // Only the SDK child and its hooks should skip memory capture.
          env: {
            ...process.env,
            AGENTMEMORY_SDK_CHILD: '1',
            ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
          },
          ...(this.model ? { model: this.model } : {}),
          maxTurns: 1,
          allowedTools: [],
          // Managed MCP policy still applies. Strict mode can conflict with that policy.
          settingSources: [],
          tools: [],
          skills: [],
          persistSession: false,
        },
      })

      let result = ''
      for await (const msg of messages) {
        if (msg.type === 'result') {
          reportMaintenanceUsage(msg.usage)
          result = msg.subtype === 'success' && !msg.is_error && typeof msg.result === 'string' ? msg.result : ''
        }
      }
      return result
    })
  }
}
