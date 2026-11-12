export type PromptCoachKind = 'bug' | 'feature' | 'ui' | 'question' | 'refactor' | 'review' | 'other'
export type PromptCoachSpeed = 'fast' | 'deep' | 'clarify' | 'short'

// The last rewrite: what the person typed, what came back, and whether they took it.
export type PromptCoachLast = {
  original: string
  draft: string
  kind: PromptCoachKind
  speed: PromptCoachSpeed
  model: string
  clarification: string | null
  isFallback: boolean
  isAccepted: boolean
}

// The live coach's verdict on the draft in the box.
export type PromptCoachVerdict = { score: number; kind: PromptCoachKind; hints: string[] }

// What the Prompt Coach pane shows.
export type PromptCoachView =
  | { mode: 'idle' }
  | {
      mode: 'clarify'
      request: string
      speed: PromptCoachSpeed
      kind: PromptCoachKind
      question: string
      choices: string[]
    }
  | { mode: 'working'; request: string; speed: PromptCoachSpeed; model: string }
  | { mode: 'preview' }

declare module 'claude-code' {
  interface PluginState {
    'prompt-enhancer': {
      last: Shaped<PromptCoachLast | null>
      coach: PromptCoachVerdict | null
      view: Shaped<PromptCoachView>
      isCoachOn: boolean
    }
  }
}
