// Public contract shared by the two creation entrances. Credentials and provider IDs stay on the server.
export type TrialScope = 'projects' | 'work'
export type TrialOperation =
  | 'create'
  | 'reroll'
  | 'insert'
  | 'delete'
  | 'trim'
  | 'caption'
  | 'reorder'
  | 'mute'
  | 'crop'
  | 'music'
  | 'endcard'
  | 'grade'
  | 'erase_subtitle'
export type TrialStage = 'queued' | 'working' | 'paused' | 'ready' | 'failed' | 'unknown'
export type TrialShotStatus = 'queued' | 'submitting' | 'generating' | 'retrieving' | 'ready' | 'failed' | 'unknown'
export type TrialColorGrade = 'natural' | 'warm_film' | 'cool_cinema' | 'soft_mood' | 'vivid_promo' | 'bw_art'
export type TrialShootingMode = 'auto' | 'continuous' | 'shot_by_shot'
export type TrialReferenceMode = 'first_frame' | 'reference'
export interface TrialRange { start: number; end: number }
export interface TrialEndCard { brand?: string; endLine?: string; seconds?: number }
export interface TrialMusic { id: string; name: string; size: number }
export interface TrialDirectorBible {
  storyArc: string
  characterLock?: string
  visualTone: string
  soundDesign: string
  forbidden?: string
  shootingMode: 'continuous' | 'shot_by_shot' | 'local'
}
export interface TrialShot {
  id: string
  prompt: string
  seconds: number
  assetIds: string[]
  roles: Record<string, string>
  caption?: string
  chainFromPrevious?: boolean
  status: TrialShotStatus
  url?: string
  posterUrl?: string
  error?: string
  locked?: boolean
  localVideoId?: string
  startFrame?: number
  endFrame?: number
  timelineFrames?: number
  sourceFrames?: number
  handleFrames?: number
  providerSeconds?: number
}
export interface TrialReferenceCheck {
  shotId: string
  verdict: 'pass' | 'blocked' | 'offline'
  reason: string
  redrawn: boolean
}
export interface TrialDirectorReview {
  status: 'pending' | 'drawing' | 'paused' | 'ready' | 'failed' | 'blocked'
  progress?: { shotId:string; stage:'drawing'|'reviewing'|'redrawing'; reason?:string }
  checks?: TrialReferenceCheck[]
  images: { shotId: string; url: string }[]
  finishingCurrent?: boolean
  error?: string
}
/** The director's own review before a proposal reached her: passes run, the reviewer's score, what was changed. */
export interface TrialSelfReview {
  rounds: number
  score?: number
  notes: string[]
}
export interface TrialQuote {
  directorReview?: TrialDirectorReview
  directorMessage?: string
  selfReview?: TrialSelfReview
  bible?: TrialDirectorBible
  referenceMode?: TrialReferenceMode
  colorGrade?: TrialColorGrade
  shootingMode?: TrialShootingMode
  chainFromPrevious?: boolean
  id: string
  revision: number
  scope: TrialScope
  ownerId: string
  operation: TrialOperation
  prompt: string
  assetIds: string[]
  roles: Record<string, string>
  ratio: string
  seconds: number
  shots: TrialShot[]
  affectedShotIds: string[]
  estimatedCredits: number
  expiresAt: string
  versionId?: string
  shotId?: string
  at?: number
  range?: TrialRange
  locks: string[]
  templateId?: string
  bgmId?: string
  bgmName?: string
  endCard?: TrialEndCard
  keepOriginalAudio?: boolean
}
export interface TrialCutReview {
  status: 'checking' | 'passed' | 'attention' | 'unavailable' | 'offline'
  checked: number
  total: number
  findings: {from:number; to:number; note:string}[]
  note?: string
  retryable?: boolean
}
export interface TrialVersion {
  cutReview?: TrialCutReview
  reviewedImages?: TrialDirectorReview['images']
  directorMessage?: string
  bible?: TrialDirectorBible
  colorGrade?: TrialColorGrade
  id: string
  parentId?: string
  createdAt: string
  status: TrialStage
  operation: TrialOperation
  prompt: string
  ratio: string
  shots: TrialShot[]
  templateId?: string
  bgmId?: string
  bgmName?: string
  endCard?: TrialEndCard
  finalUrl?: string
  finalPosterUrl?: string
  error?: string
  providerRecovery?: 'query' | 'verify'
  retryableLocal?: boolean
  quoteId: string
  estimatedCredits: number
  actualCredits?: number | null
}
export interface TrialLedgerEntry {
  quoteId: string
  versionId: string
  estimatedCredits: number
  actualCredits: number | null
  reconciledAt?: string
  approvedMaxCredits?: number
  overBudget?: boolean
  status: 'reserved' | 'settled' | 'unknown' | 'released'
  at: string
}
export interface TrialEvent {
  at: string
  kind: string
  versionId?: string
  shotId?: string
  detail: string
}
export interface TrialState {
  scope: TrialScope
  ownerId: string
  title: string
  revision: number
  currentVersionId?: string
  creditsPerSecond: number
  offline: boolean
  versions: TrialVersion[]
  archive?: { group: string; at: string }
  quote?: TrialQuote
  ledger: TrialLedgerEntry[]
  events: TrialEvent[]
  music?: TrialMusic[]
}
export interface TrialIndexItem {
  id: string
  title: string
  updatedAt: string
  stage: string
  currentVersionId?: string
  group?: string
  archived?: boolean
  /** Summaries written before these fields existed omit them until the owner is saved or the server restarts. */
  versionCount?: number
  posterUrl?: string
  ratio?: string
}
