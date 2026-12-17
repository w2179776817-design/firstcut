import type { TrialEndCard, TrialScope } from './api'
import type { Choice } from './references'

// Only editable form data belongs here. Never store file bytes, URLs, modal state or consent.
export type StudioDraft = {
  text: string
  choice: Choice
  ratio: string
  length?: number
  templateId: string
  bgmId: string
  endCard: TrialEndCard
}

const key = (scope: TrialScope, id: string) => 'studio.trial.create.v2:' + scope + ':' + id
const validIds = (v: unknown): v is string[] =>
  Array.isArray(v) && v.length <= 64 && v.every(i => typeof i === 'string' && i.length > 0 && i.length <= 160)

export function readStudioDraft(scope: TrialScope, id: string): StudioDraft | undefined {
  try {
    const raw = sessionStorage.getItem(key(scope, id))
    if (!raw || raw.length > 100_000) return
    const d = JSON.parse(raw) as Partial<StudioDraft> | null
    if (!d || typeof d.text !== 'string' || d.text.length > 6000) return
    if (!validIds(d.choice?.ids) || !d.choice?.roles || typeof d.choice.roles !== 'object') return
    if (!d.choice.ids.every(i => typeof d.choice!.roles[i] === 'string')) return
    if (typeof d.ratio !== 'string' || !['9:16', '16:9', '1:1', '3:4', '4:3'].includes(d.ratio)) return
    if (d.length !== undefined && (typeof d.length !== 'number' || !Number.isFinite(d.length) || d.length < 0.5 || d.length > 120)) return
    if (typeof d.templateId !== 'string' || d.templateId.length > 40) return
    if (typeof d.bgmId !== 'string' || d.bgmId.length > 240) return
    const endCard: TrialEndCard = {}
    if (d.endCard && typeof d.endCard === 'object') {
      if (typeof d.endCard.brand === 'string' && d.endCard.brand.length <= 30) endCard.brand = d.endCard.brand
      if (typeof d.endCard.endLine === 'string' && d.endCard.endLine.length <= 60) endCard.endLine = d.endCard.endLine
    }
    return { text: d.text, choice: d.choice, ratio: d.ratio, length: d.length, templateId: d.templateId, bgmId: d.bgmId, endCard }
  } catch { /* Optional tab storage can be unavailable or contain an obsolete draft. */ }
}

export function saveStudioDraft(scope: TrialScope, id: string, d: StudioDraft) {
  try {
    const empty = !d.text && !d.choice.ids.length && d.ratio === '9:16' && d.length === undefined &&
      d.templateId === 'auto' && !d.bgmId && !d.endCard.brand && !d.endCard.endLine
    if (empty) sessionStorage.removeItem(key(scope, id))
    else sessionStorage.setItem(key(scope, id), JSON.stringify(d))
    return true
  } catch { return false }
}
