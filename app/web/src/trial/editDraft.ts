import type { Anchor } from './Media'
import type { Choice } from './references'
import type { TrialOperation, TrialScope, TrialVersion } from './api'

// One active edit per creation space and tab. Form values only, never media, URLs or approval.
export type EditDraft = {
  quoteId?: string
  anchor: Anchor
  operation: Exclude<TrialOperation, 'create'>
  text: string
  duration: number
  choice: Choice
  nextBgm?: string
  brand?: string
  endLine?: string
  partial: boolean
  keepOriginalAudio?: boolean
  start: number
  end: number
  position: number
  locks: string[]
  order: string[]
}

const OPS = new Set(['reroll', 'insert', 'trim', 'caption', 'mute', 'crop', 'reorder', 'delete', 'music', 'endcard', 'grade', 'erase_subtitle'])
const ROLES = new Set(['reference', 'subject', 'style', 'first_frame', 'composition', 'character', 'scene', 'product', 'motion', 'local'])
const isId = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 160
const validIds = (a: unknown, n: number): a is string[] =>
  Array.isArray(a) && a.length <= n && a.every(isId) && new Set(a).size === a.length
const key = (scope: TrialScope, owner: string) => 'studio.trial.edit.v2:' + scope + ':' + owner

export function readEditDraft(scope: TrialScope, owner: string): EditDraft | undefined {
  try {
    const raw = sessionStorage.getItem(key(scope, owner))
    if (!raw || raw.length > 100_000) return
    const d = JSON.parse(raw) as EditDraft
    if (!d || !isId(d.anchor?.versionId) || !isId(d.anchor.shotId) || !Number.isFinite(d.anchor.at) || d.anchor.at < 0) return
    if (d.anchor.fromPlayer !== undefined && typeof d.anchor.fromPlayer !== 'boolean') return
    if (!OPS.has(d.operation) || typeof d.text !== 'string' || d.text.length > 3000) return
    if (d.quoteId!==undefined&&!isId(d.quoteId)) return
    if ([d.brand,d.endLine,d.nextBgm].some(value=>value!==undefined&&typeof value!=='string')) return
    if (!Number.isFinite(d.duration) || d.duration < 0.5 || d.duration > 15) return
    if (!validIds(d.choice?.ids, 8) || !d.choice.roles || typeof d.choice.roles !== 'object') return
    if (!d.choice.ids.every(k => ROLES.has(d.choice.roles[k]))) return
    if (typeof d.partial !== 'boolean' || (d.keepOriginalAudio !== undefined && typeof d.keepOriginalAudio !== 'boolean') || ![d.start, d.end].every(Number.isFinite) || !Number.isSafeInteger(d.position)) return
    if (!validIds(d.locks, 256) || !validIds(d.order, 256)) return
    return d
  } catch { return }
}

export function matchesEditTarget(d: EditDraft, v: TrialVersion | undefined): v is TrialVersion {
  if (!v || v.status !== 'ready' || v.id !== d.anchor.versionId) return false
  const shots = new Set(v.shots.map(s => s.id))
  return shots.has(d.anchor.shotId) && shots.size === d.order.length &&
    d.order.every(s => shots.has(s)) && d.locks.every(s => shots.has(s)) &&
    d.position >= 0 && d.position <= v.shots.length
}

export function saveEditDraft(scope: TrialScope, owner: string, d: EditDraft | undefined) {
  try {
    if (d) sessionStorage.setItem(key(scope, owner), JSON.stringify(d))
    else sessionStorage.removeItem(key(scope, owner))
    return true
  } catch { return false }
}
