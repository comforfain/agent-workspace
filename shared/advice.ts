export interface Advice {
  runId: string
  choice: string | null
  reason: string
  caution: string
  model: string | null
}

export interface AdviceResponse {
  advice: Advice
}
