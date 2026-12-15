import type { Advice } from './advice.ts'
import type { LayoutScreens } from './layout.ts'
import type { InteractionTrial } from './automatic.ts'

export const visualSizes = {
  phone: {width: 390, height: 610},
  desktop: {width: 1100, height: 720},
} as const
export type VisualSize = keyof typeof visualSizes

export interface VisualPreview {
  version: string
  goal: string
  size: VisualSize
  token: string
  expiresAt: number
  images: {slot: 'A' | 'B' | 'C'; src: string}[]
}

export interface RecommendationPreview extends VisualPreview {
  acceptance: string
  materials: {slot: string; files: {path: string; content: string}[]; trials: InteractionTrial[]}[]
  model: string
}

export interface Recommendation extends Advice {
  size: VisualSize | 'layout'
  layouts?: Record<'A' | 'B' | 'C', LayoutScreens>
  comparison: {slot: string; visual: string; code: string}[]
}
