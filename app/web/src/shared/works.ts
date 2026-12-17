import { request } from '../api'
import { projectData, projectHref, type ProjectSummary } from '../pages/projectData'
import { trialHref, trialIndex } from '../trial/entry'
import type { TrialIndexItem } from '../../../server/src/trialTypes'

/** The four states a list of works can be filtered by. */
export type Phase = '准备中' | '进行中' | '已完成' | '待处理'

/**
 * One work, whichever way it was started: a project (every new work), or a film made in the
 * retired conversation entrance. Text-only conversations are not works and are not listed.
 */
export type Work = {
  id: string
  title: string
  updatedAt: number
  /** Opens the work: the studio, or for an older project that only has production runs, its project page. */
  href: string
  /** The other place a project can be opened; films from the retired entrance have no project page. */
  secondary?: { href: string; label: string }
  phase: Phase
  versions: number
  poster?: string
  group?: string
  adopted: boolean
  /** A project carried over from the first version of the studio. */
  legacy: boolean
  /** A film from the retired conversation entrance; its group is set when it is archived. */
  film: boolean
  /** Opened once and never used: no version, file, draft or production run. */
  empty: boolean
}

type Counts = { assetCount?: number; draftCount?: number; runCount?: number }
type ConversationRow = { id: string; assetCount?: number }

function phase(stage?: string, runs = 0): Phase {
  if (stage === 'done' || stage === 'ready') return '已完成'
  if (['failed', 'error', 'unknown', 'interrupted'].includes(stage || '')) return '待处理'
  if (stage && !['created', 'draft', 'empty', 'idle'].includes(stage) || runs) return '进行中'
  return '准备中'
}
const time = (...values: (string | undefined)[]) => Math.max(0, ...values.map(v => Date.parse(v || '') || 0))
const versionsOf = (trial?: TrialIndexItem) => trial?.versionCount ?? (trial && trial.stage !== 'draft' && trial.stage !== 'empty' ? 1 : 0)

function fromProject(p: ProjectSummary & Counts, trial?: TrialIndexItem): Work {
  const versions = versionsOf(trial)
  // An older project with production runs but nothing made in the studio opens on its project page.
  const studio = versions > 0 || p.id.startsWith('filmproject_') || !(p.runCount || p.legacyProjectId)
  const create = trialHref('projects', p.id), manage = projectHref(p.id)
  return {
    id: p.id, title: p.title, updatedAt: time(p.updatedAt, trial?.updatedAt),
    href: studio ? create : manage,
    secondary: studio ? { href: manage, label: '项目资料' } : { href: create, label: '继续创作' },
    phase: phase(trial?.stage || p.latestRunStage || p.legacyStage, p.runCount), versions,
    poster: trial?.posterUrl, group: p.trialGroup, adopted: !!trial?.currentVersionId, legacy: !!p.legacyProjectId, film: false,
    empty: !versions && !p.assetCount && !p.draftCount && !p.runCount && !p.legacyProjectId,
  }
}

function fromFilm(f: TrialIndexItem, assets = 0): Work {
  const versions = versionsOf(f)
  return {
    id: f.id, title: f.title, updatedAt: time(f.updatedAt), href: trialHref('work', f.id),
    phase: phase(f.stage), versions, poster: f.posterUrl, group: f.group, adopted: !!f.currentVersionId,
    legacy: false, film: true, empty: !versions && !assets && !f.archived,
  }
}

/** Every work, newest first. */
export async function loadWorks(): Promise<Work[]> {
  const [projects, made, films, conversations] = await Promise.all([
    projectData.list() as Promise<(ProjectSummary & Counts)[]>,
    trialIndex('projects'),
    trialIndex('work'),
    // Used only for its file counts, to tell an untouched film from one that has files.
    request<ConversationRow[]>('GET', '/api/workflow/work').catch(() => [] as ConversationRow[]),
  ])
  const trials = new Map(made.items.map(t => [t.id, t]))
  const files = new Map(conversations.map(c => [c.id, c.assetCount ?? 0]))
  return [...projects.map(p => fromProject(p, trials.get(p.id))), ...films.items.map(f => fromFilm(f, files.get(f.id)))]
    .sort((a, b) => b.updatedAt - a.updatedAt)
}
