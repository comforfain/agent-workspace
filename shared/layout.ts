export interface LayoutIssue {
  kind: 'orphan' | 'clipped' | 'overflow' | 'small' | 'contrast'
  count: number
}

// 只保留首屏的计数。排版检查和建议均不需要保留截图、DOM、可见文字或输入值。
export interface LayoutSample {
  issues: LayoutIssue[]
  headings: number
  controls: number
  textLength: number
}

export interface LayoutScreens {
  desktop: LayoutSample
}

export interface LayoutReport {
  before: LayoutScreens
  after?: LayoutScreens
  verdict: 'fix' | 'clear' | 'better' | 'keep' | 'uncertain'
  summary: string
  reasons: string[]
  suggestion: string
  fingerprint: string
}
