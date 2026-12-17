import type { CaptionStyle, ColorGrade, ExportQuality, TransitionStyle } from './types.js'

export type RevisionStage = 'storyboard' | 'review_shots' | 'done'

interface ChangePreview {
  label: string
  before: string
  after: string
  /** Estimated video credits payable by confirming this individual change. */
  credits: number
  /** Cost of this shot at the later storyboard generation step. */
  deferredCredits?: number
}

export type ShotVisualChange = ChangePreview & {
  kind: 'shot_visual'
  shotId: string
  shotNumber: number
  description: string
  prompt: string
}

export type ShotReorderChange = ChangePreview & {
  kind: 'shot_reorder'
  /** New ordered list of shot IDs covering every existing shot once. */
  order: string[]
}

export type PostStyleChange = ChangePreview & {
  kind: 'post_style'
  colorGrade?: ColorGrade
  transition?: TransitionStyle
  captionStyle?: CaptionStyle
  exportQuality?: ExportQuality
  safeZone?: boolean
}

export type RevisionChange = ShotVisualChange | ShotReorderChange | PostStyleChange | (ChangePreview & {
  kind: 'shot_motion'
  shotId: string
  shotNumber: number
  description: string
  motion: 'in' | 'out'
}) | (ChangePreview & {
  kind: 'shot_caption'
  shotId: string
  shotNumber: number
  caption: string
}) | (ChangePreview & {
  kind: 'end_duration'
  duration: number
  /** Seconds at the end during which only the brand remains visible. */
  brandHoldSeconds?: number
})

export interface RevisionPlan {
  id: string
  projectId: string
  request: string
  stage: RevisionStage
  snapshot: string
  changes: RevisionChange[]
  estimatedCredits: number
  /** When editing a storyboard, these credits are part of later video generation. */
  deferredCredits: number
}
