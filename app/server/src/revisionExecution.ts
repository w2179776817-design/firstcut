import { join } from 'node:path'
import { dirs, loadSettings } from './config.js'
import { inspectProductionDelivery, usableProjectVideo } from './productionDelivery.js'
import { revisionSnapshot } from './revisionPlan.js'
import type { RevisionChange, RevisionPlan } from './revisionTypes.js'
import { providerReceipt, shotRecovery } from './shotRecovery.js'
import { getProject, logLine, updateProject } from './store.js'
import type { CoverageReport, Project, Shot, Storyboard } from './types.js'

interface RevisionRenderer {
  renderShot: (projectId:string, shot:Shot, revisionId:string) => Promise<void>
  renderFinal: (p:Project, dir:string, progress:(text:string)=>Promise<void>) => Promise<{final:string;coverage:CoverageReport}>
}

export function revisionBlocksEdits(p: Project): boolean {
  return p.revision?.status === 'running' ||
    (p.revision?.status === 'failed' && Boolean(p.revisionWork?.shots?.some(shotRecovery)))
}

export function requireIdleRevision(p: Project) {
  if (!revisionBlocksEdits(p)) return
  if (p.revision?.status === 'running') throw new Error('项目正在按已确认的方案改片，请等待完成后再编辑。')
  throw new Error('上一份改片还有待恢复或核实的原任务，请先处理该任务。')
}

function applyChanges(board:Storyboard, changes:RevisionChange[]) {
  for (const change of changes) {
    if (change.kind === 'end_duration') {
      if (!board.endCard) throw new Error('原片尾已不存在，请重新预览')
      board.endCard.duration = change.duration
      if (change.brandHoldSeconds !== undefined) board.endCard.brandHoldSeconds = change.brandHoldSeconds
      continue
    }
    if (change.kind === 'shot_reorder') {
      const byId = new Map(board.shots.map(s => [s.id, s]))
      if (change.order.length !== board.shots.length || new Set(change.order).size !== byId.size || change.order.some(id => !byId.has(id))) {
        throw new Error('原镜头清单已变化，请重新预览')
      }
      const moved = new Map(change.order.map((id, index) => [byId.get(id)!.index, index]))
      for (const block of board.montages) block.afterShot = moved.get(block.afterShot) ?? block.afterShot
      board.shots = change.order.map((id, idx) => ({ ...byId.get(id)!, index: idx }))
      continue
    }
    if (change.kind === 'post_style') {
      if (change.colorGrade !== undefined) board.colorGrade = change.colorGrade
      if (change.transition !== undefined) board.transition = change.transition
      if (change.captionStyle !== undefined) board.captionStyle = change.captionStyle
      if (change.exportQuality !== undefined) board.exportQuality = change.exportQuality
      if (change.safeZone !== undefined) board.safeZone = change.safeZone
      continue
    }
    const shot = board.shots.find(s => s.id === change.shotId)
    if (!shot) throw new Error('原镜头已不存在，请重新预览')
    if (change.kind === 'shot_caption') shot.caption = change.caption
    else {
      shot.description = change.description
      if (change.kind === 'shot_visual') shot.prompt = change.prompt
      else shot.cameraMotion = change.motion
    }
  }
}

function alreadyConfirmed(p:Project, planId:string) {
  return p.revision?.id === planId || p.revision?.previousIds?.includes(planId)
}

// Reserve all work and the quoted generation settings in the same serialized
// write that acknowledges confirmation. No submitted job is kept solely in RAM.
export async function confirmRevision(id:string, plan:RevisionPlan, renderer:RevisionRenderer) {
  if (plan.projectId !== id) throw new Error('这份预览属于另一项目')
  const existing = await getProject(id)
  if (!existing) throw new Error('找不到项目')
  if (alreadyConfirmed(existing, plan.id)) {
    if (existing.revision?.id === plan.id && existing.revision.status === 'running') resumeRevision(id, plan.id, renderer)
    return
  }
  const reserved = await updateProject(id, p => {
    if (alreadyConfirmed(p, plan.id)) return
    requireIdleRevision(p)
    const settings = loadSettings().xyq
    if (!p.storyboard || p.stage !== plan.stage || revisionSnapshot(p, settings) !== plan.snapshot)
      throw new Error('项目或生成设置已变化，请重新预览后确认。')
    if (p.storyboard.shots.some(s => s.keyframeStatus === 'running')) throw new Error('请等分镜图绘制完成后再预览。')
    const board = structuredClone(p.storyboard)
    applyChanges(board, plan.changes)
    const previousIds = p.revision ? [...(p.revision.previousIds || []), p.revision.id] : undefined
    if (plan.stage === 'storyboard') {
      p.storyboard = board
      p.revision = {...plan, status:'applied', previousIds}
      delete p.revisionWork
      logLine(p, '已按确认方案修改分镜，尚未生成镜头。')
      return
    }
    const visualIds = new Set(plan.changes.flatMap(change =>
      change.kind === 'shot_visual' || change.kind === 'shot_motion' ? [change.shotId] : []))
    const delivery = inspectProductionDelivery({...p, storyboard: board}, visualIds)
    if (!delivery.assets || (p.stage === 'done' && !delivery.ready))
      throw new Error(delivery.problem || '要保留的原素材不全，暂时无法局部改片。')
    const shots = board.shots.filter(s => visualIds.has(s.id))
    for (const s of shots) {
      if (shotRecovery(s)) throw new Error('改片镜头仍有待恢复或核实的原任务。')
      delete s.job
      delete s.providerState
      delete s.output
      delete s.error
      s.status = 'pending'
    }
    const {videoModel, resolution, creditsPerSecond} = settings
    p.revisionWork = {plan, shots, xyq:{videoModel,resolution,creditsPerSecond}}
    p.revision = {...plan, status:'running', previousIds}
    p.activity = '正在执行已确认的改片方案'
    logLine(p, `已确认 ${plan.changes.length} 处修改，预计 ${plan.estimatedCredits} 积分。`)
  }, true)
  if (reserved.revision?.id === plan.id && reserved.revision.status === 'running') resumeRevision(id, plan.id, renderer)
}

const ready = (p: Project, shot: Shot) => shot.status === 'done' && !!usableProjectVideo(p, shot.output)
const canRenderLocally = (p: Project, shot: Shot) => !shot.kind.startsWith('ai_') || p.productionScope?.offline === true

export function revisionRecovery(p: Project): 'resume' | 'verify' | undefined {
  const { revision, revisionWork: work } = p
  if (revision?.status !== 'failed' || work?.plan?.id !== revision.id || !Array.isArray(work.shots)) return
  if (work.shots.some(s => shotRecovery(s) === 'verify' ||
    (s.status === 'done' && !ready(p, s) && !providerReceipt(s.job) && !canRenderLocally(p, s)))) return 'verify'
  if (work.shots.some(s => s.providerState === 'terminal')) return
  if (revisionSnapshot(p, work.xyq, revision.previousIds?.at(-1) ?? null) === work.plan.snapshot) return 'resume'
}

export async function recoverRevision(id: string, revisionId: string, renderer: RevisionRenderer) {
  const p = await updateProject(id, project => {
    const revision = project.revision
    if (revision?.id !== revisionId) throw new Error('此改片记录已变更，请重新打开。')
    if (revision.status === 'applied' || revision.status === 'running') return
    const recovery = revisionRecovery(project)
    if (recovery === 'verify') throw new Error('改片中有结果不确定的任务，请先核对供应商记录。')
    if (recovery !== 'resume') throw new Error('当前改片无法续做，请核对改片记录。')
    revision.status = 'running'
    delete revision.error
    project.activity = '正在执行已确认的改片方案'
  }, true)
  if (p.revision?.status === 'running') resumeRevision(id, revisionId, renderer)
}

const activeRevisions = new Set<string>()

export function resumeRevision(id:string, revisionId:string, renderer:RevisionRenderer) {
  if (activeRevisions.has(revisionId)) return
  activeRevisions.add(revisionId)
  void execute(id, revisionId, renderer)
    .catch(error => console.error('改片状态存储失败', error))
    .finally(() => activeRevisions.delete(revisionId))
}

async function execute(id:string, revisionId:string, renderer:RevisionRenderer) {
  const original = await getProject(id)
  if (original?.revision?.id !== revisionId || original.revision.status !== 'running') return
  try {
    const work = original.revisionWork
    if (!work || work.plan.id !== revisionId) throw new Error('找不到这次改片的工作记录')
    for (const shot of work.shots) {
      if (ready(original, shot)) continue
      if (shot.status === 'done') {
        const receipt = providerReceipt(shot.job)
        if (!receipt && !canRenderLocally(original, shot)) throw new Error('已完成的镜头文件缺失，且没有可查询的原任务。')
        await updateProject(id, p => {
          const current = p.revisionWork!.shots.find(s => s.id === shot.id)!
          current.status = receipt ? 'running' : 'pending'
        })
      }
      await renderer.renderShot(id, shot, revisionId)
      const latest = (await getProject(id))?.revisionWork?.shots.find(s => s.id === shot.id)
      if (!latest || !ready(original, latest))
        throw new Error(latest?.error || '镜头文件未生成')
    }
    const staged = (await getProject(id))!
    if (staged.revision?.id !== revisionId || staged.revision.status !== 'running') return
    const {plan,shots} = staged.revisionWork!
    const board = staged.storyboard!
    applyChanges(board, plan.changes)
    const replacements = new Map(shots.map(shot => [shot.id, shot]))
    board.shots = board.shots.map(shot => replacements.get(shot.id) ?? shot)
    let result: {final:string;coverage:CoverageReport} | undefined
    if (plan.stage === 'done') {
      const outDir = join(dirs.projects, id, 'revisions', revisionId)
      result = await renderer.renderFinal(staged, outDir, async activity => {
        await updateProject(id, p => {p.activity = activity})
      })
    }
    // Publish the new storyboard, changed shot references and finished MP4
    // atomically. A restart before here can reuse already rendered working shots.
    await updateProject(id, p => {
      if (p.revision?.id !== revisionId || p.revision.status !== 'running') return
      p.storyboard = board
      if (result) {
        p.final = result.final
        p.verifiedFinal = result.final
        p.coverage = result.coverage
      }
      p.revision.status = 'applied'
      delete p.revisionWork
      delete p.activity
      logLine(p, '已完成本次局部改片。')
    }, true)
  } catch (error) {
    await updateProject(id, p => {
      if (p.revision?.id !== revisionId || p.revision.status !== 'running') return
      p.revision.status = 'failed'
      p.revision.error = String(error instanceof Error ? error.message : error).slice(0,1200)
      delete p.activity
      logLine(p, `本次改片未完成，已保留原版本：${p.revision.error}`)
    }, true)
  }
}
