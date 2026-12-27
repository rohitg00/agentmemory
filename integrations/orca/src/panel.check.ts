import { defineCheck } from 'orca/testing'
import type { MemoryItem, ServerStatus } from './protocol'

const url = 'http://localhost:3111'
const viewerUrl = 'http://localhost:3113'
const connected: ServerStatus = { state: 'connected', url, viewerUrl, project: 'storefront', version: '1.0.0', counts: { project: 2, all: 9 }, degraded: false }
const memories: MemoryItem[] = [
  { id: 'mem_1', title: 'Prices are integer cents', type: 'decision', text: 'Prices are integer cents.', files: ['src/cart.ts'], at: null, score: null },
  { id: 'mem_2', title: 'Run the cart tests with npm test -- cart', type: 'command', text: 'Run the cart tests with npm test -- cart.', files: [], at: null, score: null }
]
const agents = () => ({ agents: [] })

export default defineCheck({
  connected: {
    requests: { 'memory.status': () => connected, 'memory.recent': () => ({ items: memories, project: 'storefront', error: null }), 'memory.agents': agents }
  },
  'no memories': {
    requests: {
      'memory.status': () => ({ ...connected, counts: { project: 0, all: 0 } }),
      'memory.recent': () => ({ items: [], project: 'storefront', error: null }),
      'memory.agents': agents
    }
  },
  offline: {
    requests: {
      'memory.status': () => ({ state: 'unreachable', url, viewerUrl, project: 'storefront', message: 'agentmemory is not running at this URL.', startable: true }),
      'memory.recent': () => ({ items: [], project: null, error: null }),
      'memory.agents': agents
    }
  }
})
