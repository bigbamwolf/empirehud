export type FlowRow = {
  id: string
  t: number
  lane: string
  kind: 'prompt' | 'step' | 'tool' | 'agent' | 'done'
  label: string
  status: 'run' | 'ok' | 'fail' | 'deny'
  ms?: number
}

export type RouterPick = {
  t: number
  agent: string
  task: string
  actual: string
  pick: string
  reason: string
  isLive: boolean
}

export type Thought = { lane: string; model: string; step: number; text: string; next: string }

export type Station = { n: number; active: number; fail: number; last: string }

export type AgentNode = { id: string; name: string; model: string; tools: number; isDone: boolean }

export type Graph = {
  phase: 'idle' | 'thinking' | 'tool' | 'answer'
  activeCat: string
  model: string
  steps: number
  prompt: string
  stations: Record<string, Station>
  agents: AgentNode[]
}

export type Tokens = { input: number; output: number; cacheRead: number; steps: number }

declare module 'claude-code' {
  interface PluginState {
    empirehud: {
      flow: FlowRow[]
      thought: Thought | null
      tab: string
      picks: RouterPick[]
      tokens: Tokens
      graph: Graph
      flowFrame: string
      sysFrame: string
    }
  }
}
