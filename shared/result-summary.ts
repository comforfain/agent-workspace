import type {ProjectTrialTarget} from './project-trial.ts'

// 只解释本次确认过的版本。模型给出的倾向不代表通过验收或已被采用。
export interface ResultSummary {
  targets: ProjectTrialTarget[]
  model: string | null
  items: {slot: 'A' | 'B'; change: string; risk: string; tryIt: string}[]
  choice: 'A' | 'B' | null
  reason: string
}
