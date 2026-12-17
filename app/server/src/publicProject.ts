import type { Project, Shot } from './types.js'
import type { RevisionChange } from './revisionTypes.js'
import { revisionBlocksEdits, revisionRecovery } from './revisionExecution.js'
import { providerReceipt, shotRecovery } from './shotRecovery.js'
import { inspectProductionDelivery, publicProductionStage, usableProjectVideo } from './productionDelivery.js'

const shotStates = new Set(['pending', 'submitting', 'running', 'done', 'failed'])
const keyframeStates = new Set(['running', 'done', 'failed'])

function pick<T extends object, K extends keyof T>(value: T, ...keys: K[]): Pick<T, K> {
  return Object.fromEntries(keys.map(key => [key, value[key]])) as Pick<T, K>
}

// Older records may contain signed URLs and absolute workstation paths in output fields.
function mediaPath(projectId: string, value?: string) {
  if (typeof value !== 'string' || !value.startsWith('projects/' + projectId + '/')) return undefined
  const segments = value.split('/')
  if (segments.some(s => !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(s))) return undefined
  return /\.(mp4|webm|mov|m4v|jpe?g|webp|png|gif)$/i.test(value) ? value : undefined
}

function errorMessage(value: unknown, fallback: string) {
  if (!value) return undefined
  if (value === 'director_request_interrupted')
    return '服务器重启时导演请求尚未完成，可能已经计费。请先核对记录，再决定是否重试。'
  if (typeof value === 'string' && /提交结果不确定|不确定是否已提交/.test(value))
    return '提交状态待核实，请先确认供应商记录，再决定是否重试。'
  if (typeof value === 'string' && value.startsWith('小云雀拒绝了这次请求（没有生成，也没有扣费）'))
    return '供应商拒绝了这次提交，未创建任务。'
  return fallback
}

const activityLabels = new Set([
  '有镜头生成失败，可以单独重抽', '有镜头需要处理，请在镜头检查页查看恢复方式', '正在准备已确认的图片与视频文件信息', 'AI 导演正在想创意',
  'AI 导演正在画分镜', '正在生成镜头', '正在执行已确认的改片方案', '正在做片尾落版', '正在加字幕', '正在剪辑合成',
  '有镜头或素材需要处理，请在镜头检查页查看恢复方式', '正在补做本地素材',
])

// Only forward complete, known progress messages with numeric placeholders.
// Do not try to redact arbitrary provider output one token pattern at a time.
const progressMessages = [
  /^想好了 \d{1,4} 个创意方向$/,
  /^分镜完成：\d{1,4} 个镜头(?:，对账时补进了 \d{1,4} 个漏掉的素材)?$/,
  /^镜头\d{1,4} (?:分镜图画好了|生成完成|已提交小云雀（约 \d{1,8} 积分）)$/,
  /^已在本地模拟生成镜头 \d{1,4}，没有供应商调用或积分消耗。$/,
  /^已确认 \d{1,4} 处修改，预计 \d{1,8} 积分。$/,
  /^成片完成，时长 \d{1,6}(?:\.\d)? 秒，素材出场 \d{1,4}\/\d{1,4}$/,
  /^已按确认方案修改分镜，尚未生成镜头。$|^已完成本次局部改片。$/,
  /^已确认本批素材；导演仅接收视频尺寸与时长；原片用于本地剪辑，未抽帧。$/,
]

function progressMessage(text: unknown) {
  if (typeof text === 'string' && progressMessages.some(pattern => pattern.test(text))) return text
  return typeof text === 'string' && /失败|未完成|出错/.test(text) ? '此步骤未完成。' : '项目进度已更新。'
}

function publicShot(project: Project, shot: Shot, allowRecovery: boolean) {
  const source = shot.source
  const lost = allowRecovery && project.productionScope && shot.status === 'done' && !usableProjectVideo(project, shot.output)
  const recovery = allowRecovery ? shotRecovery(shot) || (lost && providerReceipt(shot.job) ? 'query' : undefined) : undefined
  return {
    ...pick(shot, 'id', 'index', 'kind', 'duration', 'cameraMotion', 'description', 'prompt', 'caption',
      'frameAssetId', 'endFrameAssetId', 'refAssetIds', 'attempts'),
    status: !lost && shotStates.has(shot.status) ? shot.status : 'failed',
    keyframeStatus: shot.keyframeStatus && keyframeStates.has(shot.keyframeStatus) ? shot.keyframeStatus : undefined,
    source: source && pick(source, 'assetId', 'start', 'end'),
    keyframe: mediaPath(project.id, shot.keyframe),
    output: lost || (project.productionScope && shot.status !== 'done') ? undefined : mediaPath(project.id, shot.output),
    recovery,
    error: recovery === 'query' ? '未能取回视频，可继续查询原任务。'
      : recovery === 'verify' ? '提交状态待核实，请先核对供应商记录。' : errorMessage(shot.error, '镜头处理失败。'),
    keyframeError: errorMessage(shot.keyframeError, '分镜预览图生成失败。'),
  }
}

function publicChange(change: RevisionChange) {
  const preview = pick(change, 'kind', 'label', 'before', 'after', 'credits', 'deferredCredits')
  switch (change.kind) {
    case 'shot_visual': return {...preview, ...pick(change, 'shotId', 'shotNumber', 'description', 'prompt')}
    case 'shot_motion': return {...preview, ...pick(change, 'shotId', 'shotNumber', 'description', 'motion')}
    case 'shot_caption': return {...preview, ...pick(change, 'shotId', 'shotNumber', 'caption')}
    case 'end_duration': return {...preview, ...pick(change, 'duration', 'brandHoldSeconds')}
    case 'shot_reorder': return {...preview, ...pick(change, 'order')}
    case 'post_style': return {...preview, ...pick(change, 'colorGrade', 'transition', 'captionStyle', 'exportQuality', 'safeZone')}
  }
}

/** A read-only projection. The pipeline resumes jobs using the original stored record. */
export function publicProject(p: Project) {
  const board = p.storyboard
  const revision = p.revision
  const state = p.productionScope && inspectProductionDelivery(p)
  const stage = publicProductionStage(p, state?.published)
  const allowShotRecovery = stage === 'error' || stage === 'review_shots' || stage === 'done'
  return {
    ...pick(p, 'id', 'title', 'createdAt', 'updatedAt', 'stage', 'conceptId', 'creditsSpent'),
    stage,
    brief: pick(p.brief, 'prompt', 'templateId', 'ratio', 'duration', 'mode', 'assetIds', 'bgmId', 'brand', 'endLine', 'captions',
      'colorGrade', 'transition', 'exportQuality', 'captionStyle', 'safeZone'),
    activity: p.activity && (activityLabels.has(p.activity) ? p.activity : '正在处理项目。'),
    concepts: p.concepts?.map(c => pick(c, 'id', 'title', 'logline', 'templateId', 'beats')),
    storyboard: board && {
      ...pick(board, 'templateId', 'title', 'by', 'colorGrade', 'transition', 'captionStyle', 'exportQuality', 'safeZone'),
      bible: board.bible && pick(board.bible, 'spaceLayout', 'lightingLock', 'subjectAnchors', 'soundPalette'),
      shots: (board.shots || []).map(s => publicShot(p, s, allowShotRecovery)),
      montages: (board.montages || []).map(m => {
        const lost = p.productionScope && m.status === 'done' && !usableProjectVideo(p, m.output)
        return {
          ...pick(m, 'id', 'assetIds', 'style', 'duration', 'afterShot'),
          status: !lost && shotStates.has(m.status) ? m.status : 'failed',
          output: lost || (p.productionScope && m.status !== 'done') ? undefined : mediaPath(p.id, m.output),
          error: lost ? '穿插素材文件缺失，可补做。' : errorMessage(m.error, '素材剪辑失败。'),
        }
      }),
      endCard: board.endCard && pick(board.endCard, 'enabled', 'slogan', 'brand', 'subline', 'duration', 'brandHoldSeconds'),
    },
    coverage: p.coverage && {
      ...pick(p.coverage, 'total', 'covered'),
      items: p.coverage.items.map(item => pick(item, 'assetId', 'kind', 'usedIn', 'at')),
    },
    delivery: state ? pick(state, 'ready', 'canRepairLocal', 'problem', 'published') : undefined,
    final: !state || state.published ? mediaPath(p.id, p.final) : undefined,
    error: errorMessage(p.error, '项目处理失败。'),
    revision: revision && {
      ...pick(revision, 'id', 'projectId', 'request', 'stage', 'status', 'estimatedCredits', 'deferredCredits'),
      snapshot: typeof revision.snapshot === 'string' && /^[a-f0-9]{64}$/.test(revision.snapshot) ? revision.snapshot : undefined,
      changes: (revision.changes || []).map(publicChange),
      recovery: revisionRecovery(p),
      blocksEdits: revisionBlocksEdits(p),
      error: errorMessage(revision.error, '本次修改未完成。'),
    },
    log: (p.log || []).map(entry => ({
      at: typeof entry.at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(entry.at) ? entry.at : '',
      text: progressMessage(entry.text),
    })),
  }
}
